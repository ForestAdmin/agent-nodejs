import type ScopeResolver from './scope-resolver';
import type { RelationScope } from '../../utils/relation-scopes';
import type {
  Caller,
  Collection,
  ColumnImport,
  ConditionTree,
  RecordData,
} from '@forestadmin/datasource-toolkit';
import type { Context } from 'koa';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Filter,
  ForbiddenError,
  Projection,
  RecordUtils,
  SchemaUtils,
  ValidationError,
} from '@forestadmin/datasource-toolkit';

import FieldPathUtils from '../../utils/field-path';
import RelationScopes from '../../utils/relation-scopes';

/** Keeps a user from saving fields imported from the records their scopes hide. */
export default class ImportedFieldsGuard {
  constructor(private readonly scopes: ScopeResolver) {}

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
    const sent = ImportedFieldsGuard.listSentColumns(collection, patch);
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
      sent.map(async ({ path, relations }) => {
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
        ]);
        if (isHidden.some(Boolean)) hidden.add(path);
      }),
    );

    const isEmpty = (value: unknown) =>
      value === null || value === undefined || (Array.isArray(value) && !value.length);
    const refused = sent.find(({ path, value }) => hidden.has(path) && !isEmpty(value));

    if (refused) {
      throw new ForbiddenError(
        `You cannot edit '${refused.name}': your scope hides the record it belongs to.`,
      );
    }

    if (filter) {
      const kept = sent.filter(({ path }) => !hidden.has(path));
      await this.assertRestorable(context, collection, kept, caller, filter);
    }

    return ImportedFieldsGuard.withoutPaths(patch, [...hidden]);
  }

  /**
   * The keys left out of a column are put back from the record it was served from. That is not the
   * one it is saved on when the request links another, and a related record held in the patch was
   * not served with it.
   */
  private async assertRestorable(
    context: Context,
    collection: Collection,
    sent: Array<ColumnImport & { path: string; value: unknown }>,
    caller: Caller,
    filter: Filter,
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
        .map(async ({ path, relations }) => {
          const { columnType } = FieldPathUtils.getColumn(collection, path);
          if (typeof columnType === 'string' && columnType !== 'Json') return;

          const scopes = await this.scopes.collectReferenceScopes(
            context,
            collection,
            new Projection(path),
          );
          if (!scopes.length) return;

          const links = relations.flatMap((relation, index) => {
            const key =
              relation.type === 'OneToOne' ? relation.originKeyTarget : relation.foreignKey;
            const at = [...relations.slice(0, index).map(({ name }) => name), key].join(':');

            return written.has(at) ? [at] : [];
          });

          if (
            path.includes(':') ||
            (await this.changesOneOf(links, collection, written, caller, filter))
          ) {
            throw new ValidationError(
              `Your changes were not saved, because "${path}" belongs to a related record and may ` +
                'hold data you cannot see. Save the other changes first, then change it on the ' +
                'related record itself.',
            );
          }
        }),
    );
  }

  private async changesOneOf(
    paths: string[],
    collection: Collection,
    written: Map<string, unknown>,
    caller: Caller,
    filter: Filter,
  ): Promise<boolean> {
    if (!paths.length) return false;
    // A relation the project removed cannot be read through.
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

        const kept = ImportedFieldsGuard.withoutPaths(value as RecordData, inside);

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
        return ImportedFieldsGuard.listSentColumns(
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
    const references = await this.scopes.collectReferenceScopes(
      context,
      collection,
      new Projection(path),
    );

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
    // It is saved on the record the same request links, if any, rather than on the stored one.
    const keys = relations.map((relation, index) => {
      const isLinkedByOrigin = relation.type === 'OneToOne';
      // The one record of a one-to-one relation is created with the one that holds it.
      if (isLinkedByOrigin && !index && !filter) return undefined;

      const key = isLinkedByOrigin ? relation.originKeyTarget : relation.foreignKey;

      return written.get([...relations.slice(0, index).map(one => one.name), key].join(':'));
    });
    const linked = keys.reduce<number>(
      (last, key, index) => (key === undefined ? last : index),
      -1,
    );

    if (linked === -1) {
      if (!filter) return false;

      const stored = await this.scopes.collectImportScopes(context, collection, relations);

      return this.readsHidden(collection, stored, filter.conditionTree, caller);
    }

    if (keys[linked] === null) return false;

    const relation = relations[linked];
    const target = collection.dataSource.getCollection(relation.foreignCollection);
    const [ownScope, scopes] = await Promise.all([
      this.scopes.getScopeForRelatedRecords(target, context),
      this.scopes.collectImportScopes(context, target, relations.slice(linked + 1)),
    ]);
    const isLinked = new ConditionTreeLeaf(
      relation.type === 'OneToOne' ? relation.originKey : relation.foreignKeyTarget,
      'Equal',
      keys[linked],
    );

    return (
      (await this.readsHidden(target, scopes, isLinked, caller)) ||
      (ownScope && this.isOutOfScope(target, isLinked, ownScope, caller))
    );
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
}
