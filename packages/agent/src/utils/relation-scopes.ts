import type {
  Caller,
  Collection,
  ColumnReference,
  ConditionTree,
  FieldSchema,
  Operator,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Filter,
  Projection,
  RecordUtils,
  SchemaUtils,
} from '@forestadmin/datasource-toolkit';

import { asQueried, isPlainObject, keysAt, textOf, withoutKeys } from './held-keys';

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
 * record holding it: `heldKey` is that column in every case. `imported` are the fields whose value
 * comes from the record.
 */
export type RelationScope = {
  path: string;
  foreignKey?: string;
  heldKey?: string;
  collection: Collection;
  scope: ConditionTree;
  absent: ConditionTree;
  imported?: string[];
};

/**
 * The keys held at a path inside the column `field`. Several collections may be referred to there,
 * one by kind of embedded object: a key is served when any of them shows its record, a collection
 * with no scope showing all of its own. A foreign key serves all its relations at once: it is also
 * hidden when it leads to a record out of the scope of any of them, as on the record holding it.
 * `kindFields` are those of its `ColumnReference`.
 */
export type ReferenceScope = {
  field: string;
  path: string[];
  isForeignKey?: boolean;
  kindFields?: string[];
  targets: Array<{ collection: Collection; key: string; scope: ConditionTree | null }>;
};

/** Whether a field reads the related record at the scope's path: one of its own, or its key. */
export function readsThrough(
  { path, foreignKey, imported }: RelationScope,
  field: string,
): boolean {
  return field === foreignKey || field.startsWith(`${path}:`) || Boolean(imported?.includes(field));
}

