import type { ActionEndpointsByCollection } from '../../src/domains/action';
import type HttpRequester from '../../src/http-requester';
import type { ActivityLoggerOptions } from '@forestadmin/forestadmin-client';

import {
  ActivityLogSource,
  ActivityLogsService,
  createActivityLogger,
  drainActivityLogs,
} from '@forestadmin/forestadmin-client';
import { PassThrough } from 'stream';

import Collection from '../../src/domains/collection';
import RemoteAgentClient from '../../src/domains/remote-agent-client';
import AgentHttpError, {
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  ActionValuesNotExecutableError,
  AgentTimeoutError,
  AgentUnreachableError,
  ApprovalRequestCreationError,
  AuditTrailUnavailableError,
} from '../../src/errors';
import agentSchemaOf from '../../src/schema/agent-schema';

const ACTIVITY_LOG = { id: 'log-1', attributes: { index: 'idx' } };

const actionEndpoints = {
  users: {
    refund: {
      name: 'refund',
      endpoint: '/forest/actions/refund',
      id: 'users-refund',
      hooks: { load: false, change: [] },
      fields: [],
      layout: [],
    },
  },
} as unknown as ActionEndpointsByCollection;

type FakeActivityLogsService = {
  createActivityLog: jest.Mock;
  createMcpActivityLog: jest.Mock;
  updateActivityLogStatus: jest.Mock;
};

function activityLoggerOf(
  service: FakeActivityLogsService,
  options: Partial<ActivityLoggerOptions> = {},
) {
  jest
    .spyOn(ActivityLogsService.prototype, 'createActivityLog')
    .mockImplementation(params => service.createActivityLog(params));
  jest
    .spyOn(ActivityLogsService.prototype, 'createMcpActivityLog')
    .mockImplementation(params => service.createMcpActivityLog(params));
  jest
    .spyOn(ActivityLogsService.prototype, 'updateActivityLogStatus')
    .mockImplementation(params => service.updateActivityLogStatus(params));

  return createActivityLogger({
    serverUrl: 'https://api.forestadmin.com',
    serverToken: 'server-token',
    renderingId: 1,
    source: ActivityLogSource.MCP,
    logger: jest.fn(),
    ...options,
  });
}

function setup() {
  const query = jest.fn().mockResolvedValue({});
  const service = {
    createActivityLog: jest.fn(async () => ACTIVITY_LOG),
    createMcpActivityLog: jest.fn<Promise<typeof ACTIVITY_LOG>, [unknown]>(
      async () => ACTIVITY_LOG,
    ),
    updateActivityLogStatus: jest.fn(async () => undefined),
  };
  const httpRequester = { query, stream: jest.fn() } as unknown as HttpRequester;
  const collection = new Collection({
    name: 'users',
    httpRequester,
    actionEndpoints,
    activityLogger: activityLoggerOf(service),
  });

  const entries = () =>
    service.createMcpActivityLog.mock.calls.map(([params]) => {
      const { action, type, collectionName, recordIds, label } = params as Record<string, unknown>;

      return { action, type, collectionName, recordIds, label };
    });

  return { query, service, collection, httpRequester, entries };
}

