import type {
  ForestSchemaCollection,
  ForestSchemaField,
  RenderingPermissionV4,
} from '@forestadmin/forestadmin-client';

import { ForestHttpApi } from '@forestadmin/forestadmin-client';

import { isSearchExtended, projectedFieldsOf } from './query-serializer';
import { agentSchemaOf } from './schema/helpers';

const PERMISSIONS_TTL_MS = 10 * 60 * 1000;
// A failed read is retried after this delay, never on every call while the Forest server fails.
const PERMISSIONS_RETRY_MS = 30 * 1000;
// The Gateway names the end user in this tag alone; spaces inside the braces are allowed.
const END_USER_SCOPE_MARKER = /\{\{\s*currentUser\.tags\.endUser\.id\s*\}\}/;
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

/** What one agent call made for an end user reads, its input taken as the caller sent it. */
export interface EndUserRead {
  /** Names the call in the logs. */
  operation: string;
  collection: string;
  /** The relation whose records the call targets: the rest then reads its foreign collection. */
  relation?: string;
  /**
   * The fields the answer carries: those named, `relation@@@a:b:field` included, every to-one
   * relation, as an agent answers when no field is named, or none, as for a count or an action.
   */
  projection: 'none' | 'to-one' | readonly unknown[];
  filters?: unknown;
  sort?: unknown;
  search?: unknown;
  shouldSearchInRelation?: unknown;
}

function unscopedWarning({ collection, related }: Reach): string {
  const reached = related ? 'through a relation ' : '';
  const scope = related
    ? 'a scope on $currentUser.tags.endUser.id that applies to related records'
    : 'a scope on $currentUser.tags.endUser.id';

  return (
    `Collection "${collection}" is read ${reached}for an end user without ${scope}: ` +
    'nothing there isolates the end users of this service account from one another.'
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
 * The relations an extended search reaches: agent-client says when it asks for one,
 * and the agent then searches the columns of every to-one relation, one level deep.
 */
function searchedRelations(
  collection: ForestSchemaCollection | undefined,
  { search, shouldSearchInRelation }: EndUserRead,
): string[][] {
  const isExtended =
    typeof search === 'string' &&
    isSearchExtended({ search, shouldSearchInRelation: shouldSearchInRelation === true });

  return isExtended ? toOneRelations(collection) : [];
}

/**
 * The relation paths a list projects: those its fields name, `relation@@@a:b:field` walking
 * `relation`, then `a`, then `b`, else every to-one relation.
 */
function projectedRelations(
  collection: ForestSchemaCollection | undefined,
  projection: EndUserRead['projection'],
): string[][] {
  if (projection === 'none') return [];

  // Read as agent-client sends them. With none left, the agent projects every to-one relation.
  const asked = projectedFieldsOf(
    projection === 'to-one'
      ? []
      : projection.filter((field): field is string => typeof field === 'string'),
  );

  if (!asked.length) return toOneRelations(collection);

  return asked.flatMap(({ relation, field }) =>
    relation === undefined ? [] : [[relation, ...relationsOfPath(field)]],
  );
}

/**
 * Warns once per rendering and collection that a service account acting for end users reaches
 * without a scope naming `$currentUser.tags.endUser.id`: nothing then isolates the end users of
 * the key from one another. It only warns: a caller does not wait for it, and its promise never rejects.
 */
export default class EndUserScopeWarner {
  private readonly warned = new Set<string>();
  private readonly permissions = new Map<number, PermissionsEntry>();

  constructor(
    private readonly options: {
      envSecret: string;
      forestServerUrl: string;
      fetchCollections: () => Promise<ForestSchemaCollection[]>;
      logger: (level: 'Warn', message: string) => void;
      now?: () => number;
    },
  ) {}

  async warnForRead(renderingId: number, read: EndUserRead): Promise<void> {
    try {
      const reaches = await this.reachesOf(read);
      const unwarned = reaches.filter(reach => !this.warned.has(warnedKey(renderingId, reach)));

      if (!unwarned.length) return;

      const permissions = await this.permissionsOf(renderingId);

      if (!permissions) return;

      unwarned
        // Checked again: a concurrent call may have warned while the scopes were read.
        .filter(reach => !this.warned.has(warnedKey(renderingId, reach)))
        .filter(reach => !this.namesEndUser(permissions, reach))
        .forEach(reach => {
          this.options.logger('Warn', unscopedWarning(reach));
          this.warned.add(warnedKey(renderingId, reach));
        });
    } catch (error) {
      // Best effort: the call goes on unwarned, even when the logger itself is what failed.
      try {
        this.options.logger(
          'Warn',
          `Could not check the end-user scopes of rendering ${renderingId} for ${read.operation}: ${error}`,
        );
      } catch {
        // Nowhere left to report it.
      }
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
   * The collection a call reads, the foreign collection of the relation it targets, and every
   * collection it reaches through a relation: by the fields it projects, its filters, its sort
   * (`relation:field`, at any depth) and an extended search. Only collections the schema knows:
   * the names are the caller's, never trusted.
   */
  private async reachesOf(read: EndUserRead): Promise<Reach[]> {
    const collections = await this.options.fetchCollections();
    const byName = new Map(collections.map(collection => [collection.name, collection]));
    const schema = agentSchemaOf(collections);

    // A collection name may contain dots: only the last segment of a reference is the key.
    const targetOf = (collection: string, relation: string): string | undefined => {
      const target = schema.collection(collection).relation(relation);

      return target && 'target' in target && byName.has(target.target) ? target.target : undefined;
    };

    if (!byName.has(read.collection)) return [];

    const reaches: Reach[] = [{ collection: read.collection, related: false }];
    let listed: string | undefined = read.collection;

    // The agent applies the foreign collection's own scope in full, so it is a direct read.
    if (read.relation !== undefined) {
      listed = targetOf(read.collection, read.relation);
      if (listed) reaches.push({ collection: listed, related: false });
    }

    const collection = listed === undefined ? undefined : byName.get(listed);
    const paths = [
      ...projectedRelations(collection, read.projection),
      ...filteredRelations(read.filters),
      ...sortedRelations(read.sort),
      ...searchedRelations(collection, read),
    ];

    paths.forEach(path => {
      let from = listed;

      for (const relation of path) {
        from = from && targetOf(from, relation);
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
        // A failure is not an answer: this entry, and only this one, is read again soon.
        entry.expiresAt = (this.options.now ?? Date.now)() + PERMISSIONS_RETRY_MS;
        logger('Warn', `Could not read the scopes of rendering ${renderingId}: ${error}`);

        return undefined;
      });
    this.permissions.set(renderingId, entry);

    return entry.value;
  }
}