const ANY_CASE_OR_ACCENT = new Intl.Collator('und', { sensitivity: 'base' });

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
    private readonly referenceScopes: ReferenceScope[] = [],
    private readonly knownFields?: string[],
  ) {}

  /**
   * Whether values captured under this name may hold anything. The column was removed or renamed
   * since, so nothing tells what it referred to. Set only where the caller has a related scope.
   */
  isUnknown(field: string): boolean {
    return Boolean(this.knownFields && !this.knownFields.includes(field));
  }

  get hidesCapturedValues(): boolean {
    return Boolean(this.knownFields || this.referenceScopes.length);
  }

  /** The columns that may hold keys their reader is not served. */
  get fieldsHoldingHiddenKeys(): string[] {
    return [...new Set(this.referenceScopes.map(({ field }) => field))];
  }

  /** Where this column holds keys their reader may not be served. */
  referencesOf(column: string): ColumnReference[] {
    return this.referenceScopes
      .filter(({ field }) => field === column)
      .map(({ path, targets: [{ collection, key }] }) => ({
        path,
        foreignCollection: collection.name,
        foreignKeyTarget: key,
      }));
  }

  /** The properties telling the kind of an object in this column, whose hidden key goes with it. */
  kindFieldsOf(column: string): string[] {
    return this.referenceScopes
      .filter(({ field }) => field === column)
      .flatMap(({ kindFields }) => kindFields ?? []);
  }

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
      ...this.scopes.map(({ imported, heldKey }) => (imported && heldKey ? [heldKey] : [])),
    );
  }

  async redact(
    records: RecordData[],
    projection: Projection,
    caller: Caller,
  ): Promise<RecordData[]> {
    if (!this.scopes.length && !this.referenceScopes.length) return records;

    const outOfScope = await Promise.all(
      this.scopes.map(scope => this.getOutOfScopeRecords(records, scope, caller)),
    );
    const reprojected = projection.apply(records);

    reprojected.forEach((record, index) => {
      this.scopes.forEach(({ path, foreignKey, imported }, scopeIndex) => {
        if (!outOfScope[scopeIndex].has(index)) return;

        RelationScopes.clear(record, path);
        // The key goes with its record, unless it is part of an id, which must stay whole.
        if (foreignKey) RelationScopes.clear(record, foreignKey);
        imported?.forEach(field => RelationScopes.clear(record, field));
      });
    });

    await this.redactHeldKeys(reprojected, caller);

    return reprojected;
  }

  /** Changes the records given. One query per collection referred to and per page. */
  async redactHeldKeys(records: RecordData[], caller: Caller): Promise<void> {
    // The values are changes captured by the audit trail.
    const isChange = Boolean(this.knownFields);
    const nameOf = ({ collection, key }: ReferenceScope['targets'][number]) =>
      JSON.stringify([collection.name, key]);
    const lookups = new Map<
      string,
      ReferenceScope['targets'][number] & {
        keys: Map<string, unknown>;
        shown: Set<string>;
        outOfScope: Set<string>;
      }
    >();
    const isShared = ({ isForeignKey, targets }: ReferenceScope) =>
      isForeignKey && targets.length > 1;
    const sharedNames = new Set(
      this.referenceScopes.filter(isShared).flatMap(({ targets }) => targets.map(nameOf)),
    );
    this.referenceScopes.forEach(({ field, path, targets }) => {
      const keys = records.flatMap(record =>
        keysAt(RecordUtils.getFieldValue(record, field), path, isChange),
      );

      targets.forEach(target => {
        const name = nameOf(target);

        if (!lookups.has(name)) {
          lookups.set(name, {
            ...target,
            keys: new Map(),
            shown: new Set(),
            outOfScope: new Set(),
          });
        }

        const lookup = lookups.get(name);
        keys.forEach(key => {
          // One the column cannot hold would fail the query for all the others: nothing tells then.
          const sought = RelationScopes.asSought(target, key);
          if (sought !== undefined) lookup.keys.set(RelationScopes.textAt(target, key), sought);
          else if (target.scope) lookup.outOfScope.add(RelationScopes.loosely(textOf(key)));
        });
      });
    });

    await Promise.all(
      [...lookups.values()].map(async lookup => {
        const { collection, key, scope, keys } = lookup;

        const find = async (sought: unknown[], within: ConditionTree | null) => {
          const isSought = new ConditionTreeLeaf(
            key,
            'In',
            RelationScopes.withNumbers(lookup, sought),
          );
          const conditionTree = ConditionTreeFactory.intersect(isSought, within);
          const found = sought.length
            ? await collection.list(caller, new Filter({ conditionTree }), new Projection(key))
            : [];

          return new Set(found.map(record => RelationScopes.textAt(lookup, record[key])));
        };

        lookup.shown = await find([...keys.values()], scope);

        if (scope && sharedNames.has(nameOf(lookup))) {
          const others = [...keys].filter(([text]) => !lookup.shown.has(text));
          const found = await find(
            others.map(([, other]) => other),
            null,
          );
          const asked = [...new Set(others.map(([text]) => RelationScopes.loosely(text)))];
          const matched = [...found].map(RelationScopes.loosely);
          const isMatched = (text: string) =>
            matched.some(one => RelationScopes.mayMatch(text, one));
          // One matching none of those asked for in a way known here may be any of them.
          const isKnown = matched.every(one =>
            asked.some(text => RelationScopes.mayMatch(text, one)),
          );
          const outOfScope = asked.filter(text => !isKnown || isMatched(text));
          if (matched.length) outOfScope.forEach(text => lookup.outOfScope.add(text));
        }
      }),
    );

    this.referenceScopes.forEach(reference => {
      const { field, path, targets } = reference;

      const isHidden = (key: unknown) => {
        const text = textOf(key);
        const found = targets.map(target => lookups.get(nameOf(target)));
        const others = found.filter(one => !one.shown.has(RelationScopes.textAt(one, key)));

        return (
          others.length === found.length ||
          (isShared(reference) &&
            others.some(({ outOfScope }) => outOfScope.has(RelationScopes.loosely(text))))
        );
      };

      // Imported from a record nothing identifies.
      const isAlwaysHidden = isChange && targets.every(({ key }) => !key);

      records.forEach(record =>
        RelationScopes.replace(record, field, value =>
          isAlwaysHidden ? null : withoutKeys(value, path, isHidden, isChange),
        ),
      );
    });
  }

  /** A key as it compares with those of the column. A database reads a UUID in either case. */
  private static textAt(
    { collection, key: name }: ReferenceScope['targets'][number],
    key: unknown,
  ): string {
    const field = collection.schema.fields[name];
    const text = textOf(key);

    return field?.type === 'Column' && field.columnType === 'Uuid' ? text.toLowerCase() : text;
  }

  /** Undefined when the column cannot hold the key, or the collection does not serve the column. */
  private static asSought(
    { collection, key: name }: ReferenceScope['targets'][number],
    key: unknown,
  ): unknown {
    const field = collection.schema.fields[name];
    // An object is no key, and a database may refuse the lookup of all the others with it.
    if (!field || isPlainObject(key)) return undefined;

    const type = field.type === 'Column' && field.columnType;

    if (type === 'Uuid') {
      // Whatever its version, which databases do not check.
      return /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(String(key)) ? key : undefined;
    }

    if (type === 'Number' && typeof key !== 'number') {
      // Left as it is served where any column holds it: in memory, a text matches no number.
      if (/^-?\d{1,9}$/.test(String(key))) return key;
      // An integer column refuses a text that is no integer it can hold, and never a number.
      if (String(Number(key)) === key && Number.isFinite(Number(key))) return Number(key);

      // One too long to be written as a number.
      return /^-?\d{1,19}$/.test(String(key)) ? key : undefined;
    }

    // Captured before the column became a text, which not every database compares with a number.
    if (type === 'String' && typeof key === 'number') return String(key);

    const queried = asQueried(key);
    if (Buffer.isBuffer(queried) || !RelationScopes.isDataUri(field)) return queried;

    // A foreign key is served in hexadecimal, whatever the column it leads to is served as.
    return /^([\da-f]{2})+$/i.test(String(key)) ? Buffer.from(String(key), 'hex') : undefined;
  }

  /** Set by the binary decorator: another validation may be a text's own. */
  private static isDataUri(field: FieldSchema): boolean {
    return (
      field.type === 'Column' &&
      (field.validation ?? []).some(
        ({ operator, value }) => operator === 'Match' && String(value) === '/^data:.*;base64,.*/',
      )
    );
  }

  /** A key held as a text may be a number where it leads, and not every database converts it. */
  private static withNumbers(
    { collection, key: name }: ReferenceScope['targets'][number],
    sought: unknown[],
  ): unknown[] {
    const field = collection.schema.fields[name];
    if (field?.type !== 'Column' || field.columnType !== 'Number') return sought;

    return sought.flatMap(key =>
      typeof key === 'string' && Number.isFinite(Number(key)) && String(Number(key)) === key
        ? [key, Number(key)]
        : [key],
    );
  }

  /** A database may match keys whatever their case, their accents or their decimals. */
  private static loosely(text: string): string {
    if (/^-?\d+$/.test(text)) return String(BigInt(text));

    const isNumber = text.trim() !== '' && Number.isFinite(Number(text));

    return isNumber
      ? String(Number(text))
      : text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trimEnd();
  }

  /**
   * Whether a database may match two texts made loose. A Latin letter outside of ASCII may be
   * written with others, as `ß` with `ss`: what else one has is then found in the other, in order.
   */
  private static mayMatch(text: string, other: string): boolean {
    const isPlain = (one: string) => /^[\x20-\x7e]*$/.test(one);
    if (text === other) return true;
    // Most keys, and a page may compare a million pairs of them.
    if (isPlain(text) && isPlain(other)) return false;
    // It also matches letters of one alphabet written in two ways, as in Japanese.
    if (ANY_CASE_OR_ACCENT.compare(text, other) === 0) return true;

    // MySQL may match any two letters that take two units, as rare Chinese ones do.
    const isFixed = (letter: string) =>
      letter.length === 1 && /[\x20-\x7e]|[^\P{L}\p{Script=Latin}]/u.test(letter);

    const mayBeWrittenAs = (one: string, another: string) => {
      const fixed = [...one].filter(isFixed);
      if (fixed.length === [...one].length || another.length > 3 * one.length) return false;

      let place = 0;

      return fixed.every(letter => {
        place = another.indexOf(letter, place) + 1;

        return place > 0;
      });
    };

    return mayBeWrittenAs(text, other) || mayBeWrittenAs(other, text);
  }

  /** Whether any of the records reads one its reader is not served. */
  async hideSome(records: RecordData[], caller: Caller): Promise<boolean> {
    const outOfScope = await Promise.all(
      this.scopes.map(scope => this.getOutOfScopeRecords(records, scope, caller)),
    );

    return outOfScope.some(({ size }) => size > 0);
  }

  /** Indexes of the records whose related record at `path` is outside `scope`. */
  private async getOutOfScopeRecords(
    records: RecordData[],
    { path, collection, scope, imported, heldKey }: RelationScope,
    caller: Caller,
  ): Promise<Set<number>> {
    const [id, ...otherIds] = SchemaUtils.getPrimaryKeys(collection.schema);
    const related = records.map(record => {
      const loaded = RecordUtils.getFieldValue(record, path) as RecordData;
      if (loaded !== undefined || !imported || !heldKey || otherIds.length) return loaded;

      // A relation read by its key alone is left undefined when that key is zero or empty text.
      const key = RecordUtils.getFieldValue(record, heldKey) ?? null;

      return key === null ? undefined : { [id]: key };
    });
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
    RelationScopes.replace(record, path, () => null);
  }

  private static replace(
    record: RecordData,
    path: string,
    replaceValue: (value: unknown) => unknown,
  ): void {
    const index = path.indexOf(':');

    if (index === -1) {
      // Only what the projection served: an unprojected field stays absent.
      if (path in record) record[path] = replaceValue(record[path]);

      return;
    }

    const related = record[path.substring(0, index)] as RecordData;
    if (related) RelationScopes.replace(related, path.substring(index + 1), replaceValue);
  }
}
