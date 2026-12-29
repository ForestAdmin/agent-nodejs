import type {
  Collection,
  ColumnSchema,
  DataSource,
  Operator,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { BusinessError, ForbiddenError, ValidationError } from '@forestadmin/datasource-toolkit';
import { createMockContext } from '@shopify/jest-koa-mocks';
import { HttpError } from 'koa';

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
const WITHHELD =
  'Your changes could not be saved. The reason is not shown, because it may name data you cannot see.';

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
              references: [{ ...to('people', 'owner'), kindFields: [{ name: 'kind', depth: 1 }] }],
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
      expect(files.mock.calls[0][1].conditionTree).toMatchObject({
        conditions: [
          {
            field: 'id',
            operator: 'In',
            value: [Buffer.from('0aff', 'hex'), Buffer.from('0bff', 'hex')],
          },
          { field: 'country', operator: 'Equal', value: 'FR' },
        ],
      });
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

    it.each([
      [
        'an object',
        { meta: { note: 'n', owner: EVE } },
        { meta: { note: 'edited', owner: null } },
        { meta: { note: 'edited', owner: EVE } },
      ],
      [
        'a list of keys, in place',
        { friends: [EVE, ANN, BOB] },
        { friends: [ANN, CARL] },
        { friends: [EVE, ANN, BOB, CARL] },
      ],
      ['a list served empty', { friends: [EVE] }, { friends: [] }, { friends: [EVE] }],
      ['a list emptied', { friends: [EVE, ANN] }, { friends: null }, { friends: [EVE] }],
      [
        'elements with no id, sent back unchanged',
        { meta: { note: 'n', lines: [{ label: 'a', owner: EVE }, { label: 'b' }] } },
        { meta: { note: 'edited', lines: [{ label: 'a', owner: null }, { label: 'b' }] } },
        { meta: { note: 'edited', lines: [{ label: 'a', owner: EVE }, { label: 'b' }] } },
      ],
      [
        'elements with the same id',
        {
          lines: [
            { _id: 1, label: 'a', owner: EVE },
            { _id: 1, label: 'b', owner: BOB },
          ],
        },
        {
          lines: [
            { _id: 1, label: 'a', owner: null },
            { _id: 1, label: 'b', owner: null },
          ],
        },
        {
          lines: [
            { _id: 1, label: 'a', owner: EVE },
            { _id: 1, label: 'b', owner: BOB },
          ],
        },
      ],
      [
        'an element, but not of its copy',
        { lines: [{ _id: 1, label: 'a', owner: EVE }] },
        {
          lines: [
            { _id: 1, label: 'a', owner: null },
            { _id: 1, label: 'a', owner: null },
          ],
        },
        {
          lines: [
            { _id: 1, label: 'a', owner: EVE },
            { _id: 1, label: 'a', owner: null },
          ],
        },
      ],
      [
        'an element whose id is hidden',
        { products: [{ _id: EVE, quantity: 1 }] },
        { products: [{ _id: null, quantity: 1 }] },
        { products: [{ _id: EVE, quantity: 1 }] },
      ],
      [
        'an element whose id is hidden and left out',
        { tree: { children: [{ _id: EVE, owner: BOB, quantity: 1 }] } },
        { tree: { children: [{ owner: null, quantity: 1 }] } },
        { tree: { children: [{ _id: EVE, owner: BOB, quantity: 1 }] } },
      ],
      [
        'a map',
        { roles: { boss: EVE, peer: ANN } },
        { roles: { boss: null, peer: CARL } },
        { roles: { boss: EVE, peer: CARL } },
      ],
      [
        'elements with an id, reordered',
        {
          lines: [
            { _id: 1, owner: EVE },
            { _id: 2, owner: BOB },
          ],
        },
        {
          lines: [
            { _id: 2, owner: null },
            { _id: 1, owner: null },
          ],
        },
        {
          lines: [
            { _id: 2, owner: BOB },
            { _id: 1, owner: EVE },
          ],
        },
      ],
      [
        'an object that shows nothing',
        { meta: { owner: EVE } },
        { meta: null },
        { meta: { owner: EVE } },
      ],
      ['another field', { friends: [EVE] }, { note: 'edited' }, { friends: [EVE], note: 'edited' }],
    ])('should keep the hidden keys of %s', async (_name, order, sent, expected) => {
      const { stored } = await save(order, sent);

      expect(stored).toEqual({ id: 1, ...expected });
    });

    it.each([
      [
        'a key replaced in an object',
        { meta: { note: 'n', owner: EVE } },
        { meta: { note: 'n', owner: ANN } },
        { meta: { note: 'n', owner: ANN } },
      ],
      [
        'an object that is removed',
        { meta: { note: 'n', owner: EVE } },
        { meta: null },
        { meta: null },
      ],
      [
        'a computed column that is emptied',
        { ownerCopy: EVE },
        { ownerCopy: null },
        { ownerCopy: null },
      ],
      [
        'an entry removed from a map',
        { tree: { children: { one: { note: 'n', owner: EVE }, two: { note: 'm' } } } },
        { tree: { children: { two: { note: 'm' } } } },
        { tree: { children: { two: { note: 'm' } } } },
      ],
      [
        'an object whose list is removed',
        { shelves: [{ _id: 1, note: 'm', stock: [{ _id: 2, owner: EVE }] }] },
        { shelves: [{ _id: 1, note: 'm' }] },
        { shelves: [{ _id: 1, note: 'm' }] },
      ],
    ])('should save %s as it is sent', async (_name, order, sent, expected) => {
      const { stored } = await save(order, sent);

      expect(stored).toEqual({ id: 1, ...expected });
    });

    describe('a key served now, that was not when the record was loaded', () => {
      it.each([
        [
          'left out of an object',
          { meta: { note: 'n', owner: ANN } },
          { meta: { note: 'edited' } },
          { meta: { note: 'edited', owner: ANN } },
        ],
        [
          'emptied in an object',
          { meta: { note: 'n', owner: ANN } },
          { meta: { note: 'edited', owner: null } },
          { meta: { note: 'edited', owner: null } },
        ],
        [
          'left out of rows, one of them edited, moved or removed',
          {
            products: [
              { _id: ANN, quantity: 1 },
              { _id: CARL, quantity: 2 },
            ],
            lines: [
              { _id: 1, label: 'a', owner: ANN },
              { _id: 2, label: 'b', owner: CARL },
              { _id: 3, label: 'c', owner: ANN },
            ],
          },
          { lines: [{ _id: '2', label: 'edited' }, { _id: 1, label: 'a' }, { label: 'new' }] },
          {
            lines: [
              { _id: '2', label: 'edited', owner: CARL },
              { _id: 1, label: 'a', owner: ANN },
              { label: 'new' },
            ],
          },
        ],
        [
          'with the object holding nothing else',
          { meta: { lines: [{ label: 'a', owner: EVE }], owner: ANN } },
          { meta: { lines: [{ label: 'a' }] } },
          { meta: { lines: [{ label: 'a', owner: EVE }], owner: ANN } },
        ],
        [
          'by who removed it from a map',
          { roles: { boss: ANN, peer: CARL, mate: EVE } },
          { roles: { peer: CARL } },
          { roles: { peer: CARL, mate: EVE } },
        ],
        [
          'by who emptied a map, sent as a list',
          { roles: { boss: ANN, mate: EVE } },
          { roles: [] },
          { roles: { mate: EVE } },
        ],
      ])('should save it %s', async (_name, order, attributes, expected) => {
        const { stored } = await save(order, attributes);

        expect(stored).toMatchObject(expected);
        expect(Object.keys(Object.values(expected)[0]).sort()).toEqual(
          Object.keys(stored[Object.keys(expected)[0]]).sort(),
        );
      });
    });

    it('should refuse, saving nothing, the kind changed of an object holding a hidden key', async () => {
      const events = [
        { _id: 'a', kind: 'Owned', owner: EVE },
        { _id: 'b', kind: 'Owned', owner: ANN },
      ];
      const change = (at: number) =>
        save(
          { events },
          {
            events: [{ ...events[0], owner: null }, events[1]].map((event, index) =>
              index === at ? { ...event, kind: 'Bare' } : event,
            ),
          },
        );

      await expect(change(0)).rejects.toThrow('because you changed "kind"');
      expect((await change(1)).stored.events).toEqual([events[0], { ...events[1], kind: 'Bare' }]);
    });

    it('should keep the hidden key of one element edited at its place, with no id', async () => {
      const { services, dataSource, context, stored } = setup({
        order: { lines: [EVE, BOB].map(owner => ({ label: 'a', owner })) },
      });

      await new UpdateField(services, options, dataSource, 'orders').handleUpdate(
        context({
          params: { id: '1', field: 'lines', index: 1 },
          body: { data: { attributes: { label: 'edited', owner: null } } },
        }),
      );

      expect(stored.lines).toEqual([
        { label: 'a', owner: EVE },
        { label: 'edited', owner: BOB },
      ]);
    });

    it('should refuse, saving nothing, an element edited where another one now is', async () => {
      const { services, dataSource, context, orders } = setup({
        order: { lines: [EVE, BOB].map((owner, _id) => ({ _id, label: 'a', owner })) },
      });

      await expect(
        new UpdateField(services, options, dataSource, 'orders').handleUpdate(
          context({
            params: { id: '1', field: 'lines', index: 0 },
            body: { data: { attributes: { _id: 1, label: 'edited', owner: null } } },
          }),
        ),
      ).rejects.toThrow(/^Your changes to "lines" were not saved, because another row is now/);
      expect(orders.update).not.toHaveBeenCalled();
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

    it('should serve the saved record without the keys put back', async () => {
      const { served } = await save({ friends: [EVE, ANN] }, { friends: [ANN, CARL] });

      expect(served).toMatchObject({ data: { attributes: { friends: [ANN, CARL] } } });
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

    it.each<[string, RecordData[] | null]>([
      ['one element added', [{ label: 'a' }, { label: 'b' }, { label: 'new' }]],
      ['one element removed', [{ label: 'b' }]],
      ['the list emptied', []],
      ['the list removed', null],
    ])(
      'should refuse, saving nothing, a list with no ids that would lose a hidden key: %s',
      async (_name, lines) => {
        const { services, dataSource, context, orders } = setup({
          order: {
            lines: [
              { label: 'a', owner: EVE },
              { label: 'b', owner: BOB },
            ],
          },
        });
        const attributes = { note: 'edited', lines };

        await expect(
          new Update(services, options, dataSource, 'orders').handleUpdate(
            context({
              params: { id: '1' },
              body: { data: { id: '1', type: 'orders', attributes } },
            }),
          ),
        ).rejects.toThrow(/^Your changes to "lines" were not saved, .* have no id/);
        expect(orders.update).not.toHaveBeenCalled();
      },
    );

    describe.each([
      ['a record', Update, { id: '1' }, { friends: ['zz'] }],
      ['one element', UpdateField, { id: '1', field: 'friends', index: 0 }, 'zz'],
    ])('refused for %s', (_name, Route, params, attributes) => {
      const refuse = async (error: Error) => {
        const { services, dataSource, context, orders } = setup({ order: { friends: [EVE, ANN] } });
        (orders.update as jest.Mock).mockRejectedValue(error);

        return new Route(services, options, dataSource, 'orders')
          .handleUpdate(
            context({
              params,
              body: { data: { id: '1', type: 'orders', attributes } },
            }),
          )
          .then(
            () => null,
            thrown => thrown,
          );
      };

      it.each([
        ['message', new ValidationError(`Cast failed for value "[ '${EVE}', 'zz' ]"`)],
        ['data', new BusinessError('Refused', { friends: [EVE] })],
        ['property names', new BusinessError('Refused', { [EVE]: 'refused' })],
        ['status', new ForbiddenError(`Not allowed on ${EVE}`)],
      ])('should not name in its %s a key put back', async (_part, error) => {
        const thrown = await refuse(error);

        expect(thrown).toBeInstanceOf(error.constructor);
        expect(thrown.message).toBe(WITHHELD);
        expect(thrown.data).toBeUndefined();
        expect(thrown.cause).toBe(error);
        // Written in the logs only.
        expect(thrown.stack).toBe(error.stack);
      });

      it.each([
        ['an HTTP error', { status: 422 }, HttpError.prototype],
        [
          'a business error of another copy of the toolkit',
          { isBusinessError: true, baseBusinessErrorName: 'ForbiddenError' },
          Error.prototype,
        ],
      ])('should keep what gives %s its status', async (_type, kept, prototype) => {
        const error = Object.assign(new Error(`Refused ${EVE}`), kept);

        const thrown = await refuse(Object.setPrototypeOf(error, prototype));

        expect(Object.getPrototypeOf(thrown)).toBe(prototype);
        expect(thrown).toMatchObject({
          message: WITHHELD,
          ...kept,
        });
      });

      it('should keep an error that names no key put back', async () => {
        const error = new ValidationError('Locked by accounting');

        expect(await refuse(error)).toBe(error);
      });

      it('should keep nothing else of an error that names a key put back', async () => {
        const error = Object.freeze(
          Object.assign(new Error(`Duplicate ${EVE}`), { keyValue: { friends: EVE } }),
        );

        const thrown = await refuse(error);

        expect(thrown.message).toBe(WITHHELD);
        expect(thrown.keyValue).toBeUndefined();
      });

      it('should not fail on the data of an error that holds itself', async () => {
        const data: RecordData = {};
        data.self = data;
        const error = Object.assign(new Error('Refused'), { data });

        expect(await refuse(error)).toBe(error);
      });

      it('should keep a failure one, with its cause', async () => {
        const error = new Error(`Timed out after ${EVE}`);

        const thrown = await refuse(error);

        expect(thrown).not.toBeInstanceOf(BusinessError);
        expect(thrown).toMatchObject({
          message: WITHHELD,
          cause: error,
        });
      });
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

    it('should clear a binary key', async () => {
      const { orders, services, stored, dataSource, context } = setup({
        order: {},
      });
      jest
        .spyOn(orders, 'list')
        .mockResolvedValue([{ id: 1, ownerCopy: Buffer.from('0aff', 'hex') }]);
      await new Update(services, options, dataSource, 'orders').handleUpdate(
        context({
          params: { id: '1' },
          body: { data: { id: '1', type: 'orders', attributes: { ownerCopy: null } } },
        }),
      );

      expect(orders.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 35, timezone: 'Europe/Paris' }),
        expect.objectContaining({
          conditionTree: expect.objectContaining({ field: 'id', operator: 'Equal', value: 1 }),
        }),
        { ownerCopy: null },
      );
      expect(stored).toEqual({ id: 1, ownerCopy: null });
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

      it('should count the places of the list as it was served', async () => {
        expect(await saveElement({ friends: [EVE, ANN, BOB] }, 'friends', 0, CARL)).toEqual([
          EVE,
          CARL,
          BOB,
        ]);
      });

      it('should keep the hidden keys of the element and of the others', async () => {
        const lines = [
          { label: 'a', owner: EVE },
          { label: 'b', owner: BOB },
        ];

        expect(await saveElement({ lines }, 'lines', 1, { label: 'edited', owner: null })).toEqual([
          { label: 'a', owner: EVE },
          { label: 'edited', owner: BOB },
        ]);
      });

      it('should keep a key of the element that was not served when it was loaded', async () => {
        const lines = [{ label: 'a', owner: ANN }];

        expect(await saveElement({ lines }, 'lines', 0, { label: 'edited' })).toEqual([
          { label: 'edited', owner: ANN },
        ]);
      });

      it('should add an element at the end of the list as it was served', async () => {
        expect(await saveElement({ friends: [EVE, ANN] }, 'friends', 1, CARL)).toEqual([
          EVE,
          ANN,
          CARL,
        ]);
      });

      it('should refuse a place past the end of the list as it was served', async () => {
        await expect(saveElement({ friends: [EVE, BOB] }, 'friends', 1, ANN)).rejects.toThrow(
          "Field 'friends' is too short",
        );
      });
    });
  });
});
