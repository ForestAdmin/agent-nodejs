import type { Logger } from '../src/ports/logger-port';

import request from 'supertest';

import createActionRoutesMiddleware from '../src/action/action-routes-middleware';
import buildBff from '../src/build-bff';
import { restoreFetchAfterEach, stubEnvironmentIdFetch, stubFetch } from './helpers/fetch-stub';
import { parseConfig } from '../src/config/env-config';
import createDataRoutesMiddleware from '../src/data/data-routes-middleware';
import createSessionTokenCodec from '../src/oauth/session-token';
import version from '../src/version';

jest.mock('../src/oauth/session-token', () => ({
  __esModule: true,
  default: jest.fn(jest.requireActual('../src/oauth/session-token').default),
}));

jest.mock('../src/data/data-routes-middleware', () => {
  const actual = jest.requireActual('../src/data/data-routes-middleware');

  return { ...actual, __esModule: true, default: jest.fn(actual.default) };
});

jest.mock('../src/action/action-routes-middleware', () => {
  const actual = jest.requireActual('../src/action/action-routes-middleware');

  return { ...actual, __esModule: true, default: jest.fn(actual.default) };
});

const VALID_ENV = {
  FOREST_AUTH_SECRET: 'auth-secret',
  FOREST_ENV_SECRET: 'env-secret',
  FOREST_SERVER_URL: 'https://api.forestadmin.com',
  FOREST_APP_URL: 'https://app.forestadmin.com',
  AGENT_URL: 'https://agent.example.com',
  BFF_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
} satisfies NodeJS.ProcessEnv;

const noopLogger: Logger = () => undefined;

async function buildCallback(env: NodeJS.ProcessEnv) {
  const { callback } = await buildBff({ config: parseConfig(env), logger: noopLogger });

  return callback;
}

