import type { AddressInfo } from 'net';

import * as serverClient from '@forestadmin/forestadmin-client';
import http from 'http';

import {
  ActivityLogBlockedError,
  createActivityLogger,
  createRemoteAgentClient as createBrowserClient,
  isApprovalRequested,
} from '../src/browser';
import RemoteAgentClient from '../src/domains/remote-agent-client';
import HttpRequester from '../src/http-requester';
import { createRemoteAgentClient as createServerClient } from '../src/index';

type Recorded = {
  method: string;
  url: string;
  body: unknown;
  authorization?: string;
  source?: string;
  renderingId?: string;
};

type Behaviour = {
  logCreation: number;
  logAnswer: unknown;
  statusFailures: number;
  agentWrite: number;
  agentAnswer: unknown;
};

const SCHEMA = [
  {
    name: 'users',
    fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }],
    actions: [
      {
        id: 'users-0-refund',
        name: 'refund',
        type: 'single',
        endpoint: '/forest/_actions/users/0/refund',
        fields: [],
        hooks: { load: false, change: [] },
      },
    ],
  },
];

describe('browser activity logger', () => {
  let server: http.Server;
  let url: string;
  let recorded: Recorded[];
  let behaviour: Behaviour;
  let logger: jest.Mock;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => {
        raw += chunk;
      });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');

        const reply = (status: number, body: unknown) => {
          res.statusCode = status;
          res.end(JSON.stringify(body));
        };

        if (req.url?.startsWith('/forest/')) {
          if (req.method === 'GET') return reply(200, { data: [] });

          return reply(behaviour.agentWrite, behaviour.agentAnswer);
        }

        recorded.push({
          method: req.method as string,
          url: req.url as string,
          body: raw ? JSON.parse(raw) : undefined,
          authorization: req.headers.authorization,
          source: req.headers['forest-application-source'] as string | undefined,
          renderingId: req.headers['forest-rendering-id'] as string | undefined,
        });

        if (req.url?.endsWith('/status')) {
          if (behaviour.statusFailures > 0) {
            behaviour.statusFailures -= 1;

            return reply(503, {});
          }

          return reply(200, {});
        }

        if (req.url === '/api/action-approvals') return reply(200, { data: { id: '9' } });

        return reply(behaviour.logCreation, behaviour.logAnswer);
      });
    });

    await new Promise<void>(resolve => {
      server.listen(0, resolve);
    });
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => {
      server.close(resolve);
    });
  });

  beforeEach(() => {
    recorded = [];
    logger = jest.fn();
    behaviour = {
      logCreation: 200,
      logAnswer: {
        data: { id: 'log-1', type: 'activity-logs-requests', attributes: { index: 'idx' } },
      },
      statusFailures: 0,
      agentWrite: 200,
      agentAnswer: { data: { id: '1', type: 'users', attributes: {} } },
    };
  });

  async function settled(count: number) {
    const deadline = Date.now() + 5_000;

    while (recorded.length < count && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => {
        setTimeout(resolve, 10);
      });
    }

    return recorded;
  }

  type LoggerOptions = {
    source: serverClient.ActivityLogSource;
    collectionIdOf?: (name: string) => Promise<string>;
  };

  const BY_NAME = { source: serverClient.ActivityLogSource.MCP };

  function serverClientOf(options: LoggerOptions) {
    return new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: serverClient.createActivityLogger({
        serverUrl: url,
        serverToken: 'saas-token',
        renderingId: 42,
        source: options.source,
        logger,
        collectionIdOf: options.collectionIdOf,
      }),
    });
  }

  function browserClientOf(options: Partial<LoggerOptions> = BY_NAME) {
    return new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: createActivityLogger({
        serverUrl: url,
        serverToken: () => 'saas-token',
        renderingId: 42,
        source: options.source,
        logger,
        collectionIdOf: options.collectionIdOf,
      }),
    });
  }

  async function requestsOf(run: () => Promise<unknown>, expected: number) {
    recorded = [];
    await run().catch(() => undefined);
    await serverClient.drainActivityLogs();

    return [...(await settled(expected))];
  }

  describe('sends the Forest server what the server entry sends', () => {
    it('for a read logged by collection name', async () => {
      const fromServer = await requestsOf(
        () => serverClientOf(BY_NAME).collection('users').list(),
        2,
      );
      const fromBrowser = await requestsOf(() => browserClientOf().collection('users').list(), 2);

      expect(fromServer).toHaveLength(2);
      expect(fromBrowser).toEqual(fromServer);
      expect(fromBrowser.map(({ method, url: path }) => `${method} ${path}`)).toEqual([
        'POST /api/activity-logs-requests/mcp',
        'PATCH /api/activity-logs-requests/idx/log-1/status',
      ]);
    });

    it('for a read logged by collection id, with the application source', async () => {
      const options = {
        source: serverClient.ActivityLogSource.BFF,
        collectionIdOf: async (name: string) => `${name}-id`,
      };

      const fromServer = await requestsOf(
        () => serverClientOf(options).collection('users').list(),
        2,
      );
      const fromBrowser = await requestsOf(
        () => browserClientOf(options).collection('users').list(),
        2,
      );

      expect(fromServer).toHaveLength(2);
      expect(fromBrowser).toEqual(fromServer);
      expect(fromBrowser[0]).toMatchObject({
        url: '/api/activity-logs-requests',
        source: 'BFF',
        body: { data: { relationships: { collection: { data: { id: 'users-id' } } } } },
      });
    });

    it('for a created record, completed with its id', async () => {
      const fromServer = await requestsOf(
        () => serverClientOf(BY_NAME).collection('users').create({ name: 'a' }),
        2,
      );
      const fromBrowser = await requestsOf(
        () => browserClientOf().collection('users').create({ name: 'a' }),
        2,
      );

      expect(fromServer).toHaveLength(2);
      expect(fromBrowser).toEqual(fromServer);
      expect(fromBrowser[1].body).toEqual({ status: 'completed', records: ['1'] });
    });

    it('for a status transition the Forest server first refuses', async () => {
      behaviour.statusFailures = 1;
      const fromServer = await requestsOf(
        () => serverClientOf(BY_NAME).collection('users').list(),
        3,
      );
      behaviour.statusFailures = 1;
      const fromBrowser = await requestsOf(() => browserClientOf().collection('users').list(), 3);

      expect(fromServer.map(({ method }) => method)).toEqual(['POST', 'PATCH', 'PATCH']);
      expect(fromBrowser).toEqual(fromServer);
    });
  });

  it('sends no application source when given none, as the admin UI does', async () => {
    const requests = await requestsOf(() => browserClientOf({}).collection('users').list(), 2);

    expect(requests.map(({ source }) => source)).toEqual([undefined, undefined]);
    expect(requests[0]).toMatchObject({
      url: '/api/activity-logs-requests/mcp',
      authorization: 'Bearer saas-token',
      body: { action: 'index', type: 'read', status: 'pending', renderingId: '42' },
    });
  });

  it('runs the beforeCall once the entry exists, before the agent is called', async () => {
    const requests = await requestsOf(
      () =>
        browserClientOf()
          .collection('users')
          .list(undefined, {
            beforeCall: async () => {
              recorded.push({ method: 'BEFORE CALL', url: '', body: undefined });
            },
          }),
      3,
    );

    expect(requests.map(({ method }) => method)).toEqual(['POST', 'BEFORE CALL', 'PATCH']);
  });

  it('marks failed the entry of a write the agent refuses', async () => {
    behaviour.agentWrite = 500;
    behaviour.agentAnswer = { errors: [{ detail: 'boom' }] };

    const requests = await requestsOf(
      () => browserClientOf().collection('users').create({ name: 'a' }),
      2,
    );

    expect(requests[1]).toMatchObject({ method: 'PATCH', body: { status: 'failed' } });
  });

  describe('when the activity log cannot be created', () => {
    it('refuses a write, without calling the agent', async () => {
      behaviour.logCreation = 500;

      const client = browserClientOf();

      await expect(client.collection('users').create({ name: 'a' })).rejects.toMatchObject({
        name: 'ActivityLogBlockedError',
        reason: 'unavailable',
      });
      expect(recorded.map(({ url: path }) => path)).toEqual(['/api/activity-logs-requests/mcp']);
    });

    it('still runs a read, and says it ran unaudited', async () => {
      behaviour.logCreation = 500;

      await expect(browserClientOf().collection('users').list()).resolves.toEqual([]);
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        "Activity log for 'index' could not be created, so the read ran without it",
        expect.objectContaining({ collectionName: 'users', renderingId: 42 }),
      );
    });

    it('refuses even a read the Forest server forbids', async () => {
      behaviour.logCreation = 403;

      const failure = await browserClientOf()
        .collection('users')
        .list()
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ActivityLogBlockedError);
      expect(failure).toMatchObject({ reason: 'notAuthorized' });
    });

    it('refuses a write whose answer carries no id to close it with', async () => {
      behaviour.logAnswer = { data: { id: null, attributes: {} } };

      await expect(browserClientOf().collection('users').delete([1])).rejects.toMatchObject({
        reason: 'dropped',
      });
    });
  });

  describe('through the browser entry, on an action that needs an approval', () => {
    beforeEach(() => {
      behaviour.agentWrite = 403;
      behaviour.agentAnswer = {
        errors: [{ name: 'CustomActionRequiresApprovalError', detail: 'Needs an approval' }],
      };
    });

    async function executeRefund(source?: string) {
      const client = createBrowserClient({
        agent: { url },
        token: 'agent-token',
        schema: SCHEMA as never,
        activityLogger: createActivityLogger({
          serverUrl: url,
          serverToken: () => 'saas-token',
          renderingId: 42,
          source,
          logger,
        }),
      });
      const action = await client.collection('users').action('refund', { recordId: 1 });

      return action.execute({ approvalRequestMessage: 'refund it' });
    }

    it('files the approval request with the Forest server in execute', async () => {
      const result = await executeRefund();

      expect(isApprovalRequested(result)).toBe(true);
      expect(result).toEqual({ approvalRequested: true, approvalRequest: { id: '9' } });

      const approval = (await settled(6)).find(({ url: path }) => path === '/api/action-approvals');

      expect(approval).toEqual({
        method: 'POST',
        url: '/api/action-approvals',
        authorization: 'Bearer saas-token',
        renderingId: '42',
        source: undefined,
        body: {
          data: {
            type: 'action-approvals',
            attributes: {
              status: null,
              action_name: 'refund',
              collection_name: 'users',
              record_ids: ['1'],
              inputs: [],
            },
          },
        },
      });
    });

    it('sends the Forest server what the server entry sends', async () => {
      const serverAction = await createServerClient({
        agent: { url },
        token: 'agent-token',
        schema: SCHEMA as never,
        activityLogger: serverClient.createActivityLogger({
          serverUrl: url,
          serverToken: 'saas-token',
          renderingId: 42,
          source: serverClient.ActivityLogSource.MCP,
          logger,
        }),
      })
        .collection('users')
        .action('refund', { recordId: 1 });
      const fromServer = await requestsOf(
        () => serverAction.execute({ approvalRequestMessage: 'refund it' }),
        6,
      );
      const fromBrowser = await requestsOf(() => executeRefund('MCP'), 6);

      const ordered = (requests: Recorded[]) =>
        [...requests].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

      expect(fromServer).toHaveLength(6);
      expect(ordered(fromBrowser)).toEqual(ordered(fromServer));
    });

    it('logs the action canceled and the approval request, never the action as run', async () => {
      await executeRefund();

      const logged = (await settled(6)).filter(({ url: path }) =>
        path.startsWith('/api/activity-logs-requests'),
      );

      expect(
        logged.map(({ method, body }) => [method, body as { action?: string; status?: string }]),
      ).toEqual([
        ['POST', expect.objectContaining({ action: 'action', type: 'write', status: 'pending' })],
        ['PATCH', { status: 'canceled' }],
        [
          'POST',
          expect.objectContaining({ action: 'createApproval', type: 'write', status: 'pending' }),
        ],
        ['PATCH', { status: 'completed' }],
      ]);
    });
  });
});
