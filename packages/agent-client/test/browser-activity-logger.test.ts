import type { AddressInfo } from 'net';

import * as serverClient from '@forestadmin/forestadmin-client';
import http from 'http';

import {
  ActivityLogBlockedError,
  ApprovalRequestCreationError,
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
  logHangs: boolean;
  logAnswer: unknown;
  statusFailures: number;
  statusFailureCode: number;
  agentWrite: number;
  agentHangs: boolean;
  agentAnswer: unknown;
  approvalStatus: number;
  approvalAnswer: unknown;
};

type LogBody = { action?: string; data?: { attributes?: { action?: string } } };

const LONGER_THAN_A_STATUS_RETRY_MS = 700;
const LONGER_THAN_THE_FOREST_SERVER_TIMEOUT_MS = 10_001;
const STATUS_ATTEMPTS = 5;
const LONGER_THAN_ALL_STATUS_RETRIES_MS = 4 * LONGER_THAN_A_STATUS_RETRY_MS;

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
  let timeline: string[];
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
          timeline.push(`AGENT ${req.method}`);
          if (req.method === 'GET') return reply(200, { data: [] });
          if (behaviour.agentHangs) return setTimeout(() => reply(200, {}), 300);

          return reply(behaviour.agentWrite, behaviour.agentAnswer);
        }

        timeline.push(`${req.method} ${req.url}`);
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

            return reply(behaviour.statusFailureCode, {});
          }

          return reply(200, {});
        }

        if (req.url === '/api/action-approvals') {
          return reply(behaviour.approvalStatus, behaviour.approvalAnswer);
        }

        if (behaviour.logHangs) return undefined;

        const logged = (raw ? JSON.parse(raw) : {}) as LogBody;
        const action = logged.action ?? logged.data?.attributes?.action;

        return reply(
          behaviour.logCreation,
          behaviour.logAnswer ?? {
            data: {
              id: `${action}-log`,
              type: 'activity-logs-requests',
              attributes: { index: 'idx' },
            },
          },
        );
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
    timeline = [];
    logger = jest.fn();
    behaviour = {
      logCreation: 200,
      logHangs: false,
      logAnswer: undefined,
      statusFailures: 0,
      statusFailureCode: 503,
      agentWrite: 200,
      agentHangs: false,
      approvalStatus: 200,
      approvalAnswer: { data: { id: '9' } },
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
    serverToken?: () => string;
  };

  const BY_NAME = { source: serverClient.ActivityLogSource.MCP };

  function serverClientOf(options: LoggerOptions) {
    return new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: serverClient.createActivityLogger({
        serverUrl: url,
        serverToken: options.serverToken ?? 'saas-token',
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
        serverToken: options.serverToken ?? (() => 'saas-token'),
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

  async function replayed(run: () => Promise<unknown>, expected: number) {
    recorded = [];
    timeline = [];
    const failure = await run().then(
      () => undefined,
      (error: { name?: string; reason?: string }) => ({ name: error.name, reason: error.reason }),
    );
    await serverClient.drainActivityLogs();
    await settled(expected);
    await new Promise(resolve => {
      setTimeout(resolve, LONGER_THAN_A_STATUS_RETRY_MS);
    });

    return { requests: [...recorded], calls: [...timeline], failure };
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
        'PATCH /api/activity-logs-requests/idx/index-log/status',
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

  describe('fails as the server entry fails', () => {
    async function compared(
      run: (client: RemoteAgentClient) => Promise<unknown>,
      expected: number,
      options: Partial<LoggerOptions> = {},
    ) {
      const initial = { ...behaviour };
      const fromServer = await replayed(
        () => run(serverClientOf({ ...BY_NAME, ...options })),
        expected,
      );
      behaviour = { ...initial };
      const fromBrowser = await replayed(
        () => run(browserClientOf({ ...BY_NAME, ...options })),
        expected,
      );

      expect(fromBrowser).toEqual(fromServer);

      return fromBrowser;
    }

    it('resends a status update without its record ids when the Forest server refuses them', async () => {
      behaviour.statusFailures = 1;
      behaviour.statusFailureCode = 400;
      const { requests } = await compared(
        client => client.collection('users').create({ name: 'a' }),
        3,
      );

      expect(requests.map(({ body }) => body).slice(1)).toEqual([
        { status: 'completed', records: ['1'] },
        { status: 'completed' },
      ]);
    });

    it('does not retry a status update the Forest server forbids', async () => {
      behaviour.statusFailures = 5;
      behaviour.statusFailureCode = 403;
      const { requests } = await compared(client => client.collection('users').list(), 2);

      expect(requests.map(({ method }) => method)).toEqual(['POST', 'PATCH']);
    });

    it('refuses a read whose entry gets a 401', async () => {
      behaviour.logCreation = 401;
      const { failure } = await compared(client => client.collection('users').list(), 1);

      expect(failure).toEqual({ name: 'ActivityLogBlockedError', reason: 'notAuthorized' });
    });

    it('refuses a write on a Forest server without the route, naming it', async () => {
      behaviour.logCreation = 404;
      const { failure } = await compared(client => client.collection('users').delete([1]), 1);

      expect(failure).toEqual({ name: 'ActivityLogBlockedError', reason: 'endpointAbsent' });
    });

    it('refuses a write, and sends nothing, when the Forest token cannot be read', async () => {
      const serverToken = () => {
        throw new Error('no session');
      };

      const { calls, failure } = await compared(
        client => client.collection('users').create({ name: 'a' }),
        0,
        { serverToken },
      );

      expect(failure).toEqual({ name: 'ActivityLogBlockedError', reason: 'unavailable' });
      expect(calls).toEqual([]);
    });

    it('still runs a read when the Forest token cannot be read', async () => {
      const serverToken = () => {
        throw new Error('no session');
      };

      const { failure, calls } = await compared(client => client.collection('users').list(), 0, {
        serverToken,
      });

      expect(failure).toBeUndefined();
      expect(calls).toEqual(['AGENT GET']);
    });

    it('leaves pending the entry of an execute that got no answer', async () => {
      behaviour.agentHangs = true;
      const refund = (activityLogger: never, create: typeof createBrowserClient) =>
        create({
          agent: { url },
          token: 'agent-token',
          schema: SCHEMA as never,
          activityLogger,
          actionTimeoutMs: 50,
        })
          .collection('users')
          .action('refund', { recordId: 1 })
          .then(action => action.execute());

      const fromServer = await replayed(
        () =>
          refund(
            serverClient.createActivityLogger({
              serverUrl: url,
              serverToken: 'saas-token',
              renderingId: 42,
              source: serverClient.ActivityLogSource.MCP,
              logger,
            }) as never,
            createServerClient as never,
          ),
        1,
      );
      behaviour.agentHangs = true;
      const fromBrowser = await replayed(
        () =>
          refund(
            createActivityLogger({
              serverUrl: url,
              serverToken: () => 'saas-token',
              renderingId: 42,
              source: 'MCP',
              logger,
            }) as never,
            createBrowserClient,
          ),
        1,
      );

      expect(fromBrowser).toEqual(fromServer);
      expect(fromBrowser.requests.map(({ method }) => method)).toEqual(['POST']);
      expect(fromBrowser.failure).toEqual({ name: 'ActionOutcomeUnknownError', reason: undefined });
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
    await requestsOf(
      () =>
        browserClientOf()
          .collection('users')
          .list(undefined, {
            beforeCall: async () => {
              timeline.push('BEFORE CALL');
            },
          }),
      2,
    );

    expect(timeline).toEqual([
      'POST /api/activity-logs-requests/mcp',
      'BEFORE CALL',
      'AGENT GET',
      'PATCH /api/activity-logs-requests/idx/index-log/status',
    ]);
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

  it('writes to the console when given no logger', async () => {
    behaviour.logCreation = 500;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: createActivityLogger({
        serverUrl: url,
        serverToken: 'saas-token',
        renderingId: 42,
      }),
    });

    await client.collection('users').list();

    expect(warn).toHaveBeenCalledWith(
      "Activity log for 'index' could not be created, so the read ran without it",
      expect.objectContaining({ collectionName: 'users', renderingId: 42 }),
    );
    warn.mockRestore();
  });

  it('keeps the default status when an outcome cannot be read, as the server entry does', async () => {
    const throwing = {
      outcome: {
        ofResult: (): never => {
          throw new Error('unreadable');
        },
      },
    };
    const options = { serverUrl: url, serverToken: 'saas-token', renderingId: 42, logger };

    const fromServer = await replayed(
      () =>
        serverClient
          .createActivityLogger({ ...options, source: serverClient.ActivityLogSource.MCP })
          .run({ action: 'index', collectionName: 'users' }, async () => 'done', throwing),
      2,
    );
    const fromBrowser = await replayed(
      () =>
        createActivityLogger({ ...options, source: 'MCP' }).run(
          { action: 'index', collectionName: 'users' },
          async () => 'done',
          throwing,
        ),
      2,
    );

    expect(fromBrowser).toEqual(fromServer);
    expect(fromBrowser.requests[1].body).toEqual({ status: 'completed' });
    expect(logger).toHaveBeenCalledWith(
      'Error',
      "The 'index' activity log outcome could not be read, its default is used",
      { collectionName: 'users', cause: 'Error: unreadable' },
    );
  });

  it('logs, and fails nothing, when an entry written after the fact cannot be created', async () => {
    behaviour.logCreation = 500;

    createActivityLogger({
      serverUrl: url,
      serverToken: 'saas-token',
      renderingId: 42,
      logger,
    }).record({
      action: 'createApproval',
      collectionName: 'users',
    });
    await settled(1);
    await new Promise(resolve => {
      setTimeout(resolve, 50);
    });

    expect(logger).toHaveBeenCalledWith(
      'Error',
      "The 'createApproval' activity log could not be written",
      expect.objectContaining({ collectionName: 'users' }),
    );
  });

  it('gives up a status update the Forest server keeps refusing, and logs it', async () => {
    behaviour.statusFailures = STATUS_ATTEMPTS + 1;

    await browserClientOf().collection('users').list();
    await settled(1 + STATUS_ATTEMPTS);
    await new Promise(resolve => {
      setTimeout(resolve, LONGER_THAN_ALL_STATUS_RETRIES_MS);
    });

    expect(recorded.map(({ method }) => method)).toEqual([
      'POST',
      ...Array(STATUS_ATTEMPTS).fill('PATCH'),
    ]);
    expect(logger).toHaveBeenCalledWith(
      'Error',
      "Failed to mark the activity log as 'completed'",
      expect.objectContaining({ activityLogId: 'index-log', index: 'idx' }),
    );
  }, 10_000);

  describe('when the activity log cannot be created', () => {
    it('refuses a write whose entry the Forest server never answers, without calling the agent', async () => {
      behaviour.logHangs = true;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });

      try {
        const deletion = browserClientOf().collection('users').delete([1]);
        const failure = deletion.catch((error: unknown) => error);

        while (recorded.length === 0) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise(resolve => {
            setImmediate(resolve);
          });
        }

        jest.advanceTimersByTime(LONGER_THAN_THE_FOREST_SERVER_TIMEOUT_MS);

        expect(await failure).toMatchObject({
          name: 'ActivityLogBlockedError',
          reason: 'unavailable',
        });
        expect(timeline).toEqual(['POST /api/activity-logs-requests/mcp']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('refuses a write, without calling the agent', async () => {
      behaviour.logCreation = 500;

      const client = browserClientOf();

      await expect(client.collection('users').create({ name: 'a' })).rejects.toMatchObject({
        name: 'ActivityLogBlockedError',
        reason: 'unavailable',
      });
      expect(timeline).toEqual(['POST /api/activity-logs-requests/mcp']);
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

    it('refuses a write when the Forest server cannot be reached, without calling the agent', async () => {
      const client = new RemoteAgentClient({
        httpRequester: new HttpRequester('agent-token', { url }),
        activityLogger: createActivityLogger({
          serverUrl: 'http://localhost:1',
          serverToken: 'saas-token',
          renderingId: 42,
          logger,
        }),
      });

      await expect(client.collection('users').create({ name: 'a' })).rejects.toMatchObject({
        name: 'ActivityLogBlockedError',
        reason: 'unavailable',
      });
      expect(timeline).toEqual([]);
    });

    it('still runs a read whose answer carries no id to close it with', async () => {
      behaviour.logAnswer = { data: { id: null, attributes: {} } };

      await expect(browserClientOf().collection('users').list()).resolves.toEqual([]);
      expect(timeline).toEqual(['POST /api/activity-logs-requests/mcp', 'AGENT GET']);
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

    it("throws an error a page can recognise, with the Forest server's reason, when the request is refused", async () => {
      behaviour.approvalStatus = 403;
      behaviour.approvalAnswer = { errors: [{ detail: 'This role cannot request this approval' }] };

      const failure = await executeRefund().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ApprovalRequestCreationError);
      expect((failure as ApprovalRequestCreationError).cause).toMatchObject({
        message:
          'The Forest server answered POST /api/action-approvals with HTTP 403: This role cannot request this approval',
      });
      expect((await settled(3)).map(({ method, body }) => [method, body])).toContainEqual([
        'PATCH',
        { status: 'canceled' },
      ]);
    });

    it('logs the action canceled and the approval request, never the action as run', async () => {
      await executeRefund();

      const logged = (await settled(6)).filter(({ url: path }) =>
        path.startsWith('/api/activity-logs-requests'),
      );

      expect(logged).toHaveLength(4);
      expect(logged.map(({ method, url: path, body }) => [method, path, body])).toEqual(
        expect.arrayContaining([
          [
            'POST',
            '/api/activity-logs-requests/mcp',
            expect.objectContaining({ action: 'action', type: 'write', status: 'pending' }),
          ],
          ['PATCH', '/api/activity-logs-requests/idx/action-log/status', { status: 'canceled' }],
          [
            'POST',
            '/api/activity-logs-requests/mcp',
            expect.objectContaining({ action: 'createApproval', type: 'write', status: 'pending' }),
          ],
          [
            'PATCH',
            '/api/activity-logs-requests/idx/createApproval-log/status',
            { status: 'completed' },
          ],
        ]),
      );
    });
  });
});
