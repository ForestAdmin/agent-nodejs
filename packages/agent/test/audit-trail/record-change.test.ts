/* eslint-disable max-classes-per-file */
import type { AuditTrailRuntime } from '../../src/types';
import type { AuditedChange } from '@forestadmin/datasource-customizer';
import type { Caller, DataSource } from '@forestadmin/datasource-toolkit';

import { Filter } from '@forestadmin/datasource-toolkit';

import InMemoryAuditStore from './in-memory-store';
import Agent from '../../src/agent';
import * as factories from '../__factories__';

const caller = {
  id: 7,
  email: 'jane@forest.dev',
  firstName: 'Jane',
  lastName: 'Doe',
  requestId: 'r-action',
  timezone: 'Europe/Paris',
} as unknown as Caller;

const change = (overrides: Partial<AuditedChange> = {}): AuditedChange => ({
  collection: 'accounts',
  recordId: 1,
  before: { id: 1, status: 'active', limit: 10 },
  after: { id: 1, status: 'suspended', limit: 10 },
  ...overrides,
});

class TestAgent extends Agent {
  private dataSource: DataSource;

  protected override getRoutes(dataSource: DataSource) {
    this.dataSource = dataSource;

    return [];
  }

  protected override async sendSchema(): Promise<void> {
    // The schema is not what these tests are about.
  }

  async updateAccount(): Promise<void> {
    const accounts = this.dataSource.getCollection('accounts');
    await accounts.update(caller, new Filter({}), { status: 'closed' });
  }

  /** Builds the real stack and runs a smart action declaring `changes`. */
  async runActionRecording(...changes: AuditedChange[]): Promise<void> {
    this.addDataSource(async () =>
      factories.dataSource.buildWithCollections([
        factories.collection.build({
          name: 'accounts',
          list: jest.fn().mockResolvedValue([{ id: 1, status: 'active', limit: 10, iban: 'FR76' }]),
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.numericPrimaryKey().build(),
              status: factories.columnSchema.build(),
              limit: factories.columnSchema.build({ columnType: 'Number' }),
              iban: factories.columnSchema.build(),
              holder: factories.manyToOneSchema.build({
                foreignCollection: 'holders',
                foreignKey: 'id',
                foreignKeyTarget: 'id',
              }),
            },
          }),
        }),
        factories.collection.build({
          name: 'holders',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.numericPrimaryKey().build(),
            },
          }),
        }),
        factories.collection.build({
          name: 'removed',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.numericPrimaryKey().build(),
              taxId: factories.columnSchema.build(),
            },
          }),
        }),
        factories.collection.build({
          name: 'files',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.build({ columnType: 'Binary', isPrimaryKey: true }),
              content: factories.columnSchema.build({ columnType: 'Binary' }),
              attachments: factories.columnSchema.build({ columnType: ['Binary'] }),
            },
          }),
        }),
        factories.collection.build({
          name: 'memberships',
          schema: factories.collectionSchema.build({
            fields: {
              accountId: factories.columnSchema.numericPrimaryKey().build(),
              userId: factories.columnSchema.numericPrimaryKey().build(),
              role: factories.columnSchema.build(),
            },
          }),
        }),
      ]),
    );
    this.customizeCollection('accounts', accounts =>
      accounts.renameField('iban', 'bankAccount').addAction('Suspend', {
        scope: 'Global',
        execute: async context => {
          for (const item of changes) await context.auditTrail.record(item); // eslint-disable-line no-await-in-loop
        },
      }),
    );

    this.removeCollection('removed');

    await this.start();
    await this.dataSource.getCollection('accounts').execute(caller, 'Suspend', {}, new Filter({}));
  }
}

class TestAgentWithoutHooks extends TestAgent {
  protected override installAuditTrail(): void {
    // Like an RPC agent, whose writes are audited by the agent calling it.
  }
}

