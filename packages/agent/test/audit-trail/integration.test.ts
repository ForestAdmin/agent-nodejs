/* eslint-disable max-classes-per-file */
import type {
  Caller,
  DataSource,
  FieldSchema,
  Filter as IFilter,
  PaginatedFilter,
  Projection,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';
import {
  BaseCollection,
  BaseDataSource,
  ConditionTreeFactory,
  Filter,
} from '@forestadmin/datasource-toolkit';

import InMemoryAuditStore from './in-memory-store';
import Agent from '../../src/agent';
import { installAuditTrailHooks as auditTrail } from '../../src/audit-trail';
import * as routes from '../../src/routes';
import * as factories from '../__factories__';

const operators = new Set(['Equal', 'In', 'NotEqual', 'GreaterThan', 'LessThan', 'Present']);

class AccountsCollection extends BaseCollection {
  private rows: RecordData[] = [];

  constructor(dataSource: BaseDataSource, name = 'accounts', idType = 'Number') {
    super(name, dataSource);

    const column = (columnType: string, isPrimaryKey = false): FieldSchema => ({
      type: 'Column',
      columnType: columnType as never,
      isPrimaryKey,
      filterOperators: operators as never,
      isSortable: true,
    });

    this.addFields({
      id: column(idType, true),
      status: column('String'),
      name: column('String'),
    });
  }

  async create(caller: Caller, data: RecordData[]): Promise<RecordData[]> {
    return data.map(datum => {
      const record = { id: this.rows.length + 1, ...datum };
      this.rows.push(record);

      return record;
    });
  }

  async list(
    caller: Caller,
    filter: PaginatedFilter,
    projection: Projection,
  ): Promise<RecordData[]> {
    const rows = filter?.conditionTree
      ? filter.conditionTree.apply(this.rows, this, caller.timezone)
      : this.rows;

    return projection.apply(rows);
  }

  async update(caller: Caller, filter: IFilter, patch: RecordData): Promise<void> {
    const target = filter?.conditionTree
      ? filter.conditionTree.apply(this.rows, this, caller.timezone)
      : this.rows;
    for (const row of target) Object.assign(row, patch);
  }

  async delete(caller: Caller, filter: IFilter): Promise<void> {
    const target = filter?.conditionTree
      ? filter.conditionTree.apply(this.rows, this, caller.timezone)
      : this.rows;
    for (const row of target) this.rows.splice(this.rows.indexOf(row), 1);
  }

  async aggregate(): Promise<never[]> {
    return [];
  }
}

const caller = (requestId: string): Caller =>
  ({
    id: 7,
    email: 'jane@forest.dev',
    role: 'admin',
    requestId,
    timezone: 'Europe/Paris',
  } as unknown as Caller);

async function buildCollection() {
  const store = new InMemoryAuditStore();
  const customizer = new DataSourceCustomizer();
  customizer.addDataSource(async () => {
    const dataSource = new BaseDataSource();
    dataSource.addCollection(new AccountsCollection(dataSource));

    return dataSource;
  });
  customizer.use(auditTrail, { store });

  const dataSource = await customizer.getDataSource(() => {});
  const collection = dataSource.getCollection('accounts');
  const matchId = (id: number) =>
    new Filter({ conditionTree: ConditionTreeFactory.matchIds(collection.schema, [[id]]) });

  return { store, collection, matchId };
}

describe('auditTrail against a real DataSourceCustomizer stack', () => {
  it('captures a create through the real hook decorator', async () => {
    const { store, collection } = await buildCollection();

    await collection.create(caller('r-create'), [{ status: 'open', name: 'Acme' }]);

    expect(store.listByRecord({ collection: 'accounts', recordId: '1' })).toEqual([
      expect.objectContaining({
        operation: 'create',
        userId: 7,
        correlationKey: 'r-create',
        previousValues: {},
        newValues: { id: 1, status: 'open', name: 'Acme' },
      }),
    ]);
  });

  it('captures an update with before/after, proving the filter-keyed snapshot works on the real stack', async () => {
    const { store, collection, matchId } = await buildCollection();
    await collection.create(caller('r-create'), [{ status: 'open', name: 'Acme' }]);

    await collection.update(caller('r-update'), matchId(1), { status: 'closed' });

    const history = store.listByRecord({ collection: 'accounts', recordId: '1' });
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({
      operation: 'update',
      correlationKey: 'r-update',
      previousValues: { status: 'open' },
      newValues: { status: 'closed' },
    });
  });

  it('captures a delete with the previous value through the real hook decorator', async () => {
    const { store, collection, matchId } = await buildCollection();
    await collection.create(caller('r-create'), [{ status: 'open', name: 'Acme' }]);

    await collection.delete(caller('r-delete'), matchId(1));

    const history = store.listByRecord({ collection: 'accounts', recordId: '1' });
    expect(history[history.length - 1]).toMatchObject({
      operation: 'delete',
      correlationKey: 'r-delete',
      previousValues: { id: 1, status: 'open', name: 'Acme' },
      newValues: {},
    });
  });

  it('groups a bulk delete (one request, N ids) under one correlation key, one row per record', async () => {
    const { store, collection } = await buildCollection();
    await collection.create(caller('r-create'), [
      { status: 'open', name: 'Acme' },
      { status: 'open', name: 'Globex' },
    ]);

    await collection.delete(caller('r-bulk-del'), new Filter({}));

    const first = store.listByRecord({ collection: 'accounts', recordId: '1' });
    const second = store.listByRecord({ collection: 'accounts', recordId: '2' });
    expect(first[first.length - 1]).toMatchObject({
      operation: 'delete',
      correlationKey: 'r-bulk-del',
      previousValues: { id: 1, status: 'open', name: 'Acme' },
      newValues: {},
    });
    expect(second[second.length - 1]).toMatchObject({
      operation: 'delete',
      correlationKey: 'r-bulk-del',
      previousValues: { id: 2, status: 'open', name: 'Globex' },
      newValues: {},
    });
  });

  it('captures updates triggered from inside a smart action', async () => {
    const store = new InMemoryAuditStore();
    const customizer = new DataSourceCustomizer();
    customizer.addDataSource(async () => {
      const dataSource = new BaseDataSource();
      dataSource.addCollection(new AccountsCollection(dataSource));

      return dataSource;
    });
    customizer.customizeCollection('accounts', accounts => {
      accounts.addAction('Mark closed', {
        scope: 'Bulk',
        execute: async context => {
          await context.collection.update(context.filter, { status: 'closed' });
        },
      });
    });
    customizer.use(auditTrail, { store });

    const dataSource = await customizer.getDataSource(() => {});
    const collection = dataSource.getCollection('accounts');
    await collection.create(caller('r-seed'), [
      { status: 'open', name: 'Acme' },
      { status: 'pending', name: 'Globex' },
    ]);

    await collection.execute(caller('r-action'), 'Mark closed', {}, new Filter({}));

    const first = store.listByRecord({ collection: 'accounts', recordId: '1' });
    const second = store.listByRecord({ collection: 'accounts', recordId: '2' });
    expect(first[first.length - 1]).toMatchObject({
      operation: 'update',
      correlationKey: 'r-action',
      previousValues: { status: 'open' },
      newValues: { status: 'closed' },
    });
    expect(second[second.length - 1]).toMatchObject({
      operation: 'update',
      correlationKey: 'r-action',
      previousValues: { status: 'pending' },
      newValues: { status: 'closed' },
    });
  });

  it('groups a bulk update under one correlation key, one row per matched record', async () => {
    const { store, collection } = await buildCollection();
    await collection.create(caller('r-create'), [
      { status: 'open', name: 'Acme' },
      { status: 'pending', name: 'Globex' },
    ]);

    await collection.update(caller('r-bulk'), new Filter({}), { status: 'closed' });

    const first = store.listByRecord({ collection: 'accounts', recordId: '1' });
    const second = store.listByRecord({ collection: 'accounts', recordId: '2' });
    expect(first[first.length - 1]).toMatchObject({
      operation: 'update',
      correlationKey: 'r-bulk',
      previousValues: { status: 'open' },
      newValues: { status: 'closed' },
    });
    expect(second[second.length - 1]).toMatchObject({
      operation: 'update',
      correlationKey: 'r-bulk',
      previousValues: { status: 'pending' },
      newValues: { status: 'closed' },
    });
  });
});

describe('auditTrail against a real agent', () => {
  class TestAgent extends Agent {
    dataSource: DataSource;

    protected override getRoutes(dataSource: DataSource) {
      this.dataSource = dataSource;

      return [];
    }

    protected override async sendSchema(): Promise<void> {
      // The schema is not what these tests are about.
    }

    protected override async remount(): Promise<void> {
      // Nothing is mounted.
    }
  }

  type Setup = {
    redact?: Record<string, string[]>;
    customize?: (agent: TestAgent) => void;
    idType?: string;
  };

  function buildAgent({ redact = {}, customize = () => {}, idType = 'Number' }: Setup = {}) {
    const store = new InMemoryAuditStore();
    const logger = jest.fn();
    const agent = new TestAgent(
      factories.forestAdminHttpDriverOptions.build({
        logger,
        auditTrail: { connectionString: 'sqlite::memory:' },
      }),
    );
    // eslint-disable-next-line @typescript-eslint/dot-notation
    Object.assign(agent['options'].auditTrail, { store, redact });

    const source = new BaseDataSource();
    source.addCollection(new AccountsCollection(source, 'accounts', idType));
    source.addCollection(new AccountsCollection(source, 'archives'));
    agent.addDataSource(async () => source);
    customize(agent);

    return { agent, store, logger };
  }

  async function startAgent(options?: Setup) {
    const { agent, store, logger } = buildAgent(options);
    await agent.start();

    const matchId = (id: unknown) =>
      new Filter({
        conditionTree: ConditionTreeFactory.matchIds(
          agent.dataSource.getCollection('accounts').schema,
          [[id as number]],
        ),
      });
    const entries = () =>
      store.listTimeline({
        collections: ['accounts', 'archives', 'added'],
        limit: 20,
        order: 'asc',
      });
    const warnings = () =>
      logger.mock.calls.filter(([level]) => level === 'Warn').map(([, message]) => message);

    return {
      agent,
      store,
      accounts: agent.dataSource.getCollection('accounts'),
      matchId,
      entries,
      warnings,
    };
  }

  async function writeEverything({ accounts, matchId }: Awaited<ReturnType<typeof startAgent>>) {
    await accounts.create(caller('r-create'), [{ status: 'open', holderName: 'Acme' }]);
    await accounts.update(caller('r-update'), matchId(1), { holderName: 'Globex' });
    await accounts.delete(caller('r-delete'), matchId(1));
  }

  const renameName = (agent: TestAgent) =>
    agent.customizeCollection('accounts', accounts => accounts.renameField('name', 'holderName'));

  it('stores a renamed field once per write, under its original name', async () => {
    const setup = await startAgent({ customize: renameName });

    await writeEverything(setup);

    expect(setup.entries()).toEqual([
      expect.objectContaining({
        operation: 'create',
        recordId: '1',
        newValues: { id: 1, status: 'open', name: 'Acme' },
      }),
      expect.objectContaining({
        operation: 'update',
        recordId: '1',
        previousValues: { name: 'Acme' },
        newValues: { name: 'Globex' },
      }),
      expect.objectContaining({
        operation: 'delete',
        recordId: '1',
        previousValues: { id: 1, status: 'open', name: 'Globex' },
      }),
    ]);
  });

  it('hands the routes the entries under the exposed names, including older ones', async () => {
    const makeRoutes = jest.spyOn(routes, 'default').mockReturnValue([]);
    const setup = await startAgent({ customize: renameName });
    await setup.accounts.create(caller('r-create'), [{ status: 'open', holderName: 'Acme' }]);
    setup.store.seed({
      ...setup.entries()[0],
      id: 2,
      newValues: { holderName: 'Stored before the original names' },
    });

    // eslint-disable-next-line @typescript-eslint/dot-notation
    Agent.prototype['getRoutes'].call(setup.agent, setup.agent.dataSource, {});
    const { store } = makeRoutes.mock.calls[0][1].auditTrail;

    expect(await store.listByRecord({ collection: 'accounts', recordId: '1' })).toEqual([
      expect.objectContaining({ newValues: { id: 1, status: 'open', holderName: 'Acme' } }),
      expect.objectContaining({ newValues: { holderName: 'Stored before the original names' } }),
    ]);
    makeRoutes.mockRestore();
  });

  it('masks a renamed field on create, update and delete when given its original name', async () => {
    const setup = await startAgent({
      customize: renameName,
      redact: { accounts: ['name'] },
    });

    await writeEverything(setup);

    expect(setup.entries()).toEqual([
      expect.objectContaining({
        operation: 'create',
        newValues: { id: 1, status: 'open', name: '[redacted]' },
      }),
      expect.objectContaining({
        operation: 'update',
        previousValues: { name: '[redacted]' },
        newValues: { name: '[redacted]' },
      }),
      expect.objectContaining({
        operation: 'delete',
        previousValues: { id: 1, status: 'open', name: '[redacted]' },
      }),
    ]);
    expect(setup.warnings()).toEqual([]);
  });

  it('follows a renamed primary key moved by an update', async () => {
    const { accounts, matchId, entries } = await startAgent({
      customize: agent =>
        agent.customizeCollection('accounts', collection => collection.renameField('id', 'ref')),
    });
    await accounts.create(caller('r-create'), [{ ref: 1, status: 'open', name: 'Acme' }]);

    await accounts.update(caller('r-update'), matchId(1), { ref: 2 });

    expect(entries()[1]).toEqual(
      expect.objectContaining({
        operation: 'update',
        status: 'done',
        recordId: '2',
        previousValues: { id: 1 },
        newValues: { id: 2 },
      }),
    );
  });

  it('does not store a removed field, even when another one takes its name', async () => {
    const setup = await startAgent({
      customize: agent =>
        agent.customizeCollection('accounts', accounts =>
          accounts
            .removeField('status')
            .renameField('name', 'status')
            .addAction('Close', {
              scope: 'Global',
              execute: async context => {
                await context.collection.update({}, { status: 'hidden', name: 'Globex' });
              },
            }),
        ),
    });
    await setup.accounts.create(caller('r-create'), [{ status: 'Acme' }]);

    await setup.accounts.execute(caller('r-action'), 'Close', {}, new Filter({}));

    expect(setup.entries()).toEqual([
      expect.objectContaining({ operation: 'create', newValues: { id: 1, name: 'Acme' } }),
      expect.objectContaining({
        operation: 'update',
        previousValues: { name: 'Acme' },
        newValues: { name: 'Globex' },
      }),
    ]);
  });

  it('audits the writes of a smart action, under its correlation key', async () => {
    const { accounts, entries } = await startAgent({
      redact: { accounts: ['name'] },
      customize: agent =>
        agent.customizeCollection('accounts', collection =>
          collection.renameField('name', 'holderName').addAction('Archive', {
            scope: 'Global',
            execute: async context => {
              await context.collection.create([{ status: 'open', name: 'Acme' }]);
              await context.collection.update({}, { status: 'closed', name: 'Globex' });
              await context.dataSource.getCollection('archives').create([{ status: 'kept' }]);
              await context.collection.delete({});
            },
          }),
        ),
    });

    await accounts.execute(caller('r-action'), 'Archive', {}, new Filter({}));

    expect(entries()).toEqual([
      expect.objectContaining({
        collection: 'accounts',
        operation: 'create',
        correlationKey: 'r-action',
        newValues: { id: 1, status: 'open', name: '[redacted]' },
      }),
      expect.objectContaining({
        collection: 'accounts',
        operation: 'update',
        correlationKey: 'r-action',
        previousValues: { status: 'open', name: '[redacted]' },
        newValues: { status: 'closed', name: '[redacted]' },
      }),
      expect.objectContaining({
        collection: 'archives',
        operation: 'create',
        correlationKey: 'r-action',
        newValues: { id: 1, status: 'kept', name: null },
      }),
      expect.objectContaining({
        collection: 'accounts',
        operation: 'delete',
        correlationKey: 'r-action',
        previousValues: { id: 1, status: 'closed', name: '[redacted]' },
      }),
    ]);
  });

  it('audits once the write of an action added on the no-code customizer', async () => {
    const { accounts, entries } = await startAgent({
      customize: agent => {
        // eslint-disable-next-line @typescript-eslint/dot-notation
        agent['customizationService'].addCustomizations = async noCode => {
          noCode.customizeCollection('accounts', collection =>
            collection.addAction('Close', {
              scope: 'Global',
              execute: async context => {
                await context.collection.update({}, { status: 'closed' });
              },
            }),
          );
        };
      },
    });
    await accounts.create(caller('r-create'), [{ status: 'open' }]);

    await accounts.execute(caller('r-nocode'), 'Close', {}, new Filter({}));

    expect(entries().filter(({ operation }) => operation === 'update')).toEqual([
      expect.objectContaining({
        correlationKey: 'r-nocode',
        previousValues: { status: 'open' },
        newValues: { status: 'closed' },
      }),
    ]);
  });

  it('does not audit a collection removed from the agent', async () => {
    const { accounts, entries } = await startAgent({
      redact: { archives: ['name'] },
      customize: agent => {
        agent.customizeCollection('accounts', collection =>
          collection.addAction('Archive', {
            scope: 'Global',
            execute: async context => {
              await context.dataSource.getCollection('archives').create([{ status: 'kept' }]);
            },
          }),
        );
        agent.removeCollection('archives');
      },
    });

    await accounts.execute(caller('r-action'), 'Archive', {}, new Filter({}));

    expect(entries()).toEqual([]);
  });

  it('stores a binary primary key in the format Forest uses', async () => {
    const { accounts, entries } = await startAgent({ idType: 'Binary' });

    await accounts.create(caller('r-create'), [{ id: 'abcd', status: 'open', name: 'Acme' }]);
    // Without a filter: the in-memory collection compares buffers by reference.
    await accounts.update(caller('r-update'), new Filter({}), { status: 'closed' });

    expect(entries()).toEqual([
      expect.objectContaining({
        recordId: 'abcd',
        newValues: { id: 'abcd', status: 'open', name: 'Acme' },
      }),
      expect.objectContaining({
        recordId: 'abcd',
        status: 'done',
        previousValues: { status: 'open' },
        newValues: { status: 'closed' },
      }),
    ]);
  });

  it('still stores one entry per write after restarts', async () => {
    const { agent, entries } = await startAgent();
    await agent.restart();
    await agent.restart();

    await agent.dataSource
      .getCollection('accounts')
      .create(caller('r-create'), [{ status: 'open', name: 'Acme' }]);

    expect(entries()).toHaveLength(1);
  });

  it('follows a rename and a collection added between two restarts', async () => {
    const { agent, entries } = await startAgent({ redact: { accounts: ['name'] } });
    const added = new BaseDataSource();
    added.addCollection(new AccountsCollection(added, 'added'));
    renameName(agent);
    agent.addDataSource(async () => added);
    await agent.restart();

    await agent.dataSource
      .getCollection('accounts')
      .create(caller('r-create'), [{ status: 'open', holderName: 'Acme' }]);
    await agent.dataSource.getCollection('added').create(caller('r-create'), [{ status: 'open' }]);

    expect(entries()).toEqual([
      expect.objectContaining({
        collection: 'accounts',
        newValues: { id: 1, status: 'open', name: '[redacted]' },
      }),
      expect.objectContaining({
        collection: 'added',
        newValues: { id: 1, status: 'open', name: null },
      }),
    ]);
  });

  it('refuses to start, again and again, while the store cannot be initialized', async () => {
    const { agent, store } = buildAgent();
    const init = jest.fn().mockRejectedValue(new Error('migration failed'));
    Object.assign(store, { init });

    await expect(agent.start()).rejects.toThrow('migration failed');
    await expect(agent.start()).rejects.toThrow('migration failed');
  });

  it('audits the write made by a customer hook', async () => {
    const { accounts, entries } = await startAgent({
      customize: agent =>
        agent.customizeCollection('accounts', collection =>
          collection.addHook('After', 'Create', async context => {
            await context.dataSource.getCollection('archives').create([{ status: 'copied' }]);
          }),
        ),
    });

    await accounts.create(caller('r-create'), [{ status: 'open', name: 'Acme' }]);

    expect(entries()).toEqual([
      expect.objectContaining({ collection: 'accounts', correlationKey: 'r-create' }),
      expect.objectContaining({
        collection: 'archives',
        operation: 'create',
        correlationKey: 'r-create',
        newValues: { id: 1, status: 'copied', name: null },
      }),
    ]);
  });

  it('warns about the redacted names which match nothing', async () => {
    const { warnings } = await startAgent({
      redact: { accounts: ['name', 'holderName', 'status', 'nmae', 'toString'], acounts: ['name'] },
      customize: agent => {
        renameName(agent);
        agent.customizeCollection('accounts', accounts => accounts.removeField('status'));
      },
    });

    expect(warnings()).toEqual([
      expect.stringContaining(
        '"holderName" of "accounts", which is renamed: use its original name "name"',
      ),
      expect.stringContaining('"nmae" of "accounts", which is not one of its columns'),
      expect.stringContaining('"toString" of "accounts", which is not one of its columns'),
      expect.stringContaining('the collection "acounts", which does not exist'),
    ]);
  });
});
