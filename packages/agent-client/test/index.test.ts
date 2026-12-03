import { ActivityLogSource, createActivityLogger } from '@forestadmin/forestadmin-client';
import nock from 'nock';

import makeCreateApprovalRequest from '../src/approval-request-creator';
import RemoteAgentClient from '../src/domains/remote-agent-client';
import {
  type AgentConnection,
  type AgentDispatchRequest,
  type AgentDispatcher,
  createRemoteAgentClient,
} from '../src/index';

jest.mock('../src/approval-request-creator');

const mockMakeCreateApprovalRequest = makeCreateApprovalRequest as jest.MockedFunction<
  typeof makeCreateApprovalRequest
>;

describe('createRemoteAgentClient', () => {
  let requestPath: string;

  beforeEach(() => {
    jest.clearAllMocks();
    requestPath = '';
  });

  afterEach(() => nock.cleanAll());

  it('should create a RemoteAgentClient instance', () => {
    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
    });

    expect(client).toBeInstanceOf(RemoteAgentClient);
  });

  it.each([
    ['no agent', {}],
    ['the url outside `agent`, as before', { url: 'https://api.example.com' }],
    ['an agent with neither url nor dispatcher', { agent: {} }],
  ])('should refuse a client given %s', (_, params) => {
    expect(() => createRemoteAgentClient(params as never)).toThrow(
      'An agent client needs `agent: { url }` or `agent: { dispatcher }`',
    );
  });

  it('should create a client without token', () => {
    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
    });

    expect(client).toBeInstanceOf(RemoteAgentClient);
  });

  it('should expose the schema it was given', () => {
    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
      schema: [
        {
          name: 'users',
          fields: [{ field: 'address', reference: 'User.address.id' }],
          actions: [
            {
              id: 'users-send-email',
              name: 'Send Email',
              endpoint: '/forest/actions/send-email',
              hooks: { load: false, change: [] },
              fields: [],
            },
          ],
        },
      ],
    });

    const users = client.schema.collection('users');
    expect(users.actions['Send Email'].endpoint).toBe('/forest/actions/send-email');
    expect(users.relation('address')).toEqual({ polymorphic: false, target: 'User.address' });
    expect(users.relation('ghost')).toBeNull();
    expect(client.schema.collection('ghost').actions).toEqual({});
  });

  it('should pass overridePermissions function to the client', async () => {
    const overridePermissions = jest.fn().mockResolvedValue(undefined);

    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
      overridePermissions,
    });

    await client.overrideCollectionPermission('users' as any, { browseEnabled: true });

    expect(overridePermissions).toHaveBeenCalledWith({
      users: {
        collection: { browseEnabled: true },
        actions: {},
      },
    });
  });

  it('files approval requests with the Forest server and source of its activity logger', () => {
    createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
      activityLogger: createActivityLogger({
        serverUrl: 'https://api.forestadmin.com',
        serverToken: 'server-token',
        renderingId: 42,
        source: ActivityLogSource.BFF,
      }),
    });

    expect(mockMakeCreateApprovalRequest).toHaveBeenCalledWith({
      forestServerUrl: 'https://api.forestadmin.com',
      forestServerToken: 'server-token',
      renderingId: 42,
      source: 'BFF',
    });
  });

  it('files no approval request without an activity logger', () => {
    createRemoteAgentClient({ agent: { url: 'https://api.example.com' }, token: 'test-token' });

    expect(mockMakeCreateApprovalRequest).not.toHaveBeenCalled();
  });

  it('should send the default timezone when none is provided', async () => {
    const scope = nock('https://api.example.com')
      .get('/forest/users/count')
      .query(true)
      .reply(200, function handler(this: { req: { path: string } }) {
        requestPath = this.req.path;

        return { count: 0 };
      });

    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
    });
    await client.collection('users').count();

    scope.done();
    expect(new URL(requestPath, 'https://api.example.com').searchParams.get('timezone')).toBe(
      'Europe/Paris',
    );
  });

  it('should send the provided timezone on agent requests', async () => {
    const scope = nock('https://api.example.com')
      .get('/forest/users/count')
      .query(true)
      .reply(200, function handler(this: { req: { path: string } }) {
        requestPath = this.req.path;

        return { count: 0 };
      });

    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
      timezone: 'Asia/Tokyo',
    });
    await client.collection('users').count();

    scope.done();
    expect(new URL(requestPath, 'https://api.example.com').searchParams.get('timezone')).toBe(
      'Asia/Tokyo',
    );
  });

  it('should provide a working client that can access collections', () => {
    const client = createRemoteAgentClient({
      agent: { url: 'https://api.example.com' },
      token: 'test-token',
      schema: [
        {
          name: 'products',
          actions: [
            {
              name: 'Archive',
              endpoint: '/forest/actions/archive',
              id: 'Archive',
              hooks: { load: false, change: [] },
              fields: [],
            },
          ],
        },
      ],
    });

    const collection = client.collection('products');
    expect(collection).toBeDefined();

    const segment = collection.segment('active');
    expect(segment).toBeDefined();

    const relation = collection.relation('categories', 1);
    expect(relation).toBeDefined();
  });

  describe('when the agent lives in the same process', () => {
    const answeringDispatcher = () => {
      const requests: AgentDispatchRequest[] = [];
      const dispatcher: AgentDispatcher = {
        request: async request => {
          requests.push(request);

          return { status: 200, body: request.path.endsWith('/count') ? { count: 3 } : {} };
        },
      };

      return { dispatcher, requests };
    };

    it('should reach the agent through the dispatcher, without an url', async () => {
      const { dispatcher, requests } = answeringDispatcher();

      const client = createRemoteAgentClient({ token: 'test-token', agent: { dispatcher } });

      await expect(client.collection('users').count()).resolves.toBe(3);
      expect(requests).toEqual([
        expect.objectContaining({
          method: 'get',
          path: '/forest/users/count',
          headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
        }),
      ]);
    });

    it("should bound a call with the client's timeout, and an execute with its own", async () => {
      const { dispatcher, requests } = answeringDispatcher();
      const client = createRemoteAgentClient({
        token: 'test-token',
        agent: { dispatcher },
        timeoutMs: 2500,
        schema: [
          {
            name: 'users',
            actions: [
              {
                id: 'users-ban',
                name: 'Ban',
                endpoint: '/forest/_actions/users/0/ban',
                hooks: { load: false, change: [] },
                fields: [],
              },
            ],
          },
        ],
      });

      await client.collection('users').count();
      await client
        .collection('users')
        .action('Ban', { recordIds: ['1'] })
        .execute();

      expect(requests.map(({ path, timeoutMs }) => ({ path, timeoutMs }))).toEqual([
        { path: '/forest/users/count', timeoutMs: 2500 },
        { path: '/forest/_actions/users/0/ban', timeoutMs: 30_000 },
      ]);
    });

    it('should bound an execute with the action timeout the client is given', async () => {
      const { dispatcher, requests } = answeringDispatcher();
      const client = createRemoteAgentClient({
        agent: { dispatcher },
        actionTimeoutMs: 45_000,
        schema: [
          {
            name: 'users',
            actions: [
              {
                id: 'users-ban',
                name: 'Ban',
                endpoint: '/forest/_actions/users/0/ban',
                hooks: { load: false, change: [] },
                fields: [],
              },
            ],
          },
        ],
      });

      await client
        .collection('users')
        .action('Ban', { recordIds: ['1'] })
        .execute();

      expect(requests.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);
    });

    it('should type a loaded form without execute', async () => {
      const { dispatcher } = answeringDispatcher();
      const client = createRemoteAgentClient({
        agent: { dispatcher },
        schema: [
          {
            name: 'users',
            actions: [
              {
                id: 'users-ban',
                name: 'Ban',
                endpoint: '/forest/_actions/users/0/ban',
                hooks: { load: false, change: [] },
                fields: [],
              },
            ],
          },
        ],
      });

      const form = await client.collection('users').action('Ban').load();

      // @ts-expect-error an action runs through its handle, under its activity log entry
      const executeTheForm = () => form.execute();

      expect(executeTheForm).toBeInstanceOf(Function);
      expect(form.getFields()).toEqual([]);
    });
  });

  it('should not compile a client built without its agent', () => {
    // @ts-expect-error the agent connection is required
    const withoutAgent = () => createRemoteAgentClient({ token: 'test-token' });

    expect(withoutAgent).toBeInstanceOf(Function);
  });

  it('should not compile an agent given both a url and a dispatcher', () => {
    const dispatcher: AgentDispatcher = { request: async () => ({ status: 200, body: {} }) };
    const both = { url: 'https://api.example.com', dispatcher };

    // @ts-expect-error an agent is reached one way
    const connection: AgentConnection = { ...both } as const;

    expect(connection).toBeDefined();
  });
});

describe('public exports', () => {
  it('keeps the schema helpers in one group, out of the top level', async () => {
    const api = await import('../src/index');

    expect(Object.keys(api.schemaHelpers).sort()).toEqual([
      'agentSchemaOf',
      'enumOptionsOf',
      'groupByRecordKey',
      'normalizeFieldType',
      'primitiveShapeOf',
      'publishedRecordKeys',
      'recordKey',
      'toWireOperator',
    ]);
    expect(api).not.toHaveProperty('toWireFilter');
    expect(api).not.toHaveProperty('toWireOperator');
    expect(api).not.toHaveProperty('recordKey');
    expect(api).not.toHaveProperty('agentSchemaOf');
    expect(api).not.toHaveProperty('normalizeFieldType');
  });
});