function setup(auditTrail: Partial<AuditTrailRuntime> | null = {}, AgentClass = TestAgent) {
  const store = new InMemoryAuditStore();
  const logger = jest.fn();
  const agent = new AgentClass(
    factories.forestAdminHttpDriverOptions.build({
      logger,
      auditTrail: auditTrail && { connectionString: 'sqlite::memory:' },
    }),
  );
  // eslint-disable-next-line @typescript-eslint/dot-notation
  if (auditTrail) Object.assign(agent['options'].auditTrail, { store, ...auditTrail });

  const listTimeline = () =>
    store.listTimeline({
      collections: ['accounts', 'memberships', 'removed', 'elsewhere', 'files'],
      limit: 10,
      order: 'asc',
    });

  return { agent, store, logger, listTimeline };
}

describe('context.auditTrail.record()', () => {
  it('stores only the changed fields, with the caller and the correlation key', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(change());

    expect(listTimeline()).toEqual([
      {
        id: 1,
        timestamp: expect.any(String),
        status: 'done',
        operation: 'update',
        collection: 'accounts',
        recordId: '1',
        userId: 7,
        userFirstName: 'Jane',
        userLastName: 'Doe',
        userEmail: 'jane@forest.dev',
        actionName: null,
        correlationKey: 'r-action',
        previousValues: { status: 'active' },
        newValues: { status: 'suspended' },
      },
    ]);
  });

  it('stores one entry per impacted record, whatever its collection', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(
      change(),
      change({
        collection: 'memberships',
        recordId: [1, 2],
        before: { role: 'admin' },
        after: { role: 'none' },
      }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({ collection: 'accounts', recordId: '1' }),
      expect.objectContaining({
        collection: 'memberships',
        recordId: '1|2',
        previousValues: { role: 'admin' },
        newValues: { role: 'none' },
        correlationKey: 'r-action',
      }),
    ]);
  });

  it('stores a create when there is no before', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(change({ before: null }));

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        operation: 'create',
        previousValues: {},
        newValues: { id: 1, status: 'suspended', limit: 10 },
      }),
    ]);
  });

  it('stores a delete when there is no after', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(change({ after: null }));

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        operation: 'delete',
        previousValues: { id: 1, status: 'active', limit: 10 },
        newValues: {},
      }),
    ]);
  });

  it('stores nothing when the record did not change', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(change({ after: change().before }));

    expect(listTimeline()).toEqual([]);
  });

  it('stores and redacts a renamed field under its original name', async () => {
    const { agent, listTimeline } = setup({ redact: { accounts: ['iban'] } });

    await agent.runActionRecording(change({ before: { iban: 'FR76' }, after: { iban: 'DE89' } }));

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        previousValues: { iban: '[redacted]' },
        newValues: { iban: '[redacted]' },
      }),
    ]);
  });

  it('ignores a renamed field given under its exposed name, and warns about it', async () => {
    const { agent, logger, listTimeline } = setup();

    await agent.runActionRecording(
      change({ before: { bankAccount: 'FR76' }, after: { bankAccount: 'DE89' } }),
    );

    expect(listTimeline()).toEqual([]);
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('not columns of "accounts": bankAccount.'),
    );
  });

  it('stores nothing for a collection the agent removed, and warns about it', async () => {
    const { agent, logger, listTimeline } = setup();

    await agent.runActionRecording(
      change({ collection: 'removed', before: { taxId: 'A1' }, after: { taxId: 'B2' } }),
    );

    expect(listTimeline()).toEqual([]);
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'context.auditTrail.record() is ignored: the collection "removed" was removed.',
    );
  });

  it('stores a binary id and value as the agent exposes them', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(
      change({
        collection: 'files',
        recordId: Buffer.from('abcd', 'hex') as unknown as string,
        before: { content: Buffer.from('a') },
        after: { content: Buffer.from('b') },
      }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        recordId: 'abcd',
        previousValues: { content: 'data:application/octet-stream;base64,YQ==' },
        newValues: { content: 'data:application/octet-stream;base64,Yg==' },
      }),
    ]);
  });

  it('stores a list of binary values as the agent exposes it', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(
      change({
        collection: 'files',
        recordId: 'abcd',
        before: { attachments: [Buffer.from('a')] },
        after: { attachments: [Buffer.from('a'), Buffer.from('b')] },
      }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        previousValues: { attachments: ['data:application/octet-stream;base64,YQ=='] },
        newValues: {
          attachments: [
            'data:application/octet-stream;base64,YQ==',
            'data:application/octet-stream;base64,Yg==',
          ],
        },
      }),
    ]);
  });

  it('stores as given a binary id and value the agent already exposes', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(
      change({
        collection: 'files',
        recordId: 'abcd',
        before: { content: 'data:application/octet-stream;base64,YQ==' },
        after: { content: 'data:application/octet-stream;base64,Yg==' },
      }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        recordId: 'abcd',
        previousValues: { content: 'data:application/octet-stream;base64,YQ==' },
        newValues: { content: 'data:application/octet-stream;base64,Yg==' },
      }),
    ]);
  });

  it('stores a field set from null, and one set to null', async () => {
    const { agent, listTimeline } = setup();

    await agent.runActionRecording(
      change({ before: { status: null, limit: 10 }, after: { status: 'active', limit: null } }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        operation: 'update',
        previousValues: { status: null, limit: 10 },
        newValues: { status: 'active', limit: null },
      }),
    ]);
  });

  it('lets a subclass skip the hooks and still record', async () => {
    const { agent, listTimeline } = setup({}, TestAgentWithoutHooks);

    await agent.runActionRecording(change());
    await agent.updateAccount();

    expect(listTimeline()).toEqual([
      expect.objectContaining({ newValues: { status: 'suspended' } }),
    ]);
  });

  it('ignores the fields given on one side only, and warns about them', async () => {
    const { agent, logger, listTimeline } = setup();

    await agent.runActionRecording(
      change({
        before: { status: 'active', limit: 10 },
        after: { status: 'suspended', limit: undefined },
      }),
    );

    expect(listTimeline()).toEqual([
      expect.objectContaining({
        previousValues: { status: 'active' },
        newValues: { status: 'suspended' },
      }),
    ]);
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('missing from "before" or "after": limit.'),
    );
  });

  it('ignores what is not a column of the collection, and warns about it', async () => {
    const { agent, logger, listTimeline } = setup();

    await agent.runActionRecording(
      change({ before: null, after: { status: 'active', holder: { id: 1 } } }),
    );

    expect(listTimeline()).toEqual([expect.objectContaining({ newValues: { status: 'active' } })]);
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('not columns of "accounts": holder.'),
    );
  });

  it('stores a change on a collection the agent does not expose, and warns once', async () => {
    const { agent, logger, listTimeline } = setup();

    await agent.runActionRecording(
      change({ collection: 'elsewhere' }),
      change({ collection: 'elsewhere' }),
    );

    expect(listTimeline()).toHaveLength(2);
    expect(logger.mock.calls.filter(([level]) => level === 'Warn')).toEqual([
      ['Warn', expect.stringContaining('"elsewhere", which this agent does not expose')],
    ]);
  });

  it.each([
    ['the record id is missing', { recordId: undefined }, 'missing record id'],
    ['the record id is null', { recordId: null }, 'missing record id'],
    [
      'the record id is an object',
      { recordId: { id: 1 } as unknown as number },
      'is not a key value',
    ],
    [
      'the record id is a whole document',
      {
        recordId: {
          toJSON: () => ({ id: 1, ssn: '123' }),
          toString: () => "{ id: 1, ssn: '123' }",
        } as unknown as number,
      },
      'is not a key value',
    ],
    ['the id has too many values', { recordId: [1, 2] }, 'expected 1 primary key'],
    ['the after state is undefined', { after: undefined }, 'must be given'],
    ['the before state is undefined', { before: undefined }, 'must be given'],
    ['a composite id is incomplete', { collection: 'memberships' }, 'expected 2 primary key'],
    ['both states are missing', { before: null, after: null }, 'both empty'],
  ])('logs and lets the action succeed when %s', async (_, overrides, message) => {
    const { agent, logger, listTimeline } = setup();

    await expect(agent.runActionRecording(change(overrides))).resolves.toBeUndefined();

    expect(listTimeline()).toEqual([]);
    expect(logger).toHaveBeenCalledWith('Error', expect.stringContaining(message));
  });

  it.each([
    ['an object id', { toJSON: () => '65f0' }, '65f0'],
    ['a date', new Date(0), '1970-01-01T00:00:00.000Z'],
    ['a composite key holding a boolean', [12, true], '12|true'],
  ])('stores the key value of %s', async (_, recordId, expected) => {
    const { agent, listTimeline } = setup();
    const collection = Array.isArray(recordId) ? 'memberships' : 'accounts';

    await agent.runActionRecording(
      change({
        collection,
        recordId: recordId as unknown as string,
        before: { role: 'admin', status: 'active' },
        after: { role: 'reader', status: 'closed' },
      }),
    );

    expect(listTimeline()).toEqual([expect.objectContaining({ recordId: expected })]);
  });

  it('logs the reason when an invalid change has a bigint id', async () => {
    const { agent, logger } = setup();

    await agent.runActionRecording(
      change({ recordId: BigInt(42) as unknown as number, after: undefined }),
    );

    expect(logger).toHaveBeenCalledWith(
      'Error',
      expect.stringMatching(/record 42n .*must be given/),
    );
  });

  it.each([
    ['an object', { ssn: '123' }, '[Object]'],
    ['an object without prototype', Object.create(null), '[Object: null prototype] {}'],
    ['a list holding an object', [{ ssn: '123' }, 1], '[ [Object], 1 ]'],
  ])('logs the kind of id but not its values when it is %s', async (_, recordId, logged) => {
    const { agent, logger } = setup();

    await expect(agent.runActionRecording(change({ recordId }))).resolves.toBeUndefined();

    expect(logger).toHaveBeenCalledWith(
      'Error',
      expect.stringContaining(`the change of record ${logged} of 'accounts'`),
    );
  });

  it('logs the name of a store error which has no message', async () => {
    const { agent, store, logger } = setup();
    const error = Object.assign(new Error(''), { name: 'SequelizeConnectionRefusedError' });
    jest.spyOn(store, 'insertPendingBatch').mockRejectedValue(error);

    await agent.runActionRecording(change());

    expect(logger).toHaveBeenCalledWith(
      'Error',
      expect.stringContaining('SequelizeConnectionRefusedError'),
    );
  });

  it.each([[undefined], [null]])('lets the action succeed when it records %s', async nothing => {
    const { agent, logger, listTimeline } = setup();

    await expect(agent.runActionRecording(nothing)).resolves.toBeUndefined();

    expect(listTimeline()).toEqual([]);
    expect(logger).toHaveBeenCalledWith('Error', expect.stringContaining('no change was given'));
  });

  it.each(['insertPendingBatch', 'confirm'] as const)(
    'logs which record and request are not audited when %s fails, even when critical',
    async method => {
      const { agent, store, logger } = setup({ critical: true });
      jest.spyOn(store, method).mockRejectedValue(new Error('database is down'));

      await expect(agent.runActionRecording(change())).resolves.toBeUndefined();

      expect(logger).toHaveBeenCalledWith(
        'Error',
        expect.stringMatching(
          /record 1 of 'accounts' \(request r-action\) may be missing.*database is down/,
        ),
      );
    },
  );

  it('does nothing but warn once when the audit trail is not configured', async () => {
    const { agent, logger, listTimeline } = setup(null);

    await agent.runActionRecording(change(), change());

    expect(listTimeline()).toEqual([]);
    expect(logger.mock.calls.filter(([level]) => level === 'Warn')).toEqual([
      ['Warn', expect.stringContaining('"auditTrail" option of the agent is not set')],
    ]);
  });
});
