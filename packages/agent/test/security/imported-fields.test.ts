import type {
  AggregateResult,
  Aggregation,
  Caller,
  ColumnSchema,
  ColumnType,
  DataSource,
  FieldSchema,
  Operator,
  PaginatedFilter,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';
import {
  BaseCollection,
  BaseDataSource,
  ConditionTreeLeaf,
  Filter,
  ForbiddenError,
  Projection,
  ValidationError,
} from '@forestadmin/datasource-toolkit';
import { createMockContext } from '@shopify/jest-koa-mocks';

import Chart from '../../src/routes/access/chart';
import Csv from '../../src/routes/access/csv';
import Get from '../../src/routes/access/get';
import List from '../../src/routes/access/list';
import Create from '../../src/routes/modification/create';
import Update from '../../src/routes/modification/update';
import UpdateField from '../../src/routes/modification/update-field';
import AuthorizationService from '../../src/services/authorization/authorization';
import Serializer from '../../src/services/serializer';
import * as factories from '../__factories__';

type Relations = Record<string, { collection: string; from: string; to: string }>;

/** Reads and writes its rows as a database would, relations included. */
class InMemoryCollection extends BaseCollection {
  constructor(
    dataSource: DataSource,
    name: string,
    fields: Record<string, FieldSchema>,
    readonly rows: RecordData[],
    private readonly relations: Relations = {},
  ) {
    super(name, dataSource);
    this.addFields(fields);
    this.enableCount();
  }

  private load(row: RecordData): RecordData {
    return {
      ...row,
      ...Object.fromEntries(
        Object.entries(this.relations).map(([name, { collection, from, to }]) => {
          const related = this.dataSource.getCollection(collection) as InMemoryCollection;
          const found = related.rows.find(other => other[to] === row[from]);

          // Loaded with its columns only on the way back, which would never end otherwise.
          return [name, (found && (to === 'id' ? related.load(found) : found)) ?? null];
        }),
      ),
    };
  }

  private matching(caller: Caller, filter: Filter): RecordData[] {
    return this.rows.filter(
      row => filter?.conditionTree?.match(this.load(row), this, caller.timezone) ?? true,
    );
  }

  async list(caller: Caller, filter: PaginatedFilter, projection: Projection) {
    const loaded = this.matching(caller, filter).map(row => this.load(row));

    return projection.apply(filter?.sort?.apply(loaded) ?? loaded);
  }

  async create(_caller: Caller, records: RecordData[]) {
    const created = records.map((record, index) => ({ id: 100 + index, ...record }));
    this.rows.push(...created);

    return created;
  }

  async update(caller: Caller, filter: Filter, patch: RecordData) {
    this.matching(caller, filter).forEach(row => Object.assign(row, patch));
  }

  async delete() {
    throw new Error('Not used');
  }

  async aggregate(caller: Caller, filter: Filter, aggregation: Aggregation, limit?: number) {
    return aggregation.apply(
      this.matching(caller, filter).map(row => this.load(row)),
      caller.timezone,
      limit,
    ) as AggregateResult[];
  }
}

// Ann, and her company, are in the scopes. Bob and his are not.
describe('scopes on the collections a field is imported from', () => {
  const options = factories.forestAdminHttpDriverOptions.build();
  const companyKey = { path: [], foreignCollection: 'companies', foreignKeyTarget: 'id' };

  const setup = async ({
    scoped = ['customers'],
    customize = () => {},
    nested = false,
    tags = {},
    infos = {},
    score = {},
  }: {
    scoped?: string[];
    customize?: (customizer: DataSourceCustomizer) => void;
    nested?: boolean;
    tags?: Partial<ColumnSchema>;
    infos?: Partial<ColumnSchema>;
    score?: Partial<ColumnSchema>;
  } = {}) => {
    const filterOperators = new Set<Operator>([
      'Equal',
      'NotEqual',
      'In',
      'Present',
      'Missing',
      'IContains',
    ]);
    const column = (columnType: ColumnType, isPrimaryKey = false) =>
      factories.columnSchema.build({
        columnType,
        isPrimaryKey,
        filterOperators,
        isSortable: true,
      });
    const base = new BaseDataSource();

    const add = (
      ...args: ConstructorParameters<typeof InMemoryCollection> extends [unknown, ...infer Rest]
        ? Rest
        : never
    ) => {
      const collection = new InMemoryCollection(base, ...args);
      base.addCollection(collection);

      return collection;
    };

    const companies = add(
      'companies',
      {
        id: column('Number', true),
        title: column('String'),
        country: column('String'),
        code: column('String'),
        refs: { ...column(['String']), ...tags },
        agent: factories.oneToOneSchema.build({
          foreignCollection: 'customers',
          originKey: 'companyCode',
          originKeyTarget: 'code',
        }),
        contact: factories.oneToOneSchema.build({
          foreignCollection: 'customers',
          originKey: 'companyId',
          originKeyTarget: 'id',
        }),
      },
      [
        { id: 1, title: 'Acme', country: 'FR', code: 'A' },
        { id: 2, title: 'Umbrella', country: 'DE', code: 'B' },
      ],
      {
        contact: { collection: 'customers', from: 'id', to: 'companyId' },
        agent: { collection: 'customers', from: 'code', to: 'companyCode' },
      },
    );
    const customers = add(
      'customers',
      {
        id: column('Number', true),
        name: column('String'),
        tags: { ...column(['String']), ...tags },
        address: column({ city: 'String' }),
        infos: { ...column('Json'), ...infos },
        companyCode: column('String'),
        score: { ...column('Number'), ...score },
        country: column('String'),
        companyId: column('Number'),
        company: factories.manyToOneSchema.build({
          foreignCollection: 'companies',
          foreignKey: 'companyId',
        }),
      },
      [
        {
          ...{ id: 1, name: 'Ann', tags: ['a'], country: 'FR', companyId: 1 },
          ...{ companyCode: 'A', score: 5, address: { city: 'Paris' } },
        },
        {
          ...{ id: 2, name: 'Bob', tags: ['b'], country: 'DE', companyId: 2 },
          ...{ companyCode: 'B', score: 7, address: { city: 'Berlin' } },
        },
        { id: 3, name: 'Cid', tags: ['c'], country: 'FR', companyId: 2, companyCode: 'C' },
      ],
      { company: { collection: 'companies', from: 'companyId', to: 'id' } },
    );
    const orders = add(
      'orders',
      {
        id: column('Number', true),
        note: column('String'),
        customerId: column('Number'),
        buyerId: column('Number'),
        buyer: factories.manyToOneSchema.build({
          foreignCollection: 'customers',
          foreignKey: 'buyerId',
        }),
        customer: factories.manyToOneSchema.build({
          foreignCollection: 'customers',
          foreignKey: 'customerId',
        }),
        twin: factories.manyToOneSchema.build({
          foreignCollection: 'customers',
          foreignKey: 'id',
        }),
        firm: factories.manyToOneSchema.build({
          foreignCollection: 'companies',
          foreignKey: 'customerId',
        }),
        lines: factories.oneToManySchema.build({
          foreignCollection: 'lines',
          originKey: 'orderId',
          originKeyTarget: 'id',
        }),
      },
      [
        { id: 10, note: 'x', customerId: 1, buyerId: 1 },
        { id: 20, note: 'y', customerId: 2, buyerId: 1 },
        { id: 30, note: 'z', customerId: null, buyerId: 1 },
      ],
      {
        customer: { collection: 'customers', from: 'customerId', to: 'id' },
        buyer: { collection: 'customers', from: 'buyerId', to: 'id' },
        firm: { collection: 'companies', from: 'customerId', to: 'id' },
        twin: { collection: 'customers', from: 'id', to: 'id' },
      },
    );
    add(
      'lines',
      {
        id: column('Number', true),
        orderId: column('Number'),
        order: factories.manyToOneSchema.build({
          foreignCollection: 'orders',
          foreignKey: 'orderId',
        }),
      },
      [
        { id: 1, orderId: 10 },
        { id: 2, orderId: 20 },
      ],
      { order: { collection: 'orders', from: 'orderId', to: 'id' } },
    );

    const customizer = new DataSourceCustomizer();
    customizer.addDataSource(async () => base);
    customizer.customizeCollection('orders', collection =>
      collection
        .importField('customerName', { path: 'customer:name' })
        .importField('customerTags', { path: 'customer:tags' })
        .importField('customerCompanyId', { path: 'customer:companyId' })
        .importField('companyTitle', { path: 'customer:company:title' }),
    );
    customize(customizer);
    const outer = new DataSourceCustomizer();
    outer.addDataSource(customizer.getFactory());
    // As the agent does.
    const noCode = new DataSourceCustomizer({ strategy: 'NoCode' });
    noCode.addDataSource((nested ? outer : customizer).getFactory());
    const dataSource = await noCode.getDataSource(() => {});

    const client = factories.forestAdminClient.build();
    (client.permissionService.canOnCollection as jest.Mock).mockResolvedValue(true);
    (client.permissionService.canExecuteChart as jest.Mock).mockResolvedValue(true);
    (client.getScope as jest.Mock).mockImplementation(async ({ collectionName }) => {
      const field = dataSource.getCollection(collectionName).schema.fields.land
        ? 'land'
        : 'country';

      return scoped.includes(collectionName) ? { field, operator: 'equal', value: 'FR' } : null;
    });
    (client.scopeAppliesToRelatedRecords as jest.Mock).mockImplementation(
      async ({ collectionName }) => scoped.includes(collectionName),
    );
    const services = factories.forestAdminHttpDriverServices.build();
    services.authorization = new AuthorizationService(client);
    services.serializer = new Serializer();
    (services.chartHandler.getChartWithContextInjected as jest.Mock).mockImplementation(
      async ({ chartRequest }) => chartRequest,
    );

    const context = ({ query = {}, params = {}, body = undefined as unknown }) =>
      createMockContext({
        requestBody: body,
        state: { user: { id: 35, renderingId: 42, email: 'operator@domain.com' } },
        customProperties: { params, query: { timezone: 'Europe/Paris', ...query } },
      });

    const read = async (names: string, query = {}, collection = 'orders') => {
      const ctx = context({ query: { [`fields[${collection}]`]: `id,${names}`, ...query } });
      await new List(services, options, dataSource, collection).handleList(ctx);

      return (ctx.response.body as { data: { attributes: RecordData }[] }).data.map(
        ({ attributes: { id, ...served } }) => served,
      );
    };

    const filterOn = (field: string, operator: string, value: unknown = null) =>
      read(field, { filters: JSON.stringify({ field, operator, value }) });

    const chart = async (body: RecordData, collection = 'orders') => {
      const ctx = context({ body });
      await new Chart(services, options, dataSource, collection).handleChart(ctx);

      return (ctx.response.body as { data: { attributes: RecordData } }).data.attributes.value;
    };

    const update = async (id: number, attributes: RecordData, collection = 'orders') => {
      const ctx = context({
        params: { id: String(id) },
        body: { data: { id: String(id), type: collection, attributes } },
      });
      await new Update(services, options, dataSource, collection).handleUpdate(ctx);

      return (ctx.response.body as { data: { attributes: RecordData } }).data.attributes;
    };

    const create = (attributes: RecordData, relationships = {}, type = 'orders') =>
      new Create(services, options, dataSource, type).handleCreate(
        context({ body: { data: { type, attributes, relationships } } }),
      );

    return {
      ...{ dataSource, services, context, read, filterOn, chart, update, create },
      ...{ companies, customers, orders },
    };
  };

  describe('reading', () => {
    it('should serve the field empty where the record it comes from is out of scope', async () => {
      const { read } = await setup();

      expect(await read('customerName')).toEqual([
        { customerName: 'Ann' },
        { customerName: null },
        { customerName: null },
      ]);
    });

    it('should serve it as stored when no scope applies to related records', async () => {
      const { read } = await setup({ scoped: [] });

      expect(await read('customerName')).toEqual([
        { customerName: 'Ann' },
        { customerName: 'Bob' },
        { customerName: null },
      ]);
    });

    it.each([['customers'], ['companies']])(
      'should apply the scope on %s to a field imported through both',
      async scoped => {
        const { read } = await setup({ scoped: [scoped] });

        expect(await read('companyTitle')).toEqual([
          { companyTitle: 'Acme' },
          { companyTitle: null },
          { companyTitle: null },
        ]);
      },
    );

    it('should serve it empty on a record read on its own', async () => {
      const { dataSource, services, context } = await setup();
      const ctx = context({ params: { id: '20' } });
      await new Get(services, options, dataSource, 'orders').handleGet(ctx);

      expect(ctx.response.body).toMatchObject({
        data: { attributes: { note: 'y', customerName: null, companyTitle: null } },
      });
    });

    it('should export it empty', async () => {
      const { dataSource, services, context } = await setup();
      const ctx = context({
        query: {
          'fields[orders]': 'id,customerName',
          header: JSON.stringify(['id', 'name']),
          filename: 'orders',
        },
      });
      await new Csv(services, options, dataSource, 'orders').handleCsv(ctx);
      let text = '';
      for await (const chunk of ctx.response.body as AsyncIterable<string>) text += chunk;

      expect(text).toContain('10,Ann');
      expect(text).not.toContain('Bob');
    });

    it('should apply to a field of a related record', async () => {
      const { dataSource, services, context } = await setup();
      const ctx = context({
        query: { 'fields[lines]': 'id,order', 'fields[order]': 'customerName' },
      });
      await new List(services, options, dataSource, 'lines').handleList(ctx);

      expect(JSON.stringify(ctx.response.body)).toContain('Ann');
      expect(JSON.stringify(ctx.response.body)).not.toContain('Bob');
    });

    it.each([
      ['published', (customizer: DataSourceCustomizer) => customizer],
      [
        'renamed and removed',
        (customizer: DataSourceCustomizer) =>
          customizer
            .customizeCollection('customers', customers =>
              customers.renameField('companyId', 'firmId'),
            )
            .customizeCollection('companies', companies => companies.removeField('contact')),
      ],
    ])('should apply to a one-to-one relation that is %s', async (_name, customize) => {
      const { read, dataSource, services, context, customers } = await setup({
        customize: customizer => {
          customizer.customizeCollection('companies', companies =>
            companies.importField('contactName', { path: 'contact:name' }),
          );
          customize(customizer);
        },
      });

      expect(await read('contactName', {}, 'companies')).toEqual([
        { contactName: 'Ann' },
        { contactName: null },
      ]);
      await expect(
        new Update(services, options, dataSource, 'companies').handleUpdate(
          context({
            params: { id: '2' },
            body: { data: { id: '2', type: 'companies', attributes: { contactName: 'Zed' } } },
          }),
        ),
      ).rejects.toThrow(ForbiddenError);
      expect(customers.rows[1].name).toBe('Bob');
    });

    it('should apply to a field imported from an imported one', async () => {
      const { read } = await setup({
        customize: customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.importField('copy', { path: 'customerName' }),
          ),
      });

      expect(await read('copy')).toEqual([{ copy: 'Ann' }, { copy: null }, { copy: null }]);
    });

    it.each<[string, (customizer: DataSourceCustomizer) => void]>([
      [
        'its relation is removed',
        customizer =>
          customizer.customizeCollection('orders', orders => orders.removeField('customer')),
      ],
      [
        'the key of its relation is removed',
        customizer =>
          customizer.customizeCollection('orders', orders => orders.removeField('customerId')),
      ],
      [
        'what it goes through is renamed',
        customizer =>
          customizer
            .customizeCollection('orders', orders =>
              orders.renameField('customer', 'buyer').renameField('customerId', 'buyerId'),
            )
            .customizeCollection('customers', customers =>
              customers
                .renameField('id', 'code')
                .renameField('name', 'label')
                .renameField('country', 'land'),
            ),
      ],
      [
        'what it goes through is renamed, then removed',
        customizer =>
          customizer
            .customizeCollection('customers', customers =>
              customers.renameField('id', 'code').renameField('country', 'land'),
            )
            .customizeCollection('orders', orders => orders.removeField('customer')),
      ],
    ])('should still apply once %s', async (_name, customize) => {
      const { read, filterOn, update, customers } = await setup({ customize });

      expect(await read('customerName')).toEqual([
        { customerName: 'Ann' },
        { customerName: null },
        { customerName: null },
      ]);
      expect(await filterOn('customerName', 'equal', 'Bob')).toEqual([]);
      await expect(update(20, { customerName: 'Zed' })).rejects.toThrow(ForbiddenError);
      expect(customers.rows[1].name).toBe('Bob');
    });

    it('should hide every value once a collection it goes through is removed', async () => {
      const { read, filterOn, update, companies } = await setup({
        scoped: ['companies'],
        customize: customizer =>
          customizer.customizeCollection('orders', () => {}).removeCollection('customers'),
      });

      expect(await read('companyTitle,note')).toEqual([
        { note: 'x', companyTitle: null },
        { note: 'y', companyTitle: null },
        { note: 'z', companyTitle: null },
      ]);
      await expect(filterOn('companyTitle', 'equal', 'Acme')).rejects.toThrow(ForbiddenError);
      await expect(update(10, { companyTitle: 'Zed' })).rejects.toThrow(ForbiddenError);
      expect(companies.rows[0].title).toBe('Acme');
    });
  });

  describe('an imported list of keys', () => {
    const setupKeys = async (customize?: (customizer: DataSourceCustomizer) => void) => {
      const all = await setup({
        customize,
        scoped: ['companies'],
        tags: {
          references: [{ path: [], foreignCollection: 'companies', foreignKeyTarget: 'id' }],
        },
      });
      const save = (id: number, tags: string[]) =>
        all.customers.update(
          factories.caller.build(),
          new Filter({ conditionTree: new ConditionTreeLeaf('id', 'Equal', id) }),
          { tags },
        );
      await save(1, ['1', '2']);
      await save(3, ['2']);
      const tags = async () =>
        (
          await all.customers.list(
            factories.caller.build(),
            new Filter({}),
            new Projection('id', 'tags'),
          )
        ).map(customer => customer.tags);

      return { ...all, tags };
    };

    it.each<[string, RecordData]>([
      ['alone', { customerTags: ['1'] }],
      [
        'with the key of the record it is linked to already',
        { customerId: 1, customerTags: ['1'] },
      ],
    ])('should keep the keys left out when it is sent %s', async (_, sent) => {
      const { update, tags } = await setupKeys();

      await update(10, sent);

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2']]);
    });

    it.each<[string, RecordData, RegExp]>([
      ['the key it is reached through', { customerCompanyId: 1, companyRefs: ['1'] }, /^saved$/],
      [
        'that key emptied',
        { customerCompanyId: null, companyRefs: ['1'] },
        /on the related record/,
      ],
    ])(
      'should create no record from the keys left out when sent with %s',
      async (_, sent, result) => {
        const { update, companies } = await setup({
          scoped: ['companies'],
          tags: {
            references: [{ path: [], foreignCollection: 'companies', foreignKeyTarget: 'id' }],
          },
          customize: customizer =>
            customizer.customizeCollection('orders', orders =>
              orders.importField('companyRefs', { path: 'customer:company:refs' }),
            ),
        });
        const caller = factories.caller.build();
        const first = new Filter({ conditionTree: new ConditionTreeLeaf('id', 'Equal', 1) });
        await companies.update(caller, first, { refs: ['1', '2'] });

        const answer = await update(10, sent).then(
          () => 'saved',
          error => error.message,
        );

        expect(answer).toMatch(result);
        const all = await companies.list(caller, new Filter({}), new Projection('id', 'refs'));
        expect(all.map(({ refs }) => refs)).toEqual([['1', '2'], undefined]);
      },
    );

    it.each<[string, RecordData]>([
      ['with another record to link', { customerId: 3, customerTags: ['1'] }],
      ['in the related record', { customer: { name: 'Zed', tags: ['1'] } }],
    ])('should save nothing when it is sent %s', async (_, sent) => {
      const { update, tags, read } = await setupKeys();

      await expect(update(10, sent)).rejects.toThrow(/change it on the related record itself/);

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2']]);
      expect((await read('customerName'))[0]).toEqual({ customerName: 'Ann' });
    });

    it('should save nothing when it is a Json column sent with another record to link', async () => {
      const { update, customers, orders } = await setup({
        scoped: ['companies'],
        infos: {
          references: [{ path: ['owner'], foreignCollection: 'companies', foreignKeyTarget: 'id' }],
        },
        customize: customizer =>
          customizer.customizeCollection('orders', collection =>
            collection.importField('customerInfos', { path: 'customer:infos' }),
          ),
      });

      await expect(update(10, { customerId: 3, customerInfos: { note: 'new' } })).rejects.toThrow(
        /change it on the related record itself/,
      );

      expect(customers.rows.map(({ infos }) => infos)).toEqual([undefined, undefined, undefined]);
      expect(orders.rows[0].customerId).toBe(1);
    });

    it.each<[string, RecordData, RecordData]>([
      ['its key', { customerId: 1 }, {}],
      ['its relation', {}, { customer: { data: { type: 'customers', id: '1' } } }],
    ])(
      'should create nothing when it is sent with a record linked by %s',
      async (_, key, links) => {
        const { create, tags, orders } = await setupKeys();

        await Promise.all(
          [['1'], []].map(customerTags =>
            expect(create({ ...key, customerTags }, links)).rejects.toThrow(
              /change it on the related record itself/,
            ),
          ),
        );

        expect(await tags()).toEqual([['1', '2'], ['b'], ['2']]);
        expect(orders.rows).toHaveLength(3);
      },
    );

    it('should be created with a record that owns the one it belongs to', async () => {
      const { create, tags } = await setupKeys(customizer =>
        customizer.customizeCollection('companies', companies =>
          companies.importField('agentTags', { path: 'agent:tags' }),
        ),
      );

      await create({ code: 'Z', agentTags: ['1'] }, {}, 'companies');

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2'], ['1']]);
    });

    it.each<[string, RecordData]>([
      ['null', { customerId: null }],
      ['0', { customerId: 0 }],
      ['left out', {}],
    ])('should be created with its record when the key linking it is %s', async (_, key) => {
      const { create, tags } = await setupKeys();

      await create({ ...key, customerTags: ['1'] });

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2'], ['1']]);
    });

    it('should create nothing when a record on its way is sent the key of a one-to-one relation', async () => {
      const { create, tags, companies } = await setupKeys(customizer =>
        customizer.customizeCollection('orders', orders =>
          orders
            .importField('firmCode', { path: 'firm:code' })
            .importField('firmAgentTags', { path: 'firm:agent:tags' }),
        ),
      );

      await expect(create({ firmCode: 'Z', firmAgentTags: ['1'] })).rejects.toThrow(
        /change it on the related record itself/,
      );

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2']]);
      expect(companies.rows).toHaveLength(2);
    });

    it('should create the records on its way when none is linked by the key sent', async () => {
      const { create, companies } = await setup({
        scoped: ['companies'],
        tags: {
          references: [{ path: [], foreignCollection: 'companies', foreignKeyTarget: 'id' }],
        },
        customize: customizer =>
          customizer.customizeCollection('customers', collection =>
            collection
              .addOneToOneRelation('mate', 'customers', {
                originKey: 'companyCode',
                originKeyTarget: 'companyCode',
              })
              .importField('mateRefs', { path: 'mate:company:refs' }),
          ),
      });
      companies.rows[0].refs = ['1', '2'];

      await create({ companyCode: 'A', mateRefs: ['1'] }, {}, 'customers');

      expect(companies.rows.map(({ refs }) => refs)).toEqual([['1', '2'], undefined, ['1']]);
    });

    it('should create nothing when its one-to-one relation leads to a record linked by the same key', async () => {
      const { create, companies, customers } = await setup({
        scoped: ['companies'],
        tags: {
          references: [{ path: [], foreignCollection: 'companies', foreignKeyTarget: 'id' }],
        },
        customize: customizer =>
          customizer.customizeCollection('customers', collection =>
            collection
              .addOneToOneRelation('mate', 'customers', {
                originKey: 'companyId',
                originKeyTarget: 'companyId',
              })
              .importField('mateRefs', { path: 'mate:company:refs' }),
          ),
      });
      companies.rows[0].refs = ['1', '2'];

      await expect(create({ companyId: 1, mateRefs: ['1'] }, {}, 'customers')).rejects.toThrow(
        /change it on the related record itself/,
      );

      expect(companies.rows[0].refs).toEqual(['1', '2']);
      expect(customers.rows).toHaveLength(3);
    });

    describe('when a one-to-one relation leads to a company linked by the same key', () => {
      const setupMate = () =>
        setup({
          scoped: ['companies'],
          customize: customizer =>
            customizer.customizeCollection('customers', collection =>
              collection
                .addOneToOneRelation('mate', 'customers', {
                  originKey: 'companyId',
                  originKeyTarget: 'companyId',
                })
                .importField('mateTitle', { path: 'mate:company:title' }),
            ),
        });

      it.each([
        ['with customers', 2],
        ['without any', null],
      ])('should not change one out of scope, %s', async (_, companyId) => {
        const { create, companies, customers } = await setupMate();
        customers.rows.slice(1).forEach(row => {
          row.companyId = companyId;
        });

        await expect(create({ companyId: 2, mateTitle: 'New' }, {}, 'customers')).rejects.toThrow(
          /belongs to a record you cannot see/,
        );

        expect(companies.rows[1].title).toBe('Umbrella');
        expect(customers.rows).toHaveLength(3);
      });

      it('should change one the scope allows', async () => {
        const { create, companies } = await setupMate();

        await create({ companyId: 1, mateTitle: 'New' }, {}, 'customers');

        expect(companies.rows.map(({ title }) => title)).toEqual(['New', 'Umbrella']);
      });
    });

    it('should save a key alone with another record to link', async () => {
      const { update, customers } = await setup({ scoped: ['companies'] });

      await update(10, { customerId: 3, customerCompanyId: 1 });

      expect(customers.rows.map(({ companyId }) => companyId)).toEqual([1, 2, 1]);
    });

    it('should save nothing when it is sent with the key a one-to-one relation goes by', async () => {
      const { update, tags, companies } = await setupKeys(customizer =>
        customizer.customizeCollection('companies', collection =>
          collection.importField('agentTags', { path: 'agent:tags' }),
        ),
      );

      await expect(update(1, { code: 'C', agentTags: ['1'] }, 'companies')).rejects.toThrow(
        /change it on the related record itself/,
      );

      expect(await tags()).toEqual([['1', '2'], ['b'], ['2']]);
      expect(companies.rows[0].code).toBe('A');
    });

    it('should save nothing when it is sent with a key the project removed', async () => {
      const { update, companies, customers } = await setupKeys(customizer =>
        customizer
          .customizeCollection('orders', collection =>
            collection.importField('companyRefs', { path: 'customer:company:refs' }),
          )
          .customizeCollection('customers', collection => collection.removeField('companyId')),
      );

      await expect(update(10, { customerCompanyId: 1, companyRefs: ['1'] })).rejects.toThrow(
        /change it on the related record itself/,
      );

      expect(companies.rows[0].refs).toBeUndefined();
      expect(customers.rows[0].companyId).toBe(1);
    });
  });

  describe('a foreign key whose relation is removed', () => {
    const removeBuyer = (customizer: DataSourceCustomizer) =>
      customizer.customizeCollection('orders', orders => orders.removeField('buyer'));

    it.each([
      ['customers', null],
      ['none', 2],
    ])('should be read as the relation was, with a scope on %s', async (scoped, expected) => {
      const { read, orders } = await setup({ scoped: [scoped], customize: removeBuyer });
      orders.rows[1].buyerId = 2;

      expect(await read('buyerId')).toEqual([
        { buyerId: 1 },
        { buyerId: expected },
        { buyerId: 1 },
      ]);
    });

    it.each<[string, (customizer: DataSourceCustomizer) => void]>([
      ['are published', () => {}],
      [
        'are both removed',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.removeField('customer', 'firm'),
          ),
      ],
    ])(
      'should be hidden once one of its two relations hides it, when they %s',
      async (_name, customize) => {
        const { read } = await setup({
          customize: customizer => {
            customizer.customizeCollection('orders', orders =>
              orders.importField('copy', { path: 'customerId' }),
            );
            customize(customizer);
          },
        });

        expect(await read('customerId,copy')).toEqual([
          { customerId: 1, copy: 1 },
          { customerId: null, copy: null },
          { customerId: null, copy: null },
        ]);
      },
    );

    it('should be kept when other fields are saved', async () => {
      const { update, orders } = await setup({ customize: removeBuyer });
      orders.rows[1].buyerId = 2;
      await update(20, { note: 'new', customerId: 1 });

      expect(orders.rows[1]).toMatchObject({ note: 'new', customerId: 1, buyerId: 2 });
    });

    it('should not be compared, sorted on nor charted under a scope', async () => {
      const { read, filterOn, chart } = await setup({ customize: removeBuyer });

      await expect(filterOn('buyerId', 'equal', 2)).rejects.toThrow(ForbiddenError);
      await expect(read('buyerId', { sort: 'buyerId' })).rejects.toThrow(ForbiddenError);
      await expect(
        chart({
          type: 'Pie',
          sourceCollectionName: 'orders',
          groupByFieldName: 'buyerId',
          aggregator: 'Count',
        }),
      ).rejects.toThrow(ForbiddenError);
      expect(await filterOn('buyerId', 'present')).toHaveLength(3);
    });
  });

  describe('when the relation it is imported through no longer goes by its name', () => {
    it.each<[string, (customizer: DataSourceCustomizer) => void, boolean?]>([
      [
        'another relation takes its name',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.removeField('customer').renameField('buyer', 'customer'),
          ),
      ],
      [
        'another relation takes the name it was given',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders
              .renameField('customer', 'payer')
              .removeField('customer')
              .renameField('buyer', 'payer'),
          ),
      ],
      [
        'another key takes the name of its key',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.removeField('customerId').renameField('buyerId', 'customerId'),
          ),
      ],
      [
        'it is defined again',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.addManyToOneRelation('customer', 'customers', { foreignKey: 'buyerId' }),
          ),
      ],
      [
        'it is removed from a datasource customized twice',
        customizer =>
          customizer.customizeCollection('orders', orders => orders.removeField('customer')),
        true,
      ],
    ])('should hide every value once %s', async (_name, customize, nested = false) => {
      const { read, filterOn, update, customers } = await setup({ customize, nested });

      expect(await read('customerName')).toEqual([
        { customerName: null },
        { customerName: null },
        { customerName: null },
      ]);
      await expect(filterOn('customerName', 'equal', 'Bob')).rejects.toThrow(ForbiddenError);
      await expect(update(20, { customerId: 1, customerName: 'Zed' })).rejects.toThrow(
        ForbiddenError,
      );
      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid']);
      expect(await (await setup({ customize, nested, scoped: [] })).read('customerName')).toEqual([
        { customerName: 'Ann' },
        { customerName: 'Bob' },
        { customerName: null },
      ]);
    });

    it.each<[string, (customizer: DataSourceCustomizer) => void]>([
      [
        'another field of the record it comes from takes the name of the key between them',
        customizer =>
          customizer.customizeCollection('customers', customers =>
            customers.removeField('companyCode').renameField('name', 'companyCode'),
          ),
      ],
      [
        'another field takes the name of the column it is imported from',
        customizer =>
          customizer.customizeCollection('customers', customers =>
            customers.removeField('name').renameField('companyCode', 'name'),
          ),
      ],
    ])(
      'should hide every value of one imported through a one-to-one once %s',
      async (_name, customize) => {
        const { read } = await setup({
          customize: customizer => {
            customizer.customizeCollection('companies', companies =>
              companies.importField('agentName', { path: 'agent:name' }),
            );
            customize(customizer);
          },
        });

        expect(await read('agentName', {}, 'companies')).toEqual([
          { agentName: null },
          { agentName: null },
        ]);
      },
    );

    it('should refuse to change it once another key takes the name its key was given', async () => {
      const { update, customers } = await setup({
        customize: customizer =>
          customizer.customizeCollection('orders', orders =>
            orders
              .renameField('customerId', 'payerId')
              .removeField('customerId')
              .renameField('buyerId', 'payerId'),
          ),
      });

      await expect(update(20, { payerId: 1, customerName: 'Zed' })).rejects.toThrow(ForbiddenError);
      expect(customers.rows[1].name).toBe('Bob');
    });

    it('should hide every value once one further on is defined again', async () => {
      const { read } = await setup({
        scoped: ['companies'],
        customize: customizer =>
          customizer
            // The relations of orders are read before those of customers change.
            .customizeCollection('orders', orders => orders.renameField('note', 'comment'))
            .customizeCollection('customers', customers =>
              customers
                .addField('otherId', {
                  columnType: 'Number',
                  dependencies: ['id'],
                  getValues: records => records.map(() => 1),
                })
                .replaceFieldOperator('otherId', 'In', () => ({ field: 'id', operator: 'Present' }))
                .addManyToOneRelation('company', 'companies', { foreignKey: 'otherId' }),
            ),
      });

      expect(await read('companyTitle')).toEqual([
        { companyTitle: null },
        { companyTitle: null },
        { companyTitle: null },
      ]);
    });
  });

  it('should hide every value once imported through a relation defined again', async () => {
    const { read, filterOn } = await setup({
      customize: customizer =>
        customizer.customizeCollection('orders', orders =>
          orders
            .addManyToOneRelation('customer', 'customers', { foreignKey: 'buyerId' })
            .importField('buyerName', { path: 'customer:name' }),
        ),
    });

    expect(await read('buyerName')).toEqual([
      { buyerName: null },
      { buyerName: null },
      { buyerName: null },
    ]);
    await expect(filterOn('buyerName', 'equal', 'Bob')).rejects.toThrow(ForbiddenError);
  });

  it('should apply to a record whose key is zero', async () => {
    const { read, customers, orders } = await setup({
      customize: customizer =>
        customizer.customizeCollection('orders', collection =>
          collection.importField('twinName', { path: 'twin:name' }),
        ),
    });
    customers.rows.push({ id: 0, name: 'Zoe', country: 'DE' });
    orders.rows.push({ id: 0, customerId: 0 });

    expect((await read('customerName')).pop()).toEqual({ customerName: null });
    expect((await read('twinName')).pop()).toEqual({ twinName: null });
  });

  it('should apply through each of the relations sharing a key', async () => {
    const { read } = await setup({
      scoped: ['customers', 'companies'],
      customize: customizer =>
        customizer.customizeCollection('orders', orders =>
          orders.importField('firmTitle', { path: 'firm:title' }),
        ),
    });

    expect(await read('customerName,firmTitle')).toEqual([
      { customerName: 'Ann', firmTitle: 'Acme' },
      { customerName: null, firmTitle: null },
      { customerName: null, firmTitle: null },
    ]);
  });

  it('should hide a key too once a collection it goes through is removed', async () => {
    // The key refers to customers, which have no scope here: it is hidden with its company.
    const { read } = await setup({
      scoped: ['companies'],
      customize: customizer =>
        customizer
          .customizeCollection('lines', lines =>
            lines.importField('contactId', { path: 'order:customer:company:contact:id' }),
          )
          .removeCollection('orders'),
    });

    expect(await read('contactId', {}, 'lines')).toEqual([
      { contactId: null },
      { contactId: null },
    ]);
  });

  describe('querying', () => {
    it('should match a condition on what is served', async () => {
      const { filterOn } = await setup();

      expect(await filterOn('customerName', 'equal', 'Bob')).toEqual([]);
      expect(await filterOn('customerName', 'equal', 'Ann')).toEqual([{ customerName: 'Ann' }]);
    });

    it('should refuse to sort on it', async () => {
      const { read } = await setup();

      await expect(read('customerName', { sort: '-customerName' })).rejects.toThrow(
        "You cannot sort on 'customerName'",
      );
    });

    it('should leave it out of a search', async () => {
      const { read } = await setup();

      expect(await read('customerName', { search: 'Bob' })).toEqual([]);
      expect(await (await setup({ scoped: [] })).read('customerName', { search: 'Bob' })).toEqual([
        { customerName: 'Bob' },
      ]);
    });

    it('should leave the hidden ones out of a chart', async () => {
      const { chart } = await setup();
      const value = await chart({
        type: 'Pie',
        sourceCollectionName: 'orders',
        groupByFieldName: 'customerName',
        aggregator: 'Count',
      });

      expect(value).toEqual([
        { key: 'Ann', value: 1 },
        { key: null, value: 1 },
      ]);
    });

    it.each([
      ['customerName', 'Ann'],
      ['customerId', 1],
    ])('should leave the hidden ones out of a leaderboard labelled by %s', async (label, key) => {
      const { chart } = await setup();
      const value = await chart({
        type: 'Leaderboard',
        sourceCollectionName: 'orders',
        relationshipFieldName: 'lines',
        labelFieldName: label,
        aggregator: 'Count',
        limit: 5,
      });

      expect(value).toEqual([{ key, value: 1 }]);
    });

    it('should leave the hidden ones out of what a leaderboard adds up', async () => {
      const { chart } = await setup({
        customize: customizer =>
          customizer.customizeCollection('lines', lines =>
            lines.importField('customerScore', { path: 'order:customer:score' }),
          ),
      });
      const value = await chart({
        type: 'Leaderboard',
        sourceCollectionName: 'orders',
        relationshipFieldName: 'lines',
        labelFieldName: 'note',
        aggregator: 'Sum',
        aggregateFieldName: 'customerScore',
        limit: 5,
      });

      expect(value).toEqual([{ key: 'x', value: 5 }]);
    });
  });

  describe('writing', () => {
    it('should save it on a record in scope', async () => {
      const { update, customers } = await setup();

      expect(await update(10, { customerName: 'Anna' })).toMatchObject({ customerName: 'Anna' });
      expect(customers.rows[0].name).toBe('Anna');
    });

    it('should refuse to change a record out of scope, and save nothing', async () => {
      const { update, customers, orders } = await setup();

      await expect(update(20, { note: 'new', customerName: 'Zed' })).rejects.toThrow(
        new ForbiddenError(
          'Your changes were not saved, because "customerName" belongs to a record you cannot ' +
            'see, so you cannot edit it. Ask someone with more access.',
        ),
      );
      expect(customers.rows[1].name).toBe('Bob');
      expect(orders.rows[1].note).toBe('y');
    });

    it('should leave the hidden value as it is when it is sent back empty', async () => {
      const { update, customers, orders } = await setup();
      await update(20, { note: 'new', customerName: null });
      await update(20, { customerName: null });

      expect(customers.rows[1].name).toBe('Bob');
      expect(orders.rows[1].note).toBe('new');
    });

    it.each([null, {}, { city: null }])(
      'should leave a hidden object as it is when it is sent back as %p',
      async sent => {
        const { update, customers, orders } = await setup({
          customize: customizer =>
            customizer.customizeCollection('orders', collection =>
              collection.importField('customerAddress', { path: 'customer:address' }),
            ),
        });

        await update(20, { note: 'new', customerAddress: sent });
        await expect(update(20, { customerAddress: { city: 'Rome' } })).rejects.toThrow(
          ForbiddenError,
        );

        expect(customers.rows[1].address).toEqual({ city: 'Berlin' });
        expect(orders.rows[1].note).toBe('new');
      },
    );

    it('should refuse it when the key of its hidden record is sent back empty', async () => {
      const { update, customers, orders } = await setup();

      await expect(update(20, { customerId: null, customerName: 'Zed' })).rejects.toThrow(
        ForbiddenError,
      );

      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid']);
      expect(orders.rows[1].customerId).toBe(2);
    });

    it('should create the record it is saved on when the same request unlinks one in scope', async () => {
      const { update, customers, orders } = await setup();

      await update(10, { customerId: null, customerName: 'Zed' });

      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid', 'Zed']);
      expect(orders.rows[0].customerId).toBe(customers.rows[3].id);
    });

    it('should do the same when a key whose relation is removed is sent along', async () => {
      const { update, customers, orders } = await setup({
        customize: customizer =>
          customizer.customizeCollection('orders', collection => collection.removeField('buyer')),
      });

      await update(10, { customerId: null, buyerId: 1, customerName: 'Zed' });

      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid', 'Zed']);
      expect(orders.rows[0].customerId).toBe(customers.rows[3].id);
    });

    it('should save a related record in scope sent whole along with its key', async () => {
      const { update, customers } = await setup();

      await update(10, { customerId: 1, customer: { name: 'Anna' } });

      expect(customers.rows[0].name).toBe('Anna');
    });

    it('should refuse it when a copy of the key of its hidden record is sent back empty', async () => {
      const { update, customers, orders } = await setup({
        customize: customizer =>
          customizer.customizeCollection('orders', collection =>
            collection.importField('copy', { path: 'customerId' }),
          ),
      });

      await expect(update(20, { copy: null, customerName: 'Zed' })).rejects.toThrow(ForbiddenError);

      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid']);
      expect(orders.rows[1].customerId).toBe(2);
    });

    describe('when the whole record is sent back', () => {
      const WHOLE =
        'note,customerId,buyerId,customerName,customerTags,customerCompanyId,companyTitle';

      it('should save the field changed, and leave as it is a key served empty', async () => {
        const { read, update, customers, companies, orders } = await setup();
        const before = structuredClone([customers.rows, companies.rows]);
        const [, served] = await read(WHOLE);

        const answer = await update(20, { ...served, note: 'new' });

        expect(served).toMatchObject({ note: 'y', customerId: null, customerName: null });
        expect(orders.rows[1]).toEqual({ id: 20, note: 'new', customerId: 2, buyerId: 1 });
        expect([customers.rows, companies.rows]).toEqual(before);
        expect(answer).toMatchObject({ note: 'new', customerId: null });
      });

      it('should do the same with a key whose relation is removed', async () => {
        const { read, update, customers, orders } = await setup({
          customize: customizer =>
            customizer.customizeCollection('orders', collection =>
              collection.importField('buyerName', { path: 'buyer:name' }).removeField('buyer'),
            ),
        });
        orders.rows[0].buyerId = 2;
        const [served] = await read('note,buyerId,buyerName');

        await update(10, { ...served, note: 'new' });

        expect(served).toEqual({ note: 'x', buyerId: null, buyerName: null });
        expect(orders.rows[0]).toMatchObject({ note: 'new', buyerId: 2 });
        expect(customers.rows[1].name).toBe('Bob');
      });

      it('should save nothing when no field is changed', async () => {
        const { update, orders } = await setup();
        const save = jest.spyOn(orders, 'update');

        await update(20, { customerId: null });

        expect(save).not.toHaveBeenCalled();
      });
    });

    describe('when a related record is sent with its own key empty', () => {
      const setupHiddenCompany = async (overrides = {}) => {
        const built = await setup({ scoped: ['companies'], ...overrides });
        built.customers.rows[0].companyId = 2;

        return built;
      };

      it('should refuse it, and save nothing', async () => {
        const { update, customers, orders } = await setupHiddenCompany();

        await expect(
          update(10, { note: 'new', customer: { name: 'Anna', companyId: null } }),
        ).rejects.toThrow(
          new ValidationError(
            'Your changes were not saved, because "customer:companyId" belongs to a related ' +
              'record and may hold data you cannot see. Save the other changes first, then change ' +
              'it on the related record itself, or ask someone with more access.',
          ),
        );

        expect(customers.rows[0]).toMatchObject({ name: 'Ann', companyId: 2 });
        expect(orders.rows[0].note).toBe('x');
      });

      it('should refuse it when the relation of the key is removed', async () => {
        const { update, customers } = await setupHiddenCompany({
          customize: (customizer: DataSourceCustomizer) =>
            customizer
              .customizeCollection('orders', collection => collection.removeField('companyTitle'))
              .customizeCollection('customers', collection => collection.removeField('company')),
        });

        await expect(update(10, { customer: { companyId: null } })).rejects.toThrow(
          ValidationError,
        );

        expect(customers.rows[0].companyId).toBe(2);
      });

      it('should refuse it when the key is declared without a relation', async () => {
        const { update, customers } = await setupHiddenCompany({
          score: { references: [companyKey] },
        });
        customers.rows[0].score = 2;

        await expect(update(10, { customer: { score: null } })).rejects.toThrow(ValidationError);

        expect(customers.rows[0].score).toBe(2);
      });

      it('should save the key of another record', async () => {
        const { update, customers } = await setupHiddenCompany();

        await update(10, { customer: { companyId: 1 } });

        expect(customers.rows[0].companyId).toBe(1);
      });

      it('should save it, and read nothing more, when no scope applies to related records', async () => {
        const { update, customers, orders } = await setupHiddenCompany({ scoped: [] });
        const list = jest.spyOn(orders, 'list');

        await update(10, { customer: { companyId: null } });

        expect(customers.rows[0].companyId).toBeNull();
        // To find the customer, then to answer.
        expect(list).toHaveBeenCalledTimes(2);
      });

      it('should save its other fields sent empty', async () => {
        const { update, customers } = await setupHiddenCompany({
          scoped: ['customers', 'companies'],
        });

        await update(10, { customer: { score: null } });

        expect(customers.rows[0]).toMatchObject({ score: null, companyId: 2 });
      });

      it('should leave a copy of the key as it is', async () => {
        const { update, customers } = await setupHiddenCompany();

        await update(10, { note: 'new', customerCompanyId: null });

        expect(customers.rows[0].companyId).toBe(2);
      });
    });

    describe('when a copy of a key is sent empty with the link to another record', () => {
      // Cid's company, the second one, is out of scope.
      const setupLinked = (overrides = {}) => setup({ scoped: ['companies'], ...overrides });

      it('should save the link, and leave as it is the key of a record out of scope', async () => {
        const { read, update, customers, orders } = await setupLinked();
        const [, , served] = await read('note,customerId,customerCompanyId');

        await update(30, { ...served, note: 'new', customerId: 3 });

        expect(served.customerCompanyId).toBeNull();
        expect(orders.rows[2]).toMatchObject({ note: 'new', customerId: 3 });
        expect(customers.rows[2].companyId).toBe(2);
      });

      it('should do the same when another record was linked before', async () => {
        const { update, customers, orders } = await setupLinked();

        await update(10, { customerId: 3, customerCompanyId: null });

        expect(orders.rows[0].customerId).toBe(3);
        expect(customers.rows.map(({ companyId }) => companyId)).toEqual([1, 2, 2]);
      });

      it('should do the same on a record created', async () => {
        const { create, customers, orders } = await setupLinked();

        await create({ note: 'copy', customerId: 3, customerCompanyId: null });

        expect(orders.rows[3]).toMatchObject({ note: 'copy', customerId: 3 });
        expect(customers.rows[2].companyId).toBe(2);
      });

      it('should do the same through a one-to-one relation', async () => {
        const { update, customers, companies } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer.customizeCollection('companies', collection =>
              collection.importField('agentCompanyId', { path: 'agent:companyId' }),
            ),
        });

        await update(1, { code: 'C', agentCompanyId: null }, 'companies');

        expect(companies.rows[0].code).toBe('C');
        expect(customers.rows[2].companyId).toBe(2);
      });

      it('should do the same when the relation of the key is removed', async () => {
        const { update, customers, orders } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer
              .customizeCollection('orders', collection => collection.removeField('companyTitle'))
              .customizeCollection('customers', collection => collection.removeField('company')),
        });

        await update(30, { customerId: 3, customerCompanyId: null });

        expect(orders.rows[2].customerId).toBe(3);
        expect(customers.rows[2].companyId).toBe(2);
      });

      it('should do the same when the key itself is removed', async () => {
        const { update, customers, orders } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer
              .customizeCollection('orders', collection => collection.removeField('companyTitle'))
              .customizeCollection('customers', collection => collection.removeField('companyId')),
        });

        await update(30, { customerId: 3, customerCompanyId: null });

        expect(orders.rows[2].customerId).toBe(3);
        expect(customers.rows[2].companyId).toBe(2);
      });

      it.each([false, true])(
        'should do the same through two relations, the second removed: %p',
        async isRemoved => {
          const { update, customers, dataSource } = await setupLinked({
            customize: (customizer: DataSourceCustomizer) => {
              customizer.customizeCollection('lines', collection =>
                collection.importField('companyId', { path: 'order:customer:companyId' }),
              );

              if (isRemoved) {
                customizer.customizeCollection('orders', collection =>
                  collection.removeField('customer'),
                );
              }
            },
          });
          const lines = dataSource.getCollection('lines');
          expect(lines.schema.fields.companyId).toBeDefined();
          customers.rows[0].companyId = 2;

          await update(2, { orderId: 10, companyId: null }, 'lines');

          expect(customers.rows[0].companyId).toBe(2);
        },
      );

      it('should do the same when the relation is declared on the copy', async () => {
        const { update, create, customers } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer.customizeCollection('orders', collection =>
              collection
                .importField('scoreCopy', { path: 'customer:score' })
                .addManyToOneRelation('scored', 'companies', { foreignKey: 'scoreCopy' }),
            ),
        });
        customers.rows[2].score = 2;

        await update(30, { customerId: 3, scoreCopy: null });
        await create({ customerId: 3, scoreCopy: null });
        expect(customers.rows[2].score).toBe(2);

        customers.rows[2].score = 1;
        await update(30, { customerId: 3, scoreCopy: null });
        expect(customers.rows[2].score).toBeNull();
      });

      it('should save it when the key is that of no record, the second relation removed', async () => {
        const { update, create, orders } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer
              .customizeCollection('lines', collection =>
                collection.importField('companyId', { path: 'order:customer:companyId' }),
              )
              .customizeCollection('orders', collection => collection.removeField('customer')),
        });
        const lines = orders.dataSource.getCollection('lines') as InMemoryCollection;

        await create({ orderId: 30, companyId: null }, {}, 'lines');
        await update(1, { orderId: 30, companyId: null }, 'lines');

        expect(lines.rows.map(({ orderId }) => orderId)).toEqual([30, 20, 30]);
      });

      it('should leave a key out of scope, and empty one in scope, when the copy has no relation', async () => {
        const { update, create, customers } = await setupLinked({
          score: { references: [companyKey] },
          customize: (customizer: DataSourceCustomizer) =>
            customizer.customizeCollection('orders', collection =>
              collection.importField('scoreCopy', { path: 'customer:score' }),
            ),
        });
        customers.rows[2].score = 2;

        await update(30, { customerId: 3, scoreCopy: null });
        await create({ customerId: 3, scoreCopy: null });
        expect(customers.rows[2].score).toBe(2);

        customers.rows[2].score = 1;
        await update(30, { customerId: 3, scoreCopy: null });
        expect(customers.rows[2].score).toBeNull();
      });

      it('should leave a key out of scope, and empty one in scope, when it is flattened out of an object', async () => {
        const { update, customers } = await setupLinked({
          customize: (customizer: DataSourceCustomizer) =>
            customizer.customizeCollection('orders', collection =>
              collection
                .importField('customerInfos', { path: 'customer:infos' })
                // As the flattener plugin does.
                .use(async () => {
                  const { importedFrom } = collection.schema.fields.customerInfos as ColumnSchema;

                  collection
                    .addField('customerInfos@@@companyId', {
                      columnType: 'Number',
                      dependencies: ['customerInfos'],
                      getValues: records => records.map(one => one.customerInfos?.companyId),
                      references: [companyKey],
                      ...{ importedFrom },
                    })
                    .replaceFieldWriting('customerInfos@@@companyId', companyId => ({
                      customerInfos: { companyId },
                    }));
                }),
            ),
        });
        const values = { customerId: 3, 'customerInfos@@@companyId': null };
        customers.rows[2].infos = { companyId: 2 };

        await update(30, values);
        expect(customers.rows[2].infos).toEqual({ companyId: 2 });

        customers.rows[2].infos = { companyId: 1 };
        await update(30, values);
        expect(customers.rows[2].infos).toEqual({ companyId: null });
      });

      it('should empty the key of a record in scope', async () => {
        const { update, create, customers } = await setupLinked();

        await update(30, { customerId: 1, customerCompanyId: null });
        expect(customers.rows[0].companyId).toBeNull();

        customers.rows[0].companyId = 1;
        await create({ customerId: 1, customerCompanyId: null });
        expect(customers.rows[0].companyId).toBeNull();
      });

      it('should save the key of a record in scope', async () => {
        const { update, customers } = await setupLinked();

        await update(30, { customerId: 3, customerCompanyId: 1 });

        expect(customers.rows[2].companyId).toBe(1);
      });

      it('should empty it, and read nothing more, when no scope applies to related records', async () => {
        const { update, customers, companies } = await setupLinked({ scoped: [] });
        const lists = [customers, companies].map(collection => jest.spyOn(collection, 'list'));

        await update(30, { customerId: 3, customerCompanyId: null });

        expect(customers.rows[2].companyId).toBeNull();
        expect(lists.map(list => list.mock.calls.length)).toEqual([0, 0]);
      });
    });

    describe('when many related records are sent', () => {
      const nest = (count: number): RecordData =>
        count ? { company: { title: 'New', contact: nest(count - 2) } } : { name: 'New' };

      it.each([[['companies']], [[]]])(
        'should refuse more than 50, and save nothing, with a scope on %j',
        async scoped => {
          const { update, customers, companies } = await setup({ scoped });

          await expect(update(1, nest(52), 'customers')).rejects.toThrow(
            'Your changes were not saved, because they change more than 50 related records at ' +
              'once. Save them in several times.',
          );

          expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid']);
          expect(companies.rows.map(({ title }) => title)).toEqual(['Acme', 'Umbrella']);
        },
      );

      it('should save 50', async () => {
        const { update, companies } = await setup({ scoped: ['companies'] });

        await update(1, nest(50), 'customers');

        expect(companies.rows[0].title).toBe('New');
      });
    });

    describe('when an object holding a key is imported, then split', () => {
      // The company of Cid, the second one, is out of scope.
      const setupSplit = async ({ scoped = ['companies'], isWholeRemoved = false } = {}) => {
        const all = await setup({
          scoped,
          infos: {
            columnType: { note: 'String', companyId: 'Number' },
            references: [{ ...companyKey, path: ['companyId'] }],
          },
          customize: customizer =>
            customizer.customizeCollection('orders', collection =>
              collection
                // It would hide the key of the customer too.
                .removeField('firm')
                .importField('customerInfos', { path: 'customer:infos' })
                // As the flattener plugin does.
                .use(async () => {
                  const { importedFrom } = collection.schema.fields.customerInfos as ColumnSchema;

                  (['note', 'companyId'] as const).forEach(part =>
                    collection
                      .addField(`customerInfos@@@${part}`, {
                        columnType: part === 'note' ? 'String' : 'Number',
                        dependencies: ['customerInfos'],
                        getValues: records => records.map(one => one.customerInfos?.[part]),
                        ...(part === 'companyId' && { references: [companyKey] }),
                        ...{ importedFrom },
                      })
                      .replaceFieldWriting(`customerInfos@@@${part}`, value => ({
                        customerInfos: { [part]: value },
                      })),
                  );
                  if (isWholeRemoved) collection.removeField('customerInfos');
                }),
            ),
        });
        all.customers.rows[0].infos = { note: 'a', companyId: 1 };
        all.customers.rows[2].infos = { note: 'c', companyId: 2 };
        all.orders.rows[2].customerId = 3;
        const [, , copied] = await all.read(
          'note,customerId,customerInfos@@@note,customerInfos@@@companyId',
        );

        return { ...all, copied };
      };

      it.each([false, true])(
        'should refuse to duplicate a record, and save nothing, the whole object removed: %s',
        async isWholeRemoved => {
          const { create, copied, customers, orders } = await setupSplit({ isWholeRemoved });

          await expect(create(copied)).rejects.toThrow(/ask someone with more access/);

          expect(copied).toMatchObject({
            'customerInfos@@@note': 'c',
            'customerInfos@@@companyId': null,
          });
          expect(customers.rows[2].infos).toEqual({ note: 'c', companyId: 2 });
          expect(orders.rows).toHaveLength(3);
        },
      );

      it('should duplicate a record whose related record holds no key out of scope', async () => {
        const { create, customers, orders } = await setupSplit({ isWholeRemoved: true });

        await create({ note: 'new', customerId: 1, 'customerInfos@@@note': 'a' });

        expect(orders.rows[3]).toMatchObject({ note: 'new', customerId: 1 });
        expect(customers.rows[0].infos.note).toBe('a');
      });

      it('should save a part with the link to a record that holds no key out of scope', async () => {
        const { update, customers, orders } = await setupSplit({ isWholeRemoved: true });
        orders.rows[0].customerId = 3;

        await update(10, { customerId: 1, 'customerInfos@@@note': 'new' });

        expect(orders.rows[0].customerId).toBe(1);
        expect(customers.rows[0].infos.note).toBe('new');
      });

      it('should refuse a part sent with another record to link', async () => {
        const { update, customers, orders } = await setupSplit({ isWholeRemoved: true });

        await expect(update(10, { customerId: 3, 'customerInfos@@@note': 'new' })).rejects.toThrow(
          /belongs to a related record/,
        );

        expect(customers.rows[2].infos).toEqual({ note: 'c', companyId: 2 });
        expect(orders.rows[0].customerId).toBe(1);
      });

      it('should save a part alone, with the link as it was served', async () => {
        const { update, customers } = await setupSplit({ isWholeRemoved: true });

        await update(10, { customerId: 1, 'customerInfos@@@note': 'new' });

        expect(customers.rows[0].infos.note).toBe('new');
      });

      it('should refuse to empty a part that is a key by its relation alone', async () => {
        const { update, customers } = await setup({
          scoped: ['companies'],
          infos: { columnType: { note: 'String', companyId: 'Number' } },
          customize: customizer =>
            customizer.customizeCollection('customers', collection => {
              collection
                .importField('ownInfos', { path: 'company:contact:infos' })
                .use(async () => {
                  const { importedFrom } = collection.schema.fields.ownInfos as ColumnSchema;

                  collection
                    .addField('ownInfos@@@companyId', {
                      columnType: 'Number',
                      dependencies: ['ownInfos'],
                      getValues: records => records.map(one => one.ownInfos?.companyId),
                      ...{ importedFrom },
                    })
                    .replaceFieldWriting('ownInfos@@@companyId', companyId => ({
                      ownInfos: { companyId },
                    }));
                });
              (['Equal', 'In', 'Present', 'Missing'] as const).forEach(operator =>
                collection.emulateFieldOperator('ownInfos@@@companyId', operator),
              );
              collection.addManyToOneRelation('ownFirm', 'companies', {
                foreignKey: 'ownInfos@@@companyId',
              });
            }),
        });
        customers.rows[0].infos = { note: 'a', companyId: 2 };

        await expect(update(10, { customer: { 'ownInfos@@@companyId': null } })).rejects.toThrow(
          /belongs to a related record/,
        );

        expect(customers.rows[0].infos).toEqual({ note: 'a', companyId: 2 });
      });

      it('should create a record with the one it links when no part is sent', async () => {
        const { create, customers, orders } = await setupSplit({ isWholeRemoved: true });

        await create({ note: 'new', customerId: 3 });

        expect(orders.rows[3]).toMatchObject({ note: 'new', customerId: 3 });
        expect(customers.rows[2].infos).toEqual({ note: 'c', companyId: 2 });
      });

      it('should duplicate a record when no scope applies to related records', async () => {
        const { create, copied, customers, orders } = await setupSplit({
          scoped: [],
          isWholeRemoved: true,
        });

        await create(copied);

        expect(orders.rows[3]).toMatchObject({ note: 'z', customerId: 3 });
        expect(customers.rows[2].infos).toEqual({ note: 'c', companyId: 2 });
      });
    });

    it('should link another record in place of a hidden one', async () => {
      const { update, orders } = await setup();
      await update(20, { note: 'new', customerId: 1 });

      expect(orders.rows[1]).toMatchObject({ note: 'new', customerId: 1 });
    });

    it('should unlink a record in scope', async () => {
      const { update, orders } = await setup();
      await update(10, { note: 'new', customerId: null });

      expect(orders.rows[0]).toMatchObject({ note: 'new', customerId: null });
    });

    it('should unlink any record, and read nothing more, when no scope applies to related records', async () => {
      const { update, customers, orders } = await setup({ scoped: [] });
      const lists = [customers, orders].map(collection => jest.spyOn(collection, 'list'));
      await update(20, { customerId: null });

      expect(orders.rows[1].customerId).toBeNull();
      // To answer.
      expect(lists.map(list => list.mock.calls.length)).toEqual([0, 1]);
    });

    it('should save it as before when no scope applies to related records', async () => {
      const { update, customers } = await setup({ scoped: [] });
      await update(20, { customerName: 'Zed' });

      expect(customers.rows[1].name).toBe('Zed');
    });

    it('should refuse it on a record out of scope further on', async () => {
      const { update, companies } = await setup({ scoped: ['companies'] });

      await expect(update(20, { companyTitle: 'Zed' })).rejects.toThrow(ForbiddenError);
      expect(companies.rows[1].title).toBe('Umbrella');
    });

    it('should refuse it on the record the same request links', async () => {
      const { update, customers } = await setup();

      await expect(update(10, { customerId: 2, customerName: 'Zed' })).rejects.toThrow(
        ForbiddenError,
      );
      await update(20, { customerId: 1, customerName: 'Anna' });
      expect(customers.rows.map(({ name }) => name)).toEqual(['Anna', 'Bob', 'Cid']);
    });

    it('should refuse it when an empty key is sent along, on the record that stays linked', async () => {
      const { update, create, companies } = await setup();
      const values = { customerCompanyId: null, companyTitle: 'Zed' };

      await expect(update(20, values)).rejects.toThrow(ForbiddenError);
      await expect(create({ customerId: 2, ...values })).rejects.toThrow(ForbiddenError);
      expect(companies.rows.map(({ title }) => title)).toEqual(['Acme', 'Umbrella']);
    });

    it('should refuse it when it is sent inside its record', async () => {
      const { update, customers, companies } = await setup();

      await expect(update(20, { customer: { name: 'Zed' } })).rejects.toThrow(ForbiddenError);
      await expect(update(20, { customer: { company: { title: 'Zed' } } })).rejects.toThrow(
        ForbiddenError,
      );
      await update(10, { customer: { name: 'Anna' } });
      expect(customers.rows.map(({ name }) => name)).toEqual(['Anna', 'Bob', 'Cid']);
      expect(companies.rows.map(({ title }) => title)).toEqual(['Acme', 'Umbrella']);
    });

    it('should save what is sent beside one sent back empty inside its record', async () => {
      const { update, customers, companies } = await setup({
        scoped: ['companies'],
        customize: customizer =>
          customizer.customizeCollection('customers', collection =>
            collection.importField('firm', { path: 'company:title' }),
          ),
      });
      await update(20, { note: 'new', customer: { name: 'Anna', firm: null } });
      await update(20, { customer: { firm: null } });

      await expect(update(20, { customer: { name: 'Zed', firm: 'Zed' } })).rejects.toThrow(
        ForbiddenError,
      );
      expect(customers.rows[1].name).toBe('Anna');
      expect(companies.rows[1].title).toBe('Umbrella');
    });

    it('should create the record a one-to-one leads to, whoever holds the same key', async () => {
      const { services, dataSource, context, customers } = await setup({
        customize: customizer =>
          customizer.customizeCollection('companies', companies =>
            companies.importField('agentName', { path: 'agent:name' }),
          ),
      });
      const attributes = { title: 'New', country: 'FR', code: 'B', agentName: 'Dan' };
      await new Create(services, options, dataSource, 'companies').handleCreate(
        context({ body: { data: { type: 'companies', attributes } } }),
      );

      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cid', 'Dan']);
    });

    it('should look the record up once for all the fields it holds', async () => {
      const { create, customers } = await setup();
      const list = jest.spyOn(customers, 'list');
      await create({ customerId: 1, customerName: 'Ann', customerTags: ['a'] });

      // The record linked, whether it is in the scope, then what the answer may show.
      expect(list).toHaveBeenCalledTimes(3);
    });

    it('should leave as it is a list served empty and sent back', async () => {
      const { read, update, customers, orders } = await setup({
        customize: customizer =>
          customizer.customizeCollection('orders', collection =>
            collection.addManyToOneRelation('customer', 'customers', { foreignKey: 'buyerId' }),
          ),
      });
      const [, { customerTags }] = await read('customerTags');
      await update(20, { customerTags, note: 'edited' });

      expect(orders.rows[1].note).toBe('edited');
      expect(customers.rows[1].tags).toEqual(['b']);
    });

    it('should refuse it on the record of a one-to-one relation the same request links', async () => {
      const { dataSource, services, context, customers } = await setup({
        customize: customizer =>
          customizer.customizeCollection('companies', companies =>
            companies.importField('agentName', { path: 'agent:name' }),
          ),
      });
      const updateCompany = (attributes: RecordData) =>
        new Update(services, options, dataSource, 'companies').handleUpdate(
          context({
            params: { id: '1' },
            body: { data: { id: '1', type: 'companies', attributes } },
          }),
        );

      await expect(updateCompany({ code: 'B', agentName: 'Zed' })).rejects.toThrow(ForbiddenError);
      await updateCompany({ code: 'C', agentName: 'Cyd' });
      expect(customers.rows.map(({ name }) => name)).toEqual(['Ann', 'Bob', 'Cyd']);
    });

    it('should read nothing more when no scope applies to related records', async () => {
      const { create, update, customers, orders } = await setup({ scoped: [] });
      const lists = [customers, orders].map(collection => jest.spyOn(collection, 'list'));
      await create({ customerId: 2, customerName: 'Zed' });

      expect(lists.map(list => list.mock.calls.length)).toEqual([0, 0]);
      await update(20, { customerName: 'Bob' });
      // To know which customer to change, then to answer.
      expect(lists.map(list => list.mock.calls.length)).toEqual([0, 2]);
    });

    it('should refuse it on a record the same request links through another one', async () => {
      const { update, companies } = await setup({ scoped: ['companies'] });

      await expect(update(10, { customerCompanyId: 2, companyTitle: 'Zed' })).rejects.toThrow(
        ForbiddenError,
      );
      expect(companies.rows[1].title).toBe('Umbrella');
    });

    it('should refuse to change an element of a list on a record out of scope', async () => {
      const { dataSource, services, context, customers } = await setup();
      const updateTag = (id: string) =>
        new UpdateField(services, options, dataSource, 'orders').handleUpdate(
          context({
            params: { id, field: 'customerTags', index: '0' },
            body: { data: { attributes: 'z' } },
          }),
        );

      await expect(updateTag('20')).rejects.toThrow(ForbiddenError);
      await updateTag('10');
      expect(customers.rows.map(({ tags }) => tags)).toEqual([['z'], ['b'], ['c']]);
    });

    it.each<[string, RecordData, RecordData]>([
      ['its key', { customerId: 2 }, {}],
      ['its relation', {}, { customer: { data: { type: 'customers', id: '2' } } }],
    ])('should refuse to create a record changing one linked by %s', async (_name, key, links) => {
      const { create, customers, orders } = await setup();

      await expect(create({ ...key, customerName: 'Zed' }, links)).rejects.toThrow(ForbiddenError);
      expect(orders.rows).toHaveLength(3);
      await create({ ...key, customerName: null }, links);
      expect(orders.rows).toHaveLength(4);
      expect(customers.rows[1].name).toBe('Bob');
    });

    it('should refuse to create a record changing one out of scope further on', async () => {
      const { create, companies } = await setup({ scoped: ['companies'] });

      await expect(create({ customerId: 3, companyTitle: 'Zed' })).rejects.toThrow(ForbiddenError);
      expect(companies.rows[1].title).toBe('Umbrella');
    });

    it('should create a record with the one it links', async () => {
      const { create, customers } = await setup();
      await create({ note: 'n', customerName: 'New' });
      await create({ note: 'n', customerId: 1, customerName: 'Anna' });

      expect(customers.rows.map(({ name }) => name)).toEqual(['Anna', 'Bob', 'Cid', 'New']);
    });
  });
});
