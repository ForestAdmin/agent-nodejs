import type { AddressInfo } from 'net';

import * as serverClient from '@forestadmin/forestadmin-client';
import http from 'http';

import {
  ActivityLogBlockedError,
  ApprovalRequestCreationError,
  createRemoteAgentClient as createBrowserClient,
  isApprovalRequested,
} from '../src/browser';
import { createActivityLogger } from '../src/browser-activity-logger';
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

type LogBody = { data?: { attributes?: { action?: string } } };

const DROPPED_CONNECTION = 0;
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

            if (behaviour.statusFailureCode === DROPPED_CONNECTION) return res.destroy();

            return reply(behaviour.statusFailureCode, {});
          }

          return reply(200, {});
        }

        if (req.url === '/api/action-approvals') {
          return reply(behaviour.approvalStatus, behaviour.approvalAnswer);
        }

        if (behaviour.logHangs) return undefined;

        const logged = (raw ? JSON.parse(raw) : {}) as LogBody;
        const action = logged.data?.attributes?.action;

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

  const COLLECTION_IDS = { users: 'users-id' };

  type LoggerOptions = { serverToken?: () => string };

  function frontServer({ serverToken }: LoggerOptions = {}) {
    return {
      source: 'front' as const,
      url,
      token: serverToken ?? (() => 'saas-token'),
      renderingId: 42,
      collectionIds: COLLECTION_IDS,
    };
  }

  function serverLoggerOf({ serverToken }: LoggerOptions = {}) {
    return serverClient.createActivityLogger({
      serverUrl: url,
      serverToken: serverToken ?? 'saas-token',
      renderingId: 42,
      source: serverClient.ActivityLogSource.BFF,
      logger,
      collectionIdOf: async name => COLLECTION_IDS[name as keyof typeof COLLECTION_IDS],
    });
  }

  function serverClientOf(options: LoggerOptions = {}) {
    return new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: serverLoggerOf(options),
    });
  }

  function browserClientOf(options: LoggerOptions = {}) {
    return new RemoteAgentClient({
      httpRequester: new HttpRequester('agent-token', { url }),
      activityLogger: createActivityLogger(frontServer(options), logger),
    });
  }

  const withoutSource = (requests: Recorded[]) => requests.map(({ source, ...rest }) => rest);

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

  describe('sends the Forest server what the server entry sends by collection id', () => {
    it('for a read, without the application source', async () => {
      const fromServer = await requestsOf(() => serverClientOf().collection('users').list(), 2);
      const fromBrowser = await requestsOf(() => browserClientOf().collection('users').list(), 2);

      expect(fromServer).toHaveLength(2);
      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
      expect(fromBrowser.map(({ method, url: path, source }) => [method, path, source])).toEqual([
        ['POST', '/api/activity-logs-requests', undefined],
        ['PATCH', '/api/activity-logs-requests/idx/index-log/status', undefined],
      ]);
      expect(fromBrowser[0]).toMatchObject({
        authorization: 'Bearer saas-token',
        body: {
          data: {
            attributes: { action: 'index', type: 'read', status: 'pending' },
            relationships: {
              rendering: { data: { id: '42', type: 'renderings' } },
              collection: { data: { id: 'users-id', type: 'collections' } },
            },
          },
        },
      });
    });

    it('for a created record, completed with its id', async () => {
      const fromServer = await requestsOf(
        () => serverClientOf().collection('users').create({ name: 'a' }),
        2,
      );
      const fromBrowser = await requestsOf(
        () => browserClientOf().collection('users').create({ name: 'a' }),
        2,
      );

      expect(fromServer).toHaveLength(2);
      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
      expect(fromBrowser[1].body).toEqual({ status: 'completed', records: ['1'] });
    });

    it('for an entry that names no collection', async () => {
      const entry = { action: 'index' as const };

      const fromServer = await requestsOf(() => serverLoggerOf().run(entry, async () => 'ok'), 2);
      const fromBrowser = await requestsOf(
        () => createActivityLogger(frontServer(), logger).run(entry, async () => 'ok'),
        2,
      );

      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
      expect(fromBrowser[0]).toMatchObject({
        url: '/api/activity-logs-requests',
        body: { data: { relationships: { collection: { data: null } } } },
      });
    });

    it('for a record history opened, logged once on its first page', async () => {
      const open = (client: RemoteAgentClient) => async () => {
        await client.collection('users').auditTrail(7);
        await client.collection('users').auditTrail(7, {
          cursor: {
            collection: 'users',
            recordId: '7',
            pageNumber: 2,
            pageSize: 20,
            filters: {},
          },
        });
      };

      const fromServer = await requestsOf(open(serverClientOf()), 2);
      const fromBrowser = await requestsOf(open(browserClientOf()), 2);

      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
      expect(fromBrowser.map(({ method, url: path }) => `${method} ${path}`)).toEqual([
        'POST /api/activity-logs-requests',
        'PATCH /api/activity-logs-requests/idx/openRecordHistory-log/status',
      ]);
      expect(fromBrowser[0].body).toMatchObject({
        data: {
          attributes: { type: 'read', action: 'openRecordHistory', records: ['7'] },
          relationships: { collection: { data: { id: 'users-id' } } },
        },
      });
    });

    it('for the project history opened, with no collection', async () => {
      const open = (client: RemoteAgentClient) => async () => {
        await client.auditTrail();
        await client.auditTrail({ cursor: { position: { after: 'c1' }, filters: {} } });
      };

      const fromServer = await requestsOf(open(serverClientOf()), 2);
      const fromBrowser = await requestsOf(open(browserClientOf()), 2);

      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
      expect(fromBrowser.map(({ method, url: path }) => `${method} ${path}`)).toEqual([
        'POST /api/activity-logs-requests',
        'PATCH /api/activity-logs-requests/idx/openProjectHistory-log/status',
      ]);
      expect(fromBrowser[0].body).toMatchObject({
        data: {
          attributes: { type: 'read', action: 'openProjectHistory', records: [] },
          relationships: { collection: { data: null } },
        },
      });
    });

    it('for a status transition the Forest server first refuses', async () => {
      behaviour.statusFailures = 1;
      const fromServer = await requestsOf(() => serverClientOf().collection('users').list(), 3);
      behaviour.statusFailures = 1;
      const fromBrowser = await requestsOf(() => browserClientOf().collection('users').list(), 3);

      expect(fromServer.map(({ method }) => method)).toEqual(['POST', 'PATCH', 'PATCH']);
      expect(withoutSource(fromBrowser)).toEqual(withoutSource(fromServer));
    });
  });

  describe('on a collection missing from forestServer.collectionIds', () => {
    it.each([
      ['a read', 'orders', (client: RemoteAgentClient) => client.collection('orders').list()],
      ['a write', 'orders', (client: RemoteAgentClient) => client.collection('orders').create({})],
      [
        'a call on an empty id',
        'blank',
        (client: RemoteAgentClient) => client.collection('blank').list(),
      ],
    ])('refuses %s, without calling the agent or the Forest server', async (_, name, call) => {
      const client = new RemoteAgentClient({
        httpRequester: new HttpRequester('agent-token', { url }),
        activityLogger: createActivityLogger(
          { ...frontServer(), collectionIds: { ...COLLECTION_IDS, blank: '' } },
          logger,
        ),
      });

      const failure = await call(client).catch((error: unknown) => error);

      expect(failure).toEqual(
        new Error(`No collection id for '${name}' in forestServer.collectionIds`),
      );
      expect(timeline).toEqual([]);
    });
  });

  describe('fails as the server entry fails', () => {
    async function compared(
      run: (client: RemoteAgentClient) => Promise<unknown>,
      expected: number,
      options: LoggerOptions = {},
    ) {
      const initial = { ...behaviour };
      const fromServer = await replayed(() => run(serverClientOf(options)), expected);
      behaviour = { ...initial };
      const fromBrowser = await replayed(() => run(browserClientOf(options)), expected);

      expect({ ...fromBrowser, requests: withoutSource(fromBrowser.requests) }).toEqual({
        ...fromServer,
        requests: withoutSource(fromServer.requests),
      });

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

    it.each([
      ['a dropped connection', DROPPED_CONNECTION],
      ['a 429', 429],
    ])('retries a status update that fails on %s', async (_, code) => {
      behaviour.statusFailures = 1;
      behaviour.statusFailureCode = code;
      const { requests } = await compared(client => client.collection('users').list(), 3);

      expect(requests.map(({ method }) => method)).toEqual(['POST', 'PATCH', 'PATCH']);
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
      const fromServer = await replayed(
        () =>
          createServerClient({
            agent: { url },
            token: 'agent-token',
            schema: SCHEMA as never,
            activityLogger: serverLoggerOf(),
            actionTimeoutMs: 50,
          })
            .collection('users')
            .action('refund', { recordId: 1 })
            .then(action => action.execute()),
        1,
      );
      behaviour.agentHangs = true;
      const fromBrowser = await replayed(
        () =>
          createBrowserClient({
            agent: { url },
            token: 'agent-token',
            schema: SCHEMA as never,
            forestServer: frontServer(),
            actionTimeoutMs: 50,
          })
            .collection('users')
            .action('refund', { recordId: 1 })
            .then(action => action.execute()),
        1,
      );

      expect(withoutSource(fromBrowser.requests)).toEqual(withoutSource(fromServer.requests));
      expect(fromBrowser.calls).toEqual(fromServer.calls);
      expect(fromBrowser.requests.map(({ method }) => method)).toEqual(['POST']);
      expect(fromBrowser.failure).toEqual({ name: 'ActionOutcomeUnknownError', reason: undefined });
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
      'POST /api/activity-logs-requests',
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
      activityLogger: createActivityLogger(frontServer()),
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
    const entry = { action: 'index' as const, collectionName: 'users' };

    const fromServer = await replayed(
      () => serverLoggerOf().run(entry, async () => 'done', throwing),
      2,
    );
    const fromBrowser = await replayed(
      () => createActivityLogger(frontServer(), logger).run(entry, async () => 'done', throwing),
      2,
    );

    expect(withoutSource(fromBrowser.requests)).toEqual(withoutSource(fromServer.requests));
    expect(fromBrowser.requests[1].body).toEqual({ status: 'completed' });
    expect(logger).toHaveBeenCalledWith(
      'Error',
      "The 'index' activity log outcome could not be read, its default is used",
      { collectionName: 'users', cause: 'Error: unreadable' },
    );
  });

  it('logs, and fails nothing, when an entry written after the fact cannot be created', async () => {
    behaviour.logCreation = 500;

    createActivityLogger(frontServer(), logger).record({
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
        expect(timeline).toEqual(['POST /api/activity-logs-requests']);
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
      expect(timeline).toEqual(['POST /api/activity-logs-requests']);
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
        activityLogger: createActivityLogger(
          { ...frontServer(), url: 'http://localhost:1' },
          logger,
        ),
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
      expect(timeline).toEqual(['POST /api/activity-logs-requests', 'AGENT GET']);
    });

    it('refuses a write whose answer carries no id to close it with', async () => {
      behaviour.logAnswer = { data: { id: null, attributes: {} } };

      await expect(browserClientOf().collection('users').delete([1])).rejects.toMatchObject({
        reason: 'dropped',
      });
    });
  });

  it('cannot be built without a front Forest server holding the collection ids', () => {
    const build = (forestServer: unknown) => () =>
      createBrowserClient({ agent: { url }, forestServer: forestServer as never });
    const needs =
      "An agent client needs `forestServer: { source: 'front', url, token, renderingId, collectionIds }`";

    // @ts-expect-error a page client always logs
    expect(() => createBrowserClient({ agent: { url } })).toThrow(needs);
    expect(() =>
      createBrowserClient({
        agent: { url },
        // @ts-expect-error the front logs by collection id
        forestServer: { source: 'front', url, token: 'saas-token', renderingId: 42 },
      }),
    ).toThrow(needs);
    expect(build({ ...frontServer(), source: 'MCP' })).toThrow(needs);
    expect(build({ ...frontServer(), url: '' })).toThrow(needs);
    expect(build({ ...frontServer(), token: undefined })).toThrow(needs);
    expect(build({ ...frontServer(), renderingId: undefined })).toThrow(needs);
    expect(build({ ...frontServer(), collectionIds: null })).toThrow(needs);
  });

  it('logs with its own logger, whatever activityLogger a caller slips in', async () => {
    const slipped = { run: jest.fn(), record: jest.fn() };

    const requests = await requestsOf(
      () =>
        createBrowserClient({
          agent: { url },
          token: 'agent-token',
          forestServer: frontServer(),
          ...({ activityLogger: slipped } as object),
        })
          .collection('users')
          .list(),
      2,
    );

    expect(slipped.run).not.toHaveBeenCalled();
    expect(requests.map(({ method, url: path }) => `${method} ${path}`)).toEqual([
      'POST /api/activity-logs-requests',
      'PATCH /api/activity-logs-requests/idx/index-log/status',
    ]);
  });

  describe('through the browser entry, on an action that needs an approval', () => {
    beforeEach(() => {
      behaviour.agentWrite = 403;
      behaviour.agentAnswer = {
        errors: [{ name: 'CustomActionRequiresApprovalError', detail: 'Needs an approval' }],
      };
    });

    async function executeRefund() {
      const client = createBrowserClient({
        agent: { url },
        token: 'agent-token',
        schema: SCHEMA as never,
        forestServer: frontServer(),
      });
      const action = await client.collection('users').action('refund', { recordId: 1 });

      return action.execute({ approvalRequestMessage: 'refund it' });
    }

    it('files the approval request in execute with the Forest server it logs to', async () => {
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
        activityLogger: serverLoggerOf(),
      })
        .collection('users')
        .action('refund', { recordId: 1 });
      const fromServer = await requestsOf(
        () => serverAction.execute({ approvalRequestMessage: 'refund it' }),
        6,
      );
      const fromBrowser = await requestsOf(() => executeRefund(), 6);

      const ordered = (requests: Recorded[]) =>
        [...requests].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

      expect(fromServer).toHaveLength(6);
      expect(ordered(fromBrowser).map(({ source }) => source)).toEqual(Array(6).fill(undefined));
      expect(withoutSource(ordered(fromBrowser))).toEqual(withoutSource(ordered(fromServer)));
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
            '/api/activity-logs-requests',
            {
              data: expect.objectContaining({
                attributes: expect.objectContaining({ action: 'action', type: 'write' }),
              }),
            },
          ],
          ['PATCH', '/api/activity-logs-requests/idx/action-log/status', { status: 'canceled' }],
          [
            'POST',
            '/api/activity-logs-requests',
            {
              data: expect.objectContaining({
                attributes: expect.objectContaining({ action: 'createApproval', type: 'write' }),
              }),
            },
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
