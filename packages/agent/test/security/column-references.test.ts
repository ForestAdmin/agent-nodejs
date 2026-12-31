import type {
  Collection,
  ColumnSchema,
  DataSource,
  Operator,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeBranch,
  ConditionTreeLeaf,
  Filter,
  ForbiddenError,
  Projection,
  ValidationError,
} from '@forestadmin/datasource-toolkit';
import { createMockContext } from '@shopify/jest-koa-mocks';

import Chart from '../../src/routes/access/chart';
import Count from '../../src/routes/access/count';
import Get from '../../src/routes/access/get';
import List from '../../src/routes/access/list';
import Create from '../../src/routes/modification/create';
import Update from '../../src/routes/modification/update';
import UpdateField from '../../src/routes/modification/update-field';
import AuthorizationService from '../../src/services/authorization/authorization';
import Serializer from '../../src/services/serializer';
import * as factories from '../__factories__';

// Ann and Carl are in the scope on people, Bob and Eve are not. Tags have no scope.
const [ANN, BOB, CARL, EVE] = ['ann', 'bob', 'carl', 'eve'];
const SCOPED = ['people', 'files', 'numbers'];

describe('scopes on the collections a column holds keys of', () => {
  const options = factories.forestAdminHttpDriverOptions.build();
  const operators = new Set<Operator>(['Equal', 'In', 'Present', 'Blank', 'Missing']);
  const to = (foreignCollection: string, ...path: string[]) => ({
    path,
    foreignCollection,
    foreignKeyTarget: 'id',
  });

  const rows: Record<string, RecordData[]> = {
    people: [
      { id: ANN, country: 'FR' },
      { id: BOB, country: 'DE' },
      { id: CARL, country: 'FR' },
      { id: EVE, country: 'DE' },
    ],
    tags: [{ id: 'red' }],
    files: [
      { id: '0aff', country: 'FR' },
      { id: '0bff', country: 'DE' },
    ],
    numbers: [
      { id: 7, country: 'FR' },
      { id: 8, country: 'DE' },
    ],
  };

  const setup = ({ order = {} as RecordData, scoped = true } = {}) => {
    const column = factories.columnSchema;
    const dataSource: DataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'orders',
        schema: factories.collectionSchema.build({
          fields: {
            id: column.numericPrimaryKey().build(),
            note: column.build({ columnType: 'String', isSortable: true }),
            friends: column.build({ columnType: ['String'], references: [to('people')] }),
            meta: column.build({
              columnType: {
                note: 'String',
                owner: 'String',
                lines: [{ label: 'String', owner: 'String' }],
              },
              filterOperators: operators,
              isSortable: true,
              references: [to('people', 'owner'), to('people', 'lines', 'owner')],
            }),
            lines: column.build({
              columnType: [{ label: 'String', owner: 'String' }],
              references: [to('people', 'owner')],
            }),
            tree: column.build({
              columnType: 'Json',
              references: [
                to('people', 'children', '**', 'owner'),
                to('people', 'children', '_id'),
              ],
            }),
            events: column.build({
              columnType: [{ _id: 'String', kind: 'String', owner: 'String' }],
              references: [to('people', 'owner')],
            }),
            stock: column.build({
              columnType: [{ owner: 'String', quantity: 'Number' }],
              references: [to('people', 'owner')],
            }),
            shelves: column.build({
              columnType: [{ stock: [{ owner: 'String', quantity: 'Number' }] }],
              references: [to('people', 'stock', 'owner')],
            }),
            products: column.build({
              columnType: [{ _id: 'String', quantity: 'Number' }],
              references: [to('people', '_id')],
            }),
            files: column.build({
              columnType: ['Binary'],
              references: [to('files')],
            }),
            numbers: column.build({ columnType: ['String'], references: [to('numbers')] }),
            roles: column.build({
              columnType: 'Json',
              filterOperators: operators,
              references: [to('people', '*')],
            }),
            links: column.build({
              columnType: [{ target: 'String' }],
              references: [to('people', 'target'), to('tags', 'target')],
            }),
            ownerCopy: column.build({
              columnType: 'String',
              filterOperators: operators,
              references: [to('people')],
            }),
            labels: column.build({
              columnType: ['String'],
              isSortable: true,
              references: [to('tags')],
            }),
          },
        }),
      }),
      factories.collection.build({
        name: 'shops',
        schema: factories.collectionSchema.build({
          fields: {
            id: column.numericPrimaryKey().build(),
            orderId: column.build({ columnType: 'Number' }),
            order: factories.manyToOneSchema.build({
              foreignCollection: 'orders',
              foreignKey: 'orderId',
            }),
          },
        }),
      }),
      ...['people', 'tags', 'files', 'numbers'].map(name =>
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

    const orders = dataSource.getCollection('orders');
    const stored: RecordData = { id: 1, ...order };
    const pick = (record: RecordData, fields: string[]) =>
      Object.fromEntries(fields.filter(name => name in record).map(name => [name, record[name]]));
    jest
      .spyOn(orders, 'list')
      .mockImplementation(async (_caller, _filter, projection) => [
        structuredClone(pick(stored, projection.columns)),
      ]);
    jest.spyOn(orders, 'update').mockImplementation(async (_caller, _filter, patch) => {
      Object.assign(stored, structuredClone(patch));
    });
    jest.spyOn(orders, 'aggregate').mockResolvedValue([{ value: 1, group: {} }]);
    Object.entries(rows).forEach(([name, records]) => {
      const collection = dataSource.getCollection(name);
      jest
        .spyOn(collection, 'list')
        .mockImplementation(async (caller, filter) =>
          records.filter(
            record => filter.conditionTree?.match(record, collection, caller.timezone) ?? true,
          ),
        );
    });

    const client = factories.forestAdminClient.build();
    (client.permissionService.canOnCollection as jest.Mock).mockResolvedValue(true);
    (client.permissionService.canExecuteChart as jest.Mock).mockResolvedValue(true);
    (client.getScope as jest.Mock).mockImplementation(async ({ collectionName }) =>
      SCOPED.includes(collectionName) ? { field: 'country', operator: 'equal', value: 'FR' } : null,
    );
    (client.scopeAppliesToRelatedRecords as jest.Mock).mockImplementation(
      async ({ collectionName }) => scoped && SCOPED.includes(collectionName),
    );
    const services = factories.forestAdminHttpDriverServices.build();
    services.authorization = new AuthorizationService(client);
    services.serializer = new Serializer();

    const context = ({ query = {}, params = {}, body = undefined as unknown }) =>
      createMockContext({
        requestBody: body,
        state: { user: { id: 35, renderingId: 42, email: 'operator@domain.com' } },
        customProperties: { params, query: { timezone: 'Europe/Paris', ...query } },
      });

    return { dataSource, orders, services, stored, context };
  };

  const list = async (order: RecordData, scoped = true) => {
    const { services, dataSource, context } = setup({ order, scoped });
    const ctx = context({ query: { 'fields[orders]': `id,${Object.keys(order)}` } });
    await new List(services, options, dataSource, 'orders').handleList(ctx);
    const { id, ...served } = (ctx.response.body as { data: RecordData[] }).data[0]
      .attributes as RecordData;

    return served;
  };

  describe('reading', () => {
    it.each([
      ['a list of keys', { friends: [ANN, EVE] }, { friends: [ANN] }],
      ['an object', { meta: { note: 'n', owner: EVE } }, { meta: { note: 'n' } }],
      [
        'a list of objects',
        { lines: [{ label: 'a', owner: ANN }, { label: 'b', owner: BOB }, null] },
        { lines: [{ label: 'a', owner: ANN }, { label: 'b' }, null] },
      ],
      ['a map', { roles: { boss: EVE, peer: ANN } }, { roles: { peer: ANN } }],
      ['nested lists', { friends: [[EVE, ANN], [BOB]] }, { friends: [[ANN], []] }],
      ['a computed column', { ownerCopy: EVE }, { ownerCopy: null }],
      [
        'objects holding others of their kind',
        { tree: { children: [{ owner: ANN, children: [{ owner: EVE, sub: { owner: BOB } }] }] } },
        { tree: { children: [{ owner: ANN, children: [{ sub: {} }] }] } },
      ],
      ['the key of no record', { friends: ['gone', ANN] }, { friends: [ANN] }],
      ['no value', { friends: null, meta: null }, { friends: null, meta: null }],
      [
        'an empty text beside a key',
        { meta: { note: 'n', owner: '' }, friends: ['', EVE] },
        { meta: { note: 'n', owner: '' }, friends: [''] },
      ],
      ['a collection with no scope', { labels: ['red', 'gone'] }, { labels: ['red', 'gone'] }],
      [
        'one of two collections',
        { links: [{ target: ANN }, { target: 'red' }, { target: EVE }] },
        { links: [{ target: ANN }, { target: 'red' }, {}] },
      ],
    ])('should serve only the keys in scope held by %s', async (_name, order, expected) => {
      expect(await list(order)).toEqual(expected);
    });

    it('should compare a key stored as a text with one that is a number', async () => {
      const { services, dataSource, context } = setup({ order: { numbers: ['7', '8'] } });
      // A database converts the text it is asked for.
      jest.spyOn(dataSource.getCollection('numbers'), 'list').mockResolvedValue([{ id: 7 }]);
      const ctx = context({ query: { 'fields[orders]': 'id,numbers' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ attributes: { numbers: ['7'] } }] });
    });

    it.each([
      ['hexadecimal', '0aff'],
      ['a data URI', 'data:image/png;base64,Cv8='],
    ])('should compare a binary key with one served as %s', async (_name, id) => {
      const [shown, hidden] = ['Cv8=', 'C/8='].map(data => `data:application/pdf;base64,${data}`);
      const { services, dataSource, context } = setup({ order: { files: [shown, hidden] } });
      const files = jest
        .spyOn(dataSource.getCollection('files'), 'list')
        .mockResolvedValue([{ id }]);
      const ctx = context({ query: { 'fields[orders]': 'id,files' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ attributes: { files: [shown] } }] });
      expect(files).toHaveBeenCalledWith(
        expect.objectContaining({ id: 35, timezone: 'Europe/Paris' }),
        new Filter({
          conditionTree: new ConditionTreeBranch('And', [
            new ConditionTreeLeaf('id', 'In', [
              Buffer.from('0aff', 'hex'),
              Buffer.from('0bff', 'hex'),
            ]),
            new ConditionTreeLeaf('country', 'Equal', 'FR'),
          ]),
        }),
        new Projection('id'),
      );
    });

    it('should compare a text key as it is with a column accepting only some texts', async () => {
      const { services, dataSource, context } = setup({ order: { friends: [ANN, EVE] } });
      const { fields } = dataSource.getCollection('people').schema;
      (fields.id as ColumnSchema).validation = [{ operator: 'Match', value: /[a-z]/ }];
      const ctx = context({ query: { 'fields[orders]': 'id,friends' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ attributes: { friends: [ANN] } }] });
    });

    it.each([
      [ANN, ANN],
      [EVE, null],
    ])('should serve %s as %s once its relation leads elsewhere', async (ownerCopy, expected) => {
      const { services, dataSource, context } = setup({ order: { ownerCopy } });
      const { fields } = dataSource.getCollection('orders').schema;
      (fields.ownerCopy as ColumnSchema).references = [{ ...to('tags'), isForeignKey: true }];
      fields.owner = factories.manyToOneSchema.build({
        foreignCollection: 'people',
        foreignKey: 'ownerCopy',
      });
      const ctx = context({ query: { 'fields[orders]': 'id,ownerCopy' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({
        data: [{ attributes: { ownerCopy: expected } }],
      });
    });

    it('should still filter on a foreign key whose former relation led to a collection without scope', async () => {
      const { services, dataSource, context } = setup({ order: { ownerCopy: ANN } });
      const { fields } = dataSource.getCollection('orders').schema;
      (fields.ownerCopy as ColumnSchema).references = [{ ...to('tags'), isForeignKey: true }];
      fields.owner = factories.manyToOneSchema.build({
        foreignCollection: 'people',
        foreignKey: 'ownerCopy',
      });
      const filters = JSON.stringify({ field: 'ownerCopy', operator: 'equal', value: ANN });
      const ctx = context({ query: { 'fields[orders]': 'id,ownerCopy', filters } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ attributes: { ownerCopy: ANN } }] });
    });

    it('should serve a primary key that is a reference as it is stored', async () => {
      const { services, dataSource, context } = setup();
      const { fields } = dataSource.getCollection('orders').schema;
      (fields.id as ColumnSchema).references = [to('people')];
      const ctx = context({ query: { 'fields[orders]': 'id' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ id: '1' }] });
    });

    it('should hide every key when the collection does not serve what they are compared with', async () => {
      const { services, dataSource, context } = setup({ order: { friends: [ANN, EVE] } });
      const people = dataSource.getCollection('people');
      delete people.schema.fields.id;
      const ctx = context({ query: { 'fields[orders]': 'id,friends' } });

      await new List(services, options, dataSource, 'orders').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ data: [{ attributes: { friends: [] } }] });
      expect(people.list).not.toHaveBeenCalled();
    });

    it('should serve every key when the scope does not apply to related records', async () => {
      const order = { friends: [ANN, EVE], meta: { note: 'n', owner: EVE } };

      expect(await list(order, false)).toEqual(order);
    });

    it('should serve only the keys in scope of a record read by id', async () => {
      const { services, dataSource, context } = setup({ order: { friends: [ANN, EVE] } });
      const ctx = context({ query: { 'fields[orders]': 'id,friends' }, params: { id: '1' } });

      await new Get(services, options, dataSource, 'orders').handleGet(ctx);

      expect(ctx.response.body).toMatchObject({ data: { attributes: { friends: [ANN] } } });
    });

    it('should not serve a related record the foreign key of a relation led elsewhere', async () => {
      const { services, dataSource, context } = setup();
      const { fields } = dataSource.getCollection('orders').schema;
      (fields.ownerCopy as ColumnSchema).references = [{ ...to('tags'), isForeignKey: true }];
      fields.owner = factories.manyToOneSchema.build({
        foreignCollection: 'people',
        foreignKey: 'ownerCopy',
      });
      jest
        .spyOn(dataSource.getCollection('shops'), 'list')
        .mockResolvedValue([{ id: 9, order: { id: 1, ownerCopy: EVE } }]);
      const ctx = context({ query: { 'fields[shops]': 'id,order', 'fields[order]': 'ownerCopy' } });

      await new List(services, options, dataSource, 'shops').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ included: [{ attributes: { ownerCopy: null } }] });
    });

    it('should serve only the keys in scope of a related record', async () => {
      const { services, dataSource, context } = setup();
      jest
        .spyOn(dataSource.getCollection('shops'), 'list')
        .mockResolvedValue([{ id: 9, order: { id: 1, friends: [EVE, ANN] } }]);
      const ctx = context({ query: { 'fields[shops]': 'id,order', 'fields[order]': 'friends' } });

      await new List(services, options, dataSource, 'shops').handleList(ctx);

      expect(ctx.response.body).toMatchObject({ included: [{ attributes: { friends: [ANN] } }] });
    });

    it('should ask for the keys of a page once', async () => {
      const { services, dataSource, context } = setup({
        order: { friends: [ANN, EVE], meta: { owner: EVE } },
      });
      await new List(services, options, dataSource, 'orders').handleList(
        context({ query: { 'fields[orders]': 'id,friends,meta' } }),
      );

      const people = dataSource.getCollection('people').list as jest.Mock;

      expect(people).toHaveBeenCalledTimes(1);
      expect(people.mock.calls[0][1].conditionTree.toPlainObject()).toEqual({
        aggregator: 'And',
        conditions: [
          { field: 'id', operator: 'In', value: [ANN, EVE] },
          { field: 'country', operator: 'Equal', value: 'FR' },
        ],
      });
    });
  });

  describe('querying', () => {
    const count = async (query: Record<string, unknown>, scoped = true) => {
      const { services, dataSource, context, orders } = setup({ scoped });
      await new Count(services, options, dataSource, 'orders').handleCount(context({ query }));

      return orders;
    };

    const filters = (field: string, operator: string, value?: unknown) => ({
      filters: JSON.stringify({ field, operator, value }),
    });

    it('should refuse a filter comparing a column that can hold hidden keys', async () => {
      await expect(count(filters('roles', 'equal', { boss: EVE }))).rejects.toThrow(
        new ForbiddenError(
          "You cannot filter on 'roles': your scope hides some of the records it refers to.",
        ),
      );
    });

    const expectCountWith = (orders: Collection, leaf: Record<string, unknown>) => {
      expect(orders.aggregate).toHaveBeenCalledTimes(1);
      const [caller, filter, aggregation] = (orders.aggregate as jest.Mock).mock.calls[0];
      expect(caller).toMatchObject({ id: 35, timezone: 'Europe/Paris' });
      expect(filter.conditionTree.toPlainObject()).toEqual(leaf);
      expect(aggregation).toMatchObject({ operation: 'Count' });
    };

    it.each([
      ['present', 'Present'],
      ['blank', 'Blank'],
      ['missing', 'Missing'],
    ])('should accept a %s filter on it', async (operator, expected) => {
      const orders = await count(filters('ownerCopy', operator));

      expectCountWith(orders, { field: 'ownerCopy', operator: expected });
    });

    it('should accept the filter when the scope does not apply to related records', async () => {
      const orders = await count(filters('roles', 'equal', { boss: EVE }), false);

      expectCountWith(orders, { field: 'roles', operator: 'Equal', value: { boss: EVE } });
    });

    it('should refuse to sort on it, and sort on a column of a collection with no scope', async () => {
      const { services, dataSource, context } = setup();
      const route = new List(services, options, dataSource, 'orders');
      const sort = (field: string) =>
        route.handleList(context({ query: { 'fields[orders]': 'id', sort: field } }));

      await expect(sort('meta')).rejects.toThrow(
        new ForbiddenError(
          "You cannot sort on 'meta': your scope hides some of the records it refers to.",
        ),
      );
      await expect(sort('labels')).resolves.toBeUndefined();
    });

    const chart = async (body: RecordData, { scoped = true, on = 'orders' } = {}) => {
      const { services, dataSource, context, orders } = setup({ scoped });
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);
      await new Chart(services, options, dataSource, on).handleChart(context({ body }));

      return orders;
    };

    it.each([
      ['grouped by the column', { type: 'Pie', aggregator: 'Count', groupByFieldName: 'friends' }],
      ['of its highest value', { type: 'Value', aggregator: 'Max', aggregateFieldName: 'meta' }],
      [
        'of a path inside it',
        { type: 'Value', aggregator: 'Max', aggregateFieldName: 'meta.owner' },
      ],
      [
        'of a name that is no column',
        { type: 'Objective', aggregator: 'Max', aggregateFieldName: 'unknown' },
      ],
    ])('should refuse a chart %s', async (_name, body) => {
      await expect(chart(body)).rejects.toThrow(ForbiddenError);
      await expect(chart(body, { scoped: false })).resolves.toBeDefined();
    });

    it('should serve a chart grouped by a column of a collection with no scope', async () => {
      const body = { type: 'Pie', aggregator: 'Count', groupByFieldName: 'labels' };

      expect((await chart(body)).aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 35, timezone: 'Europe/Paris' }),
        expect.objectContaining({ conditionTree: null }),
        expect.objectContaining({ operation: 'Count', groups: [{ field: 'labels' }] }),
      );
    });

    it('should refuse a leaderboard labelled by the column', async () => {
      const { services, dataSource, context } = setup();
      dataSource.getCollection('orders').schema.fields.shops = factories.oneToManySchema.build({
        foreignCollection: 'shops',
        originKey: 'orderId',
      });
      const body = {
        type: 'Leaderboard',
        aggregator: 'Count',
        relationshipFieldName: 'shops',
        labelFieldName: 'friends',
        limit: 5,
      };
      (services.chartHandler.getChartWithContextInjected as jest.Mock).mockResolvedValue(body);

      await expect(
        new Chart(services, options, dataSource, 'orders').handleChart(context({ body })),
      ).rejects.toThrow(
        "You cannot group a leaderboard by 'order:friends': your scope hides some of the " +
          'records it refers to.',
      );
    });
  });

  describe('saving', () => {
    const save = async (order: RecordData, attributes: RecordData, scoped = true) => {
      const { services, dataSource, context, stored, orders } = setup({ order, scoped });
      const ctx = context({
        params: { id: '1' },
        body: { data: { id: '1', type: 'orders', attributes } },
      });
      await new Update(services, options, dataSource, 'orders').handleUpdate(ctx);

      return { stored, orders, served: ctx.response.body };
    };

    const REFUSED = /^Your changes were not saved, because "\w+" holds data you cannot see/;

    it.each<[string, RecordData, RecordData]>([
      ['an object', { meta: { note: 'n', owner: EVE } }, { meta: { note: 'edited', owner: null } }],
      ['an object that is removed', { meta: { note: 'n', owner: EVE } }, { meta: null }],
      [
        'an object whose hidden key is replaced',
        { meta: { note: 'n', owner: EVE } },
        { meta: { note: 'n', owner: ANN } },
      ],
      [
        'an object that comes back without one of its properties',
        { meta: { note: 'n', label: 'a', owner: EVE } },
        { meta: { note: 'n' } },
      ],
      [
        'an element that comes back without one of its properties',
        { lines: [{ _id: 1, label: 'a', note: 'n', owner: EVE }] },
        { lines: [{ _id: 1, label: 'a' }] },
      ],
      ['a list of keys', { friends: [EVE, ANN] }, { friends: [ANN, CARL] }],
      ['a list of keys served empty', { friends: [EVE] }, { friends: [CARL] }],
      ['a list of keys that is emptied', { friends: [EVE, ANN] }, { friends: [] }],
      [
        'an element with an id',
        { lines: [{ _id: 1, label: 'a', owner: EVE }] },
        { lines: [{ _id: 1, label: 'edited' }] },
      ],
      [
        'an element that holds none, beside one that does',
        { lines: [{ label: 'a', owner: EVE }, { label: 'b' }] },
        { lines: [{ label: 'a' }, { label: 'edited' }] },
      ],
      [
        'an element that is added',
        { lines: [{ label: 'a', owner: EVE }] },
        { lines: [{ label: 'a' }, { label: 'new' }] },
      ],
      [
        'an element that is removed',
        { lines: [{ label: 'a', owner: EVE }, { label: 'b' }] },
        { lines: [{ label: 'b' }] },
      ],
      [
        'elements that are reordered',
        { lines: [{ label: 'a', owner: EVE }, { label: 'b' }] },
        { lines: [{ label: 'b' }, { label: 'a' }] },
      ],
      ['a map', { roles: { boss: EVE, peer: ANN } }, { roles: { peer: CARL } }],
      [
        'a kind, on the object holding the key',
        { events: [{ _id: 'a', kind: 'Owned', owner: EVE }] },
        { events: [{ _id: 'a', kind: 'Bare' }] },
      ],
      ['something other than a list', { friends: [EVE, ANN] }, { friends: ANN }],
      [
        'the id of an element',
        { lines: [{ _id: 1, label: 'a', owner: EVE }] },
        { lines: [{ _id: 2, label: 'a' }] },
      ],
    ])('should refuse, saving nothing, a change to %s', async (_name, order, attributes) => {
      const { services, dataSource, context, orders } = setup({ order });

      await expect(
        new Update(services, options, dataSource, 'orders').handleUpdate(
          context({
            params: { id: '1' },
            body: {
              data: { id: '1', type: 'orders', attributes: { note: 'edited', ...attributes } },
            },
          }),
        ),
      ).rejects.toThrow(attributes.friends === ANN ? ValidationError : REFUSED);
      expect(orders.update).not.toHaveBeenCalled();
    });

    it.each<[string, RecordData, RecordData]>([
      ['is not sent', { friends: [EVE] }, {}],
      [
        'comes back as it was served',
        { meta: { note: 'n', owner: EVE, lines: [{ label: 'a', owner: BOB }] } },
        { meta: { note: 'n', owner: null, lines: [{ label: 'a' }] } },
      ],
      [
        'comes back without the ids of its elements',
        { lines: [{ _id: 1, label: 'a', owner: EVE }] },
        { lines: [{ label: 'a', owner: null }] },
      ],
      [
        'comes back with its numbers as texts',
        { stock: [{ owner: EVE, quantity: 5 }] },
        { stock: [{ quantity: '5' }] },
      ],
      ['shows nothing and comes back empty', { meta: { owner: EVE } }, { meta: null }],
      ['is a list served empty, sent back so', { friends: [EVE] }, { friends: [] }],
      ['is the key itself, sent back empty', { ownerCopy: EVE }, { ownerCopy: null }],
    ])(
      'should save the other fields, leaving as it is one with a hidden key that %s',
      async (_name, order, attributes) => {
        const { stored, orders } = await save(order, { note: 'edited', ...attributes });

        expect(stored).toEqual({ id: 1, ...order, note: 'edited' });
        expect(orders.update).toHaveBeenCalledWith(
          expect.objectContaining({ id: 35, timezone: 'Europe/Paris' }),
          expect.objectContaining({
            conditionTree: expect.objectContaining({ field: 'id', operator: 'Equal', value: 1 }),
          }),
          { note: 'edited' },
        );
      },
    );

    it('should save nothing when all that is sent came back as it was served', async () => {
      const { orders, served } = await save({ friends: [EVE, ANN] }, { friends: [ANN] });

      expect(orders.update).not.toHaveBeenCalled();
      expect(served).toMatchObject({ data: { attributes: { friends: [ANN] } } });
    });

    it.each<[string, RecordData, RecordData]>([
      [
        'an object whose key is in scope',
        { meta: { note: 'n', owner: ANN } },
        { meta: { note: 'edited', owner: null } },
      ],
      [
        'an object with an empty text in the place of its key',
        { meta: { note: 'n', owner: '' } },
        { meta: { note: 'edited', owner: '' } },
      ],
      ['a list whose keys are in scope', { friends: [ANN] }, { friends: [ANN, CARL] }],
      ['a key in scope that is emptied', { ownerCopy: ANN }, { ownerCopy: null }],
      ['a hidden key that is replaced', { ownerCopy: EVE }, { ownerCopy: ANN }],
    ])('should save %s as it is sent', async (_name, order, attributes) => {
      const { stored } = await save(order, attributes);

      expect(stored).toEqual({ id: 1, ...attributes });
    });

    it('should not serve the hidden keys a hook puts in a record created', async () => {
      const { services, dataSource, context, orders } = setup();
      jest.spyOn(orders, 'create').mockResolvedValue([{ id: 1, note: 'n', friends: [EVE, ANN] }]);
      const ctx = context({ body: { data: { type: 'orders', attributes: { note: 'n' } } } });

      await new Create(services, options, dataSource, 'orders').handleCreate(ctx);

      expect(ctx.response.body).toMatchObject({
        data: { attributes: { note: 'n', friends: [ANN] } },
      });
    });

    it('should not serve the foreign key a hook puts in a record created', async () => {
      const { services, dataSource, context, orders } = setup();
      const { fields } = orders.schema;
      fields.owner = factories.manyToOneSchema.build({
        foreignCollection: 'people',
        foreignKey: 'ownerCopy',
      });
      delete (fields.ownerCopy as ColumnSchema).references;
      jest.spyOn(orders, 'create').mockResolvedValue([{ id: 1, note: 'n', ownerCopy: EVE }]);
      const ctx = context({ body: { data: { type: 'orders', attributes: { note: 'n' } } } });

      await new Create(services, options, dataSource, 'orders').handleCreate(ctx);

      expect(ctx.response.body).toMatchObject({
        data: { attributes: { note: 'n', ownerCopy: null } },
      });
      expect(orders.list).not.toHaveBeenCalled();
    });

    it('should answer with the id alone when the keys of a record created cannot be looked up', async () => {
      const { services, dataSource, context, orders } = setup();
      jest.spyOn(orders, 'create').mockResolvedValue([{ id: 1, note: 'n', friends: [EVE] }]);
      jest.spyOn(dataSource.getCollection('people'), 'list').mockRejectedValue(new Error('down'));
      const logger = jest.spyOn(options, 'logger');
      const ctx = context({ body: { data: { type: 'orders', attributes: { note: 'n' } } } });

      await new Create(services, options, dataSource, 'orders').handleCreate(ctx);

      expect(ctx.response.body).toMatchObject({ data: { id: '1', attributes: { id: 1 } } });
      expect(JSON.stringify(ctx.response.body)).not.toContain(EVE);
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Failed to read the scopes of the record 1 created in orders',
        new Error('down'),
      );
    });

    it('should not create a record when the scopes cannot be read', async () => {
      const { services, dataSource, context, orders } = setup();
      jest.spyOn(services.authorization, 'getHistoryScopes').mockRejectedValue(new Error('down'));
      const ctx = context({ body: { data: { type: 'orders', attributes: { note: 'n' } } } });

      await expect(
        new Create(services, options, dataSource, 'orders').handleCreate(ctx),
      ).rejects.toThrow('down');
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('should save what is sent when the scope does not apply to related records', async () => {
      const { orders } = await save({ friends: [EVE, ANN] }, { friends: [ANN] }, false);

      expect(orders.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 35, timezone: 'Europe/Paris' }),
        expect.objectContaining({
          conditionTree: expect.objectContaining({ field: 'id', operator: 'Equal', value: 1 }),
        }),
        { friends: [ANN] },
      );
    });

    it('should answer when the record is gone', async () => {
      const { orders, services, dataSource, context } = setup();
      jest.spyOn(orders, 'list').mockResolvedValue([]);
      const attributes = { friends: [ANN] };
      const ctx = context({
        params: { id: '1' },
        body: { data: { id: '1', type: 'orders', attributes } },
      });

      await new Update(services, options, dataSource, 'orders').handleUpdate(ctx);

      expect(orders.update).toHaveBeenCalledTimes(1);
      expect(orders.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 35 }),
        expect.objectContaining({
          conditionTree: expect.objectContaining({ field: 'id', operator: 'Equal', value: 1 }),
        }),
        attributes,
      );
      expect(ctx.response.body).toMatchObject({ data: null });
    });

    it('should refuse to edit a list holding the key of no record', async () => {
      const { orders, services, dataSource, context } = setup({
        order: { friends: ['gone', ANN] },
      });
      const attributes = { friends: [ANN, CARL] };
      const update = new Update(services, options, dataSource, 'orders').handleUpdate(
        context({ params: { id: '1' }, body: { data: { id: '1', type: 'orders', attributes } } }),
      );

      await expect(update).rejects.toThrow(
        'Your changes were not saved, because "friends" holds data you cannot see or that no ' +
          'longer exists, so you cannot edit it. Ask someone with more access.',
      );
      expect(orders.update).not.toHaveBeenCalled();
    });

    it('should leave a hidden binary key as it is when it comes back empty', async () => {
      const { orders, services, dataSource, context } = setup({ order: {} });
      jest
        .spyOn(orders, 'list')
        .mockResolvedValue([{ id: 1, ownerCopy: Buffer.from('0aff', 'hex') }]);
      await new Update(services, options, dataSource, 'orders').handleUpdate(
        context({
          params: { id: '1' },
          body: { data: { id: '1', type: 'orders', attributes: { ownerCopy: null } } },
        }),
      );

      expect(orders.update).not.toHaveBeenCalled();
    });

    describe('one element of a list', () => {
      const saveElement = async (
        order: RecordData,
        field: string,
        index: number,
        attributes: unknown,
      ) => {
        const { services, dataSource, context, stored } = setup({ order });
        await new UpdateField(services, options, dataSource, 'orders').handleUpdate(
          context({ params: { id: '1', field, index }, body: { data: { attributes } } }),
        );

        return stored[field];
      };

      it.each<[string, RecordData, string, unknown]>([
        ['a list of keys', { friends: [EVE, ANN] }, 'friends', CARL],
        [
          'a list of objects',
          { lines: [{ label: 'a' }, { label: 'b', owner: EVE }] },
          'lines',
          { label: 'edited' },
        ],
      ])(
        'should refuse to change it in %s with a hidden key',
        async (_name, order, field, attributes) => {
          const before = structuredClone(order);

          await expect(saveElement(order, field, 0, attributes)).rejects.toThrow(REFUSED);
          expect(order).toEqual(before);
        },
      );

      it('should save it in a list whose keys are in scope', async () => {
        const lines = [{ label: 'a', owner: ANN }, { label: 'b' }];

        expect(await saveElement({ lines }, 'lines', 1, { label: 'edited' })).toEqual([
          { label: 'a', owner: ANN },
          { label: 'edited' },
        ]);
      });

      it('should add one at the end of the list', async () => {
        expect(await saveElement({ friends: [ANN] }, 'friends', 1, CARL)).toEqual([ANN, CARL]);
      });

      it('should refuse a place past the end of the list', async () => {
        await expect(saveElement({ friends: [ANN] }, 'friends', 2, CARL)).rejects.toThrow(
          "Field 'friends' is too short",
        );
      });
    });
  });
});
