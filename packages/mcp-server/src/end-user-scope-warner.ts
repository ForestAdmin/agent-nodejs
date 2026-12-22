import type { ForestSchemaCollection, ForestSchemaField, ForestServerClient } from './http-client';
import type { Logger } from './server';
import type { RenderingPermissionV4 } from '@forestadmin/forestadmin-client';

import { schemaHelpers } from '@forestadmin/agent-client';
import { ForestHttpApi } from '@forestadmin/forestadmin-client';

import { fetchForestSchema } from './utils/schema-fetcher';

const PERMISSIONS_TTL_MS = 10 * 60 * 1000;
// A failed read is retried after this delay, never on every call while the Forest server fails.
const PERMISSIONS_RETRY_MS = 30 * 1000;
// The Gateway names the end user in this tag alone; spaces inside the braces are allowed.
const END_USER_SCOPE_MARKER = /\{\{\s*currentUser\.tags\.endUser\.id\s*\}\}/;
const RELATION_TOOLS = new Set(['listRelated', 'associate', 'dissociate']);
// The tools taking list arguments: fields, filters, sort and search.
const LISTING_TOOLS = new Set(['list', 'listRelated']);
// The agent answers an update with the record and the columns of every to-one relation.
const RETURNS_TO_ONE_TOOLS = new Set(['update']);
// With no fields asked, or with an extended search, the agent reaches every to-one relation.
const TO_ONE_RELATIONSHIPS = new Set(['BelongsTo', 'HasOne']);

/** A collection a call reads, and whether it reaches it through a relation. */
interface Reach {
  collection: string;
  related: boolean;
}

const warnedKey = (renderingId: number, { collection, related }: Reach) =>
  `${renderingId}:${collection}:${related ? 'related' : 'direct'}`;

interface PermissionsEntry {
  expiresAt: number;
  value: Promise<RenderingPermissionV4 | undefined>;
}

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

function unscopedWarning({ collection, related }: Reach): string {
  const reached = related ? 'through a relation ' : '';
  const scope = related
    ? 'a scope on $currentUser.tags.endUser.id that applies to related records'
    : 'a scope on $currentUser.tags.endUser.id';

  return (
    `Collection "${collection}" is read ${reached}for an end user without ${scope}: ` +
    'every end user of this service account can read all of it.'
  );
}

/** The mongoose v1 agent publishes a reference with no relationship: an array holds many records. */
function isToOne({ reference, relationship, type }: ForestSchemaField): boolean {
  if (!reference) return false;

  return relationship ? TO_ONE_RELATIONSHIPS.has(relationship) : !Array.isArray(type);
}

function toOneRelations(collection: ForestSchemaCollection | undefined): string[][] {
  return (collection?.fields ?? []).filter(isToOne).map(field => [field.field]);
}

/** The relations `a:b:field` walks: `a`, then `b`. A path naming no relation walks none. */
function relationsOfPath(path: unknown): string[] {
  if (typeof path !== 'string') return [];

  return path
    .split(':')
    .slice(0, -1)
    .map(segment => segment.trim());
}

/**
 * The relation paths a filter names, in a condition tree of any depth or its JSON string, as the
 * list tools accept it. Anything malformed names none.
 */
function filteredRelations(filters: unknown): string[][] {
  let tree = filters;

  if (typeof tree === 'string') {
    try {
      tree = JSON.parse(tree);
    } catch {
      return [];
    }
  }

  const paths: string[][] = [];
  const pending: unknown[] = [tree];

  while (pending.length) {
    const node = pending.pop();

    if (node && typeof node === 'object') {
      const { field, conditions } = node as { field?: unknown; conditions?: unknown };
      const path = relationsOfPath(field);

      if (path.length) paths.push(path);
      if (Array.isArray(conditions)) pending.push(...conditions);
    }
  }

  return paths;
}

/** The relation paths a sort names, one clause or a list of them. */
function sortedRelations(sort: unknown): string[][] {
  return (Array.isArray(sort) ? sort : [sort])
    .map(clause => relationsOfPath((clause as { field?: unknown } | undefined)?.field))
    .filter(path => path.length);
}

/**
 * The relations an extended search reaches: agent-client asks for one only with a search text,
 * and the agent then searches the columns of every to-one relation, one level deep.
 */
function searchedRelations(
  collection: ForestSchemaCollection | undefined,
  { search, shouldSearchInRelation }: Record<string, unknown>,
): string[][] {
  if (typeof search !== 'string' || !search || shouldSearchInRelation !== true) return [];

  return toOneRelations(collection);
}

/**
 * The relation paths a list projects: those its fields name, `relation@@@a:b:field` walking
 * `relation`, then `a`, then `b`, else every to-one relation.
 */
function projectedRelations(
  collection: ForestSchemaCollection | undefined,
  fields: unknown,
): string[][] {
  // Only the entries agent-client's serializer sends: it skips a blank one and a `relation@@@`
  // missing either side, and the agent then projects every to-one relation.
  const asked = Array.isArray(fields)
    ? fields.filter((field): field is string => {
        if (typeof field !== 'string' || field.trim() === '') return false;
        if (!field.includes('@@@')) return true;

        const [relation, ...rest] = field.split('@@@');

        return relation.trim() !== '' && rest.join('@@@').trim() !== '';
      })
    : [];

  if (!asked.length) return toOneRelations(collection);

  return asked
    .filter(field => field.includes('@@@'))
    .map(field => {
      const [relation, path] = field.split('@@@');

      return [relation, ...path.split(':').slice(0, -1)].map(segment => segment.trim());
    });
}

