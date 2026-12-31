import type { RequestedProjection } from '../../utils/query-string';
import type { ReferenceScope, RelationScope } from '../../utils/relation-scopes';
import type {
  Caller,
  Collection,
  CollectionDecorator,
  ColumnImport,
  ColumnReference,
  ConditionTree,
  ManyToOneSchema,
  OneToOneSchema,
  Operator,
  RecordData,
} from '@forestadmin/datasource-toolkit';
import type { ForestAdminClient } from '@forestadmin/forestadmin-client';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Filter,
  ForbiddenError,
  NotFoundError,
  Projection,
  RecordUtils,
  SchemaUtils,
  UnprocessableError,
  ValidationError,
} from '@forestadmin/datasource-toolkit';
import {
  ChainedSQLQueryError,
  CollectionActionEvent,
  EmptySQLQueryError,
  NonSelectSQLQueryError,
} from '@forestadmin/forestadmin-client';
import { isDeepStrictEqual } from 'util';

import { recordExists } from '../../audit-trail/record-visibility';
import { HttpCode } from '../../types';
import ConditionTreeParser from '../../utils/condition-tree-parser';
import FieldPathUtils from '../../utils/field-path';
import { isPlainObject } from '../../utils/held-keys';
import { isEmpty } from '../../utils/hidden-keys';
import QueryStringParser from '../../utils/query-string';
import RelationScopes, { readsThrough } from '../../utils/relation-scopes';

type FieldUsage = { action: string; path: string; collectionName: string };

export type QueryComponent = 'filter' | 'sort' | 'search';

/** What they answer is the same whichever keys a column holds. */
const PRESENCE_OPERATORS: Operator[] = ['Present', 'Blank', 'Missing'];

/** The most related records one save may change. */
const MAX_RELATED_RECORDS_PER_SAVE = 50;

const ALL_QUERY_COMPONENTS: QueryComponent[] = ['filter', 'sort', 'search'];

export default class AuthorizationService {
  private readonly relatedScopes = new WeakMap<Context, Promise<boolean>>();

  constructor(
    private readonly forestAdminClient: ForestAdminClient,
    private readonly skipRelationReadPermissions = false,
  ) {}

