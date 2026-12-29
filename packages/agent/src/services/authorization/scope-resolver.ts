import type { ReferenceScope, RelationScope } from '../../utils/relation-scopes';
import type {
  Collection,
  ColumnImport,
  ColumnReference,
  ConditionTree,
  ManyToOneSchema,
  OneToOneSchema,
} from '@forestadmin/datasource-toolkit';
import type { ForestAdminClient } from '@forestadmin/forestadmin-client';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Projection,
  SchemaUtils,
  UnprocessableError,
} from '@forestadmin/datasource-toolkit';

import ConditionTreeParser from '../../utils/condition-tree-parser';
import FieldPathUtils from '../../utils/field-path';
import RelationScopes from '../../utils/relation-scopes';

/** Works out what the caller's scopes hide of the records a collection refers to. */
export default class ScopeResolver {
  private readonly relatedScopes = new WeakMap<Context, Promise<boolean>>();

  constructor(private readonly forestAdminClient: ForestAdminClient) {}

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
      this.collectReferenceScopes(context, collection, projection, { withRelations: true }),
    ]);

    return new RelationScopes(scopes, undefined, referenceScopes);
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
  public async collectReferenceScopes(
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

    held.forEach(({ field, path, foreignCollection, foreignKeyTarget, isForeignKey }) => {
      const place = JSON.stringify([field, path, isForeignKey]);
      if (!places.has(place)) places.set(place, { field, path, isForeignKey, targets: [] });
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
  public async getCollectionsScopedForRelatedRecords(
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

  public async collectRelationScopes(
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
        const related = ScopeResolver.describeRelation(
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
  public async collectImportScopes(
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
        ScopeResolver.describeRelation(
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
}
