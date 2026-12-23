import type { AuditOperation, AuditStore } from '../../src/audit-trail';
import type { DataSource, Operator, RecordData } from '@forestadmin/datasource-toolkit';

import { createMockContext } from '@shopify/jest-koa-mocks';

import { REDACTED, createSqlAuditStore } from '../../src/audit-trail';
import AuditTrailRoute from '../../src/routes/access/audit-trail';
import AuditTrailCorrelationRoute from '../../src/routes/access/audit-trail-correlation';
import AuditTrailTimelineRoute from '../../src/routes/access/audit-trail-timeline';
import AuthorizationService from '../../src/services/authorization/authorization';
import * as factories from '../__factories__';

// Ann is in the scope on people, Bob and Eve are not. Tags have no scope.
const [ANN, BOB, EVE] = ['ann', 'bob', 'eve'];
const DEVICE = '2d162303-78bf-599e-b197-93590ac3d315';
const START = Date.UTC(2026, 0, 1);

type Change = {
  previous?: RecordData;
  next?: RecordData;
  operation?: AuditOperation;
  userId?: number;
  collection?: string;
  timestamp?: string;
};

describe('record history and the scopes on the collections a record refers to', () => {
  let store: AuditStore;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ store, close } = createSqlAuditStore({ connectionString: 'sqlite::memory:' }));
    await store.init();
  });

  afterEach(() => close());

  const setup = async (
    changes: Change[],
    {
      scoped = true,
      current = {} as RecordData,
      // The field each collection is scoped on.
      scopes = { people: 'country' } as Record<string, string>,
    } = {},
  ) => {
    const column = factories.columnSchema;
    const operators = new Set<Operator>(['Equal', 'In']);
    const person = (...path: string[]) => ({
      path,
      foreignCollection: 'people',
      foreignKeyTarget: 'id',
    });
    const dataSource: DataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'orders',
        schema: factories.collectionSchema.build({
          fields: {
            id: column.numericPrimaryKey().build(),
            note: column.build({ columnType: 'String' }),
            ownerId: column.build({ columnType: 'String' }),
            owner: factories.manyToOneSchema.build({
              foreignCollection: 'people',
              foreignKey: 'ownerId',
            }),
            ownerName: column.build({
              columnType: 'String',
              importedFrom: {
                relations: [
                  {
                    name: 'owner',
                    type: 'ManyToOne',
                    foreignCollection: 'people',
                    foreignKey: 'ownerId',
                    foreignKeyTarget: 'id',
                  },
                ],
                column: 'name',
              },
            }),
            cityName: column.build({
              columnType: 'String',
              importedFrom: {
                relations: ['tags', 'people'].map(foreignCollection => ({
                  name: foreignCollection,
                  type: 'ManyToOne' as const,
                  foreignCollection,
                  foreignKey: 'ownerId',
                  foreignKeyTarget: 'id',
                })),
                column: 'name',
              },
            }),
            sharedId: column.build({ columnType: 'String' }),
            ...Object.fromEntries(
              ['people', 'tags'].map(foreignCollection => [
                `shared ${foreignCollection}`,
                factories.manyToOneSchema.build({ foreignCollection, foreignKey: 'sharedId' }),
              ]),
            ),
            // Its two relations are removed.
            formerId: column.build({
              columnType: 'String',
              references: ['people', 'tags'].map(foreignCollection => ({
                path: [],
                foreignCollection,
                foreignKeyTarget: 'id',
                isForeignKey: true,
              })),
            }),
            aliasId: column.build({ columnType: 'String' }),
            ...Object.fromEntries(
              ['id', 'nick'].map(foreignKeyTarget => [
                `alias ${foreignKeyTarget}`,
                factories.manyToOneSchema.build({
                  foreignCollection: 'people',
                  foreignKey: 'aliasId',
                  foreignKeyTarget,
                }),
              ]),
            ),
            deviceId: column.build({ columnType: 'Uuid' }),
            device: factories.manyToOneSchema.build({
              foreignCollection: 'devices',
              foreignKey: 'deviceId',
            }),
            friends: column.build({ columnType: ['String'], references: [person()] }),
            lines: column.build({
              columnType: [{ label: 'String', owner: 'String' }],
              references: [person('owner')],
            }),
            tree: column.build({
              columnType: 'Json',
              references: [person('children', '**', 'owner')],
            }),
            roles: column.build({ columnType: 'Json', references: [person('*')] }),
          },
        }),
      }),
      factories.collection.build({
        name: 'profiles',
        schema: factories.collectionSchema.build({
          fields: {
            id: column.build({ columnType: 'String', isPrimaryKey: true }),
            person: factories.manyToOneSchema.build({
              foreignCollection: 'people',
              foreignKey: 'id',
            }),
          },
        }),
      }),
      ...['people', 'tags', 'devices'].map(name =>
        factories.collection.build({
          name,
          schema: factories.collectionSchema.build({
            fields: {
              id: column.build({
                columnType: name === 'devices' ? 'Uuid' : 'String',
                isPrimaryKey: true,
                filterOperators: operators,
              }),
              country: column.build({ columnType: 'String', filterOperators: operators }),
              nick: column.build({ columnType: 'String', filterOperators: operators }),
            },
          }),
        }),
      ),
    ]);
    ['people', 'tags'].forEach(name => {
      const collection = dataSource.getCollection(name);
      jest.spyOn(collection, 'list').mockImplementation(async (caller, filter) =>
        [
          { id: ANN, country: 'FR', nick: 'lou' },
          { id: BOB, country: 'DE', nick: ANN },
          { id: EVE, country: 'DE' },
        ].filter(record => filter.conditionTree.match(record, collection, caller.timezone)),
      );
    });
    // As a database does, given a text its column cannot hold.
    const devices = dataSource.getCollection('devices');
    jest.spyOn(devices, 'list').mockImplementation(async (caller, filter) => {
      filter.conditionTree.forEachLeaf(({ field, value }) => {
        if (field === 'id' && (value as unknown[]).some(id => !/-/.test(String(id)))) {
          throw new Error('invalid input syntax for type uuid');
        }
      });

      return [{ id: DEVICE, country: 'FR' }];
    });
    jest
      .spyOn(dataSource.getCollection('orders'), 'list')
      .mockResolvedValue([{ id: 1, ...current }]);

    for (const [index, change] of changes.entries()) {
      const { previous = {}, next = {}, operation = 'update', userId = 1 } = change;
      const row = {
        operation,
        recordId: '1',
        previousValues: previous,
        newValues: next,
      };
      // Written in order: ids and timestamps follow each other.
      // eslint-disable-next-line no-await-in-loop
      const [id] = await store.insertPendingBatch([
        {
          ...row,
          timestamp: change.timestamp ?? new Date(START + index * 1000).toISOString(),
          collection: change.collection ?? 'orders',
          userId,
          userFirstName: `User ${userId}`,
          userLastName: null,
          userEmail: null,
          actionName: null,
          correlationKey: 'request-1',
        },
      ]);
      // eslint-disable-next-line no-await-in-loop
      await store.confirm(id, row);
    }

    const client = factories.forestAdminClient.build();
    (client.permissionService.canOnCollection as jest.Mock).mockResolvedValue(true);
    (client.getScope as jest.Mock).mockImplementation(async ({ collectionName }) =>
      scopes[collectionName]
        ? { field: scopes[collectionName], operator: 'equal', value: 'FR' }
        : null,
    );
    (client.scopeAppliesToRelatedRecords as jest.Mock).mockImplementation(
      async ({ collectionName }) =>
        scoped && collectionName !== 'orders' && collectionName in scopes,
    );
    const services = factories.forestAdminHttpDriverServices.build();
    services.authorization = new AuthorizationService(client);
    const options = factories.forestAdminHttpDriverOptions.build({
      auditTrail: { connectionString: 'sqlite::memory:', store } as never,
    });

    const context = (query: Record<string, unknown> = {}, params: Record<string, unknown> = {}) =>
      createMockContext({
        state: { user: { id: 35, renderingId: 42, email: 'operator@domain.com' } },
        customProperties: { query: { timezone: 'Europe/Paris', ...query }, params },
      });

    return { services, options, dataSource, context };
  };

  type Answer = { data: RecordData[]; meta: RecordData };
  const valuesOf = ({ data }: Answer) =>
    data.map(({ previousValues, newValues }) => [previousValues, newValues]);

  const history = async (
    changes: Change[],
    query: Record<string, unknown> = {},
    {
      collection = 'orders',
      ...setting
    }: Parameters<typeof setup>[1] & { collection?: string } = {},
  ) => {
    const { services, options, dataSource, context } = await setup(changes, setting);
    const ctx = context(query, { id: '1' });
    await new AuditTrailRoute(services, options, dataSource, collection).handleHistory(ctx);

    return ctx.response.body as Answer;
  };

  const timeline = async (
    changes: Change[],
    query: Record<string, unknown> = {},
    setting: Parameters<typeof setup>[1] = {},
  ) => {
    const { services, options, dataSource, context } = await setup(changes, setting);
    const ctx = context(query);
    await new AuditTrailTimelineRoute(services, options, dataSource).handleTimeline(ctx);

    return ctx.response.body as Answer;
  };

  describe('a record', () => {
    it.each([
      ['a foreign key', { ownerId: EVE }, { ownerId: ANN }, { ownerId: null }, { ownerId: ANN }],
      [
        'a list of keys',
        { friends: [EVE, ANN] },
        { friends: [ANN, BOB] },
        { friends: [ANN] },
        { friends: [ANN] },
      ],
      [
        'the changed elements of a list',
        { lines: { 0: { owner: EVE }, 2: { label: 'c', owner: ANN } } },
        { lines: { 0: { owner: ANN } } },
        { lines: { 0: { owner: null }, 2: { label: 'c', owner: ANN } } },
        { lines: { 0: { owner: ANN } } },
      ],
      [
        'the changed elements of a list of maps',
        { roles: { 0: { boss: ANN }, 1: { boss: EVE } } },
        { roles: { 12: ANN, 13: EVE, 14: [ANN, EVE] } },
        { roles: { 0: { boss: ANN }, 1: { boss: null } } },
        { roles: { 12: ANN, 13: null, 14: [ANN] } },
      ],
      [
        'the changed places of a list of keys',
        { friends: { 1: EVE, 2: ANN } },
        { friends: { 1: ANN } },
        { friends: { 2: ANN } },
        { friends: { 1: ANN } },
      ],
      [
        'the changed places of a list of lists of keys',
        { friends: { 0: { 1: EVE, 2: ANN } } },
        { friends: { 0: { 1: ANN } } },
        { friends: { 0: { 2: ANN } } },
        { friends: { 0: { 1: ANN } } },
      ],
      [
        'the changed entries of a map named with numbers',
        { roles: { 12: EVE } },
        { roles: { 12: ANN } },
        { roles: { 12: null } },
        { roles: { 12: ANN } },
      ],
      [
        'the changed elements of a list nested in another',
        { tree: { children: { 1: { children: { 0: { owner: EVE } } } } } },
        { tree: { children: { 1: { children: { 0: { owner: ANN } } } } } },
        { tree: { children: { 1: { children: { 0: { owner: null } } } } } },
        { tree: { children: { 1: { children: { 0: { owner: ANN } } } } } },
      ],
      [
        'a masked value',
        { ownerId: REDACTED },
        { ownerId: REDACTED },
        { ownerId: REDACTED },
        { ownerId: REDACTED },
      ],
    ])(
      'should serve only the keys in scope held by %s',
      async (_name, previous, next, servedPrevious, servedNext) => {
        expect(valuesOf(await history([{ previous, next }]))).toEqual([
          [servedPrevious, servedNext],
        ]);
      },
    );

    it('should hide what was imported from a record, as nothing tells which one it was', async () => {
      const change = { previous: { ownerName: 'Eve', note: 'a' }, next: { ownerName: 'Ann' } };

      expect(valuesOf(await history([change]))).toEqual([
        [{ ownerName: null, note: 'a' }, { ownerName: null }],
      ]);
      expect(valuesOf(await history([change], { search: 'Eve' }))).toEqual([]);
    });

    it('should hide it whatever its shape', async () => {
      const change = {
        previous: { ownerName: { 2023: ['Eve'], 2024: null } },
        next: { ownerName: ['Ann', ['Eve']] },
      };

      expect(valuesOf(await history([change]))).toEqual([
        [{ ownerName: null }, { ownerName: null }],
      ]);
    });

    it('should serve it when the scope does not apply to related records', async () => {
      const change = { previous: { ownerName: 'Eve' }, next: { ownerName: 'Ann' } };

      expect(valuesOf(await history([change], {}, { scoped: false }))).toEqual([
        [change.previous, change.next],
      ]);
    });

    it.each(['people', 'tags'])(
      'should hide a field imported through two collections when %s is scoped',
      async name => {
        const change = { previous: { cityName: 'Lyon' }, next: { cityName: 'Bonn' } };

        expect(valuesOf(await history([change], {}, { scopes: { [name]: 'country' } }))).toEqual([
          [{ cityName: null }, { cityName: null }],
        ]);
      },
    );

    it.each([
      ['serves', 'sharedId'],
      ['served before they were removed', 'formerId'],
    ])(
      'should hide a key as soon as one of the relations it %s is out of scope',
      async (_name, key) => {
        const changes = [{ previous: { [key]: EVE }, next: { [key]: ANN } }];

        expect(valuesOf(await history(changes))).toEqual([[{ [key]: null }, { [key]: ANN }]]);
        expect((await history(changes, { search: EVE })).meta.count).toBe(0);
      },
    );

    it('should serve a key leading to a record in scope through one relation, and to none through the others', async () => {
      const { services, options, dataSource, context } = await setup([
        { previous: { sharedId: 'tag', aliasId: 'lou' }, next: { sharedId: 'none' } },
        { previous: { formerId: 'tag' }, next: { formerId: 'none' } },
      ]);
      jest.spyOn(dataSource.getCollection('tags'), 'list').mockResolvedValue([{ id: 'tag' }]);
      const ctx = context({}, { id: '1' });
      await new AuditTrailRoute(services, options, dataSource, 'orders').handleHistory(ctx);

      expect(valuesOf(ctx.response.body as Answer)).toEqual([
        [{ formerId: 'tag' }, { formerId: null }],
        [{ sharedId: 'tag', aliasId: 'lou' }, { sharedId: null }],
      ]);
    });

    it('should hide a key as soon as one of the columns it is matched with is out of scope', async () => {
      const change = { previous: { aliasId: ANN }, next: {} };

      expect(valuesOf(await history([change]))).toEqual([[{ aliasId: null }, {}]]);
    });

    it('should hide what was captured under a name now given to a relation', async () => {
      const change = { previous: { owner: EVE }, next: { owner: ANN } };

      expect(valuesOf(await history([change]))).toEqual([[{ owner: null }, { owner: null }]]);
    });

    it('should serve a key that is part of the primary key', async () => {
      const changes = [{ collection: 'profiles', previous: { id: EVE }, next: { id: ANN } }];

      expect(valuesOf(await history(changes, {}, { collection: 'profiles' }))).toEqual([
        [{ id: EVE }, { id: ANN }],
      ]);
    });

    it('should hide what was captured under a name that is no longer a column', async () => {
      const changes = [{ previous: { formerOwnerId: EVE }, next: { formerOwnerId: ANN } }];

      expect(valuesOf(await history(changes))).toEqual([
        [{ formerOwnerId: null }, { formerOwnerId: null }],
      ]);
      expect((await history(changes, { search: EVE })).meta.count).toBe(0);
    });

    it('should serve it when the scope does not apply to related records either', async () => {
      const change = { previous: { formerOwnerId: EVE }, next: { formerOwnerId: ANN } };

      expect(valuesOf(await history([change], {}, { scoped: false }))).toEqual([
        [change.previous, change.next],
      ]);
    });

    it('should hide a key its collection could not hold, and serve the others', async () => {
      const changes = [{ previous: { deviceId: '12' }, next: { deviceId: DEVICE } }];

      expect(valuesOf(await history(changes, {}, { scopes: { devices: 'country' } }))).toEqual([
        [{ deviceId: null }, { deviceId: DEVICE }],
      ]);
    });

    it('should let the store narrow a search for a time or a date', async () => {
      const { services, options, dataSource, context } = await setup([
        { previous: {}, next: { note: 'at 10:45' } },
      ]);
      const { store: searched } = options.auditTrail as { store: AuditStore };
      const listTimeline = jest.spyOn(searched, 'listTimeline');
      const ctx = context({ search: '10:45' });
      await new AuditTrailTimelineRoute(services, options, dataSource).handleTimeline(ctx);

      expect((ctx.response.body as Answer).data).toHaveLength(1);
      expect(listTimeline).toHaveBeenCalledWith(expect.objectContaining({ search: '10:45' }));
    });

    it('should look up a uuid of any version', async () => {
      const deviceId = '11111111-1111-1111-1111-111111111111';
      const { services, options, dataSource, context } = await setup(
        [{ previous: { deviceId }, next: {} }],
        { scopes: { devices: 'country' } },
      );
      jest.spyOn(dataSource.getCollection('devices'), 'list').mockResolvedValue([{ id: deviceId }]);
      const ctx = context({}, { id: '1' });
      await new AuditTrailRoute(services, options, dataSource, 'orders').handleHistory(ctx);

      expect(valuesOf(ctx.response.body as Answer)).toEqual([[{ deviceId }, {}]]);
    });

    it.each([
      ['l', EVE],
      ['l', 'lou'],
      ['NUL', EVE],
      ['NUL', 'nul'],
    ])('should answer a search for %s alike when the hidden key is %s', async (search, ownerId) => {
      const answer = await history([{ previous: { ownerId }, next: {} }], { search });

      expect(valuesOf(answer)).toEqual([[{ ownerId: null }, {}]]);
      expect((await timeline([], { search })).data).toHaveLength(1);
    });

    it.each([
      [':null', { ownerId: EVE }, { ownerId: null }],
      ['null}', { ownerId: EVE }, { ownerId: null }],
      ['[]', { friends: [EVE] }, { friends: [] }],
      ['1,3', { friends: [1, EVE, 3] }, { friends: [1, 3] }],
    ])('should match %s on what is served, as nothing else is', async (search, stored, served) => {
      const shown = [1, 3].map(id => ({ id, country: 'FR' }));
      const { services, options, dataSource, context } = await setup([
        { previous: stored, next: {} },
      ]);
      jest.spyOn(dataSource.getCollection('people'), 'list').mockResolvedValue(shown);
      const ctx = context({ search }, { id: '1' });
      await new AuditTrailRoute(services, options, dataSource, 'orders').handleHistory(ctx);
      const timelineCtx = context({ search });
      await new AuditTrailTimelineRoute(services, options, dataSource).handleTimeline(timelineCtx);

      expect(valuesOf(ctx.response.body as Answer)).toEqual([[served, {}]]);
      expect(valuesOf(timelineCtx.response.body as Answer)).toEqual([[served, {}]]);
    });

    it('should not serve a search on a record that leaves the scope in between', async () => {
      const { services, options, dataSource, context } = await setup(
        [{ previous: {}, next: { note: 'sesame' } }],
        { scopes: { people: 'country', orders: 'note' } },
      );
      let left = false;
      jest
        .spyOn(dataSource.getCollection('orders'), 'list')
        .mockImplementation(async (_, filter) => {
          const isScoped = filter.conditionTree.projection.includes('note');

          return left && isScoped ? [] : [{ id: 1 }];
        });
      const { store: served } = options.auditTrail as { store: AuditStore };
      const listByRecord = served.listByRecord.bind(served);
      jest.spyOn(served, 'listByRecord').mockImplementation(async query => {
        left = true;

        return listByRecord(query);
      });
      const ctx = context({ search: 'sesame' }, { id: '1' });

      await new AuditTrailRoute(services, options, dataSource, 'orders').handleHistory(ctx);

      expect(ctx.throw).toHaveBeenCalledWith(404, 'Record does not exists');
    });

    it.each(['action' as const, 'action_failed' as const])(
      'should serve what an %s recorded as it is',
      async operation => {
        const changes = [{ operation, previous: { ownerId: EVE }, next: {} }];

        expect(valuesOf(await history(changes))).toEqual([[{ ownerId: EVE }, {}]]);
      },
    );

    it('should serve every key when the scope does not apply to related records', async () => {
      const change = { previous: { ownerId: EVE, friends: [EVE] }, next: { ownerId: ANN } };

      expect(valuesOf(await history([change], {}, { scoped: false }))).toEqual([
        [change.previous, change.next],
      ]);
    });

    it('should search what is served, the count and authors included', async () => {
      const changes = [
        { previous: { ownerId: ANN }, next: { note: 'about eve' }, userId: 1 },
        { previous: { ownerId: EVE }, next: { ownerId: ANN }, userId: 2 },
      ];

      const answer = await history(changes, { search: EVE });

      expect(valuesOf(answer)).toEqual([[{ ownerId: ANN }, { note: 'about eve' }]]);
      expect(answer.meta).toEqual({
        count: 1,
        availableUsers: [{ id: 1, firstName: 'User 1', lastName: null, email: null }],
      });
    });

    it.each([
      ['sesame', []],
      [EVE, []],
      [ANN, [[{ ownerId: null }, { ownerId: ANN }]]],
    ])('should search %s only in what is served of two records of an id', async (search, rows) => {
      const changes: Change[] = [
        { operation: 'create', next: { note: 'sesame', ownerId: ANN } },
        { operation: 'delete', previous: { note: 'sesame', ownerId: ANN } },
        { operation: 'create', next: { note: 'FR' } },
        { previous: { ownerId: EVE }, next: { ownerId: ANN } },
      ];

      const answer = await history(
        changes,
        { search },
        { scopes: { people: 'country', orders: 'note' }, current: { note: 'FR' } },
      );

      expect(valuesOf(answer)).toEqual(rows);
      expect(answer.meta.count).toBe(rows.length);
    });

    it('should serve a past state with only the keys in scope', async () => {
      const { services, options, dataSource, context } = await setup(
        [
          { previous: { note: 'a' }, next: { note: 'b' } },
          { previous: { ownerId: EVE }, next: { ownerId: ANN } },
        ],
        { current: { note: 'b', ownerId: ANN, friends: [EVE, ANN] } },
      );
      const ctx = context({ at: '2026-01-01T00:00:00.500Z', timezone: 'UTC' }, { id: '1' });

      await new AuditTrailRoute(services, options, dataSource, 'orders').handleStateAt(ctx);

      expect(ctx.response.body).toEqual({
        data: { id: 1, note: 'b', ownerId: null, friends: [ANN] },
      });
    });
  });

  describe('the changes of a request', () => {
    it.each([
      ['handleHistory' as const, {}, { correlationKey: 'request-1' }],
      ['handleBatch' as const, { correlationKeys: 'request-1' }, {}],
      ['handleHistory' as const, {}, { correlationKey: 'request-1' }, 'note'],
      ['handleBatch' as const, { correlationKeys: 'request-1' }, {}, 'note'],
    ])(
      'should serve only the keys in scope through %s',
      async (handler, query, params, orders = '') => {
        const { services, options, dataSource, context } = await setup(
          [{ previous: { ownerId: EVE }, next: { friends: [ANN, BOB] } }],
          { scopes: { people: 'country', ...(orders && { orders }) } },
        );
        const ctx = context({ collection: 'orders', recordId: '1', ...query }, params);

        await new AuditTrailCorrelationRoute(services, options, dataSource)[handler](ctx);

        expect(valuesOf(ctx.response.body as Answer)).toEqual([
          [{ ownerId: null }, { friends: [ANN] }],
        ]);
      },
    );
  });

  describe('every collection', () => {
    it('should serve only the keys in scope, each row read with its own collection', async () => {
      const changes = [
        { previous: { ownerId: EVE }, next: { ownerId: ANN } },
        { collection: 'tags', previous: { country: EVE }, next: {} },
      ];

      expect(valuesOf(await timeline(changes))).toEqual([
        [{ country: EVE }, {}],
        [{ ownerId: null }, { ownerId: ANN }],
      ]);
    });

    it('should fill the page with the rows whose served values match the search', async () => {
      const hidden = { previous: { ownerId: EVE }, next: {} };
      const shown = (text: string) => ({ previous: {}, next: { note: `${text} eve` } });
      const changes = [shown('first'), shown('second'), hidden, hidden, hidden, shown('third')];

      const first = await timeline(changes, { search: EVE, 'page[size]': '2' });

      expect(first.data.map(({ id }) => id)).toEqual([6, 2]);
      expect(first.meta.cursor).toEqual({ before: '2026-01-01T00:00:01.000Z', excludeIds: [2] });
    });

    it.each([
      ['newest', '-timestamp', [605, 604, 603, 2, 1]],
      ['oldest', 'timestamp', [1, 2, 603, 604, 605]],
    ])('should serve each match once, %s first, past a batch', async (_name, sort, expected) => {
      const shown = { previous: {}, next: { note: 'eve' } };
      const hidden = { previous: { ownerId: EVE }, next: {} };
      // The rows from the 50th on share their timestamp, more of them than a batch holds.
      const changes = [shown, shown, ...Array(600).fill(hidden), shown, shown, shown].map(
        (change, index) => ({
          ...change,
          timestamp: new Date(START + Math.min(index, 50) * 1000).toISOString(),
        }),
      );
      const { services, options, dataSource, context } = await setup(changes);
      const ids: number[] = [];
      let cursor: RecordData = {};

      while (cursor) {
        const { excludeIds = [], ...bound } = cursor;
        const ctx = context({
          search: EVE,
          sort,
          'page[size]': '1',
          ...bound,
          excludeIds: excludeIds.join(','),
        });
        // eslint-disable-next-line no-await-in-loop
        await new AuditTrailTimelineRoute(services, options, dataSource).handleTimeline(ctx);
        const { data, meta } = ctx.response.body as Answer;
        ids.push(...data.map(({ id }) => id));
        cursor = meta.cursor;
        if (ids.length > 10) break;
      }

      expect(ids).toEqual(expected);
    });

    it('should end an oldest first search at the time it started', async () => {
      const later = new Date(Date.now() + 60_000).toISOString();
      const shown = { previous: {}, next: { note: 'eve' } };

      const changes = [shown, { ...shown, timestamp: later }];

      const oldest = await timeline(changes, { search: EVE, sort: 'timestamp' });
      expect(oldest.data.map(({ id }) => id)).toEqual([1]);
    });

    it.each(['timestamp', '-timestamp'])(
      'should end a search by %s at its end date',
      async sort => {
        const changes = ['2026-01-01', '2026-01-03'].map(day => ({
          previous: {},
          next: { note: 'eve' },
          timestamp: `${day}T12:00:00.000Z`,
        }));

        const { data } = await timeline(changes, { search: EVE, sort, endDate: '2026-01-02' });

        expect(data.map(({ id }) => id)).toEqual([1]);
      },
    );

    it('should list the authors matching the other filters of a search', async () => {
      const changes = [1, 2].map(userId => ({ previous: { ownerId: EVE }, next: {}, userId }));

      const { meta } = await timeline(changes, { search: EVE, userIds: '2' });

      expect((meta.availableUsers as RecordData[]).map(({ id }) => id)).toEqual([2]);
    });

    it('should list only the authors a search matches when no scope applies', async () => {
      const changes = [
        { previous: { ownerId: EVE }, next: {}, userId: 1 },
        { previous: { ownerId: BOB }, next: {}, userId: 2 },
      ];

      const { meta } = await timeline(changes, { search: EVE }, { scoped: false });

      expect((meta.availableUsers as RecordData[]).map(({ id }) => id)).toEqual([1]);
    });

    it('should end the walk when no other row matches', async () => {
      const changes = [
        { previous: { ownerId: EVE }, next: {} },
        { previous: {}, next: { note: 'eve' } },
      ];

      const answer = await timeline(changes, { search: EVE, 'page[size]': '1' });

      expect(answer.data.map(({ id }) => id)).toEqual([2]);
      expect(answer.meta.cursor).toBeNull();
    });

    it('should list the same authors whatever is searched', async () => {
      const changes = [
        { previous: { ownerId: EVE }, next: {}, userId: 1 },
        { previous: { ownerId: BOB }, next: {}, userId: 2 },
      ];

      const { data, meta } = await timeline(changes, { search: EVE });

      expect(data).toEqual([]);
      expect((meta.availableUsers as RecordData[]).map(({ id }) => id).sort()).toEqual([1, 2]);
    });
  });
});
