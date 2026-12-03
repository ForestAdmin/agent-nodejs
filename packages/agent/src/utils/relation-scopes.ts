import type {
  Caller,
  Collection,
  ConditionTree,
  ConditionTreeLeaf,
  Operator,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeFactory,
  Filter,
  Projection,
  RecordUtils,
} from '@forestadmin/datasource-toolkit';

/**
 * The operators no missing value meets, in a database or in memory, so a condition using one never
 * matches an absent record. Comparisons are not among them: in memory, a missing value compares
 * as zero.
 */
const OPERATORS_NEVER_MATCHING_EMPTY: Operator[] = [
  'Present',
  'Match',
  'StartsWith',
  'EndsWith',
  'Contains',
  'IStartsWith',
  'IEndsWith',
  'IContains',
  'Like',
  'ILike',
  'LongerThan',
  'ShorterThan',
];

/**
 * `absent` matches the rows that have no related record at `path`. `foreignKey` is the column
 * holding that record's key, on a many-to-one only, unless it is part of the primary key of the
 * record holding it.
 */
export type RelationScope = {
  path: string;
  foreignKey?: string;
  collection: Collection;
  scope: ConditionTree;
  absent: ConditionTree;
};

/** Whether a field reads the related record at the scope's path: a field of it, or its key. */
export function readsThrough({ path, foreignKey }: RelationScope, field: string): boolean {
  return field === foreignKey || field.startsWith(`${path}:`);
}

/**
 * The scope of a collection reached through a to-one relation empties the related record rather
 * than filtering the root rows: a scope on `accounts` restricts which accounts are seen, never
 * which `cards` exist.
 *
 * Which related records are in scope is asked of the datasource, one query per scoped relation
 * and per page, so the scope is evaluated with the same semantics as everywhere else (dates,
 * nulls, timezones) rather than re-implemented in memory.
 */
export default class RelationScopes {
  /** `searchExcludedCollections` is set only when the query carries a search. */
  constructor(
    private readonly scopes: RelationScope[] = [],
    readonly searchExcludedCollections?: string[],
  ) {}

  /**
   * A condition on a field of a related record holds only where that record is in scope or
   * absent, so a query reads related records the way they are served. A condition no empty value
   * can meet already leaves out absent records, so it only needs the scope.
   */
  restrict(tree: ConditionTree): ConditionTree {
    if (!tree || !this.scopes.length) return tree;

    return tree.replaceLeafs(leaf => {
      const crossed = this.scopes.filter(scope => readsThrough(scope, leaf.field));
      const restriction = RelationScopes.matchesEmpty(leaf)
        ? RelationScopes.inScopeOrAbsent
        : ({ path, scope }: RelationScope) => scope.nest(path);

      return crossed.length
        ? ConditionTreeFactory.intersect(leaf, ...crossed.map(restriction))
        : leaf;
    });
  }

  private static matchesEmpty({ operator, value }: ConditionTreeLeaf): boolean {
    if (operator === 'Equal') return value === null || value === undefined;
    if (operator === 'In') return (value as unknown[])?.some(v => v === null || v === undefined);

    return !OPERATORS_NEVER_MATCHING_EMPTY.includes(operator);
  }

  /** The rows whose every scoped related record is in scope or absent. */
  get rowRestriction(): ConditionTree {
    return ConditionTreeFactory.intersect(...this.scopes.map(RelationScopes.inScopeOrAbsent));
  }

  private static inScopeOrAbsent({ path, scope, absent }: RelationScope): ConditionTree {
    return ConditionTreeFactory.union(scope.nest(path), absent);
  }

  withRelatedKeys(projection: Projection): Projection {
    return projection.union(
      ...this.scopes.map(({ path, collection }) => new Projection().withPks(collection).nest(path)),
    );
  }

  async redact(
    records: RecordData[],
    projection: Projection,
    caller: Caller,
  ): Promise<RecordData[]> {
    if (!this.scopes.length) return records;

    const outOfScope = await Promise.all(
      this.scopes.map(scope => this.getOutOfScopeRecords(records, scope, caller)),
    );
    const reprojected = projection.apply(records);

    reprojected.forEach((record, index) => {
      this.scopes.forEach(({ path, foreignKey }, scopeIndex) => {
        if (!outOfScope[scopeIndex].has(index)) return;

        RelationScopes.clear(record, path);
        // The key goes with its record, unless it is part of an id, which must stay whole.
        if (foreignKey) RelationScopes.clear(record, foreignKey);
      });
    });

    return reprojected;
  }

  /** Indexes of the records whose related record at `path` is outside `scope`. */
  private async getOutOfScopeRecords(
    records: RecordData[],
    { path, collection, scope }: RelationScope,
    caller: Caller,
  ): Promise<Set<number>> {
    const related = records.map(record => RecordUtils.getFieldValue(record, path) as RecordData);
    const loaded = related.filter(Boolean);
    if (!loaded.length) return new Set();

    const inScope = await collection.list(
      caller,
      new Filter({
        conditionTree: ConditionTreeFactory.intersect(
          ConditionTreeFactory.matchRecords(collection.schema, loaded),
          scope,
        ),
      }),
      new Projection().withPks(collection),
    );
    // Each key value is encoded on its own: joined with '|', ['a|b', 'c'] would equal ['a', 'b|c'].
    const keyOf = (record: RecordData) =>
      JSON.stringify(RecordUtils.getPrimaryKey(collection.schema, record).map(String));
    const inScopeIds = new Set(inScope.map(keyOf));

    return new Set(
      related
        .map((record, index) => (record && !inScopeIds.has(keyOf(record)) ? index : -1))
        .filter(index => index !== -1),
    );
  }

  private static clear(record: RecordData, path: string): void {
    const index = path.indexOf(':');

    if (index === -1) {
      // Only what the projection served: an unprojected field stays absent.
      if (path in record) record[path] = null;

      return;
    }

    const related = record[path.substring(0, index)] as RecordData;
    if (related) RelationScopes.clear(related, path.substring(index + 1));
  }
}
