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

type Change = {
  previous?: RecordData;
  next?: RecordData;
  operation?: AuditOperation;
  userId?: number;
  collection?: string;
};

describe('record history and the scopes on the collections a record refers to', () => {
  let store: AuditStore;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ store, close } = createSqlAuditStore({ connectionString: 'sqlite::memory:' }));
    await store.init();
  });

  afterEach(() => close());

  const setup = async (changes: Change[], { scoped = true, current = {} as RecordData } = {}) => {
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
      ...['people', 'tags'].map(name =>
        factories.collection.build({
          name,
          schema: factories.collectionSchema.build({
            fields: {
              id: column.build({
                columnType: 'String',
                isPrimaryKey: true,
                filterOperators: operators,
              }),
              country: column.build({ columnType: 'String', filterOperators: operators }),
            },
          }),
        }),
      ),
    ]);
    const people = dataSource.getCollection('people');
    jest.spyOn(people, 'list').mockImplementation(async (caller, filter) =>
      [
        { id: ANN, country: 'FR' },
        { id: BOB, country: 'DE' },
        { id: EVE, country: 'DE' },
      ].filter(record => filter.conditionTree.match(record, people, caller.timezone)),
    );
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
          timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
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
      collectionName === 'people' ? { field: 'country', operator: 'equal', value: 'FR' } : null,
    );
    (client.scopeAppliesToRelatedRecords as jest.Mock).mockImplementation(
      async ({ collectionName }) => scoped && collectionName === 'people',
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
    { scoped = true } = {},
  ) => {
    const { services, options, dataSource, context } = await setup(changes, { scoped });
    const ctx = context(query, { id: '1' });
    await new AuditTrailRoute(services, options, dataSource, 'orders').handleHistory(ctx);

    return ctx.response.body as Answer;
  };

  const timeline = async (changes: Change[], query: Record<string, unknown> = {}) => {
    const { services, options, dataSource, context } = await setup(changes);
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
        'the changed places of a list of keys',
        { friends: { 1: EVE, 2: ANN } },
        { friends: { 1: ANN } },
        { friends: { 2: ANN } },
        { friends: { 1: ANN } },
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

    it('should serve it when the scope does not apply to related records', async () => {
      const change = { previous: { ownerName: 'Eve' }, next: { ownerName: 'Ann' } };

      expect(valuesOf(await history([change], {}, { scoped: false }))).toEqual([
        [change.previous, change.next],
      ]);
    });

    it('should serve what an action recorded as it is', async () => {
      const changes = [{ operation: 'action' as const, previous: { ownerId: EVE }, next: {} }];

      expect(valuesOf(await history(changes))).toEqual([[{ ownerId: EVE }, {}]]);
    });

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
    ])('should serve only the keys in scope through %s', async (handler, query, params) => {
      const { services, options, dataSource, context } = await setup([
        { previous: { ownerId: EVE }, next: { friends: [ANN, BOB] } },
      ]);
      const ctx = context({ collection: 'orders', recordId: '1', ...query }, params);

      await new AuditTrailCorrelationRoute(services, options, dataSource)[handler](ctx);

      expect(valuesOf(ctx.response.body as Answer)).toEqual([
        [{ ownerId: null }, { friends: [ANN] }],
      ]);
    });
  });

  describe('every collection', () => {
    it('should serve only the keys in scope, each row read with its own collection', async () => {
      const changes = [
        { previous: { ownerId: EVE }, next: { ownerId: ANN } },
        { collection: 'tags', previous: { ownerId: EVE }, next: {} },
      ];

      expect(valuesOf(await timeline(changes))).toEqual([
        [{ ownerId: EVE }, {}],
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