  public async assertCanBrowse(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Browse, context, collectionName);
  }

  public async assertCanRead(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Read, context, collectionName);
  }

  public async assertCanAdd(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Add, context, collectionName);
  }

  public async assertCanEdit(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Edit, context, collectionName);
  }

  public async assertCanDelete(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Delete, context, collectionName);
  }

  public async assertCanExport(context: Context, collectionName: string) {
    await this.assertCanOnCollection(CollectionActionEvent.Export, context, collectionName);
  }

  public async canRead(context: Context, collectionName: string): Promise<boolean> {
    return this.forestAdminClient.permissionService.canOnCollection({
      userId: context.state.user.id,
      event: CollectionActionEvent.Read,
      collectionName,
    });
  }

  /**
   * An unnamed field is redacted rather than refused: `ProjectionFactory.all` expands every column
   * of every to-one relation when no `fields[]` is sent, so refusing would turn an ordinary
   * listing into a 403.
   */
  public async redactProjection(
    context: Context,
    collection: Collection,
    requested: RequestedProjection,
  ): Promise<Projection> {
    const { projection, namedByCaller } = requested;

    if (this.skipRelationReadPermissions) return new Projection(...projection);

    const owners = projection.map(path => FieldPathUtils.getLeafCollection(collection, path).name);
    const permissions = await this.getReadPermissions(context, collection.name, owners);
    const isReadable = (index: number) => permissions.get(owners[index]);

    if (namedByCaller) {
      const denied = projection
        .map((field, index) => ({ field, collection: owners[index] }))
        .filter((_, index) => !isReadable(index));

      if (denied.length) {
        const fields = denied
          .map(({ field, collection: name }) => `'${field}' from the '${name}' collection`)
          .join(', ');

        throw new ForbiddenError(`You are not allowed to read ${fields}.`);
      }
    }

    return new Projection(...projection.filter((_, index) => isReadable(index)));
  }

  /**
   * Refused rather than redacted: dropping a condition widens the result set and dropping a sort
   * clause silently reorders it, while both leak the value they touch anyway — a `starts_with`
   * filter answers one guess per request without returning a column of its own.
   *
   * `consumes` names the query components the calling route applies to its filter. Checking one it
   * drops would refuse a request the denied field cannot reach: `ContextFilterFactory.build` carries
   * no sort, which only `buildPaginated` adds.
   */
  public async assertCanReadQueryFields(
    context: Context,
    collection: Collection,
    consumes: QueryComponent[] = ALL_QUERY_COMPONENTS,
  ): Promise<void> {
    if (this.skipRelationReadPermissions) return;

    const usages: FieldUsage[] = [];
    const push = (action: string, path: string) =>
      usages.push({
        action,
        path,
        collectionName: FieldPathUtils.getLeafCollection(collection, path).name,
      });

    if (consumes.includes('filter')) {
      QueryStringParser.parseConditionTree(collection, context)?.forEachLeaf(leaf =>
        push('filter on', leaf.field),
      );
    }

    if (consumes.includes('sort')) {
      for (const { field } of QueryStringParser.parseSort(collection, context)) {
        push('sort on', field);
      }
    }

    const search = consumes.includes('search')
      ? QueryStringParser.parseSearch(collection, context)
      : null;

    if (search) {
      // Asked whatever the extended flag: `relation.column:term` is end-user syntax and reaches a
      // relation without it.
      const extended = QueryStringParser.parseSearchExtended(context);
      const searched = (collection as CollectionDecorator).getSearchedFields?.(search, extended);

      // An unknown footprint is a `replaceSearch` handler choosing its own fields. On a plain
      // search the caller aimed at nothing, so it is served — the same category as a scope, and
      // refusing would remove search from every customized collection. The extended flag is the
      // caller's own, though: running one term both ways isolates the rows matched through a
      // relation, a bit per term on collections no check covered. The exemption stops there.
      if (!searched && extended) {
        throw new ForbiddenError(
          `You cannot run an extended search on the '${collection.name}' collection: the fields ` +
            'it reaches cannot be determined, so they cannot be checked against your permissions.',
        );
      }

      for (const { path, collection: name } of searched ?? []) {
        usages.push({ action: 'search on', path, collectionName: name });
      }
    }

    await this.assertCanReadUsages(context, collection.name, usages);
  }

  public async assertCanReadUsages(
    context: Context,
    rootCollectionName: string,
    usages: FieldUsage[],
  ): Promise<void> {
    if (this.skipRelationReadPermissions) return;

    const permissions = await this.getReadPermissions(
      context,
      rootCollectionName,
      usages.map(usage => usage.collectionName),
    );
    const denied = usages.find(usage => !permissions.get(usage.collectionName));

    if (denied) {
      throw new ForbiddenError(
        `You cannot ${denied.action} '${denied.path}': you are not allowed to read the ` +
          `'${denied.collectionName}' collection.`,
      );
    }
  }

  public async assertCanExecuteLiveQuerySegment(
    context: Context,
    collectionName: string,
  ): Promise<void> {
    const liveQuerySegment = context.request
      ? QueryStringParser.parseLiveQuerySegment(context)
      : null;

    if (!liveQuerySegment) return;

    const { id: userId, renderingId } = context.state.user;
    const canExecuteSegmentQuery =
      await this.forestAdminClient.permissionService.canExecuteSegmentQuery({
        userId,
        collectionName,
        renderingId,
        segmentQuery: liveQuerySegment.query,
        connectionName: liveQuerySegment.connectionName,
      });

    if (!canExecuteSegmentQuery) {
      context.throw(
        HttpCode.Forbidden,
        `You are not allowed to run this live query segment on the '${collectionName}' ` +
          `collection (connection '${liveQuerySegment.connectionName}').`,
      );
    }
  }

  /** The root is skipped: `browse` gates a listing, `read` a get, and the signed hash a chart. */
  private async getReadPermissions(
    context: Context,
    rootCollectionName: string,
    collectionNames: string[],
  ): Promise<Map<string, boolean>> {
    const toCheck = [...new Set(collectionNames)].filter(name => name !== rootCollectionName);
    const allowed = await Promise.all(toCheck.map(name => this.canRead(context, name)));

    return new Map<string, boolean>([
      [rootCollectionName, true],
      ...toCheck.map((name, index): [string, boolean] => [name, allowed[index]]),
    ]);
  }

  private async assertCanOnCollection(
    event: CollectionActionEvent,
    context: Context,
    collectionName: string,
  ) {
    const { id: userId } = context.state.user;

    const canOnCollection = await this.forestAdminClient.permissionService.canOnCollection({
      userId,
      event,
      collectionName,
    });

    if (!canOnCollection) {
      context.throw(HttpCode.Forbidden, 'Forbidden');
    }
  }

  public async assertCanExecuteChart(context: Context): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chartRequest = context.request.body as any;
    const { renderingId, id: userId } = context.state.user;

    try {
      const canRetrieve = await this.forestAdminClient.permissionService.canExecuteChart({
        renderingId,
        userId,
        chartRequest,
      });

      if (!canRetrieve) {
        context.throw(HttpCode.Forbidden, 'Forbidden');
      }
    } catch (error) {
      if (
        error instanceof EmptySQLQueryError ||
        error instanceof ChainedSQLQueryError ||
        error instanceof NonSelectSQLQueryError
      ) {
        throw new UnprocessableError(error.message);
      }

      throw error;
    }
  }

  public async getScope(collection: Collection, context: Context): Promise<ConditionTree> {
    const { user } = context.state;

    const scope = await this.forestAdminClient.getScope({
      renderingId: user.renderingId,
      userId: user.id,
      collectionName: collection.name,
    });

    if (!scope) return null;

    try {
      return ConditionTreeParser.fromPlainObject(collection, scope);
    } catch (error) {
      throw new UnprocessableError(`Invalid scope (${error.message})`);
    }
  }

  /** Answers as the record route does when the caller's scope leaves the record out. */
  public async assertRecordInScope(
    context: Context,
    collection: Collection,
    packedId: string,
  ): Promise<void> {
    const scope = await this.getScope(collection, context);

    if (scope && !(await recordExists(collection, packedId, context, scope))) {
      throw new NotFoundError('Record does not exists');
    }
  }

  /**
   * The caller's scope on a collection reached through a relation, when the server flags that
   * scope as applying there. Unflagged scopes keep their earlier behaviour: they filter only
   * their own collection.
   */
  public async getScopeForRelatedRecords(
    collection: Collection,
    context: Context,
  ): Promise<ConditionTree> {
    return (await this.scopeAppliesToRelatedRecords(collection.name, context))
      ? this.getScope(collection, context)
      : null;
  }

  private async scopeAppliesToRelatedRecords(
    collectionName: string,
    context: Context,
  ): Promise<boolean> {
    return Boolean(
      await this.forestAdminClient.scopeAppliesToRelatedRecords?.({
        renderingId: context.state.user.renderingId,
        collectionName,
      }),
    );
  }

  /**
   * The caller's scope on each collection the projection reaches through a to-one relation, a
   * many-to-one's foreign key included. A key that is part of the primary key identifies the
   * record itself, so it is read and served as stored.
   */
  public async getRelationScopes(
    context: Context,
    collection: Collection,
    projection: Projection,
  ): Promise<RelationScopes> {
    const [scopes, referenceScopes] = await Promise.all([
      this.collectRelationScopes(context, collection, projection),
      this.collectReferenceScopes(context, collection, projection, { withRelations: true }),
    ]);

    return new RelationScopes(scopes, undefined, referenceScopes);
  }

  /**
   * The relation scopes a list query reads through: its filter is restricted to them, a sort
   * through one is refused since a `Sort` cannot treat a hidden record as empty, and a search
   * leaves out every collection whose scope applies to related records. Comparing or sorting on a
   * column that can hold hidden keys is refused too.
   */
  public async getQueryRelationScopes(
    context: Context,
    collection: Collection,
    consumes: QueryComponent[] = ALL_QUERY_COMPONENTS,
  ): Promise<RelationScopes> {
    const tree = consumes.includes('filter')
      ? QueryStringParser.parseConditionTree(collection, context)
      : null;
    const sort = consumes.includes('sort') ? QueryStringParser.parseSort(collection, context) : [];
    const scopes = await this.collectRelationScopes(
      context,
      collection,
      new Projection(...(tree?.projection ?? []), ...sort.map(({ field }) => field)),
    );

    const hidden = sort.find(({ field }) => scopes.some(scope => readsThrough(scope, field)));

    if (hidden) {
      throw new ForbiddenError(
        `You cannot sort on '${hidden.field}': your scope hides some of the records it reaches.`,
      );
    }

    const usages = sort.map(({ field }) => ({ action: 'sort on', path: field }));
    tree?.forEachLeaf(({ field, operator }) => {
      if (!PRESENCE_OPERATORS.includes(operator)) usages.push({ action: 'filter on', path: field });
    });
    await this.assertHoldNoHiddenKeys(context, collection, usages);

    const search = consumes.includes('search')
      ? QueryStringParser.parseSearch(collection, context)
      : null;

    return new RelationScopes(
      scopes,
      search ? await this.getCollectionsScopedForRelatedRecords(context, collection) : undefined,
    );
  }

  /**
   * Refuses to read a column whose value cannot be redacted once queried: what a comparison, an
   * order or an aggregation answers depends on the keys it holds. A chart may name something that
   * is no column, such as a path inside one: nothing tells what that holds.
   */
  public async assertHoldNoHiddenKeys(
    context: Context,
    collection: Collection,
    usages: Array<Pick<FieldUsage, 'action' | 'path'>>,
  ): Promise<void> {
    const paths = usages.map(({ path }) => path);
    const unknown = paths.filter(path => !FieldPathUtils.getColumn(collection, path));
    const [referenceScopes, scoped] = await Promise.all([
      this.collectReferenceScopes(context, collection, new Projection(...paths)),
      unknown.length ? this.getCollectionsScopedForRelatedRecords(context, collection) : undefined,
    ]);
    const hidden = new Set([
      ...referenceScopes.map(({ field }) => field),
      ...(scoped ? unknown : []),
    ]);
    const refused = usages.find(({ path }) => hidden.has(path));

    if (refused) {
      throw new ForbiddenError(
        `You cannot ${refused.action} '${refused.path}': your scope hides some of the records ` +
          'it refers to.',
      );
    }
  }

  /**
   * The scopes the values captured in the history of a collection are read through. A captured
   * foreign key comes without its related record, so it is looked up as an embedded key is. Nothing
   * tells which record an imported value came from: it is hidden wherever a scope is on the way.
   * Nor what a name that is no longer a column referred to.
   */
  public async getHistoryScopes(context: Context, collection: Collection): Promise<RelationScopes> {
    const { schema } = collection;
    const primaryKeys = SchemaUtils.getPrimaryKeys(schema);
    const held = Object.keys(schema.fields)
      .filter(field => !primaryKeys.includes(field))
      .flatMap(field => {
        const column = FieldPathUtils.getColumn(collection, field);
        const imported = (column?.importedFrom?.relations ?? []).map(({ foreignCollection }) => ({
          path: [],
          foreignCollection,
          foreignKeyTarget: '',
        }));

        // As on the record, a foreign key is hidden once any of the relations it serves is.
        return [...SchemaUtils.getReferences(schema, field), ...imported].map(reference => ({
          field,
          ...reference,
        }));
      });
    const hasRelatedScope = await this.hasScopeForRelatedRecords(context, collection);

    return new RelationScopes(
      [],
      undefined,
      hasRelatedScope ? await this.resolveReferenceScopes(context, collection, held) : [],
      hasRelatedScope
        ? Object.keys(schema.fields).filter(name => schema.fields[name].type === 'Column')
        : undefined,
    );
  }

  /**
   * The keys held inside the projected columns, where the caller has a scope on their records. With
   * the relations of a foreign key that led elsewhere before, its key may be that of a record they
   * lead to now: a query needs none, since it already leaves out the records these relations hide.
   */
  private async collectReferenceScopes(
    context: Context,
    collection: Collection,
    projection: Projection,
    { withRelations = false } = {},
  ): Promise<ReferenceScope[]> {
    const held = projection.flatMap(field => {
      const column = FieldPathUtils.getColumn(collection, field);

      // A key that is part of an id is served as stored: the id must stay whole.
      if (!column?.references || column.isPrimaryKey) return [];

      const isForeignKey = column.references.some(reference => reference.isForeignKey);
      const references =
        withRelations && isForeignKey
          ? SchemaUtils.getReferences(
              FieldPathUtils.getLeafCollection(collection, field).schema,
              field.substring(field.lastIndexOf(':') + 1),
            )
          : column.references;

      return references.map(reference => ({ field, ...reference }));
    });

    return this.resolveReferenceScopes(context, collection, held);
  }

  private async resolveReferenceScopes(
    context: Context,
    collection: Collection,
    held: Array<ColumnReference & { field: string }>,
  ): Promise<ReferenceScope[]> {
    const names = [...new Set(held.map(({ foreignCollection }) => foreignCollection))];
    const scopes = new Map(
      await Promise.all(
        names.map(async (name): Promise<[string, ConditionTree]> => {
          const foreignCollection = collection.dataSource.getCollection(name);

          return [name, await this.getScopeForRelatedRecords(foreignCollection, context)];
        }),
      ),
    );
    const places = new Map<string, ReferenceScope>();

    held.forEach(({ foreignCollection, foreignKeyTarget, ...rest }) => {
      const { field, path, isForeignKey } = rest;
      const place = JSON.stringify([field, path, isForeignKey]);

      if (!places.has(place)) {
        places.set(place, { field, path, isForeignKey, targets: [] });
      }

      places.get(place).targets.push({
        collection: collection.dataSource.getCollection(foreignCollection),
        key: foreignKeyTarget,
        scope: scopes.get(foreignCollection) ?? null,
      });
    });

    return [...places.values()]
      .map(place => {
        // What comes from a record nothing identifies is hidden, whatever else its value refers to.
        const unidentified = place.targets.filter(({ key, scope }) => !key && scope);

        return {
          ...place,
          targets: unidentified.length ? unidentified : place.targets.filter(({ key }) => key),
        };
      })
      .filter(({ targets }) => targets.some(({ scope }) => scope));
  }

  /** Asked for each collection of a timeline, and the same for all of them. */
  private hasScopeForRelatedRecords(context: Context, collection: Collection): Promise<boolean> {
    if (!this.relatedScopes.has(context)) {
      this.relatedScopes.set(
        context,
        this.getCollectionsScopedForRelatedRecords(context, collection).then(Boolean),
      );
    }

    return this.relatedScopes.get(context);
  }

  /**
   * Undefined rather than empty, so a filter changes only where a scope applies. Reads the raw
   * scopes rather than `getScopeForRelatedRecords`, which parses them: a search on one collection
   * must not fail on a scope another collection could not parse.
   */
  private async getCollectionsScopedForRelatedRecords(
    context: Context,
    collection: Collection,
  ): Promise<string[] | undefined> {
    const { renderingId, id: userId } = context.state.user;
    const names = await Promise.all(
      collection.dataSource.collections.map(async ({ name }) => {
        const scope =
          (await this.scopeAppliesToRelatedRecords(name, context)) &&
          (await this.forestAdminClient.getScope({ renderingId, userId, collectionName: name }));

        return scope ? name : null;
      }),
    );

    const excluded = names.filter(Boolean);

    return excluded.length ? excluded : undefined;
  }

  /**
   * What a user may save among the values they send. One imported from a record their scope hides
   * was served empty: sent back empty it is left as it is, and changing it is refused. `filter`
   * selects the records changed, and is left out when creating one.
   */
  public async withoutHiddenImports(
    context: Context,
    collection: Collection,
    patch: RecordData,
    caller: Caller,
    filter?: Filter,
  ): Promise<RecordData> {
    AuthorizationService.assertFewRelatedRecords(collection, patch);
    const sent = AuthorizationService.listSentColumns(collection, patch);
    // A key imported from a hidden record was served empty: sent back so, it unlinks nothing.
    const written = new Map(
      sent
        .filter(({ relations, value }) => !relations.length || value !== null)
        .map(({ relations, column, value }) => [
          [...relations.map(relation => relation.name), column].join(':'),
          value,
        ]),
    );
    const lookups = new Map<string, Promise<boolean>>();
    const hidden = new Set<string>();

    await Promise.all(
      sent.map(async column => {
        const { path, relations } = column;
        const through = relations.map(relation => relation.name).join(':');

        if (!lookups.has(through)) {
          lookups.set(
            through,
            this.isRecordHidden(context, collection, relations, written, caller, filter),
          );
        }

        const isHidden = await Promise.all([
          lookups.get(through),
          this.isUnidentified(context, collection, path),
          this.isLinkedKeyHidden(context, collection, column, written, caller, filter),
        ]);
        if (isHidden.some(Boolean)) hidden.add(path);
      }),
    );

    const refused = sent.find(({ path, value }) => hidden.has(path) && !isEmpty(value));

    if (refused) {
      throw new ForbiddenError(
        `Your changes were not saved, because "${refused.name}" belongs to a record you cannot ` +
          'see, so you cannot edit it. Ask someone with more access.',
      );
    }

    const kept = sent.filter(({ path }) => !hidden.has(path));
    await this.assertReadBeforeSaved(context, collection, kept, caller, filter);

    return AuthorizationService.withoutPaths(patch, [...hidden]);
  }

  /**
   * Whether a column holds keys the user was not served is read on the record it was served from.
   * That is not the one it is saved on when the request links another, and a related record held in
   * the patch was not served with it. A record being created was not served at all: it only changes
   * those it links. A foreign key a related record holds may have been served empty too: sent so, it
   * would unlink a record the user was not shown.
   */
  private async assertReadBeforeSaved(
    context: Context,
    collection: Collection,
    sent: Array<ColumnImport & { path: string; value: unknown }>,
    caller: Caller,
    filter?: Filter,
  ): Promise<void> {
    // An empty key counts here: it unlinks a record the user can see.
    const written = new Map(
      sent.map(({ relations, column, value }) => [
        [...relations.map(({ name }) => name), column].join(':'),
        value,
      ]),
    );

    await Promise.all(
      sent
        .filter(({ relations }) => relations.length)
        .map(async ({ path, relations, column, value }) => {
          const isInRelated = path.includes(':');
          // A part flattened out of an object is saved with the rest of it, unless it is a key.
          // Its relations are not followed by name: the project may have removed them.
          const holder = AuthorizationService.getHolder(collection, relations);
          const isPart =
            !FieldPathUtils.getColumn(collection, path).references?.length &&
            FieldPathUtils.getColumn(holder, column) &&
            AuthorizationService.holdsKeys(holder, column);
          const holdsKeys = AuthorizationService.holdsKeys(collection, path);
          const isKeyEmptied = !holdsKeys && isInRelated && value === null;
          if (!holdsKeys && !isPart && !isKeyEmptied) return;

          const projection = new Projection(path);
          const references = isPart
            ? await this.collectReferenceScopes(context, holder, new Projection(column))
            : await this.collectReferenceScopes(context, collection, projection);
          const mayBeHidden =
            references.length ||
            (isKeyEmptied &&
              (await this.getRelationScopes(context, collection, projection)).foreignKeys.includes(
                path,
              ));
          if (!mayBeHidden) return;

          const links = AuthorizationService.listLinkPaths(relations, !filter).filter(link =>
            written.has(link),
          );

          const linked = AuthorizationService.findLinked(collection, relations, written, filter);
          // What a part is saved with can be read on the record that the request links.
          const isShownWhole =
            isPart &&
            !isKeyEmptied &&
            linked &&
            !linked.further.length &&
            !(await this.holdsHiddenKey(holder, column, references, linked.condition, caller));

          if (
            !isShownWhole &&
            (isInRelated || (await this.changesOneOf(links, collection, written, caller, filter)))
          ) {
            throw new ValidationError(
              `Your changes were not saved, because "${path}" belongs to a related record and may ` +
                'hold data you cannot see. Save the other changes first, then change it on the ' +
                'related record itself, or ask someone with more access.',
            );
          }
        }),
    );
  }

  /** Whether a column of the records matching the condition holds a key of one out of scope. */
  private async holdsHiddenKey(
    collection: Collection,
    column: string,
    references: ReferenceScope[],
    conditionTree: ConditionTree | null,
    caller: Caller,
  ): Promise<boolean> {
    if (!conditionTree) return false;

    const projection = new Projection(column);
    const stored = await collection.list(caller, new Filter({ conditionTree }), projection);
    const served = await new RelationScopes([], undefined, references).redact(
      stored,
      projection,
      caller,
    );

    return !isDeepStrictEqual(projection.apply(stored), served);
  }

  private static assertFewRelatedRecords(collection: Collection, patch: RecordData): void {
    const records: Array<[Collection, RecordData]> = [[collection, patch]];

    // Those nested in a record are added to the end, and crossed in turn.
    for (const [holder, record] of records) {
      Object.entries(record ?? {}).forEach(([name, value]) => {
        const field = SchemaUtils.getField(holder.schema, name, holder.name);

        if (field.type === 'ManyToOne' || field.type === 'OneToOne') {
          records.push([holder.dataSource.getCollection(field.foreignCollection), value]);
        }
      });

      if (records.length - 1 > MAX_RELATED_RECORDS_PER_SAVE) {
        throw new ValidationError(
          'Your changes were not saved, because they change more than ' +
            `${MAX_RELATED_RECORDS_PER_SAVE} related records at once. Save them in several times.`,
        );
      }
    }
  }

  /** The collection the relations lead to. */
  private static getHolder(
    collection: Collection,
    relations: ColumnImport['relations'],
  ): Collection {
    const last = relations[relations.length - 1];

    return last ? collection.dataSource.getCollection(last.foreignCollection) : collection;
  }

  /** Whether a column holds keys inside its value, rather than being one. */
  private static holdsKeys(collection: Collection, path: string): boolean {
    const { columnType } = FieldPathUtils.getColumn(collection, path);

    return typeof columnType !== 'string' || columnType === 'Json';
  }

  private async changesOneOf(
    paths: string[],
    collection: Collection,
    written: Map<string, unknown>,
    caller: Caller,
    filter?: Filter,
  ): Promise<boolean> {
    // An empty key links nothing: the related record is created too.
    if (!filter) return paths.some(path => written.get(path));
    if (!paths.length) return false;
    // A column the project removed cannot be read.
    if (paths.some(path => !FieldPathUtils.getColumn(collection, path))) return true;

    const [stored] = await collection.list(caller, filter, new Projection(...paths));

    return paths.some(
      path =>
        String(RecordUtils.getFieldValue(stored, path) ?? null) !==
        String(written.get(path) ?? null),
    );
  }

  /** The related records a patch holds are crossed, and left out once nothing remains in them. */
  private static withoutPaths(patch: RecordData, paths: string[]): RecordData {
    return Object.fromEntries(
      Object.entries(patch).flatMap(([name, value]) => {
        if (paths.includes(name)) return [];

        const prefix = `${name}:`;
        const inside = paths
          .filter(path => path.startsWith(prefix))
          .map(path => path.slice(prefix.length));
        if (!inside.length) return [[name, value]];

        const kept = AuthorizationService.withoutPaths(value as RecordData, inside);

        return Object.keys(kept).length ? [[name, kept]] : [];
      }),
    );
  }

  /**
   * The columns a patch changes, those of the related records it holds included. `name` is what was
   * sent, `path` where the column is in it, `relations` and `column` where it is saved.
   */
  private static listSentColumns(
    collection: Collection,
    patch: RecordData,
    crossed: ColumnImport['relations'] = [],
  ): Array<ColumnImport & { name: string; path: string; value: unknown }> {
    return Object.entries(patch).flatMap(([name, value]) => {
      const field = SchemaUtils.getField(collection.schema, name, collection.name);

      if (field.type === 'ManyToOne' || field.type === 'OneToOne') {
        return AuthorizationService.listSentColumns(
          collection.dataSource.getCollection(field.foreignCollection),
          value as RecordData,
          [...crossed, { ...field, name }],
        ).map(sent => ({ ...sent, name }));
      }

      const { relations = [], column = name } =
        (field.type === 'Column' && field.importedFrom) || {};

      return [
        {
          name,
          path: [...crossed.map(relation => relation.name), name].join(':'),
          relations: [...crossed, ...relations],
          column,
          value,
        },
      ];
    });
  }

  /** Nothing tells whose record a value is once a collection on its way was removed. */
  private async isUnidentified(
    context: Context,
    collection: Collection,
    path: string,
  ): Promise<boolean> {
    const references = await this.collectReferenceScopes(context, collection, new Projection(path));

    return references.some(({ targets }) => targets.some(({ key }) => !key));
  }

  /**
   * Whether a scope hides the record reached through the relations. `written` are the values sent
   * by the path they are saved at, foreign keys among them.
   */
  private async isRecordHidden(
    context: Context,
    collection: Collection,
    relations: ColumnImport['relations'],
    written: Map<string, unknown>,
    caller: Caller,
    filter?: Filter,
  ): Promise<boolean> {
    const linked = AuthorizationService.findLinked(collection, relations, written, filter);

    if (!linked) {
      if (!filter) return false;

      const stored = await this.collectImportScopes(context, collection, relations);

      return this.readsHidden(collection, stored, filter.conditionTree, caller);
    }

    if (!linked.condition) return false;

    const { target, condition, further } = linked;
    const [ownScope, scopes] = await Promise.all([
      this.getScopeForRelatedRecords(target, context),
      this.collectImportScopes(context, target, further),
    ]);

    return (
      (await this.readsHidden(target, scopes, condition, caller)) ||
      (ownScope && this.isOutOfScope(target, condition, ownScope, caller))
    );
  }

  /**
   * Whether an imported key sent empty is that of a record the user cannot see, on the record the
   * same request links: they were not served that one, so nothing told them the key is not empty.
   */
  private async isLinkedKeyHidden(
    context: Context,
    collection: Collection,
    { path, relations, column, value }: ColumnImport & { path: string; value: unknown },
    written: Map<string, unknown>,
    caller: Caller,
    filter?: Filter,
  ): Promise<boolean> {
    // Sent inside its related record, it is refused instead.
    if (!isEmpty(value) || path.includes(':')) return false;

    const linked = AuthorizationService.findLinked(collection, relations, written, filter);
    if (!linked?.condition) return false;

    // The relation may be declared on the imported field, as well as on the key it comes from. A
    // key may also be declared without one, but a column holding several is refused instead.
    const holdsKeys = AuthorizationService.holdsKeys(collection, path);
    const references = SchemaUtils.getReferences(collection.schema, path)
      .filter(reference => reference.isForeignKey || (!holdsKeys && !reference.path.length))
      .map(reference => ({ field: path, ...reference }));
    const keys = await this.resolveReferenceScopes(context, collection, references);
    if (!keys.length) return false;

    const { target, condition, further } = linked;
    const at = [...further.map(({ name }) => name), column].join(':');
    const holders = await target.list(
      caller,
      new Filter({ conditionTree: condition }),
      // A relation further on may be removed, and its own ids are not needed.
      new Projection().withPks(target).union([at]),
    );
    // Flattened out of an imported object, the key is inside what is read.
    const [, ...inside] = path.split('@@@');
    const stored = holders
      .map(holder => {
        const read = RecordUtils.getFieldValue(holder, at) ?? null;
        const key =
          inside.length && isPlainObject(read)
            ? RecordUtils.getFieldValue(read, inside.join(':')) ?? null
            : read;

        return { [path]: key };
      })
      .filter(held => held[path] !== null);
    await new RelationScopes([], undefined, keys).redactHeldKeys(stored, caller);

    return stored.some(held => held[path] === null);
  }

  /** The path of the key that links each relation, null when the record is created with its holder. */
  private static listLinkPaths(
    relations: ColumnImport['relations'],
    isCreated: boolean,
  ): Array<string | null> {
    return relations.map((relation, index) => {
      const isLinkedByOrigin = relation.type === 'OneToOne';
      if (isLinkedByOrigin && !index && isCreated) return null;

      const key = isLinkedByOrigin ? relation.originKeyTarget : relation.foreignKey;
      const before = relations[index - 1];

      // Created with the key of the record that holds it, which may link the next one.
      const path =
        isCreated && before?.type === 'OneToOne' && before.originKey === key
          ? [...relations.slice(0, index - 1).map(({ name }) => name), before.originKeyTarget]
          : [...relations.slice(0, index).map(({ name }) => name), key];

      return path.join(':');
    });
  }

  /**
   * The last record on the way that the request links, which what it sends is saved on rather than
   * on the stored one, and the relations that lead further. It has no condition when unlinked.
   */
  private static findLinked(
    collection: Collection,
    relations: ColumnImport['relations'],
    written: Map<string, unknown>,
    filter?: Filter,
  ): {
    target: Collection;
    condition: ConditionTree | null;
    further: ColumnImport['relations'];
  } | null {
    const keys = AuthorizationService.listLinkPaths(relations, !filter).map(link =>
      written.get(link),
    );
    const linked = keys.reduce<number>(
      (last, key, index) => (key === undefined ? last : index),
      -1,
    );

    if (linked === -1) return null;

    const relation = relations[linked];

    return {
      target: collection.dataSource.getCollection(relation.foreignCollection),
      condition:
        keys[linked] === null
          ? null
          : new ConditionTreeLeaf(
              relation.type === 'OneToOne' ? relation.originKey : relation.foreignKeyTarget,
              'Equal',
              keys[linked],
            ),
      further: relations.slice(linked + 1),
    };
  }

  /** Whether a record matching the condition reads one that a scope hides. */
  private async readsHidden(
    collection: Collection,
    scopes: RelationScope[],
    conditionTree: ConditionTree,
    caller: Caller,
  ): Promise<boolean> {
    if (!scopes.length) return false;

    const relationScopes = new RelationScopes(scopes);
    const projection = relationScopes.withRelatedKeys(new Projection().withPks(collection));
    const records = await collection.list(caller, new Filter({ conditionTree }), projection);

    return relationScopes.hideSome(records, caller);
  }

  private async isOutOfScope(
    collection: Collection,
    conditionTree: ConditionTree,
    scope: ConditionTree,
    caller: Caller,
  ): Promise<boolean> {
    const [records, visible] = await Promise.all(
      [conditionTree, ConditionTreeFactory.intersect(conditionTree, scope)].map(tree =>
        collection.list(
          caller,
          new Filter({ conditionTree: tree }),
          new Projection().withPks(collection),
        ),
      ),
    );

    return visible.length < records.length;
  }

  private async collectRelationScopes(
    context: Context,
    collection: Collection,
    projection: Projection,
    prefix?: string,
    ancestorAbsent?: ConditionTree,
  ): Promise<RelationScope[]> {
    const { relations } = projection;

    // A foreign key holds the key of its related record, so it is read as that relation is.
    Object.entries(collection.schema.fields).forEach(([name, field]) => {
      if (
        field.type === 'ManyToOne' &&
        projection.columns.includes(field.foreignKey) &&
        !SchemaUtils.isPrimaryKey(collection.schema, field.foreignKey)
      ) {
        relations[name] ??= new Projection();
      }
    });

    const scopes = await Promise.all([
      ...Object.entries(relations).map(async ([name, subProjection]) => {
        const relation = SchemaUtils.getRelation(collection.schema, name, collection.name) as
          | ManyToOneSchema
          | OneToOneSchema;
        const related = AuthorizationService.describeRelation(
          collection,
          { ...relation, name },
          prefix,
          ancestorAbsent,
        );
        const [scope, nested] = await Promise.all([
          this.getScopeForRelatedRecords(related.collection, context),
          this.collectRelationScopes(
            context,
            related.collection,
            subProjection,
            related.path,
            related.absent,
          ),
        ]);

        return scope ? [{ ...related, scope }, ...nested] : nested;
      }),
      ...projection.columns.map(name =>
        this.collectImportScopes(
          context,
          collection,
          FieldPathUtils.getColumn(collection, name)?.importedFrom?.relations ?? [],
          prefix ? `${prefix}:${name}` : name,
          prefix,
          ancestorAbsent,
        ),
      ),
    ]);
    const byPath = new Map<string, RelationScope>();

    // Several fields may be read through one relation: its scope is looked up once.
    scopes.flat().forEach(scope => {
      const imported = [...(byPath.get(scope.path)?.imported ?? []), ...(scope.imported ?? [])];
      byPath.set(scope.path, { ...scope, ...(imported.length && { imported }) });
    });

    return [...byPath.values()];
  }

  /** The scopes on the records `field` is imported through, whether their relations are served. */
  private async collectImportScopes(
    context: Context,
    collection: Collection,
    relations: ColumnImport['relations'],
    field = '',
    prefix?: string,
    ancestorAbsent?: ConditionTree,
  ): Promise<RelationScope[]> {
    const crossed: Array<Omit<RelationScope, 'scope'>> = [];

    relations.forEach(relation => {
      const last = crossed[crossed.length - 1];
      crossed.push(
        AuthorizationService.describeRelation(
          last?.collection ?? collection,
          relation,
          last?.path ?? prefix,
          last?.absent ?? ancestorAbsent,
        ),
      );
    });

    const scopes = await Promise.all(
      crossed.map(related => this.getScopeForRelatedRecords(related.collection, context)),
    );

    return crossed
      .map((related, index) => ({ ...related, scope: scopes[index], imported: [field] }))
      .filter(({ scope }) => scope);
  }

  private static describeRelation(
    holder: Collection,
    relation: ColumnImport['relations'][number],
    prefix?: string,
    ancestorAbsent?: ConditionTree,
  ): Omit<RelationScope, 'scope'> {
    const collection = holder.dataSource.getCollection(relation.foreignCollection);
    const path = prefix ? `${prefix}:${relation.name}` : relation.name;
    const foreignKey =
      relation.type === 'ManyToOne'
        ? `${prefix ? `${prefix}:` : ''}${relation.foreignKey}`
        : undefined;
    const keyField =
      relation.type === 'ManyToOne' ? holder.schema.fields[relation.foreignKey] : undefined;
    const keyInId = keyField?.type === 'Column' && Boolean(keyField.isPrimaryKey);

    // A missing foreign key, rather than a missing related key, so a relation the customizer
    // emulates still matches rows with no related record. A record is also absent when a
    // relation on the way to it is, which an emulated relation would not read as missing.
    const absent = ConditionTreeFactory.union(
      ancestorAbsent,
      relation.type === 'ManyToOne'
        ? new ConditionTreeLeaf(foreignKey, 'Missing')
        : new ConditionTreeLeaf(
            `${path}:${SchemaUtils.getPrimaryKeys(collection.schema)[0]}`,
            'Missing',
          ),
    );

    return {
      path,
      foreignKey: keyInId ? undefined : foreignKey,
      heldKey: foreignKey,
      collection,
      absent,
    };
  }

  public invalidateScopeCache(renderingId: number | string) {
    this.forestAdminClient.markScopesAsUpdated(renderingId);
  }
}
