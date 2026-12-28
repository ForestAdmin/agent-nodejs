import type { AuditRecord, AuditStore } from './types';

type ExposedNamesOf = (collection: string) => Map<string, string> | undefined;

/**
 * Fields are stored under their names before `renameField`, and served under the exposed ones, so a
 * rename covers the whole history. A name the collection doesn't know is served as stored: entries
 * written by older agents hold the exposed names.
 */
export default function exposeStoredNames(store: AuditStore, namesOf: ExposedNamesOf): AuditStore {
  const rename = (values: Record<string, unknown>, names: Map<string, string>) =>
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [names.get(name) ?? name, value]),
    );

  const exposeRows = async (rows: AuditRecord[] | Promise<AuditRecord[]>) =>
    (await rows).map(row => {
      const names = namesOf(row.collection);
      // The values of an action are those of its form, not of the collection.
      if (!names || row.operation === 'action' || row.operation === 'action_failed') return row;

      return {
        ...row,
        previousValues: rename(row.previousValues, names),
        newValues: rename(row.newValues, names),
      };
    });

  // Searched under both names: the original one, and the exposed one older entries hold, unless it is
  // the original name of another field.
  const withStoredFields = <Q extends { collection: string; fields?: string[] }>(query: Q): Q => {
    const names = namesOf(query.collection);
    if (!names || !query.fields) return query;

    const originals = (field: string) =>
      [...names].filter(([, exposed]) => exposed === field).map(([original]) => original);

    return {
      ...query,
      fields: [
        ...new Set(
          query.fields.flatMap(f => [
            ...(!names.has(f) || names.get(f) === f ? [f] : []),
            ...originals(f),
          ]),
        ),
      ],
    };
  };

  return Object.assign(Object.create(store) as AuditStore, {
    listByRecord: query => exposeRows(store.listByRecord(withStoredFields(query))),
    countByRecord: query => store.countByRecord(withStoredFields(query)),
    listDistinctUsers: query => store.listDistinctUsers(withStoredFields(query)),
    listByCorrelation: query => exposeRows(store.listByCorrelation(query)),
    listByCorrelations: query => exposeRows(store.listByCorrelations(query)),
    ...(store.listTimeline && { listTimeline: query => exposeRows(store.listTimeline(query)) }),
  } satisfies Partial<AuditStore>);
}