describe('activity logging inside agent-client calls', () => {
  afterEach(async () => {
    await drainActivityLogs();
    jest.restoreAllMocks();
  });

  it('should log nothing when the client is built without a context', async () => {
    const { httpRequester, service } = setup();
    const collection = new Collection({ name: 'users', httpRequester, actionEndpoints });

    await collection.list();
    await collection.update(1, { name: 'a' });

    expect(service.createMcpActivityLog).not.toHaveBeenCalled();
  });

  describe('history and export', () => {
    function clientOf(service: ReturnType<typeof setup>['service']) {
      const query = jest.fn(async () => ({ data: [] }));
      const stream = jest.fn(async () => undefined);
      const client = new RemoteAgentClient({
        httpRequester: { query, stream } as unknown as HttpRequester,
        activityLogger: activityLoggerOf(service),
      });

      return { client, query, stream };
    }

    it('should log a record history read on every page, a page read with a cursor included', async () => {
      const { service, entries } = setup();
      const { client } = clientOf(service);

      await client.collection('users').auditTrail(7).list();
      await client
        .collection('users')
        .auditTrail(7)
        .list({
          cursor: { collection: 'users', recordId: '7', pageNumber: 2, pageSize: 20, filters: {} },
        });

      const read = {
        action: 'openRecordHistory',
        type: 'read',
        collectionName: 'users',
        recordIds: ['7'],
        label: undefined,
      };
      expect(entries()).toEqual([read, read]);
    });

    it('should log a project history read on every page, naming no collection', async () => {
      const { service } = setup();
      const { client } = clientOf(service);

      await client.auditTrail().list();
      await client.auditTrail().list({ cursor: { position: { after: 'c1' }, filters: {} } });

      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
      expect(service.createActivityLog).toHaveBeenCalledTimes(2);
      expect(service.createActivityLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'openProjectHistory',
          type: 'read',
          collectionName: undefined,
        }),
      );
    });

    it('should log a later page of the newest-first timeline, which resumes before a cursor', async () => {
      const { service } = setup();
      const { client, query } = clientOf(service);

      await client.auditTrail().list({
        cursor: { position: { before: 'c1', excludeIds: [3] }, filters: {} },
      });

      expect(query).toHaveBeenCalledTimes(1);
      expect(service.createActivityLog).toHaveBeenCalledTimes(1);
      expect(service.createActivityLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'openProjectHistory', type: 'read' }),
      );
    });

    it('should log nothing when a cursor for another record is refused', async () => {
      const { service } = setup();
      const { client, query } = clientOf(service);

      await expect(
        client
          .collection('users')
          .auditTrail(7)
          .list({
            cursor: {
              collection: 'users',
              recordId: '8',
              pageNumber: 2,
              pageSize: 20,
              filters: {},
            },
          }),
      ).rejects.toThrow('This cursor belongs to another record');

      expect(query).not.toHaveBeenCalled();
      expect(service.createActivityLog).not.toHaveBeenCalled();
      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });

    it('should log nothing when an agent that cannot sort the timeline refuses it oldest first', async () => {
      const { service } = setup();
      const { client, query } = clientOf(service);
      query.mockResolvedValueOnce({
        collections: [],
        agentCapabilities: { canUseAuditTrailTimeline: true },
      } as never);

      await expect(client.auditTrail().list({ sort: 'asc' })).rejects.toBeInstanceOf(
        AuditTrailUnavailableError,
      );

      expect(service.createActivityLog).not.toHaveBeenCalled();
      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });

    it('should log a CSV export of a segment and of a live query segment', async () => {
      const { service, entries } = setup();
      const { client, stream } = clientOf(service);

      await client
        .collection('users')
        .segment('vip')
        .exportCsv(new PassThrough() as never);
      await client
        .collection('users')
        .liveQuerySegment({ query: 'SELECT 1', connectionName: 'main' })
        .exportCsv(new PassThrough() as never);

      expect(stream).toHaveBeenCalledTimes(2);
      expect(entries().map(({ action, collectionName }) => `${action} ${collectionName}`)).toEqual([
        'export users',
        'export users',
      ]);
    });

    it('should log a CSV export of the collection', async () => {
      const { service, entries } = setup();
      const { client, stream } = clientOf(service);

      await client.collection('users').exportCsv(new PassThrough() as never);

      expect(stream).toHaveBeenCalledTimes(1);
      expect(entries()).toEqual([
        {
          action: 'export',
          type: 'read',
          collectionName: 'users',
          recordIds: undefined,
          label: undefined,
        },
      ]);
    });
  });

  it('should write no entry for a chart, like a count', async () => {
    const activityLogger = { run: jest.fn(), record: jest.fn() };
    const query = jest.fn(async ({ path }: { path: string }) =>
      path === '/forest/_internal/capabilities'
        ? { collections: [] }
        : { data: { attributes: { value: 1 } } },
    );
    const client = new RemoteAgentClient({
      httpRequester: { query } as unknown as HttpRequester,
      activityLogger,
    });
    const value = {
      type: 'Value' as const,
      aggregator: 'Count' as const,
      aggregateFieldName: null,
    };

    await client.collection('users').computeChart(value);
    await client.queryChart({ type: 'Value', query: 'SELECT 1', connectionName: 'main' });
    await client.apiChart({ type: 'Value', apiRoute: '/forest/_charts/mrr' });

    expect(query).toHaveBeenCalledWith(expect.objectContaining({ path: '/forest/stats/users' }));
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ path: '/forest/_charts/mrr' }));
    expect(activityLogger.run).not.toHaveBeenCalled();
    expect(activityLogger.record).not.toHaveBeenCalled();
  });

  describe('list', () => {
    it.each([
      ['index', undefined],
      ['index', { filters: {} }],
      ['index', { search: '   ' }],
      ['search', { search: 'ada' }],
      ['filter', { filters: { field: 'id', operator: 'Equal', value: 1 } }],
    ])('should log %s for %j', async (action, options) => {
      const { collection, entries } = setup();

      await collection.list(options as never);

      expect(entries()).toEqual([
        { action, type: 'read', collectionName: 'users', recordIds: undefined, label: undefined },
      ]);
    });
  });

  describe.each([
    ['a named segment', (users: Collection) => users.segment('vip')],
    [
      'a live query segment',
      (users: Collection) =>
        users.liveQuerySegment({ query: 'SELECT id FROM users', connectionName: 'main' }),
    ],
  ])('list of %s', (_, segmentOf) => {
    it.each([
      ['index', undefined],
      ['index', { filters: {} }],
      ['index', { search: '   ' }],
      ['search', { search: 'ada' }],
      ['filter', { filters: { field: 'id', operator: 'Equal', value: 1 } }],
      ['search', { search: 'ada', filters: { field: 'id', operator: 'Equal', value: 1 } }],
    ])('should log one %s on the collection for %j', async (action, options) => {
      const { collection, query, entries } = setup();

      await segmentOf(collection).list(options as never);

      expect(query).toHaveBeenCalledTimes(1);
      expect(entries()).toEqual([
        { action, type: 'read', collectionName: 'users', recordIds: undefined, label: undefined },
      ]);
    });

    it('should run the beforeCall once the entry exists, before the agent is called', async () => {
      const { collection, query, service } = setup();
      const beforeCall = jest.fn(async () => {
        expect(service.createMcpActivityLog).toHaveBeenCalledTimes(1);
        expect(query).not.toHaveBeenCalled();
      });

      await segmentOf(collection).list(undefined, { beforeCall });

      expect(beforeCall).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
    });

    it('should log nothing without an activityLogger', async () => {
      const { httpRequester, query, service } = setup();

      await segmentOf(new Collection({ name: 'users', httpRequester })).list({ search: 'ada' });

      expect(query).toHaveBeenCalledTimes(1);
      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });
  });

  it('should open no entry for a count', async () => {
    const { collection, service } = setup();

    await collection.count();

    expect(service.createMcpActivityLog).not.toHaveBeenCalled();
  });

  describe('listAndCount', () => {
    it('should log one entry for the list and its count', async () => {
      const { collection, query, entries } = setup();
      query.mockImplementation(async ({ path }) => (path.endsWith('/count') ? { count: 3 } : []));

      await expect(collection.listAndCount({ search: 'ada' })).resolves.toEqual({
        records: [],
        totalCount: 3,
      });
      expect(entries()).toEqual([
        {
          action: 'search',
          type: 'read',
          collectionName: 'users',
          recordIds: undefined,
          label: undefined,
        },
      ]);
    });

    it('should send the list and its count without waiting for each other', async () => {
      const { collection, query } = setup();
      const pending: (() => void)[] = [];
      query.mockImplementation(
        ({ path }) =>
          new Promise(resolve => {
            pending.push(() => resolve(path.endsWith('/count') ? { count: 0 } : []));
          }),
      );

      const run = collection.listAndCount();
      await new Promise(setImmediate);

      expect(query).toHaveBeenCalledTimes(2);
      pending.forEach(release => release());
      await run;
    });

    it('should mark the entry failed when the count fails after the list answered', async () => {
      const { collection, query, service } = setup();
      query.mockImplementation(async ({ path }) => {
        if (path.endsWith('/count')) throw new Error('count failed');

        return [];
      });

      await expect(collection.listAndCount()).rejects.toThrow('count failed');
      await drainActivityLogs();

      expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' }),
      );
    });
  });

  it('should log a getOne as an index of that record', async () => {
    const { collection, entries } = setup();

    await collection.getOne(['tenant', 7]);

    expect(entries()).toEqual([
      {
        action: 'index',
        type: 'read',
        collectionName: 'users',
        recordIds: ['tenant|7'],
        label: undefined,
      },
    ]);
  });

  it.each([
    [
      'create',
      (c: Collection) => c.create({ name: 'a' }),
      { action: 'create', recordIds: undefined, label: 'created' },
    ],
    [
      'update',
      (c: Collection) => c.update(3, { name: 'a' }),
      { action: 'update', recordIds: ['3'], label: 'updated' },
    ],
    [
      'delete',
      (c: Collection) => c.delete([3, 4]),
      { action: 'delete', recordIds: ['3', '4'], label: 'deleted' },
    ],
  ])('should log a %s as a write', async (_, call, expected) => {
    const { collection, entries } = setup();

    await call(collection);

    expect(entries()).toEqual([{ ...expected, type: 'write', collectionName: 'users' }]);
  });

  it.each([
    [
      'an update',
      (c: Collection, beforeCall: () => Promise<void>) =>
        c.update(3, { name: 'a' }, { beforeCall }),
    ],
    [
      'a create',
      (c: Collection, beforeCall: () => Promise<void>) => c.create({ name: 'a' }, { beforeCall }),
    ],
  ])(
    'should run the hook of %s after the pending log and before the agent call',
    async (_, call) => {
      const { collection, service, query } = setup();
      const order: string[] = [];
      service.createMcpActivityLog.mockImplementation(async () => {
        order.push('log');

        return ACTIVITY_LOG;
      });
      query.mockImplementation(async () => {
        order.push('agent');

        return {};
      });

      await call(collection, async () => {
        order.push('hook');
      });

      expect(order).toEqual(['log', 'hook', 'agent']);
    },
  );

  it('should not call the agent for a write whose log cannot be created', async () => {
    const { collection, service, query } = setup();
    service.createMcpActivityLog.mockRejectedValue(new Error('down'));

    await expect(collection.update(3, { name: 'a' })).rejects.toMatchObject({
      reason: 'unavailable',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('should open no entry for capabilities', async () => {
    const { collection, entries, query } = setup();
    query.mockResolvedValue({ collections: [{ name: 'users', fields: [] }] });

    await collection.capabilities();

    expect(entries()).toEqual([]);
  });

  it('should run beforeCall when the client logs nothing', async () => {
    const { httpRequester, query } = setup();
    const beforeCall = jest.fn(async () => undefined);
    const collection = new Collection({ name: 'users', httpRequester, actionEndpoints });

    await collection.update(3, { name: 'a' }, { beforeCall });

    expect(beforeCall).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ method: 'put' }));
  });

  it('should run beforeCall for a read whose entry could not be created', async () => {
    const { collection, service, query } = setup();
    service.createMcpActivityLog.mockRejectedValue(new Error('the audit store is down'));
    const beforeCall = jest.fn(async () => undefined);

    await collection.list(undefined, { beforeCall });

    expect(beforeCall).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ method: 'get' }));
  });

  it('should run beforeCall alone when a caller also gives the deprecated onLogged', async () => {
    const { collection } = setup();
    const beforeCall = jest.fn(async () => undefined);
    const onLogged = jest.fn(async () => undefined);

    await collection.update(3, { name: 'a' }, { beforeCall, onLogged });

    expect(beforeCall).toHaveBeenCalledTimes(1);
    expect(onLogged).not.toHaveBeenCalled();
  });

  it('should still run the deprecated onLogged before the call', async () => {
    const { collection, query } = setup();
    const onLogged = jest.fn(async () => {
      expect(query).not.toHaveBeenCalled();
    });

    await collection.update(3, { name: 'a' }, { onLogged });

    expect(onLogged).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  describe('relation', () => {
    it('should log a list as listRelatedData on the parent record', async () => {
      const { collection, entries } = setup();

      await collection.relation('posts', 9).list();

      expect(entries()).toEqual([
        {
          action: 'listRelatedData',
          type: 'read',
          collectionName: 'users',
          recordIds: ['9'],
          label: 'list relation "posts"',
        },
      ]);
    });

    it('should write the label it is given as is, refinements included', async () => {
      const { collection, entries } = setup();

      await collection
        .relation('owner_id', 9, { activityLogLabel: 'list relation "Owner"' })
        .list({ search: 'hello', filters: { field: 'title', operator: 'Present' } });

      expect(entries()).toEqual([
        expect.objectContaining({ action: 'listRelatedData', label: 'list relation "Owner"' }),
      ]);
    });

    it('should name a relation by its schema displayName, refinements included', async () => {
      const { httpRequester, service, entries, query } = setup();
      const collection = new Collection({
        name: 'users',
        httpRequester,
        actionEndpoints,
        schema: agentSchemaOf([
          {
            name: 'users',
            fields: [{ field: 'owner_id', reference: 'owners.id', displayName: 'Owner' }],
            actions: [],
          },
          { name: 'owners', fields: [{ field: 'id', isPrimaryKey: true }], actions: [] },
        ]),
        activityLogger: activityLoggerOf(service),
      });
      query.mockResolvedValue({ data: { relationships: { owner_id: { data: null } } } });

      await collection.relation('owner_id', 9).list({ search: 'hello' });
      await collection.relation('owner_id', 9).target();
      await collection.relation('owner_id', 9).get();
      await collection.relation('owner_id', 9, { activityLogLabel: 'forced' }).target();
      await collection.relation('owner_id', 9).associate(5);
      await collection.relation('owner_id', 9).dissociate([5]);

      expect(entries().map(({ label }) => label)).toEqual([
        'list relation "Owner" with search',
        'list relation "Owner"',
        'list relation "Owner"',
        'forced',
        'associate "Owner" with record 5',
        'dissociate "Owner" from 1 record(s)',
      ]);
    });

    it.each([
      [
        { search: 'hello', filters: { field: 'title', operator: 'Present' } },
        ' with search and filter',
      ],
      [{ search: 'hello' }, ' with search'],
      [{ search: '   ', filters: { field: 'title', operator: 'Present' } }, ' with filter'],
      [{ search: '   ', filters: {} }, ''],
    ])('should label a list with the refinements %j really applies', async (options, suffix) => {
      const { collection, entries } = setup();

      await collection.relation('posts', 9).list(options as never);

      expect(entries()).toEqual([
        expect.objectContaining({ label: `list relation "posts"${suffix}` }),
      ]);
    });

    it('should open no entry for a count', async () => {
      const { collection, service } = setup();

      await collection.relation('posts', 9).count();

      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });

    it('should log one listRelatedData entry for a list and its count, failed when the count fails', async () => {
      const { collection, query, service, entries } = setup();
      query.mockImplementation(async ({ path }) => {
        if (path.endsWith('/count')) throw new Error('count failed');

        return [];
      });

      await expect(collection.relation('posts', 9).listAndCount()).rejects.toThrow('count failed');
      await drainActivityLogs();

      expect(entries()).toEqual([
        expect.objectContaining({ action: 'listRelatedData', recordIds: ['9'] }),
      ]);
      expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed' }),
      );
    });

    it('should log associate and dissociate as updates of the parent record', async () => {
      const { collection, entries } = setup();
      const relation = collection.relation('posts', 9);

      await relation.associate(5);
      await relation.dissociate([5, 6]);

      expect(entries()).toEqual([
        {
          action: 'update',
          type: 'write',
          collectionName: 'users',
          recordIds: ['9'],
          label: 'associate "posts" with record 5',
        },
        {
          action: 'update',
          type: 'write',
          collectionName: 'users',
          recordIds: ['9'],
          label: 'dissociate "posts" from 2 record(s)',
        },
      ]);
    });
  });

  describe('execute', () => {
    it('should open the entry when the action is executed, run its hook, then send it', async () => {
      const { collection, service, query } = setup();
      const order: string[] = [];
      service.createMcpActivityLog.mockImplementation(async () => {
        order.push('log');

        return ACTIVITY_LOG;
      });
      query.mockImplementation(async () => {
        order.push('execute');

        return { success: 'done' };
      });

      const action = await collection.action('refund', { recordIds: [1] });
      const result = await action.execute(
        {},
        {
          beforeCall: async () => {
            order.push('hook');
          },
        },
      );

      expect(result).toEqual({ success: 'done' });
      expect(order).toEqual(['log', 'hook', 'execute']);
      expect(service.createMcpActivityLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'action',
          type: 'write',
          collectionName: 'users',
          recordIds: ['1'],
          label: 'triggered the action "refund"',
        }),
      );
    });

    it('should not send the action when the hook refuses it', async () => {
      const { collection, query } = setup();

      await expect(
        (
          await collection.action('refund')
        ).execute(
          {},
          {
            beforeCall: async () => {
              throw new Error('not allowed');
            },
          },
        ),
      ).rejects.toThrow('not allowed');
      expect(query).not.toHaveBeenCalled();
    });

    it('should mark the entry canceled when the action requires an approval', async () => {
      const { collection, service, query } = setup();
      query.mockRejectedValue(
        new AgentHttpError(403, { errors: [{ name: 'CustomActionRequiresApprovalError' }] }),
      );

      await expect((await collection.action('refund')).execute()).rejects.toBeInstanceOf(
        ActionRequiresApprovalError,
      );
      await drainActivityLogs();

      expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'canceled' }),
      );
    });

    it('should allow the execute 30 seconds by default', async () => {
      const { collection, query } = setup();
      query.mockResolvedValue({ success: 'done' });

      await (await collection.action('refund')).execute();

      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'post', maxTimeAllowed: 30_000 }),
      );
    });

    it('should let a call set its own execute timeout', async () => {
      const { collection, query } = setup();

      await (await collection.action('refund')).execute({ maxTimeAllowed: 5_000 });

      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'post', maxTimeAllowed: 5_000 }),
      );
    });

    function setupWithRequiredAmount() {
      const { httpRequester, service, query } = setup();
      const collection = new Collection({
        name: 'users',
        httpRequester,
        actionEndpoints: {
          users: {
            refund: {
              ...actionEndpoints.users.refund,
              fields: [{ field: 'amount', type: 'Number', isRequired: true, isReadOnly: false }],
            },
          },
        } as unknown as ActionEndpointsByCollection,
        activityLogger: activityLoggerOf(service),
      });

      return { collection, service, query };
    }

    it('should refuse to execute a form whose values are left empty, and write no entry', async () => {
      const { collection, service, query } = setupWithRequiredAmount();

      const beforeCall = jest.fn();

      const error = await (await collection.action('refund'))
        .execute({}, { beforeCall })
        .catch(caught => caught);
      await drainActivityLogs();

      expect(error).toBeInstanceOf(ActionValuesNotExecutableError);
      expect(error.missingRequiredFields).toEqual(['amount']);
      expect(query).not.toHaveBeenCalled();
      expect(beforeCall).not.toHaveBeenCalled();
      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });

    it('should refuse to execute a form holding an invalid value, and write no entry', async () => {
      const { collection, service, query } = setupWithRequiredAmount();

      const action = await collection.action('refund');
      await action.setFields({ amount: '12' });

      const beforeCall = jest.fn();

      const error = await action.execute({}, { beforeCall }).catch(caught => caught);
      await drainActivityLogs();

      expect(error).toBeInstanceOf(ActionValuesNotExecutableError);
      expect(error.missingRequiredFields).toEqual([]);
      expect(error.invalidValues).toEqual([{ field: 'amount', expected: 'a number' }]);
      expect(query).not.toHaveBeenCalled();
      expect(beforeCall).not.toHaveBeenCalled();
      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });

    it('should write no entry for a form that fails before it is executed', async () => {
      const { collection, service, query } = setup();
      const action = await collection.action('refund');

      await expect(action.setFields({ reason: 'late' })).rejects.toThrow('reason');
      await drainActivityLogs();

      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    });

    it('should send a signed approval request whatever the values of the fresh form', async () => {
      const { collection, query } = setupWithRequiredAmount();
      const signedApprovalRequest = { token: 'signed' };
      query.mockResolvedValue({ success: 'done' });

      await expect(
        (await collection.action('refund')).execute({ signedApprovalRequest }),
      ).resolves.toEqual({
        success: 'done',
      });
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          path: '/forest/actions/refund',
          body: expect.objectContaining({
            data: expect.objectContaining({
              attributes: expect.objectContaining({
                signed_approval_request: signedApprovalRequest,
              }),
            }),
          }),
        }),
      );
    });

    describe('when the execute got no answer', () => {
      it.each([
        ['a timeout', new AgentTimeoutError('Timeout of 30000ms exceeded', 30_000)],
        [
          'a reset connection',
          new AgentUnreachableError(
            Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
          ),
        ],
        ['a 502 from a gateway', new AgentHttpError(502, {})],
        ['a 504 from a gateway', new AgentHttpError(504, {})],
      ])(
        'should say the action may have run and leave the entry pending after %s',
        async (_, noAnswer) => {
          const { collection, service, query } = setup();
          query.mockRejectedValue(noAnswer);

          const error = await (await collection.action('refund', { recordIds: [1] }))
            .execute()
            .catch(caught => caught);
          await drainActivityLogs();

          expect(error).toBeInstanceOf(ActionOutcomeUnknownError);
          expect(error.cause).toBe(noAnswer);
          expect(service.createMcpActivityLog).toHaveBeenCalledTimes(1);
          expect(service.createMcpActivityLog).toHaveBeenCalledWith(
            expect.objectContaining({
              action: 'action',
              type: 'write',
              collectionName: 'users',
              recordIds: ['1'],
              label: 'triggered the action "refund"',
            }),
          );
          expect(service.updateActivityLogStatus).not.toHaveBeenCalled();
        },
      );

      it('should not say an action may have run when its hook fails before the execute is sent', async () => {
        const { collection, service, query } = setup();
        const hookTimeout = new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000);

        const error = await (
          await collection.action('refund')
        )
          .execute(
            {},
            {
              beforeCall: async () => {
                throw hookTimeout;
              },
            },
          )
          .catch(caught => caught);
        await drainActivityLogs();

        expect(error).toBe(hookTimeout);
        expect(query).not.toHaveBeenCalled();
        expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'failed' }),
        );
      });

      it('should mark the entry failed when the agent was never reached', async () => {
        const { collection, service, query } = setup();
        const refused = new AgentUnreachableError(
          Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        );
        query.mockRejectedValue(refused);

        await expect((await collection.action('refund')).execute()).rejects.toBe(refused);
        await drainActivityLogs();

        expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'failed' }),
        );
      });
    });

    describe('when the action is sent for approval', () => {
      const approvalGated = new AgentHttpError(403, {
        errors: [{ name: 'CustomActionRequiresApprovalError' }],
      });

      function setupApproval(overrides: Partial<ActivityLoggerOptions> = {}) {
        const { query, service, httpRequester, entries } = setup();
        const logger = jest.fn();
        const createApprovalRequest = jest.fn(async () => ({ id: 'req_1' }));
        let created = 0;

        const create = async () => {
          created += 1;

          return { id: `log-${created}`, attributes: { index: 'idx' } };
        };

        service.createMcpActivityLog.mockImplementation(create);
        service.createActivityLog.mockImplementation(create);
        query.mockRejectedValue(approvalGated);

        const collection = new Collection({
          name: 'users',
          httpRequester,
          actionEndpoints,
          createApprovalRequest,
          activityLogger: activityLoggerOf(service, { logger, ...overrides }),
        });

        return { collection, service, entries, logger, createApprovalRequest };
      }

      it('should file the request of a form with a required field filled', async () => {
        const { httpRequester, query, service } = setup();
        query.mockRejectedValue(approvalGated);
        const createApprovalRequest = jest.fn(async () => ({ id: 'req_1' }));
        const collection = new Collection({
          name: 'users',
          httpRequester,
          actionEndpoints: {
            users: {
              refund: {
                ...actionEndpoints.users.refund,
                fields: [{ field: 'amount', type: 'Number', isRequired: true, isReadOnly: false }],
              },
            },
          } as unknown as ActionEndpointsByCollection,
          createApprovalRequest,
          activityLogger: activityLoggerOf(service),
        });

        const action = await collection.action('refund', { recordIds: [1] });
        await action.setFields({ amount: 12 });

        const result = await action.execute();

        expect(result).toEqual({ approvalRequested: true, approvalRequest: { id: 'req_1' } });
        expect(createApprovalRequest).toHaveBeenCalledWith(
          expect.objectContaining({ inputs: [{ name: 'amount', type: 'Number', value: 12 }] }),
        );
      });

      it('should file no request and write no createApproval entry when the caller skips it', async () => {
        const { collection, service, entries, createApprovalRequest } = setupApproval();

        await expect(
          (
            await collection.action('refund', { recordIds: [1] })
          ).execute({ skipApprovalRequest: true }),
        ).rejects.toBeInstanceOf(ActionRequiresApprovalError);
        await drainActivityLogs();

        expect(createApprovalRequest).not.toHaveBeenCalled();
        expect(entries().map(({ action }) => action)).toEqual(['action']);
        expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'canceled' }),
        );
      });

      it('should cancel the action entry and write a completed createApproval entry', async () => {
        const { collection, service, entries } = setupApproval();

        const result = await (await collection.action('refund', { recordIds: [1, 2] })).execute();
        await drainActivityLogs();

        expect(result).toEqual({ approvalRequested: true, approvalRequest: { id: 'req_1' } });
        expect(entries()).toEqual([
          {
            action: 'action',
            type: 'write',
            collectionName: 'users',
            recordIds: ['1', '2'],
            label: 'triggered the action "refund"',
          },
          {
            action: 'createApproval',
            type: 'write',
            collectionName: 'users',
            recordIds: ['1', '2'],
            label: 'requested an approval for the action "refund"',
          },
        ]);
        expect(service.updateActivityLogStatus).toHaveBeenCalledTimes(2);
        expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            activityLog: expect.objectContaining({ id: 'log-1' }),
            status: 'canceled',
          }),
        );
        expect(service.updateActivityLogStatus).toHaveBeenCalledWith(
          expect.objectContaining({
            activityLog: expect.objectContaining({ id: 'log-2' }),
            status: 'completed',
          }),
        );
      });

      it('should write the createApproval entry by collection id and workflow run when the surface logs that way', async () => {
        const workflow = { runId: 'run-1', name: 'Onboarding' };
        const { collection, service } = setupApproval({
          collectionIdOf: async name => `id-of-${name}`,
          workflow,
        });

        await (await collection.action('refund', { recordIds: [1] })).execute();
        await drainActivityLogs();

        expect(service.createMcpActivityLog).not.toHaveBeenCalled();
        expect(service.createActivityLog).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: 'createApproval',
            collectionName: 'id-of-users',
            recordIds: ['1'],
            workflow,
          }),
        );
      });

      it('should write no createApproval entry when the approval request could not be filed', async () => {
        const { collection, entries, createApprovalRequest } = setupApproval();
        createApprovalRequest.mockRejectedValue(new Error('the Forest server is down'));

        await expect((await collection.action('refund')).execute()).rejects.toBeInstanceOf(
          ApprovalRequestCreationError,
        );
        await drainActivityLogs();

        expect(entries().map(entry => entry.action)).toEqual(['action']);
      });

      it('should still answer the request id, and report it, when the createApproval entry cannot be written', async () => {
        const { collection, service, logger } = setupApproval();
        service.createMcpActivityLog
          .mockResolvedValueOnce(ACTIVITY_LOG)
          .mockRejectedValueOnce(new Error('the audit store is down'));

        const result = await (await collection.action('refund')).execute();
        await drainActivityLogs();

        expect(result).toEqual({ approvalRequested: true, approvalRequest: { id: 'req_1' } });
        expect(logger).toHaveBeenCalledWith(
          'Error',
          "The 'createApproval' activity log could not be written",
          expect.objectContaining({ collectionName: 'users' }),
        );
      });

      it('should write no createApproval entry when logging is off', async () => {
        const { service, httpRequester, query } = setup();
        query.mockRejectedValue(approvalGated);
        const collection = new Collection({
          name: 'users',
          httpRequester,
          actionEndpoints,
          createApprovalRequest: async () => ({
            id: 'req_1',
          }),
        });

        await (await collection.action('refund')).execute();
        await drainActivityLogs();

        expect(service.createMcpActivityLog).not.toHaveBeenCalled();
      });
    });

    it('should open no entry when only the form is loaded', async () => {
      const { collection, service } = setup();

      await collection.action('refund');

      expect(service.createMcpActivityLog).not.toHaveBeenCalled();
    });
  });
});
