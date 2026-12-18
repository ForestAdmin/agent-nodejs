import type { AuditRecord, AuditStore } from '../../src/audit-trail/types';

import exposeStoredNames from '../../src/audit-trail/exposed-names';

const row = (overrides: Partial<AuditRecord>): AuditRecord => ({
  id: 1,
  timestamp: '2026-12-18T00:00:00.000Z',
  operation: 'update',
  collection: 'accounts',
  recordId: '1',
  userId: 7,
  userFirstName: null,
  userLastName: null,
  userEmail: null,
  actionName: null,
  correlationKey: 'r-1',
  previousValues: {},
  newValues: {},
  status: 'done',
  ...overrides,
});

function setup(rows: AuditRecord[]) {
  const store = {
    insertPending: jest.fn(),
    listByRecord: jest.fn().mockResolvedValue(rows),
    countByRecord: jest.fn().mockResolvedValue(rows.length),
    listDistinctUsers: jest.fn().mockResolvedValue([]),
    listByCorrelation: jest.fn().mockResolvedValue(rows),
    listByCorrelations: jest.fn().mockResolvedValue(rows),
    listTimeline: jest.fn().mockResolvedValue(rows),
  } as unknown as jest.Mocked<AuditStore>;
  const exposed = exposeStoredNames(store, collection =>
    collection === 'accounts' ? { id: 'id', name: 'holderName', status: 'status' } : undefined,
  );

  return { store, exposed };
}

describe('exposeStoredNames', () => {
  const query = { collection: 'accounts', recordId: '1' };

  it.each(['listByRecord', 'listByCorrelation', 'listByCorrelations', 'listTimeline'] as const)(
    'serves the fields under their exposed names from %s',
    async method => {
      const { exposed } = setup([
        row({ previousValues: { name: 'Acme', status: 'open' }, newValues: { name: 'Globex' } }),
      ]);

      const rows = await exposed[method]({ ...query, collections: ['accounts'] } as never);

      expect(rows).toEqual([
        expect.objectContaining({
          previousValues: { holderName: 'Acme', status: 'open' },
          newValues: { holderName: 'Globex' },
        }),
      ]);
    },
  );

  it('serves as stored the names of an entry written under the exposed ones', async () => {
    const { exposed } = setup([row({ newValues: { holderName: 'Globex', legacy: 1 } })]);

    expect(await exposed.listByRecord(query)).toEqual([
      expect.objectContaining({ newValues: { holderName: 'Globex', legacy: 1 } }),
    ]);
  });

  it('serves as stored the form values of an action', async () => {
    const { exposed } = setup([row({ operation: 'action', newValues: { name: 'reason' } })]);

    expect(await exposed.listByRecord(query)).toEqual([
      expect.objectContaining({ newValues: { name: 'reason' } }),
    ]);
  });

  it('serves as stored the entries of a collection it does not know', async () => {
    const { exposed } = setup([row({ collection: 'gone', newValues: { name: 'Acme' } })]);

    expect(await exposed.listTimeline({ collections: ['gone'], limit: 1 })).toEqual([
      expect.objectContaining({ newValues: { name: 'Acme' } }),
    ]);
  });

  it.each(['listByRecord', 'countByRecord', 'listDistinctUsers'] as const)(
    'filters %s on the original and the exposed name of a field',
    async method => {
      const { store, exposed } = setup([]);

      await exposed[method]({ ...query, fields: ['holderName', 'status'] });

      expect(store[method]).toHaveBeenCalledWith({
        ...query,
        fields: ['holderName', 'name', 'status'],
      });
    },
  );

  it('does not filter on a stored name which another field is now served under', async () => {
    const store = { listByRecord: jest.fn().mockResolvedValue([]) } as unknown as AuditStore;
    const exposed = exposeStoredNames(store, () => ({ name: 'holderName', holderName: 'alias' }));

    await exposed.listByRecord({ ...query, fields: ['holderName'] });

    expect(store.listByRecord).toHaveBeenCalledWith({ ...query, fields: ['name'] });
  });

  it.each([
    ['listByRecord', []],
    ['countByRecord', 0],
    ['listDistinctUsers', []],
  ] as const)(
    'finds nothing in %s for a field only stored under a name served as another',
    async (method, nothing) => {
      const { store, exposed } = setup([row({ newValues: { name: 'Acme' } })]);

      expect(await exposed[method]({ ...query, fields: ['name'] })).toEqual(nothing);
      expect(store[method]).not.toHaveBeenCalled();
    },
  );

  it('leaves the writes and the optional methods of the store as they are', () => {
    const { store } = setup([]);
    const withoutTimeline = { ...store, listTimeline: undefined };

    const exposed = exposeStoredNames(withoutTimeline, () => undefined);

    expect(exposed.insertPending).toBe(store.insertPending);
    expect(exposed.listTimeline).toBeUndefined();
  });
});
