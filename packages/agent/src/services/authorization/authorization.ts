import type { RequestedProjection } from '../../utils/query-string';
import type { ReferenceScope, RelationScope } from '../../utils/relation-scopes';
import type {
  Collection,
  CollectionDecorator,
  ConditionTree,
  ManyToOneSchema,
  OneToOneSchema,
  Operator,
} from '@forestadmin/datasource-toolkit';
import type { ForestAdminClient } from '@forestadmin/forestadmin-client';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  ForbiddenError,
  Projection,
  SchemaUtils,
  UnprocessableError,
} from '@forestadmin/datasource-toolkit';
import {
  ChainedSQLQueryError,
  CollectionActionEvent,
  EmptySQLQueryError,
  NonSelectSQLQueryError,
} from '@forestadmin/forestadmin-client';

import { HttpCode } from '../../types';
import ConditionTreeParser from '../../utils/condition-tree-parser';
import FieldPathUtils from '../../utils/field-path';
import QueryStringParser from '../../utils/query-string';
import RelationScopes, { readsThrough } from '../../utils/relation-scopes';

type FieldUsage = { action: string; path: string; collectionName: string };

export type QueryComponent = 'filter' | 'sort' | 'search';

/** What they answer is the same whichever keys a column holds. */
const PRESENCE_OPERATORS: Operator[] = ['Present', 'Blank', 'Missing'];

const ALL_QUERY_COMPONENTS: QueryComponent[] = ['filter', 'sort', 'search'];

export default class AuthorizationService {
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
      this.collectReferenceScopes(context, collection, projection),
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

  /** The keys held inside the projected columns, where the caller has a scope on their records. */
  private async collectReferenceScopes(
    context: Context,
    collection: Collection,
    projection: Projection,
  ): Promise<ReferenceScope[]> {
    const held = projection.flatMap(field => {
      const column = FieldPathUtils.getColumn(collection, field);

      // A key that is part of an id is served as stored: the id must stay whole.
      return column?.isPrimaryKey
        ? []
        : (column?.references ?? []).map(reference => ({ field, ...reference }));
    });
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

    held.forEach(({ field, path, foreignCollection, foreignKeyTarget }) => {
      const place = JSON.stringify([field, path]);
      if (!places.has(place)) places.set(place, { field, path, targets: [] });
      places.get(place).targets.push({
        collection: collection.dataSource.getCollection(foreignCollection),
        key: foreignKeyTarget,
        scope: scopes.get(foreignCollection) ?? null,
      });
    });

    return [...places.values()].filter(({ targets }) => targets.some(({ scope }) => scope));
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

    const scopes = await Promise.all(
      Object.entries(relations).map(async ([name, subProjection]) => {
        const relation = SchemaUtils.getRelation(collection.schema, name, collection.name);
        const foreignCollection = collection.dataSource.getCollection(
          (relation as ManyToOneSchema | OneToOneSchema).foreignCollection,
        );
        const path = prefix ? `${prefix}:${name}` : name;
        const foreignKey =
          relation.type === 'ManyToOne'
            ? `${prefix ? `${prefix}:` : ''}${relation.foreignKey}`
            : undefined;
        const keyField =
          relation.type === 'ManyToOne' ? collection.schema.fields[relation.foreignKey] : undefined;
        const keyInId = keyField?.type === 'Column' && Boolean(keyField.isPrimaryKey);

        // A missing foreign key, rather than a missing related key, so a relation the customizer
        // emulates still matches rows with no related record. A record is also absent when a
        // relation on the way to it is, which an emulated relation would not read as missing.
        const absent = ConditionTreeFactory.union(
          ancestorAbsent,
          relation.type === 'ManyToOne'
            ? new ConditionTreeLeaf(foreignKey, 'Missing')
            : new ConditionTreeLeaf(
                `${path}:${SchemaUtils.getPrimaryKeys(foreignCollection.schema)[0]}`,
                'Missing',
              ),
        );
        const [scope, nested] = await Promise.all([
          this.getScopeForRelatedRecords(foreignCollection, context),
          this.collectRelationScopes(context, foreignCollection, subProjection, path, absent),
        ]);

        return scope
          ? [
              {
                path,
                foreignKey: keyInId ? undefined : foreignKey,
                collection: foreignCollection,
                scope,
                absent,
              },
              ...nested,
            ]
          : nested;
      }),
    );

    return scopes.flat();
  }

  public invalidateScopeCache(renderingId: number | string) {
    this.forestAdminClient.markScopesAsUpdated(renderingId);
  }
}
