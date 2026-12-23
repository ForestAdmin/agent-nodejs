import type { AgentDispatchRequest, AgentDispatcher } from '../src/agent/in-process-transport';

import { ForestHttpApi } from '@forestadmin/forestadmin-client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';

import buildBff from '../src/build-bff';
import { fakeActivityLogsService, useActivityLogsService } from './helpers/activity-log';
import { ACCESS_TOKEN_KEY, TOKEN_ENCRYPTION_KEY } from './helpers/bff-access';
import { restoreFetchAfterEach } from './helpers/fetch-stub';
import { action, collection, column } from './read-model/fixtures';
import { parseConfig } from '../src/config/env-config';
import { issueBffAccessToken } from '../src/oauth/bff-token';

const fetchSchema = jest.fn();

jest.mock('../src/read-model/forest-schema-client', () => ({
  __esModule: true,
  default: class {
    fetchSchema = fetchSchema;
  },
}));

const AUTH_SECRET = 'auth-secret';
const RAW_KEY = `fgw_${'a'.repeat(16)}_${'b'.repeat(64)}`;
const RENDERING_ID = 17;
const CAPABILITIES_PATH = '/forest/_internal/capabilities';
const END_USER_SCOPE = {
  aggregator: 'and',
  conditions: [{ field: 'id', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' }],
};

const ENV = {
  FOREST_AUTH_SECRET: AUTH_SECRET,
  FOREST_ENV_SECRET: 'env-secret',
  FOREST_SERVER_URL: 'https://api.forestadmin.com',
  FOREST_APP_URL: 'https://app.forestadmin.com',
  BFF_TOKEN_ENCRYPTION_KEY: TOKEN_ENCRYPTION_KEY,
  BFF_DEFAULT_TIMEZONE: 'Europe/Paris',
} satisfies NodeJS.ProcessEnv;

const ADVERTISED = { agentCapabilities: { resolvesEndUserScopes: true }, collections: [] };

type AgentAnswer = { status: number; body: unknown };

function tagsOf({ headers }: AgentDispatchRequest): Record<string, string> {
  const token = headers.Authorization.replace('Bearer ', '');

  const { tags } = jsonwebtoken.verify(token, AUTH_SECRET) as {
    tags: { key: string; value: string }[];
  };

  return Object.fromEntries(tags.map(({ key, value }) => [key, value]));
}

/** An agent whose records are those of the end user its token names. */
function agentAnswering(capabilities: () => AgentAnswer | Promise<AgentAnswer>) {
  const handler = jest.fn(async (call: AgentDispatchRequest): Promise<AgentAnswer> => {
    if (call.path === CAPABILITIES_PATH) return capabilities();
    if (call.path.endsWith('/count')) return { status: 200, body: { count: 1 } };

    const owner = tagsOf(call)['endUser.id'] ?? 'none';

    return {
      status: 200,
      body: { data: [{ type: 'books', id: owner, attributes: { id: owner } }] },
    };
  });

  return { request: handler } as unknown as jest.Mocked<AgentDispatcher>;
}

function sessionToken(): string {
  return issueBffAccessToken({
    sid: 'session-1',
    serverAccess: 'unused-sealed-server-access',
    user: {
      id: 1,
      email: 'test@example.com',
      firstName: 'Test',
      lastName: 'User',
      team: 'admin',
      permissionLevel: 'admin',
      renderingId: 1,
      role: 'admin',
      tags: {},
    },
    renderingId: 1,
    signingKey: ACCESS_TOKEN_KEY,
    expiresInSeconds: 3600,
  });
}

describe('acting for the end user X-Forest-End-User names', () => {
  restoreFetchAfterEach();

  let logger: jest.Mock;
  let resolveKey: jest.Mock;
  let getRenderingPermissions: jest.SpyInstance;

  const linesOf = (level: string) => logger.mock.calls.filter(([logged]) => logged === level);
  const unscopedWarnings = () =>
    linesOf('Warn')
      .map(([, message]) => String(message))
      .filter(message => message.includes('without a scope'));

  async function gateway(
    dispatcher: AgentDispatcher | undefined = agentAnswering(() => ({
      status: 200,
      body: ADVERTISED,
    })),
  ) {
    const { callback } = await buildBff({ config: parseConfig(ENV), logger, dispatcher });

    return callback;
  }

  type Callback = Awaited<ReturnType<typeof gateway>>;

  const post = (callback: Callback, path: string, endUser?: string) => {
    const call = request(callback).post(path).set('X-Forest-Gateway-Key', RAW_KEY);

    return endUser === undefined ? call : call.set('X-Forest-End-User', endUser);
  };

  beforeEach(() => {
    logger = jest.fn();
    resolveKey = jest.fn(async () => ({
      user: {
        id: 42,
        email: 'service@example.com',
        firstName: 'Service',
        lastName: 'Account',
        team: 'Support',
        tags: [
          { key: 'region', value: 'eu' },
          { key: 'EndUser.id', value: 'from-the-user' },
        ],
        permissionLevel: 'admin',
      },
      renderingId: RENDERING_ID,
      allowedOrigins: [],
      saasAccessToken: 'server-token',
    }));
    global.fetch = jest.fn(async (url: unknown) => ({
      ok: true,
      status: 200,
      statusText: 'ok',
      headers: new Headers(),
      json: async () =>
        String(url).endsWith('/bff-api-keys/resolve') ? resolveKey() : { data: { id: '42' } },
    })) as unknown as typeof fetch;
    useActivityLogsService(fakeActivityLogsService());
    getRenderingPermissions = jest
      .spyOn(ForestHttpApi.prototype, 'getRenderingPermissions')
      .mockResolvedValue({ collections: { books: { scope: null } } } as never);
    fetchSchema.mockReset().mockResolvedValue({
      collections: [
        collection(
          'books',
          [column('id'), column('title')],
          [action('Archive', '/forest/_actions/books/0/archive')],
        ),
      ],
      meta: {},
    });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('with a service account key', () => {
    it('puts the end user in the agent token, and no reserved tag of the user', async () => {
      const agent = agentAnswering(() => ({ status: 200, body: ADVERTISED }));

      const response = await post(await gateway(agent), '/agent/v1/books/list', 'user-1').send({});

      expect(response.status).toBe(200);
      expect(response.body.data).toEqual([expect.objectContaining({ id: 'user-1' })]);
      expect(agent.request.mock.calls.map(([call]) => tagsOf(call))).toEqual([
        { region: 'eu', 'endUser.id': 'user-1' },
        { region: 'eu', 'endUser.id': 'user-1' },
      ]);
    });

    it('serves a request without the header as the account itself, asking the agent nothing more', async () => {
      const agent = agentAnswering(() => ({ status: 404, body: {} }));

      const response = await post(await gateway(agent), '/agent/v1/books/list').send({});

      expect(response.status).toBe(200);
      expect(response.body.data).toEqual([expect.objectContaining({ id: 'none' })]);
      expect(agent.request).toHaveBeenCalledTimes(1);
      expect(getRenderingPermissions).not.toHaveBeenCalled();
    });

    it('serves two concurrent requests of one key each as its own end user', async () => {
      const callback = await gateway();
      await post(callback, '/agent/v1/books/list', 'warms-the-key-cache').send({});

      const [first, second] = await Promise.all([
        post(callback, '/agent/v1/books/list', 'user-1').send({}),
        post(callback, '/agent/v1/books/list', 'user-2').send({}),
      ]);

      expect(first.body.data).toEqual([expect.objectContaining({ id: 'user-1' })]);
      expect(second.body.data).toEqual([expect.objectContaining({ id: 'user-2' })]);
      expect(resolveKey).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['blank', '   '],
      ['empty', ''],
      ['over 255 characters', 'a'.repeat(256)],
      ['a list', 'user-1, user-2'],
      ['outside ASCII', 'us\u00e9r'],
    ])('answers 400 to a header that is %s, without calling the agent', async (_, endUser) => {
      const agent = agentAnswering(() => ({ status: 200, body: ADVERTISED }));

      const response = await post(await gateway(agent), '/agent/v1/books/list', endUser).send({});

      expect(response.status).toBe(400);
      expect(response.body.error).toEqual({
        type: 'invalid_request',
        status: 400,
        message: expect.stringContaining('X-Forest-End-User'),
      });
      expect(agent.request).not.toHaveBeenCalled();
    });

    it('serves the key again after a refused header', async () => {
      const callback = await gateway();

      await post(callback, '/agent/v1/books/list', ' ').send({});
      const response = await post(callback, '/agent/v1/books/list', 'user-1').send({});

      expect(response.status).toBe(200);
    });

    it.each([
      ['does not advertise the capability', () => ({ status: 200, body: { collections: [] } })],
      [
        'advertises it with anything but true',
        () => ({
          status: 200,
          body: { agentCapabilities: { resolvesEndUserScopes: 'true' }, collections: [] },
        }),
      ],
      ['serves no capabilities route', () => ({ status: 404, body: {} })],
      ['cannot be reached', () => Promise.reject(new Error('connect ECONNREFUSED'))],
    ])('answers 403 when the agent %s', async (_, capabilities) => {
      const agent = agentAnswering(capabilities);

      const response = await post(await gateway(agent), '/agent/v1/books/list', 'user-1').send({});

      expect(response.status).toBe(403);
      expect(response.body.error).toMatchObject({ type: 'end_user_not_supported', status: 403 });
      expect(agent.request).toHaveBeenCalledTimes(1);
    });

    it('answers 403 for a legacy agent whose capabilities the Gateway would synthesize', async () => {
      fetchSchema.mockResolvedValue({
        collections: [collection('books', [column('id')])],
        meta: { liana: 'forest-express-mongoose', liana_version: '9.7.0' },
      });
      const agent = agentAnswering(() => ({ status: 404, body: {} }));

      const response = await post(await gateway(agent), '/agent/v1/books/list', 'user-1').send({
        projection: ['id'],
      });

      expect(response.status).toBe(403);
    });

    it('asks the agent on every request, so an upgraded agent is served at once', async () => {
      const capabilities = jest
        .fn()
        .mockResolvedValueOnce({ status: 404, body: {} })
        .mockResolvedValue({ status: 200, body: ADVERTISED });
      const callback = await gateway(agentAnswering(capabilities));

      const refused = await post(callback, '/agent/v1/books/list', 'user-1').send({});
      const served = await post(callback, '/agent/v1/books/list', 'user-1').send({});
      await post(callback, '/agent/v1/books/list', 'user-1').send({});

      expect([refused.status, served.status]).toEqual([403, 200]);
      expect(capabilities).toHaveBeenCalledTimes(3);
    });

    it('answers 403 when no agent is configured', async () => {
      const { callback } = await buildBff({ config: parseConfig(ENV), logger });

      const response = await post(callback, '/agent/v1/books/list', 'user-1').send({});

      expect(response.status).toBe(403);
      expect(response.body.error.type).toBe('end_user_not_supported');
    });

    it('logs why the agent could not enforce the scopes, and never the end user', async () => {
      const agent = agentAnswering(() => ({ status: 404, body: {} }));

      await post(await gateway(agent), '/agent/v1/books/list', 'user-secret-id').send({});

      expect(linesOf('Warn')).toContainEqual([
        'Warn',
        'Request for an end user refused',
        expect.objectContaining({
          renderingId: RENDERING_ID,
          reason: 'agent-cannot-enforce',
          cause: expect.stringContaining('HTTP 404'),
        }),
      ]);
      expect(JSON.stringify(logger.mock.calls)).not.toContain('user-secret-id');
    });

    it.each([
      ['a body field', '/agent/v1/books/list', { endUser: 'user-2' }],
      ['an action body field', '/agent/v1/books/actions/Archive/form', { endUser: 'user-2' }],
    ])('refuses %s naming an end user', async (_, path, body) => {
      const response = await post(await gateway(), path, 'user-1').send({ recordIds: [], ...body });

      expect(response.status).toBe(400);
    });

    it('ignores a query parameter naming an end user', async () => {
      const path = '/agent/v1/books/list?X-Forest-End-User=user-2&endUser.id=user-2';

      const response = await post(await gateway(), path, 'user-1').send({});

      expect(response.body.data).toEqual([expect.objectContaining({ id: 'user-1' })]);
    });

    it('serves the schema contract for an end user', async () => {
      const response = await request(await gateway())
        .get('/agent/v1/context')
        .set('X-Forest-Gateway-Key', RAW_KEY)
        .set('X-Forest-End-User', 'user-1');

      expect(response.status).toBe(200);
    });

    it('keeps the AI relay refused for an end user', async () => {
      const response = await post(await gateway(), '/agent/v1/ai/query', 'user-1').send({});

      expect(response.status).toBe(403);
      expect(response.body.error.type).toBe('oauth_required');
    });
  });

  describe('the warning on a collection every end user can read', () => {
    it('is logged once, whatever the end user and the operation', async () => {
      const callback = await gateway();

      await post(callback, '/agent/v1/books/list', 'user-1').send({});
      await post(callback, '/agent/v1/books/list', 'user-2').send({});
      await post(callback, '/agent/v1/books/count', 'user-1').send({});
      await new Promise(setImmediate);

      expect(unscopedWarnings()).toEqual([expect.stringContaining('Collection "books"')]);
    });

    it('is logged for an action', async () => {
      await post(await gateway(), '/agent/v1/books/actions/Archive/form', 'user-1').send({
        recordIds: ['1'],
      });
      await new Promise(setImmediate);

      expect(unscopedWarnings()).toEqual([expect.stringContaining('Collection "books"')]);
    });

    it('is not logged when the scope names the end user', async () => {
      getRenderingPermissions.mockResolvedValue({
        collections: { books: { scope: END_USER_SCOPE } },
      });

      await post(await gateway(), '/agent/v1/books/list', 'user-1').send({});
      await new Promise(setImmediate);

      expect(getRenderingPermissions).toHaveBeenCalledWith(RENDERING_ID, {
        envSecret: ENV.FOREST_ENV_SECRET,
        forestServerUrl: ENV.FOREST_SERVER_URL,
      });
      expect(unscopedWarnings()).toEqual([]);
    });

    it('never delays the answer while the scopes are being read', async () => {
      getRenderingPermissions.mockReturnValue(new Promise(() => {}));

      const response = await post(await gateway(), '/agent/v1/books/list', 'user-1').send({});

      expect(response.status).toBe(200);
    });
  });

  describe('with an OAuth session', () => {
    const list = (callback: Callback) =>
      request(callback)
        .post('/agent/v1/books/list')
        .set('Authorization', `Bearer ${sessionToken()}`);

    it('answers 400 to the header, without calling the agent', async () => {
      const agent = agentAnswering(() => ({ status: 200, body: ADVERTISED }));

      const response = await list(await gateway(agent))
        .set('X-Forest-End-User', 'user-1')
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.error).toEqual({
        type: 'invalid_request',
        status: 400,
        message: 'X-Forest-End-User is only accepted with a service account key',
      });
      expect(agent.request).not.toHaveBeenCalled();
    });

    it('serves the session when the header is absent', async () => {
      const response = await list(await gateway()).send({});

      expect(response.status).toBe(200);
    });

    it('answers 401, not 400, to an invalid session sent with the header', async () => {
      const response = await request(await gateway())
        .post('/agent/v1/books/list')
        .set('Authorization', 'Bearer not-a-session')
        .set('X-Forest-End-User', 'user-1')
        .send({});

      expect(response.status).toBe(401);
    });
  });
});
