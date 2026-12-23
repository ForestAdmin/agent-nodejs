import type { EndUserRead } from '../src/index';

import { ForestHttpApi } from '@forestadmin/forestadmin-client';

import { EndUserScopeWarner } from '../src/index';

const RENDERING_ID = 1;
const RELATED_SCOPE = {
  scope: { field: 'id', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
};
const COLLECTIONS = [
  {
    name: 'orders',
    fields: [
      { field: 'id', type: 'Number' },
      { field: 'customer', type: 'Number', reference: 'customers.id', relationship: 'BelongsTo' },
      { field: 'lines', type: ['Number'], reference: 'lines.id', relationship: 'HasMany' },
    ],
  },
  { name: 'customers', fields: [{ field: 'id', type: 'Number' }] },
  { name: 'lines', fields: [{ field: 'id', type: 'Number' }] },
];

describe('EndUserScopeWarner', () => {
  let logger: jest.Mock;
  let getRenderingPermissions: jest.SpyInstance;

  const warnerWith = (
    overrides: Partial<ConstructorParameters<typeof EndUserScopeWarner>[0]> = {},
  ) =>
    new EndUserScopeWarner({
      envSecret: 'env-secret',
      forestServerUrl: 'https://api.test',
      fetchCollections: async () => COLLECTIONS as never,
      logger,
      ...overrides,
    });
  const warnedCollections = () =>
    logger.mock.calls
      .map(([, message]) => /^Collection "([^"]+)" is read (through a relation )?/.exec(message))
      .filter(Boolean)
      .map(([, name, related]) => (related ? `${name} (related)` : name));

  beforeEach(() => {
    logger = jest.fn();
    getRenderingPermissions = jest
      .spyOn(ForestHttpApi.prototype, 'getRenderingPermissions')
      .mockResolvedValue({ collections: {} } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each<[string, Partial<EndUserRead>, string[]]>([
    ['no field at all', { projection: 'none' }, ['orders']],
    ['every to-one relation', { projection: 'to-one' }, ['orders', 'customers (related)']],
    ['named fields', { projection: ['id'] }, ['orders']],
    [
      'no field, with an extended search',
      { projection: 'none', search: 'ada', shouldSearchInRelation: true },
      ['orders', 'customers (related)'],
    ],
    ['the records of a relation', { projection: 'none', relation: 'lines' }, ['orders', 'lines']],
  ])('warns about what a read of %s reaches', async (_, read, expected) => {
    await warnerWith().warnForRead(RENDERING_ID, {
      operation: 'list',
      collection: 'orders',
      projection: 'none',
      ...read,
    });

    expect(warnedCollections()).toEqual(expected);
  });

  it('warns about a relation whose scope does not apply to related records', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: { orders: RELATED_SCOPE, customers: RELATED_SCOPE },
    });

    await warnerWith().warnForRead(RENDERING_ID, {
      operation: 'list',
      collection: 'orders',
      projection: 'to-one',
    });

    expect(warnedCollections()).toEqual(['customers (related)']);
  });

  it('resolves when the schema cannot be read and the logger throws', async () => {
    const warner = warnerWith({
      fetchCollections: () => Promise.reject(new Error('schema down')),
      logger: () => {
        throw new Error('logger down');
      },
    });

    await expect(
      warner.warnForRead(RENDERING_ID, {
        operation: 'list',
        collection: 'orders',
        projection: 'none',
      }),
    ).resolves.toBeUndefined();
  });
});
