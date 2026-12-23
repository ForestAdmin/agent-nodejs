import { ForestHttpApi } from '@forestadmin/forestadmin-client';

import createMockForestServerClient from './helpers/forest-server-client';
import EndUserScopeWarner from '../src/end-user-scope-warner';
import { clearSchemaCache } from '../src/utils/schema-fetcher';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  ForestHttpApi: jest.fn(),
}));

const END_USER_SCOPE = {
  aggregator: 'and',
  conditions: [
    { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
  ],
};

const SCHEMA = [
  {
    name: 'orders',
    fields: [
      { field: 'id', type: 'Number', isPrimaryKey: true },
      { field: 'country', type: 'Number', reference: 'countries.id', relationship: 'BelongsTo' },
      { field: 'customer', type: 'Number', reference: 'customers.id', relationship: 'BelongsTo' },
    ],
  },
  {
    name: 'countries',
    fields: [
      { field: 'id', type: 'Number', isPrimaryKey: true },
      { field: 'capital', type: 'Number', reference: 'cities.id', relationship: 'BelongsTo' },
    ],
  },
  { name: 'cities', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
  { name: 'customers', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
];

describe('EndUserScopeWarner', () => {
  let getRenderingPermissions: jest.Mock;
  let logger: jest.Mock;
  let forestServerClient: ReturnType<typeof createMockForestServerClient>;
  let warner: EndUserScopeWarner;
  let clock: number;

  const warnings = () =>
    logger.mock.calls.filter(([level]) => level === 'Warn').map(([, message]) => message);
  const unscopedWarnings = () =>
    warnings().filter(message => String(message).includes('without a scope'));

  beforeEach(() => {
    clearSchemaCache();
    clock = 0;
    getRenderingPermissions = jest.fn().mockResolvedValue({
      collections: {
        orders: { scope: END_USER_SCOPE },
        countries: { scope: null },
        cities: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
        customers: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
      },
    });
    (ForestHttpApi as jest.Mock).mockImplementation(() => ({ getRenderingPermissions }));
    logger = jest.fn();
    forestServerClient = createMockForestServerClient({
      fetchSchema: jest.fn().mockResolvedValue(SCHEMA),
    });
    warner = new EndUserScopeWarner({
      envSecret: 'env-secret',
      forestServerUrl: 'https://api.test',
      forestServerClient,
      logger,
      now: () => clock,
    });
  });

  it('warns once per rendering about an unscoped collection, and again for another rendering', async () => {
    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } });
    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } });
    await warner.warnForToolCall(2, { name: 'list', arguments: { collectionName: 'countries' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read for an end user'),
      expect.stringContaining('Collection "countries" is read for an end user'),
    ]);
  });

  it('ignores a collection name the schema does not know, without remembering or logging it', async () => {
    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'unknown\nforged line' },
    });

    expect(warnings()).toEqual([]);
    expect(getRenderingPermissions).not.toHaveBeenCalled();
  });

  it.each([['listRelated'], ['associate'], ['dissociate']])(
    'warns about the unscoped target of %s',
    async name => {
      await warner.warnForToolCall(1, {
        name,
        arguments: { collectionName: 'orders', relationName: 'country' },
      });

      expect(unscopedWarnings()).toEqual([expect.stringContaining('Collection "countries"')]);
    },
  );

  it('warns about the unscoped collection of a relation a list projects', async () => {
    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: ['id', 'country@@@name'] },
    });

    expect(unscopedWarnings()).toEqual([expect.stringContaining('Collection "countries"')]);
  });

  it('reads the projections of listRelated on the relation target, not on the parent', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: { orders: { scope: END_USER_SCOPE }, countries: { scope: null } },
    });

    await warner.warnForToolCall(1, {
      name: 'listRelated',
      arguments: { collectionName: 'orders', relationName: 'country', fields: ['capital@@@name'] },
    });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read for an end user'),
      expect.stringContaining('Collection "cities" is read through a relation'),
    ]);
  });

  it('warns about a related read whose end-user scope does not apply to related records', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: { orders: { scope: END_USER_SCOPE }, customers: { scope: END_USER_SCOPE } },
    });

    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: ['customer@@@name'] },
    });
    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'customers' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining(
        'Collection "customers" is read through a relation for an end user without a scope on ' +
          '$currentUser.tags.endUser.id that applies to related records',
      ),
    ]);
  });

  it('does not warn about a related read whose end-user scope applies to related records', async () => {
    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: ['customer@@@name'] },
    });

    expect(unscopedWarnings()).toEqual([]);
  });

  it('treats the target of a relation tool as a direct read, since its scope applies in full', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: { orders: { scope: END_USER_SCOPE }, customers: { scope: END_USER_SCOPE } },
    });

    await warner.warnForToolCall(1, {
      name: 'listRelated',
      arguments: { collectionName: 'orders', relationName: 'customer', fields: ['id'] },
    });

    expect(unscopedWarnings()).toEqual([]);
  });

  it('warns about the to-one relations the agent projects when a list asks for no fields', async () => {
    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'orders' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read through a relation'),
    ]);
  });

  it('walks a nested projection to every collection along its path', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: {
        orders: { scope: END_USER_SCOPE },
        countries: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
        cities: { scope: null },
      },
    });

    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: ['country@@@capital:name'] },
    });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "cities" is read through a relation'),
    ]);
  });

  it('warns about a collection scoped on another tag than the end user', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: {
        countries: {
          scope: {
            aggregator: 'and',
            conditions: [{ field: 'team', operator: 'equal', value: '{{currentUser.tags.team}}' }],
          },
        },
        cities: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
      },
    });

    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read for an end user'),
    ]);
  });

  it.each([
    ['another endUser tag', '{{currentUser.tags.endUser.email}}'],
    ['a tag that only starts like the end-user id', '{{currentUser.tags.endUser.identifier}}'],
  ])('warns about a collection scoped on %s', async (_, value) => {
    getRenderingPermissions.mockResolvedValue({
      collections: {
        countries: {
          scope: { aggregator: 'and', conditions: [{ field: 'owner', operator: 'equal', value }] },
        },
        cities: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
      },
    });

    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read for an end user'),
    ]);
  });

  it('does not warn about a scope naming the end-user id with spaces inside its braces', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: {
        countries: {
          scope: {
            aggregator: 'and',
            conditions: [
              { field: 'owner', operator: 'equal', value: '{{ currentUser.tags.endUser.id }}' },
            ],
          },
        },
        cities: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
      },
    });

    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } });

    expect(unscopedWarnings()).toEqual([]);
  });

  it.each([['country@@@'], ['@@@name'], ['@@@']])(
    'reads the default to-one relations when the only field %s is one the serializer skips',
    async malformed => {
      await warner.warnForToolCall(1, {
        name: 'list',
        arguments: { collectionName: 'orders', fields: [malformed] },
      });

      expect(unscopedWarnings()).toEqual([
        expect.stringContaining('Collection "countries" is read through a relation'),
      ]);
    },
  );

  it('walks each field a projected entry names between commas', async () => {
    getRenderingPermissions.mockResolvedValue({
      collections: {
        orders: { scope: END_USER_SCOPE },
        countries: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
        cities: { scope: null },
      },
    });

    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: ['country@@@name,capital:name'] },
    });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "cities" is read through a relation'),
    ]);
  });

  it.each([
    ['BelongsTo', 1],
    ['HasOne', 1],
    ['HasMany', 0],
    ['BelongsToMany', 0],
  ])(
    'reads the target of a %s relation %s time when no field is asked',
    async (relationship, n) => {
      (forestServerClient.fetchSchema as jest.Mock).mockResolvedValue([
        {
          name: 'orders',
          fields: [
            { field: 'id', type: 'Number', isPrimaryKey: true },
            { field: 'country', type: 'Number', reference: 'countries.id', relationship },
          ],
        },
        { name: 'countries', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
      ]);

      await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'orders' } });

      expect(unscopedWarnings()).toHaveLength(n);
    },
  );

  it('reads a projected relation name with the spaces around it trimmed', async () => {
    await warner.warnForToolCall(1, {
      name: 'list',
      arguments: { collectionName: 'orders', fields: [' country @@@name'] },
    });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "countries" is read through a relation'),
    ]);
  });

  describe('the collections a filter, a sort or a search reaches', () => {
    const throughRelation = (collection: string) =>
      expect.stringContaining(`Collection "${collection}" is read through a relation`);
    const listOrders = (args: Record<string, unknown>) =>
      warner.warnForToolCall(1, {
        name: 'list',
        arguments: { collectionName: 'orders', fields: ['id'], ...args },
      });

    it('warns about the collection a filter reaches through a relation', async () => {
      await listOrders({ filters: { field: 'country:name', operator: 'Equal', value: 'x' } });

      expect(unscopedWarnings()).toEqual([throughRelation('countries')]);
    });

    it('warns about a relation filtered in a nested and/or tree', async () => {
      await listOrders({
        filters: {
          aggregator: 'And',
          conditions: [
            { field: 'id', operator: 'Equal', value: 1 },
            {
              aggregator: 'Or',
              conditions: [{ field: 'country:name', operator: 'Equal', value: 'x' }],
            },
          ],
        },
      });

      expect(unscopedWarnings()).toEqual([throughRelation('countries')]);
    });

    it('reads a filter sent as a JSON string', async () => {
      await listOrders({
        filters: JSON.stringify({ field: 'country:name', operator: 'Equal', value: 'x' }),
      });

      expect(unscopedWarnings()).toEqual([throughRelation('countries')]);
    });

    it('walks a two-level filter path to every collection along it', async () => {
      getRenderingPermissions.mockResolvedValue({
        collections: {
          orders: { scope: END_USER_SCOPE },
          countries: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
          cities: { scope: null },
        },
      });

      await listOrders({ filters: { field: 'country:capital:name', operator: 'Present' } });

      expect(unscopedWarnings()).toEqual([throughRelation('cities')]);
    });

    it('warns about the collection a sort reaches through a relation', async () => {
      await listOrders({ sort: { field: 'country:name', ascending: true } });

      expect(unscopedWarnings()).toEqual([throughRelation('countries')]);
    });

    it('reads the filter and the sort of listRelated on the relation target', async () => {
      getRenderingPermissions.mockResolvedValue({
        collections: {
          orders: { scope: END_USER_SCOPE },
          countries: { scope: END_USER_SCOPE },
          cities: { scope: null },
        },
      });

      await warner.warnForToolCall(1, {
        name: 'listRelated',
        arguments: {
          collectionName: 'orders',
          relationName: 'country',
          parentRecordId: '1',
          fields: ['id'],
          filters: { field: 'capital:name', operator: 'Equal', value: 'x' },
          sort: { field: 'capital:name' },
        },
      });

      expect(unscopedWarnings()).toEqual([throughRelation('cities')]);
    });

    it.each([
      ['an unparsable JSON string', { filters: '{"field": "country:' }],
      ['a leaf whose field is not a string', { filters: { field: 42, operator: 'Equal' } }],
      ['conditions that are not a list', { filters: { aggregator: 'And', conditions: 'x' } }],
      ['a sort that is not an object', { sort: 'country:name' }],
      ['a path naming an unknown relation', { filters: { field: 'nope:name' } }],
      ['a path through a field that is no relation', { filters: { field: 'id:name' } }],
    ])('adds nothing, and logs nothing, for %s', async (_, args) => {
      await expect(listOrders(args)).resolves.toBeUndefined();

      expect(warnings()).toEqual([]);
    });

    it('does not warn about a relation whose scope names the end user for related records', async () => {
      await listOrders({
        filters: { field: 'customer:name', operator: 'Equal', value: 'x' },
        sort: { field: 'customer:name' },
      });

      expect(unscopedWarnings()).toEqual([]);
    });

    it('warns about the to-one relations an extended search reaches', async () => {
      await listOrders({ search: 'x', shouldSearchInRelation: true });

      expect(unscopedWarnings()).toEqual([throughRelation('countries')]);
    });

    it.each([
      ['a search not extended to relations', { search: 'x' }],
      ['an extended search with no search text', { shouldSearchInRelation: true }],
      ['an extended search with a blank text', { search: '  ', shouldSearchInRelation: true }],
    ])('adds no relation for %s', async (_, args) => {
      await listOrders(args);

      expect(unscopedWarnings()).toEqual([]);
    });
  });

  describe('the to-one relations an update answers with', () => {
    const updateOrder = (args: Record<string, unknown> = {}) =>
      warner.warnForToolCall(1, {
        name: 'update',
        arguments: { collectionName: 'orders', recordId: '1', attributes: { id: 1 }, ...args },
      });

    it('warns about a to-one target without an end-user scope', async () => {
      await updateOrder();

      expect(unscopedWarnings()).toEqual([
        expect.stringContaining('Collection "countries" is read through a relation'),
      ]);
    });

    it('does not warn about a to-one target scoped on the end user for related records', async () => {
      getRenderingPermissions.mockResolvedValue({
        collections: {
          orders: { scope: END_USER_SCOPE },
          countries: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
          customers: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
        },
      });

      await updateOrder();

      expect(unscopedWarnings()).toEqual([]);
    });

    it('reads no list argument of an update, since it takes none', async () => {
      getRenderingPermissions.mockResolvedValue({
        collections: {
          orders: { scope: END_USER_SCOPE },
          countries: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
          customers: { scope: END_USER_SCOPE, appliesToRelatedRecords: true },
          cities: { scope: null },
        },
      });

      await updateOrder({
        fields: ['country@@@capital:name'],
        filters: { field: 'country:capital:name', operator: 'Present' },
        sort: { field: 'country:capital:name' },
        attributes: { 'country:capital:name': 'x' },
      });

      expect(unscopedWarnings()).toEqual([]);
    });
  });

  describe('references an agent publishes with no relationship, as the mongoose v1 agent does', () => {
    beforeEach(() => {
      (forestServerClient.fetchSchema as jest.Mock).mockResolvedValue([
        {
          name: 'orders',
          fields: [
            { field: '_id', type: 'String', isPrimaryKey: true },
            { field: 'country', type: 'String', reference: 'countries._id', relationship: null },
            { field: 'cities', type: ['String'], reference: 'cities._id' },
          ],
        },
        { name: 'countries', fields: [{ field: '_id', type: 'String', isPrimaryKey: true }] },
        { name: 'cities', fields: [{ field: '_id', type: 'String', isPrimaryKey: true }] },
      ]);
      getRenderingPermissions.mockResolvedValue({
        collections: {
          orders: { scope: END_USER_SCOPE },
          countries: { scope: null },
          cities: { scope: null },
        },
      });
    });

    it.each([
      ['a list asking for no fields', 'list', {}],
      [
        'an extended search',
        'list',
        { fields: ['_id'], search: 'x', shouldSearchInRelation: true },
      ],
      ['an update', 'update', { recordId: '1', attributes: {} }],
    ])('warns about the single reference %s reaches, not the array one', async (_, name, args) => {
      await warner.warnForToolCall(1, { name, arguments: { collectionName: 'orders', ...args } });

      expect(unscopedWarnings()).toEqual([
        expect.stringContaining('Collection "countries" is read through a relation'),
      ]);
    });
  });

  it.each([['create'], ['delete']])(
    'adds no related collection for %s, whose answer carries no related record',
    async name => {
      await warner.warnForToolCall(1, {
        name,
        arguments: { collectionName: 'orders', attributes: { country: 1 }, recordIds: ['1'] },
      });

      expect(unscopedWarnings()).toEqual([]);
    },
  );

  it('names in full a relation target whose collection name contains a dot', async () => {
    (forestServerClient.fetchSchema as jest.Mock).mockResolvedValue([
      ...SCHEMA,
      {
        name: 'payments',
        fields: [
          { field: 'id', type: 'Number', isPrimaryKey: true },
          {
            field: 'invoice',
            type: 'Number',
            reference: 'billing.invoices.id',
            relationship: 'BelongsTo',
          },
        ],
      },
      { name: 'billing.invoices', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
      { name: 'billing', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
    ]);
    getRenderingPermissions.mockResolvedValue({
      collections: {
        payments: { scope: END_USER_SCOPE },
        'billing.invoices': { scope: null },
        billing: { scope: null },
      },
    });

    await warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'payments' } });

    expect(unscopedWarnings()).toEqual([
      expect.stringContaining('Collection "billing.invoices" is read through a relation'),
    ]);
  });

  it('warns once when two calls reach the same collection at the same time', async () => {
    const call = { name: 'list', arguments: { collectionName: 'countries' } };

    await Promise.all([warner.warnForToolCall(1, call), warner.warnForToolCall(1, call)]);

    expect(unscopedWarnings()).toHaveLength(1);
  });

  it('asks again 30 seconds after a failed read of the scopes, not on every call', async () => {
    getRenderingPermissions.mockRejectedValueOnce(new Error('timeout'));
    const call = { name: 'list', arguments: { collectionName: 'countries' } };

    await warner.warnForToolCall(1, call);
    clock = 29_000;
    await warner.warnForToolCall(1, call);
    expect(getRenderingPermissions).toHaveBeenCalledTimes(1);

    clock = 30_000;
    await warner.warnForToolCall(1, call);

    expect(getRenderingPermissions).toHaveBeenCalledTimes(2);
    expect(warnings()).toEqual([
      'Could not read the scopes of rendering 1: Error: timeout',
      expect.stringContaining('Collection "countries" is read for an end user'),
    ]);
  });

  it('reads the scopes once for 10 minutes, then again', async () => {
    const call = { name: 'list', arguments: { collectionName: 'cities' } };

    await warner.warnForToolCall(1, call);
    clock = 10 * 60 * 1000 - 1;
    await warner.warnForToolCall(1, call);
    expect(getRenderingPermissions).toHaveBeenCalledTimes(1);

    clock = 10 * 60 * 1000;
    await warner.warnForToolCall(1, call);

    expect(getRenderingPermissions).toHaveBeenCalledTimes(2);
  });

  it('resolves and logs the rendering and the tool when the schema cannot be read', async () => {
    forestServerClient.fetchSchema.mockRejectedValueOnce(new Error('unreachable'));

    await expect(
      warner.warnForToolCall(1, { name: 'list', arguments: { collectionName: 'countries' } }),
    ).resolves.toBeUndefined();

    expect(warnings()).toEqual([
      expect.stringContaining('Could not check the end-user scopes of rendering 1 for list'),
    ]);
  });
});