describe('buildBff', () => {
  restoreFetchAfterEach();

  beforeEach(() => {
    jest.mocked(createDataRoutesMiddleware).mockClear();
    jest.mocked(createActionRoutesMiddleware).mockClear();
    stubEnvironmentIdFetch();
  });

  it('should use the configured absolute lifetime for new sessions', async () => {
    await buildCallback({ ...VALID_ENV, BFF_SESSION_TTL_SECONDS: '172800' });
    const { results } = jest.mocked(createSessionTokenCodec).mock;
    const codec = results[results.length - 1].value;
    const before = Date.now();
    const expiration = codec.newSessionExpiresAt();
    expect(expiration).toBeGreaterThanOrEqual(before + 172800000);
    expect(expiration).toBeLessThanOrEqual(Date.now() + 172800000);
  });

  it('should cap every transport it builds with the configured BFF_AGENT_TIMEOUT_MS', async () => {
    await buildBff({
      config: parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: '2500' }),
      logger: noopLogger,
    });

    const capped = { agent: { url: VALID_ENV.AGENT_URL }, timeoutMs: 2500 };

    expect(createDataRoutesMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ transport: capped }),
    );
    expect(createActionRoutesMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ transport: capped }),
    );
  });

  it('should hand the data and action routes the Forest server their activity logs are written to', async () => {
    await buildBff({ config: parseConfig(VALID_ENV), logger: noopLogger });

    expect(createDataRoutesMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ forestServerUrl: VALID_ENV.FOREST_SERVER_URL }),
    );
    expect(createActionRoutesMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ forestServerUrl: VALID_ENV.FOREST_SERVER_URL }),
    );
  });

  describe('when every required key is present', () => {
    it('should answer /health with ok and the version', async () => {
      const callback = await buildCallback(VALID_ENV);

      const response = await request(callback).get('/health');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        status: 'ok',
        version,
        configured: { oauth: true, ai: true, cors: true, openapi: true, filterOperators: true },
      });
    });

    it('should set the version header on /health, which only holds if it is mounted first', async () => {
      const callback = await buildCallback(VALID_ENV);

      const response = await request(callback).get('/health');

      expect(response.headers['x-forest-bff-version']).toBe(version);
    });
  });

  describe('when a required key is missing', () => {
    it('should answer /health with degraded', async () => {
      const callback = await buildCallback({ ...VALID_ENV, AGENT_URL: undefined });

      const response = await request(callback).get('/health');

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        status: 'degraded',
        version,
        configured: { oauth: true, ai: true, cors: true, openapi: true, filterOperators: false },
      });
    });

    it('should warn naming the missing keys', async () => {
      const logger = jest.fn();

      await buildBff({ config: parseConfig({ ...VALID_ENV, AGENT_URL: undefined }), logger });

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Missing required configuration; /health will report degraded',
        { missing: ['AGENT_URL'] },
      );
    });
  });

  it('should set the version header on every response', async () => {
    const callback = await buildCallback(VALID_ENV);

    const response = await request(callback).get('/unknown-path');

    expect(response.headers['x-forest-bff-version']).toBe(version);
  });

  it('should answer 401 on an unauthenticated agent route', async () => {
    const callback = await buildCallback(VALID_ENV);

    const response = await request(callback).post('/agent/v1/companies/list').send({});

    expect(response.status).toBe(401);
  });

  describe('when the host serves the BFF under a prefix', () => {
    it('should point the docs page at the prefixed document and bundle', async () => {
      const { callback } = await buildBff({
        config: parseConfig(VALID_ENV),
        logger: noopLogger,
        basePath: '/bff',
      });

      const response = await request(callback).get('/docs');

      expect(response.status).toBe(200);
      expect(response.text).toContain('"/bff/agent/openapi.json"');
      expect(response.text).toContain('src="/bff/docs/redoc.standalone.js"');
    });

    it('should leave the routes themselves unprefixed, since the host strips before dispatching', async () => {
      const { callback } = await buildBff({
        config: parseConfig(VALID_ENV),
        logger: noopLogger,
        basePath: '/bff',
      });

      const response = await request(callback).get('/health');

      expect(response.status).toBe(200);
    });
  });

  describe('when the BFF owns the origin root', () => {
    it('should emit unprefixed asset paths', async () => {
      const callback = await buildCallback(VALID_ENV);

      const response = await request(callback).get('/docs');

      expect(response.text).toContain('"/agent/openapi.json"');
      expect(response.text).toContain('src="/docs/redoc.standalone.js"');
    });

    it('should emit the same paths for the root basePath, not a // that names a host', async () => {
      const { callback } = await buildBff({
        config: parseConfig(VALID_ENV),
        logger: noopLogger,
        basePath: '/',
      });

      const response = await request(callback).get('/docs');

      expect(response.text).toContain('"/agent/openapi.json"');
      expect(response.text).toContain('src="/docs/redoc.standalone.js"');
      expect(response.text).not.toContain('//agent/openapi.json');
    });
  });

  describe('when the basePath is not a plain path prefix', () => {
    it('should refuse to build rather than publish a mount nobody serves', async () => {
      await expect(
        buildBff({
          config: parseConfig(VALID_ENV),
          logger: noopLogger,
          basePath: 'https://bff.example.com',
        }),
      ).rejects.toThrow('Invalid Gateway API base path "https://bff.example.com"');
    });
  });

  describe('invalidate', () => {
    it('should be safe on a deployment whose agent edge is not mounted', async () => {
      const bff = await buildBff({
        config: parseConfig({ ...VALID_ENV, FOREST_AUTH_SECRET: undefined }),
        logger: noopLogger,
      });

      expect(() => bff.invalidate()).not.toThrow();
    });
  });

  describe('when allowedOAuthClients is set', () => {
    const ZENDESK_REDIRECT_URI = 'https://app.forestadmin.com/zendesk-oauth-redirect';
    const AUTHORIZE_QUERY = {
      client_id: 'zendesk',
      redirect_uri: ZENDESK_REDIRECT_URI,
      response_type: 'code',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
      state: 'state-xyz',
    };

    function stubRegisteredClientFetch(): void {
      const ok = (body: unknown) => ({
        ok: true,
        status: 200,
        statusText: 'ok',
        json: async () => body,
      });

      stubFetch(undefined).mockImplementation(async (url: string) =>
        String(url).includes('/oauth/register/')
          ? ok({ client_id: 'zendesk', redirect_uris: [ZENDESK_REDIRECT_URI] })
          : ok({ data: { id: '42' } }),
      );
    }

    it('should reject an OAuth client outside the normalized allowed domains', async () => {
      stubRegisteredClientFetch();
      const { callback } = await buildBff({
        config: parseConfig(VALID_ENV),
        logger: noopLogger,
        allowedOAuthClients: [' CLAUDE.ai '],
      });

      const response = await request(callback).get('/oauth/authorize').query(AUTHORIZE_QUERY);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_client');
      expect(response.headers.location).toBeUndefined();
    });

    it('should accept an OAuth client on an allowed domain', async () => {
      stubRegisteredClientFetch();
      const { callback } = await buildBff({
        config: parseConfig(VALID_ENV),
        logger: noopLogger,
        allowedOAuthClients: ['forestadmin.com'],
      });

      const response = await request(callback).get('/oauth/authorize').query(AUTHORIZE_QUERY);

      expect(response.status).toBe(302);
      const location = new URL(response.headers.location);
      expect(location.origin + location.pathname).toBe(
        `${VALID_ENV.FOREST_APP_URL}/oauth/authorize`,
      );
      expect(location.searchParams.get('environmentId')).toBe('42');
    });

    it('should refuse to build on a list with no domain', async () => {
      await expect(
        buildBff({ config: parseConfig(VALID_ENV), logger: noopLogger, allowedOAuthClients: [] }),
      ).rejects.toThrow('Invalid allowedOAuthClients: no domains to allow');
    });

    it('should refuse to build on an entry that is not a bare domain', async () => {
      await expect(
        buildBff({
          config: parseConfig(VALID_ENV),
          logger: noopLogger,
          allowedOAuthClients: ['https://claude.ai'],
        }),
      ).rejects.toThrow('Invalid allowedOAuthClients entry "https://claude.ai"');
    });
  });

  describe('when logging the effective allow-list', () => {
    it('should list the built-in Zendesk app origin when nothing is configured', async () => {
      const logger = jest.fn();

      await buildBff({ config: parseConfig(VALID_ENV), logger });

      expect(logger).toHaveBeenCalledWith(
        'Info',
        'Allowed origins: https://*.apps.zdusercontent.com',
      );
    });

    it('should list the configured origins before the built-in one', async () => {
      const logger = jest.fn();

      await buildBff({
        config: parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'https://ok.example.com' }),
        logger,
      });

      expect(logger).toHaveBeenCalledWith(
        'Info',
        'Allowed origins: https://ok.example.com, https://*.apps.zdusercontent.com',
      );
    });

    it('should not warn that no browser can call it', async () => {
      const logger = jest.fn();

      await buildBff({ config: parseConfig(VALID_ENV), logger });

      expect(logger).not.toHaveBeenCalledWith('Warn', expect.stringContaining('No allowed origin'));
    });
  });

  describe('boot warnings under a label map', () => {
    it('should name the labeled key in the missing-configuration warning', async () => {
      const logger = jest.fn();

      await buildBff({
        config: parseConfig({ ...VALID_ENV, FOREST_AUTH_SECRET: undefined }),
        logger,
        labels: { FOREST_AUTH_SECRET: 'authSecret' },
      });

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Missing required configuration; /health will report degraded',
        { missing: ['authSecret'] },
      );
    });
  });
});