/**
 * Warns once per rendering and collection that a service account acting for end users reaches
 * without a scope naming `$currentUser.tags.endUser.id`: every end user of the key then reads all
 * of it. It only
 * warns, and never delays or refuses the call on a failure of its own.
 */
export default class EndUserScopeWarner {
  private readonly warned = new Set<string>();
  private readonly permissions = new Map<number, PermissionsEntry>();

  constructor(
    private readonly options: {
      envSecret: string;
      forestServerUrl: string;
      forestServerClient: ForestServerClient;
      logger: Logger;
      now?: () => number;
    },
  ) {}

  async warnForToolCall(renderingId: number, call: ToolCall): Promise<void> {
    try {
      const reaches = await this.reachesOf(call);
      const unwarned = reaches.filter(reach => !this.warned.has(warnedKey(renderingId, reach)));

      if (!unwarned.length) return;

      const permissions = await this.permissionsOf(renderingId);

      if (!permissions) return;

      unwarned
        // Checked again: a concurrent call may have warned while the scopes were read.
        .filter(reach => !this.warned.has(warnedKey(renderingId, reach)))
        .filter(reach => !this.namesEndUser(permissions, reach))
        .forEach(reach => {
          this.warned.add(warnedKey(renderingId, reach));
          this.options.logger('Warn', unscopedWarning(reach));
        });
    } catch (error) {
      // Best effort: the call goes on unwarned.
      this.options.logger(
        'Warn',
        `Could not check the end-user scopes of rendering ${renderingId} for ${call.name}: ${error}`,
      );
    }
  }

  /** The agent applies a scope to records reached through a relation only when flagged to. */
  private namesEndUser(permissions: RenderingPermissionV4, { collection, related }: Reach) {
    const permission = permissions.collections?.[collection];
    const scope = permission?.scope;

    if (!scope || !END_USER_SCOPE_MARKER.test(JSON.stringify(scope))) return false;

    return !related || permission.appliesToRelatedRecords === true;
  }

  /**
   * The collection a call names, the target of a relation tool's `relationName`, and every
   * collection a list reaches through a relation: the ones it projects (`relation@@@field`), its
   * filters and its sort name (`relation:field`, at any depth), and an extended search searches,
   * all read on the listed collection: the target for `listRelated`. An update reaches every
   * to-one relation of its collection, which its answer carries. Only collections the schema
   * knows: tool arguments are the caller's, never trusted as names.
   */
  private async reachesOf({ name, arguments: args }: ToolCall): Promise<Reach[]> {
    const { collectionName, relationName, fields, filters, sort } = args;

    if (typeof collectionName !== 'string') return [];

    const { collections } = await fetchForestSchema(this.options.forestServerClient);
    const byName = new Map(collections.map(collection => [collection.name, collection]));
    const schema = schemaHelpers.agentSchemaOf(collections);

    // A collection name may contain dots: only the last segment of a reference is the key.
    const targetOf = (collection: string | undefined, relation: string) => {
      const target =
        collection === undefined ? null : schema.collection(collection).relation(relation);

      return target && 'target' in target && byName.has(target.target) ? target.target : undefined;
    };

    if (!byName.has(collectionName)) return [];

    const reaches: Reach[] = [{ collection: collectionName, related: false }];
    let listed = collectionName;

    // A relation tool applies the target's own scope in full, so its target is a direct read.
    if (RELATION_TOOLS.has(name) && typeof relationName === 'string') {
      listed = targetOf(collectionName, relationName);
      if (listed) reaches.push({ collection: listed, related: false });
    }

    const collection = byName.get(listed);
    let paths: string[][] = [];

    if (listed && LISTING_TOOLS.has(name)) {
      paths = [
        ...projectedRelations(collection, fields),
        ...filteredRelations(filters),
        ...sortedRelations(sort),
        ...searchedRelations(collection, args),
      ];
    } else if (RETURNS_TO_ONE_TOOLS.has(name)) {
      paths = toOneRelations(collection);
    }

    paths.forEach(path => {
      let from = listed;

      for (const relation of path) {
        from = targetOf(from, relation);
        if (!from) break;
        reaches.push({ collection: from, related: true });
      }
    });

    return reaches.filter(
      (reach, index) =>
        reaches.findIndex(
          other => other.collection === reach.collection && other.related === reach.related,
        ) === index,
    );
  }

  private permissionsOf(renderingId: number): Promise<RenderingPermissionV4 | undefined> {
    const now = (this.options.now ?? Date.now)();
    const cached = this.permissions.get(renderingId);

    if (cached && now < cached.expiresAt) return cached.value;

    const { envSecret, forestServerUrl, logger } = this.options;
    const entry = { expiresAt: now + PERMISSIONS_TTL_MS } as PermissionsEntry;
    entry.value = new ForestHttpApi()
      .getRenderingPermissions(renderingId, { envSecret, forestServerUrl })
      .catch(error => {
        logger('Warn', `Could not read the scopes of rendering ${renderingId}: ${error}`);
        // A failure is not an answer: this entry, and only this one, is read again soon.
        entry.expiresAt = (this.options.now ?? Date.now)() + PERMISSIONS_RETRY_MS;

        return undefined;
      });
    this.permissions.set(renderingId, entry);

    return entry.value;
  }
}
