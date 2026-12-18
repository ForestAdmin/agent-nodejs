import type { AuditHistoryQuery, AuditRecord, AuditStore } from './types';

type ExposedNamesOf = (collection: string) => Record<string, string> | undefined;

const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

const renameKeys = (values: Record<string, unknown>, names: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(values).map(([name, value]) => [has(names, name) ? names[name] : name, value]),
  );

/**
 * Serves the routes the entries under the field names the agent exposes, while the store keeps the
 * names the hooks read: a rename then covers the whole history. A name the collection doesn't know
 * is kept as stored: entries written before the names were kept hold the exposed ones.
 */
export default function exposeStoredNames(
  store: AuditStore,
  exposedNamesOf: ExposedNamesOf,
): AuditStore {
  const exposeRow = (row: AuditRecord, names: Record<string, string> | undefined): AuditRecord => {
    // The values of an action are those of its form, whose fields are not the collection's.
    if (!names || row.operation === 'action' || row.operation === 'action_failed') return row;

    return {
      ...row,
      previousValues: renameKeys(row.previousValues, names),
      newValues: renameKeys(row.newValues, names),
    };
  };

  const exposeRows = async (rows: AuditRecord[] | Promise<AuditRecord[]>) => {
    const namesByCollection = new Map<string, Record<string, string> | undefined>();

    const namesOf = (collection: string) => {
      if (!namesByCollection.has(collection)) {
        namesByCollection.set(collection, exposedNamesOf(collection));
      }

      return namesByCollection.get(collection);
    };

    return (await rows).map(row => exposeRow(row, namesOf(row.collection)));
  };

  // An entry holds the name stored when it was written: the original one, or the exposed one before.
  const withStoredFields = <Q extends Pick<AuditHistoryQuery, 'collection' | 'fields'>>(
    query: Q,
  ): Q => {
    const names = exposedNamesOf(query.collection);
    if (!names || !query.fields?.length) return query;

    // A stored name which is the original name of another field is served under that one.
    const stored = query.fields.flatMap(field => [
      ...(!has(names, field) || names[field] === field ? [field] : []),
      ...Object.keys(names).filter(name => names[name] === field),
    ]);

    return { ...query, fields: [...new Set(stored)] };
  };

  // The store reads an empty list as no filter: a filter on names stored under none matches nothing.
  const matchesNothing = (query: Pick<AuditHistoryQuery, 'fields'>) => query.fields?.length === 0;

  return Object.assign(Object.create(store) as AuditStore, {
    listByRecord: async query => {
      const stored = withStoredFields(query);

      return matchesNothing(stored) ? [] : exposeRows(store.listByRecord(stored));
    },
    countByRecord: async query => {
      const stored = withStoredFields(query);

      return matchesNothing(stored) ? 0 : store.countByRecord(stored);
    },
    listDistinctUsers: async query => {
      const stored = withStoredFields(query);

      return matchesNothing(stored) ? [] : store.listDistinctUsers(stored);
    },
    listByCorrelation: query => exposeRows(store.listByCorrelation(query)),
    listByCorrelations: query => exposeRows(store.listByCorrelations(query)),
    ...(store.listTimeline && {
      listTimeline: query => exposeRows(store.listTimeline(query)),
    }),
  } satisfies Partial<AuditStore>);
}
