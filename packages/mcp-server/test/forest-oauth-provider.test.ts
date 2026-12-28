import type { Logger } from '../src/server';
import type { TokenTtlOptions } from '../src/utils/token-ttl';
import type { OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth';
import type { Response } from 'express';

import { EndUserRefusedError } from '@forestadmin/agent-client';
import createForestAdminClient, {
  GatewayApiKeyClient,
  parseGatewayApiKey,
} from '@forestadmin/forestadmin-client';
import {
  InsufficientScopeError,
  InvalidClientError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import jsonwebtoken from 'jsonwebtoken';

import forestServerIssueTokenSchema from './helpers/forest-server-issue-token-schema';
import MockServer from './test-utils/mock-server';
import ForestOAuthProvider from '../src/forest-oauth-provider';
import GatewayApiKeyAuthenticator from '../src/gateway-api-key-authenticator';

const mockAuthenticate = jest.fn();

jest.mock('jsonwebtoken');
jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.createMockFromModule<object>('@forestadmin/forestadmin-client'),
  isClientAllowed: jest.requireActual('@forestadmin/forestadmin-client').isClientAllowed,
}));
jest.mock('../src/gateway-api-key-authenticator', () => ({
  __esModule: true,
  ...jest.requireActual('../src/gateway-api-key-authenticator'),
  default: jest.fn().mockImplementation(() => ({ authenticate: mockAuthenticate })),
}));

const mockCreateForestAdminClient = createForestAdminClient as jest.MockedFunction<
  typeof createForestAdminClient
>;
const mockJwtDecode = jsonwebtoken.decode as jest.Mock;
const mockJwtSign = jsonwebtoken.sign as jest.Mock;

const TEST_ENV_SECRET = 'test-env-secret';
const TEST_AUTH_SECRET = 'test-auth-secret';
const TEST_FOREST_APP_URL = 'https://app.forestadmin.com';

function createProvider(
  forestServerUrl = 'https://api.forestadmin.com',
  agentUrl?: string,
  tokenTtl?: TokenTtlOptions,
  logger: Logger = console.info,
) {
  return new ForestOAuthProvider({
    forestServerUrl,
    forestAppUrl: TEST_FOREST_APP_URL,
    envSecret: TEST_ENV_SECRET,
    authSecret: TEST_AUTH_SECRET,
    logger,
    agentUrl,
    tokenTtl,
  });
}

describe('ForestOAuthProvider', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let mockServer: MockServer;
  const originalFetch = global.fetch;

  beforeAll(() => {
    originalEnv = { ...process.env };
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    process.env.FOREST_ENV_SECRET = TEST_ENV_SECRET;
    process.env.FOREST_AUTH_SECRET = TEST_AUTH_SECRET;
    mockServer = new MockServer();
  });

  afterEach(() => {
    mockServer.reset();
  });

  describe('constructor', () => {
    it('should create instance with forestServerUrl', () => {
      const customProvider = createProvider('https://custom.forestadmin.com');

      expect(customProvider).toBeDefined();
    });

    it('should create instance with custom forestAppUrl', () => {
      const customProvider = new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: 'https://custom-app.forestadmin.com',
        envSecret: TEST_ENV_SECRET,
        authSecret: TEST_AUTH_SECRET,
        logger: console.info,
      });

      expect(customProvider).toBeDefined();
    });

    it('should build a Forest client that refetches permissions on a miss', () => {
      createProvider('https://custom.forestadmin.com');

      expect(mockCreateForestAdminClient).toHaveBeenLastCalledWith({
        forestServerUrl: 'https://custom.forestadmin.com',
        envSecret: TEST_ENV_SECRET,
        instantCacheRefresh: false,
      });
    });

    it("should expose the Forest client's permission service", () => {
      const permissionService = { canTriggerCustomAction: jest.fn() };
      mockCreateForestAdminClient.mockReturnValueOnce({
        permissionService,
      } as unknown as ReturnType<typeof createForestAdminClient>);

      expect(createProvider().permissionService).toBe(permissionService);
    });
  });

  describe('initialize', () => {
    it('should not throw when envSecret is empty string', async () => {
      const customProvider = new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: TEST_FOREST_APP_URL,
        envSecret: '',
        authSecret: TEST_AUTH_SECRET,
        logger: console.info,
      });

      await expect(customProvider.initialize()).resolves.not.toThrow();
    });

    it('should fetch environmentId from Forest Admin API', async () => {
      mockServer.get('/liana/environment', {
        data: { id: '98765', attributes: { api_endpoint: 'https://api.example.com' } },
      });
      global.fetch = mockServer.fetch;

      const testProvider = createProvider();

      await testProvider.initialize();

      // Verify fetch was called with correct URL and headers
      expect(mockServer.fetch).toHaveBeenCalledWith(
        'https://api.forestadmin.com/liana/environment',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            'forest-secret-key': 'test-env-secret',
            'Content-Type': 'application/json',
          }),
        }),
      );
    });

    it('should set environmentId after successful initialization', async () => {
      mockServer.get('/liana/environment', {
        data: { id: '54321', attributes: { api_endpoint: 'https://api.example.com' } },
      });
      global.fetch = mockServer.fetch;

      const testProvider = createProvider();

      await testProvider.initialize();

      // Verify environmentId is set by checking authorize redirect includes it
      const mockResponse = { redirect: jest.fn() };
      const mockClient = {
        client_id: 'test-client',
        redirect_uris: ['https://example.com/callback'],
      } as OAuthClientInformationFull;

      await testProvider.authorize(
        mockClient,
        {
          redirectUri: 'https://example.com/callback',
          codeChallenge: 'challenge',
          state: 'state',
          scopes: ['mcp:read'],
          resource: new URL('https://localhost:3931'),
        },
        mockResponse as unknown as Response,
      );

      const redirectUrl = new URL((mockResponse.redirect as jest.Mock).mock.calls[0][0]);
      expect(redirectUrl.searchParams.get('environmentId')).toBe('54321');
    });

    it('should handle non-OK response from Forest Admin API', async () => {
      mockServer.get('/liana/environment', { error: 'Unauthorized' }, 401);
      global.fetch = mockServer.fetch;

      const loggerSpy = jest.fn();
      const testProvider = new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: TEST_FOREST_APP_URL,
        envSecret: TEST_ENV_SECRET,
        authSecret: TEST_AUTH_SECRET,
        logger: loggerSpy,
      });

      await testProvider.initialize();

      expect(loggerSpy).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining('Failed to fetch environmentId from Forest Admin API'),
      );
    });

    it('should handle fetch network errors gracefully', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Network error'));

      const loggerSpy = jest.fn();
      const testProvider = new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: TEST_FOREST_APP_URL,
        envSecret: TEST_ENV_SECRET,
        authSecret: TEST_AUTH_SECRET,
        logger: loggerSpy,
      });

      await testProvider.initialize();

      expect(loggerSpy).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining('Failed to fetch environmentId from Forest Admin API'),
      );
    });

    it('should use correct forest server URL for API call', async () => {
      mockServer.get('/liana/environment', {
        data: { id: '11111', attributes: { api_endpoint: 'https://api.example.com' } },
      });
      global.fetch = mockServer.fetch;

      const testProvider = createProvider('https://custom.forestadmin.com');

      await testProvider.initialize();

      expect(mockServer.fetch).toHaveBeenCalledWith(
        'https://custom.forestadmin.com/liana/environment',
        expect.any(Object),
      );
    });
  });

  describe('clientsStore.getClient', () => {
    it('should fetch client from Forest Admin API', async () => {
      const clientData = {
        client_id: 'test-client-123',
        redirect_uris: ['https://example.com/callback'],
        client_name: 'Test Client',
      };
      mockServer.get('/oauth/register/test-client-123', clientData);
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      const client = await provider.clientsStore.getClient('test-client-123');

      expect(client).toEqual(clientData);
      expect(mockServer.fetch).toHaveBeenCalledWith(
        'https://api.forestadmin.com/oauth/register/test-client-123',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
        }),
      );
    });

    it('should return undefined when client is not found', async () => {
      mockServer.get('/oauth/register/unknown-client', { error: 'Not found' }, 404);
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      const client = await provider.clientsStore.getClient('unknown-client');

      expect(client).toBeUndefined();
    });

    it('should return undefined on server error', async () => {
      mockServer.get('/oauth/register/error-client', { error: 'Internal error' }, 500);
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      const client = await provider.clientsStore.getClient('error-client');

      expect(client).toBeUndefined();
    });
  });

  describe('authorize', () => {
    let mockResponse: Partial<Response>;
    let mockClient: OAuthClientInformationFull;
    let initializedProvider: ForestOAuthProvider;

    beforeEach(async () => {
      mockResponse = {
        redirect: jest.fn(),
      };
      mockClient = {
        client_id: 'test-client-id',
        redirect_uris: ['https://example.com/callback'],
      } as OAuthClientInformationFull;

      // Create provider and mock the fetch to set environmentId
      initializedProvider = createProvider();

      // Mock fetch to return a valid response
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
          }),
      });
      global.fetch = mockFetch;

      await initializedProvider.initialize();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should redirect to Forest Admin authentication URL', async () => {
      await initializedProvider.authorize(
        mockClient,
        {
          redirectUri: 'https://example.com/callback',
          codeChallenge: 'test-code-challenge',
          state: 'test-state',
          scopes: ['mcp:read', 'profile'],
          resource: new URL('https://localhost:3931'),
        },
        mockResponse as Response,
      );

      expect(mockResponse.redirect).toHaveBeenCalledWith(
        expect.stringContaining('https://app.forestadmin.com/oauth/authorize'),
      );
    });

    it('should include all required query parameters in redirect URL', async () => {
      await initializedProvider.authorize(
        mockClient,
        {
          redirectUri: 'https://example.com/callback',
          codeChallenge: 'test-code-challenge',
          state: 'test-state',
          scopes: ['mcp:read', 'profile'],
          resource: new URL('https://localhost:3931'),
        },
        mockResponse as Response,
      );

      const redirectCall = (mockResponse.redirect as jest.Mock).mock.calls[0][0];
      const url = new URL(redirectCall);

      expect(url.hostname).toBe('app.forestadmin.com');
      expect(url.pathname).toBe('/oauth/authorize');
      expect(url.searchParams.get('redirect_uri')).toBe('https://example.com/callback');
      expect(url.searchParams.get('code_challenge')).toBe('test-code-challenge');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('client_id')).toBe('test-client-id');
      expect(url.searchParams.get('state')).toBe('test-state');
      expect(url.searchParams.get('scope')).toBe('mcp:read profile');
      expect(url.searchParams.get('environmentId')).toBe('12345');
    });

    it('should redirect to error URL when environmentId is not set', async () => {
      // Create a provider without initializing (environmentId is undefined)
      const uninitializedProvider = createProvider();

      await uninitializedProvider.authorize(
        mockClient,
        {
          redirectUri: 'https://example.com/callback',
          codeChallenge: 'test-code-challenge',
          state: 'test-state',
          scopes: ['mcp:read'],
          resource: new URL('https://localhost:3931'),
        },
        mockResponse as Response,
      );

      const redirectCall = (mockResponse.redirect as jest.Mock).mock.calls[0][0];

      expect(redirectCall).toContain('https://example.com/callback');
      expect(redirectCall).toContain('error=server_error');
    });

    it('should use custom forestAppUrl for redirect', async () => {
      const customAppUrl = 'https://custom-app.forestadmin.com';
      const customProvider = new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: customAppUrl,
        envSecret: TEST_ENV_SECRET,
        authSecret: TEST_AUTH_SECRET,
        logger: console.info,
      });

      // Mock fetch to return a valid response for initialize
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
          }),
      });

      await customProvider.initialize();

      await customProvider.authorize(
        mockClient,
        {
          redirectUri: 'https://example.com/callback',
          codeChallenge: 'test-code-challenge',
          state: 'test-state',
          scopes: ['mcp:read'],
          resource: new URL('https://localhost:3931'),
        },
        mockResponse as Response,
      );

      const redirectCall = (mockResponse.redirect as jest.Mock).mock.calls[0][0];
      const url = new URL(redirectCall);

      expect(url.hostname).toBe('custom-app.forestadmin.com');
      expect(url.pathname).toBe('/oauth/authorize');
    });
  });

  describe('exchangeAuthorizationCode', () => {
    let mockClient: OAuthClientInformationFull;
    let mockGetUserInfo: jest.Mock;

    beforeEach(() => {
      mockClient = {
        client_id: 'test-client-id',
        redirect_uris: ['https://example.com/callback'],
        scope: 'mcp:read mcp:write',
      } as OAuthClientInformationFull;

      // Setup mock for forestAdminClient
      mockGetUserInfo = jest.fn().mockResolvedValue({
        id: 123,
        email: 'user@example.com',
        firstName: 'Test',
        lastName: 'User',
        team: 'Operations',
        role: 'Admin',
        tags: {},
        renderingId: 456,
        permissionLevel: 'admin',
      });

      mockCreateForestAdminClient.mockReturnValue({
        authService: {
          getUserInfo: mockGetUserInfo,
        },
      } as unknown as ReturnType<typeof createForestAdminClient>);

      // Setup mock for jsonwebtoken - decode is called twice:
      // first for access token, then for refresh token
      const now = Math.floor(Date.now() / 1000);
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: 456 },
          exp: now + 3600, // expires in 1 hour
          iat: now,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({
          exp: now + 604800, // expires in 7 days
          iat: now,
        });
      mockJwtSign.mockReturnValue('mocked-jwt-token');
    });

    afterEach(() => {
      jest.clearAllMocks();
    });

    it('signs only mcp:read when Forest keeps the granted scope under meta', async () => {
      const now = Math.floor(Date.now() / 1000);
      mockJwtDecode
        .mockReset()
        .mockImplementation((token: string) =>
          token === 'forest-access-token'
            ? { meta: { renderingId: 456, scope: 'mcp:read mcp:write' }, exp: now + 3600, iat: now }
            : { exp: now + 604800, iat: now },
        );
      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', {
          access_token: 'forest-access-token',
          refresh_token: 'forest-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      global.fetch = mockServer.fetch;

      await createProvider().exchangeAuthorizationCode(
        mockClient,
        'auth-code-123',
        'code-verifier-456',
        'https://example.com/callback',
      );

      expect(mockJwtSign).toHaveBeenCalledWith(
        expect.objectContaining({ serverToken: 'forest-access-token', scopes: ['mcp:read'] }),
        'test-auth-secret',
        { expiresIn: expect.any(Number) },
      );
    });

    it('should exchange authorization code with Forest Admin server', async () => {
      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', {
          access_token: 'forest-access-token',
          refresh_token: 'forest-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'mcp:read',
        });
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      const result = await provider.exchangeAuthorizationCode(
        mockClient,
        'auth-code-123',
        'code-verifier-456',
        'https://example.com/callback',
      );

      expect(mockServer.fetch).toHaveBeenCalledWith(
        'https://api.forestadmin.com/oauth/token',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'forest-secret-key': 'test-env-secret',
          }),
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: 'auth-code-123',
            redirect_uri: 'https://example.com/callback',
            client_id: 'test-client-id',
            code_verifier: 'code-verifier-456',
          }),
        }),
      );

      expect(result.access_token).toBe('mocked-jwt-token');
      expect(result.refresh_token).toBe('mocked-jwt-token');
      expect(result.token_type).toBe('Bearer');
      // expires_in is calculated as exp - now, so it should be approximately 3600
      expect(result.expires_in).toBeGreaterThan(3590);
      expect(result.expires_in).toBeLessThanOrEqual(3600);
      expect(result.scope).toBe('mcp:read');

      expect(mockJwtDecode).toHaveBeenCalledWith('forest-access-token');
      expect(mockJwtDecode).toHaveBeenCalledWith('forest-refresh-token');
      expect(mockGetUserInfo).toHaveBeenCalledWith(456, 'forest-access-token');

      // First call: access token - expiresIn is calculated as exp - now, so it's approximately 3600
      expect(mockJwtSign).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 123,
          email: 'user@example.com',
          firstName: 'Test',
          lastName: 'User',
          renderingId: 456,
          // snake_case duplicates for Ruby (forest_liana) compatibility
          first_name: 'Test',
          last_name: 'User',
          rendering_id: '456',
          permission_level: 'admin',
          tags: [],
          serverToken: 'forest-access-token',
        }),
        'test-auth-secret',
        { expiresIn: expect.any(Number) },
      );

      // Second call: refresh token - expiresIn is calculated as exp - now, so it's approximately 604800
      expect(mockJwtSign).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'refresh',
          clientId: 'test-client-id',
          userId: 123,
          renderingId: 456,
          serverRefreshToken: 'forest-refresh-token',
        }),
        'test-auth-secret',
        { expiresIn: expect.any(Number) },
      );
    });

    it('should automatically convert all camelCase user claims to snake_case', async () => {
      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', {
          access_token: 'forest-access-token',
          refresh_token: 'forest-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'mcp:read',
        });
      global.fetch = mockServer.fetch;

      const provider = createProvider();
      await provider.exchangeAuthorizationCode(
        mockClient,
        'auth-code-123',
        'code-verifier-456',
        'https://example.com/callback',
      );

      const signedPayload = mockJwtSign.mock.calls[0][0];

      // All camelCase UserInfo fields should have snake_case equivalents
      expect(signedPayload).toHaveProperty('first_name', 'Test');
      expect(signedPayload).toHaveProperty('last_name', 'User');
      expect(signedPayload).toHaveProperty('permission_level', 'admin');
      expect(signedPayload).toHaveProperty('rendering_id', '456');

      // Original camelCase fields should still be present
      expect(signedPayload).toHaveProperty('firstName', 'Test');
      expect(signedPayload).toHaveProperty('lastName', 'User');
      expect(signedPayload).toHaveProperty('permissionLevel', 'admin');
      expect(signedPayload).toHaveProperty('renderingId', 456);

      // Non-user fields should not be snake_cased
      expect(signedPayload).toHaveProperty('serverToken');
      expect(signedPayload).not.toHaveProperty('server_token');
    });

    it('should convert non-empty tags to array format for Ruby compatibility', async () => {
      mockGetUserInfo.mockResolvedValue({
        id: 123,
        email: 'user@example.com',
        firstName: 'Test',
        lastName: 'User',
        team: 'Operations',
        role: 'Admin',
        tags: { region: 'EU', plan: 'enterprise' },
        renderingId: 456,
        permissionLevel: 'admin',
      });

      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', {
          access_token: 'forest-access-token',
          refresh_token: 'forest-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'mcp:read',
        });
      global.fetch = mockServer.fetch;

      const provider = createProvider();
      await provider.exchangeAuthorizationCode(
        mockClient,
        'auth-code-123',
        'code-verifier-456',
        'https://example.com/callback',
      );

      expect(mockJwtSign).toHaveBeenCalledWith(
        expect.objectContaining({
          tags: [
            { key: 'region', value: 'EU' },
            { key: 'plan', value: 'enterprise' },
          ],
        }),
        'test-auth-secret',
        { expiresIn: expect.any(Number) },
      );
    });

    it('should throw error when token exchange fails', async () => {
      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', { error: 'invalid_grant' }, 400);
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      await expect(
        provider.exchangeAuthorizationCode(
          mockClient,
          'invalid-code',
          'code-verifier',
          'https://example.com/callback',
        ),
      ).rejects.toThrow('Failed to exchange authorization code');
    });
  });

  describe('exchangeRefreshToken', () => {
    let mockClient: OAuthClientInformationFull;
    let mockGetUserInfo: jest.Mock;

    beforeEach(() => {
      mockClient = {
        client_id: 'test-client-id',
        redirect_uris: ['https://example.com/callback'],
        scope: 'mcp:read mcp:write',
      } as OAuthClientInformationFull;

      mockGetUserInfo = jest.fn().mockResolvedValue({
        id: 123,
        email: 'user@example.com',
        firstName: 'Test',
        lastName: 'User',
        team: 'Operations',
        role: 'Admin',
        tags: {},
        renderingId: 456,
        permissionLevel: 'admin',
      });

      mockCreateForestAdminClient.mockReturnValue({
        authService: {
          getUserInfo: mockGetUserInfo,
        },
      } as unknown as ReturnType<typeof createForestAdminClient>);

      mockJwtSign.mockReturnValue('new-mocked-jwt-token');
    });

    afterEach(() => {
      jest.clearAllMocks();
    });

    it('should exchange refresh token for new tokens', async () => {
      // Mock jwt.verify to return decoded refresh token
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
      });

      // Mock jwt.decode - called twice: first for access token, then for refresh token
      const now = Math.floor(Date.now() / 1000);
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: 456 },
          exp: now + 3600, // expires in 1 hour
          iat: now,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({
          exp: now + 604800, // expires in 7 days
          iat: now,
        });

      mockServer.post('/oauth/token', {
        access_token: 'new-forest-access-token',
        refresh_token: 'new-forest-refresh-token',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'mcp:read',
      });
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      const result = await provider.exchangeRefreshToken(mockClient, 'valid-refresh-token');

      expect(result.access_token).toBe('new-mocked-jwt-token');
      expect(result.refresh_token).toBe('new-mocked-jwt-token');
      expect(result.token_type).toBe('Bearer');
      // expires_in is calculated as exp - now, so it should be approximately 3600
      expect(result.expires_in).toBeGreaterThan(3590);
      expect(result.expires_in).toBeLessThanOrEqual(3600);

      expect(mockServer.fetch).toHaveBeenCalledWith(
        'https://api.forestadmin.com/oauth/token',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: 'forest-refresh-token',
            client_id: 'test-client-id',
          }),
        }),
      );
    });

    it('should throw error for invalid refresh token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockImplementation(() => {
        throw new Error('invalid signature');
      });

      const provider = createProvider();

      await expect(
        provider.exchangeRefreshToken(mockClient, 'invalid-refresh-token'),
      ).rejects.toThrow('Invalid refresh token');
    });

    it('should throw error for expired refresh token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockImplementation(() => {
        throw new jsonwebtoken.TokenExpiredError('jwt expired', new Date());
      });

      const provider = createProvider();

      await expect(
        provider.exchangeRefreshToken(mockClient, 'expired-refresh-token'),
      ).rejects.toThrow('Refresh token has expired');
    });

    it('should throw error when token type is not refresh', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'access',
        clientId: 'test-client-id',
      });

      const provider = createProvider();

      await expect(provider.exchangeRefreshToken(mockClient, 'access-token')).rejects.toThrow(
        'Invalid token type',
      );
    });

    it('should throw error when client_id does not match', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'different-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
      });

      const provider = createProvider();

      await expect(
        provider.exchangeRefreshToken(mockClient, 'refresh-token-for-different-client'),
      ).rejects.toThrow('Token was not issued to this client');
    });

    it('propagates the OAuth code when Forest rejects the refresh', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'expired-forest-refresh-token',
      });

      mockServer.post('/oauth/token', { error: 'invalid_grant' }, 400);
      global.fetch = mockServer.fetch;

      const provider = createProvider();

      await expect(
        provider.exchangeRefreshToken(mockClient, 'valid-refresh-token'),
      ).rejects.toMatchObject({ errorCode: 'invalid_grant' });
    });

    describe('refresh body sent to the Forest issueToken route', () => {
      async function refreshAndCaptureBody(scopes?: string[]): Promise<Record<string, unknown>> {
        (jsonwebtoken.verify as jest.Mock).mockReturnValue({
          type: 'refresh',
          clientId: 'test-client-id',
          userId: 123,
          renderingId: 456,
          serverRefreshToken: 'forest-refresh-token',
        });
        const now = Math.floor(Date.now() / 1000);
        mockJwtDecode
          .mockReturnValueOnce({ meta: { renderingId: 456 }, exp: now + 3600, iat: now })
          .mockReturnValueOnce({ exp: now + 604800, iat: now });
        mockServer.post('/oauth/token', {
          access_token: 'new-forest-access-token',
          refresh_token: 'new-forest-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
        global.fetch = mockServer.fetch;

        const provider: OAuthServerProvider = createProvider();

        await provider.exchangeRefreshToken(mockClient, 'valid-refresh-token', scopes);

        const [, options] = (mockServer.fetch as jest.Mock).mock.calls.find(
          ([url]) => url === 'https://api.forestadmin.com/oauth/token',
        );

        return JSON.parse(options.body);
      }

      it('leaves out the scope the client sends, so Forest keeps the original grant', async () => {
        const body = await refreshAndCaptureBody(['mcp:read', 'mcp:write', 'mcp:action']);

        expect(forestServerIssueTokenSchema.validate(body).error).toBeUndefined();
        expect(body).toEqual({
          grant_type: 'refresh_token',
          refresh_token: 'forest-refresh-token',
          client_id: 'test-client-id',
        });
      });

      it('refreshes an mcp:read grant when the client asks for mcp:write too', async () => {
        (jsonwebtoken.verify as jest.Mock).mockReturnValue({
          type: 'refresh',
          clientId: 'test-client-id',
          userId: 123,
          renderingId: 456,
          serverRefreshToken: 'forest-refresh-token',
        });
        const now = Math.floor(Date.now() / 1000);
        mockJwtDecode
          .mockReset()
          .mockImplementation((token: string) =>
            token === 'new-forest-access-token'
              ? { meta: { renderingId: 456, scope: 'mcp:read' }, exp: now + 3600, iat: now }
              : { exp: now + 604800, iat: now },
          );
        const grantedScopes = ['mcp:read'];
        global.fetch = jest.fn(async (_url: string, options: { body: string }) => {
          const { scope } = JSON.parse(options.body);
          const exceeding = scope?.split(' ').find(s => !grantedScopes.includes(s));

          if (exceeding) {
            return new globalThis.Response(
              JSON.stringify({
                error: 'invalid_scope',
                error_description: `Requested scope '${exceeding}' exceeds original scope`,
              }),
              { status: 400 },
            );
          }

          return new globalThis.Response(
            JSON.stringify({
              access_token: 'new-forest-access-token',
              refresh_token: 'new-forest-refresh-token',
              expires_in: 3600,
              token_type: 'Bearer',
              scope: 'mcp:read',
            }),
            { status: 200 },
          );
        }) as unknown as typeof fetch;

        const provider: OAuthServerProvider = createProvider();
        const result = await provider.exchangeRefreshToken(mockClient, 'valid-refresh-token', [
          'mcp:read',
          'mcp:write',
          'mcp:action',
        ]);

        expect(result).toEqual(
          expect.objectContaining({
            access_token: 'new-mocked-jwt-token',
            refresh_token: 'new-mocked-jwt-token',
            token_type: 'Bearer',
          }),
        );
      });

      it.each([
        ['no scopes', undefined],
        ['an empty scope list', []],
        ['a scope', ['mcp:read']],
      ])(
        'passes the issueToken schema without scope when the client sends %s',
        async (_, scopes) => {
          const body = await refreshAndCaptureBody(scopes);

          expect(forestServerIssueTokenSchema.validate(body).error).toBeUndefined();
          expect(body).not.toHaveProperty('scope');
        },
      );
    });
  });

  describe('verifyAccessToken', () => {
    it('accepts a signed access token without a type claim', async () => {
      const jwt = jest.requireActual<typeof jsonwebtoken>('jsonwebtoken');
      const claims = {
        id: 123,
        email: 'user@example.com',
        renderingId: 456,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
      };
      const token = jwt.sign(claims, TEST_AUTH_SECRET, { expiresIn: 3600 });

      (jsonwebtoken.verify as jest.Mock).mockImplementation(jwt.verify);

      const decoded = jwt.decode(token) as jsonwebtoken.JwtPayload;
      expect(decoded).not.toHaveProperty('type');

      const provider = createProvider();

      await expect(provider.verifyAccessToken(token)).resolves.toEqual({
        token,
        clientId: '123',
        expiresAt: decoded.exp,
        scopes: ['mcp:read'],
        extra: {
          userId: 123,
          email: 'user@example.com',
          renderingId: 456,
          environmentApiEndpoint: undefined,
          forestServerToken: 'forest-server-token',
        },
      });
    });

    it('refuses an interactive user token sent with X-Forest-End-User', async () => {
      (jsonwebtoken.verify as jest.Mock).mockClear();
      const provider = createProvider();

      await expect(
        provider.verifyAccessToken('valid-access-token', {
          endUserHeader: { values: ['user-42'], agrees: true },
        }),
      ).rejects.toMatchObject({ name: 'EndUserRefusedError', reason: 'not-accepted' });
      expect(jsonwebtoken.verify).not.toHaveBeenCalled();
    });

    it('should verify and decode a valid access token', async () => {
      const mockDecoded = {
        id: 123,
        email: 'user@example.com',
        renderingId: 456,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      };

      (jsonwebtoken.verify as jest.Mock).mockReturnValue(mockDecoded);

      const provider = createProvider();

      const result = await provider.verifyAccessToken('valid-access-token');

      expect(result.token).toBe('valid-access-token');
      expect(result.clientId).toBe('123');
      expect(result.expiresAt).toBe(mockDecoded.exp);
      expect(result.scopes).toEqual(['mcp:read']);
      expect(result.extra).toEqual({
        userId: 123,
        email: 'user@example.com',
        renderingId: 456,
        environmentApiEndpoint: undefined,
        forestServerToken: 'forest-server-token',
      });
    });

    it('uses agentUrl as the tool callback endpoint when configured', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        id: 1,
        email: 'user@example.com',
        renderingId: 2,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      });

      const provider = createProvider(
        'https://api.forestadmin.com',
        'http://forest-agent.internal:3310',
      );
      const result = await provider.verifyAccessToken('valid-access-token');

      expect((result.extra as { environmentApiEndpoint: string }).environmentApiEndpoint).toBe(
        'http://forest-agent.internal:3310',
      );
    });

    it('falls back to the environment api_endpoint when no agentUrl is set', async () => {
      mockServer.get('/liana/environment', {
        data: { id: '1', attributes: { api_endpoint: 'https://public.example.com' } },
      });
      global.fetch = mockServer.fetch;

      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        id: 1,
        email: 'user@example.com',
        renderingId: 2,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      });

      const provider = createProvider();
      await provider.initialize();
      const result = await provider.verifyAccessToken('valid-access-token');

      expect((result.extra as { environmentApiEndpoint: string }).environmentApiEndpoint).toBe(
        'https://public.example.com',
      );
    });

    it('should throw error for expired access token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockImplementation(() => {
        throw new jsonwebtoken.TokenExpiredError('jwt expired', new Date());
      });

      const provider = createProvider();

      await expect(provider.verifyAccessToken('expired-token')).rejects.toThrow(
        'Access token has expired',
      );
    });

    it('should throw error for invalid access token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockImplementation(() => {
        throw new jsonwebtoken.JsonWebTokenError('invalid signature');
      });

      const provider = createProvider();

      await expect(provider.verifyAccessToken('invalid-token')).rejects.toThrow(
        'Invalid access token',
      );
    });

    it('should throw error when using refresh token as access token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
      });

      const provider = createProvider();

      await expect(provider.verifyAccessToken('refresh-token')).rejects.toThrow(
        'Cannot use refresh token as access token',
      );
    });

    it('should only accept HS256-signed tokens', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        id: 123,
        email: 'user@example.com',
        renderingId: 456,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      const provider = createProvider();
      await provider.verifyAccessToken('valid-access-token');

      expect(jsonwebtoken.verify).toHaveBeenCalledWith('valid-access-token', TEST_AUTH_SECRET, {
        algorithms: ['HS256'],
      });
    });

    describe('when the token is not an MCP access token', () => {
      const validClaims = {
        id: 123,
        email: 'user@example.com',
        renderingId: 456,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
      };

      it.each([
        ['it carries a foreign type', { ...validClaims, type: 'bff_access' }],
        ['it has no serverToken', { ...validClaims, serverToken: undefined }],
        ['it has no scopes', { ...validClaims, scopes: undefined }],
        ['its renderingId is not a number', { ...validClaims, renderingId: '456' }],
      ])('should reject it as an invalid token when %s', async (_label, claims) => {
        (jsonwebtoken.verify as jest.Mock).mockReturnValue(claims);

        const provider = createProvider();

        await expect(provider.verifyAccessToken('foreign-token')).rejects.toThrow(
          new InvalidTokenError('Invalid access token'),
        );
      });
    });

    it('should include environmentApiEndpoint after initialize is called', async () => {
      mockServer.get('/liana/environment', {
        data: {
          id: '12345',
          attributes: { api_endpoint: 'https://api.example.com' },
        },
      });

      global.fetch = mockServer.fetch;

      const mockDecoded = {
        id: 123,
        email: 'user@example.com',
        renderingId: 456,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      };

      (jsonwebtoken.verify as jest.Mock).mockReturnValue(mockDecoded);

      const provider = createProvider();

      // Call initialize to fetch environment data
      await provider.initialize();

      const result = await provider.verifyAccessToken('valid-access-token');

      expect(result.extra).toEqual({
        userId: 123,
        email: 'user@example.com',
        renderingId: 456,
        environmentId: 12345,
        environmentApiEndpoint: 'https://api.example.com',
        forestServerToken: 'forest-server-token',
      });
    });
  });

  describe('verifyAccessToken with a service account credential', () => {
    const PARSED = { keyId: 'a'.repeat(16), secret: 'b'.repeat(64) };
    const CREDENTIAL = `fgw_${PARSED.keyId}_${PARSED.secret}`;
    const EXPIRES_AT = Math.floor(Date.now() / 1000) + 300;
    const AUTHENTICATED = {
      identity: {
        user: {
          id: 42,
          email: 'bot@forest.local',
          firstName: 'Bot',
          lastName: null,
          team: 'Operations',
          tags: [],
          permissionLevel: 'user',
        },
        renderingId: 7,
        saasAccessToken: 'saas-token',
      },
      agentToken: 'agent-token',
      expiresAt: EXPIRES_AT,
    };

    beforeEach(() => {
      (parseGatewayApiKey as jest.Mock).mockImplementation(raw =>
        raw === CREDENTIAL ? PARSED : null,
      );
      mockAuthenticate.mockReset();
      (jsonwebtoken.verify as jest.Mock).mockClear();
    });

    afterEach(() => {
      (parseGatewayApiKey as jest.Mock).mockReset();
    });

    it('should resolve credentials for the mcp service with the env secret', () => {
      createProvider('https://custom.forestadmin.com');

      expect(GatewayApiKeyClient).toHaveBeenLastCalledWith({
        forestServerUrl: 'https://custom.forestadmin.com',
        envSecret: TEST_ENV_SECRET,
        service: 'mcp',
      });
      expect(GatewayApiKeyAuthenticator).toHaveBeenLastCalledWith({
        client: jest.mocked(GatewayApiKeyClient).mock.instances.at(-1),
        authSecret: TEST_AUTH_SECRET,
      });
    });

    it('should build the auth info of the service account from the credential', async () => {
      mockAuthenticate.mockResolvedValue(AUTHENTICATED);

      const result = await createProvider().verifyAccessToken(CREDENTIAL);

      expect(mockAuthenticate).toHaveBeenCalledWith(PARSED, { endUserHeader: undefined });
      expect(result).toEqual({
        token: 'agent-token',
        clientId: `service-account-key:${PARSED.keyId}`,
        expiresAt: EXPIRES_AT,
        scopes: ['mcp:read'],
        extra: {
          userId: 42,
          email: 'bot@forest.local',
          renderingId: 7,
          environmentApiEndpoint: undefined,
          forestServerToken: 'saas-token',
        },
      });
    });

    it('should hand the request end user to the authenticator and carry the one it resolved', async () => {
      mockAuthenticate.mockResolvedValue({ ...AUTHENTICATED, endUserId: 'user-42' });

      const endUserHeader = { values: ['user-42'], agrees: true };

      const result = await createProvider().verifyAccessToken(CREDENTIAL, { endUserHeader });

      expect(mockAuthenticate).toHaveBeenCalledWith(PARSED, { endUserHeader });
      expect(result.extra).toEqual(expect.objectContaining({ endUserId: 'user-42' }));
    });

    it('should leave endUserId out of a credential that does not act for an end user', async () => {
      mockAuthenticate.mockResolvedValue(AUTHENTICATED);

      const result = await createProvider().verifyAccessToken(CREDENTIAL);

      expect(result.extra).not.toHaveProperty('endUserId');
    });

    it("should carry the environment's id once initialized", async () => {
      mockServer.get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      });
      global.fetch = mockServer.fetch;
      mockAuthenticate.mockResolvedValue(AUTHENTICATED);
      const provider = createProvider();
      await provider.initialize();

      const result = await provider.verifyAccessToken(CREDENTIAL);

      expect(result.extra).toEqual(expect.objectContaining({ environmentId: 12345 }));
    });

    it('should not verify the credential as a JWT', async () => {
      mockAuthenticate.mockResolvedValue(AUTHENTICATED);

      await createProvider().verifyAccessToken(CREDENTIAL);

      expect(jsonwebtoken.verify).not.toHaveBeenCalled();
    });

    it('should use agentUrl as the tool callback endpoint when configured', async () => {
      mockAuthenticate.mockResolvedValue(AUTHENTICATED);

      const result = await createProvider(
        'https://api.forestadmin.com',
        'http://forest-agent.internal:3310',
      ).verifyAccessToken(CREDENTIAL);

      expect((result.extra as { environmentApiEndpoint: string }).environmentApiEndpoint).toBe(
        'http://forest-agent.internal:3310',
      );
    });

    it('should propagate a refusal and log it with the key id', async () => {
      const refusal = new InsufficientScopeError(
        "The project's plan does not include the Gateway MCP",
      );
      mockAuthenticate.mockRejectedValue(refusal);
      const logger = jest.fn();

      await expect(
        createProvider(
          'https://api.forestadmin.com',
          undefined,
          undefined,
          logger,
        ).verifyAccessToken(CREDENTIAL),
      ).rejects.toBe(refusal);
      expect(logger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining(`Service account credential ${PARSED.keyId} refused`),
      );
    });

    it('should propagate a refused end-user header without logging an Error', async () => {
      const refusal = new EndUserRefusedError('invalid');
      mockAuthenticate.mockRejectedValue(refusal);
      const logger = jest.fn();

      await expect(
        createProvider(
          'https://api.forestadmin.com',
          undefined,
          undefined,
          logger,
        ).verifyAccessToken(CREDENTIAL),
      ).rejects.toBe(refusal);
      expect(logger).not.toHaveBeenCalledWith('Error', expect.anything());
    });

    it('should log the cause of a refusal', async () => {
      const refusal = Object.assign(
        new ServerError('Unable to resolve the service account credential'),
        {
          cause: new Error('Gateway API key resolve failed (status 404)'),
        },
      );
      mockAuthenticate.mockRejectedValue(refusal);
      const logger = jest.fn();

      await createProvider('https://api.forestadmin.com', undefined, undefined, logger)
        .verifyAccessToken(CREDENTIAL)
        .catch(() => undefined);

      expect(logger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining(
          'Unable to resolve the service account credential (Error: Gateway API key resolve failed (status 404))',
        ),
      );
    });

    it('should verify a token that is not a credential as an OAuth access token', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        id: 1,
        email: 'user@example.com',
        renderingId: 2,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      const result = await createProvider().verifyAccessToken('valid-access-token');

      expect(mockAuthenticate).not.toHaveBeenCalled();
      expect(result.token).toBe('valid-access-token');
    });
  });

  describe('tokenTtl', () => {
    const NOW_MS = Date.UTC(2026, 0, 1);
    const nowInSeconds = Math.floor(NOW_MS / 1000);
    const FOREST_ACCESS_TTL = 3600;
    const FOREST_REFRESH_TTL = 604800;

    let mockClient: OAuthClientInformationFull;

    function primeForestTokens() {
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: 456 },
          exp: nowInSeconds + FOREST_ACCESS_TTL,
          iat: nowInSeconds,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({
          exp: nowInSeconds + FOREST_REFRESH_TTL,
          iat: nowInSeconds,
        });
      mockJwtSign.mockReturnValue('mocked-jwt-token');

      mockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .post('/oauth/token', {
          access_token: 'forest-access-token',
          refresh_token: 'forest-refresh-token',
          expires_in: FOREST_ACCESS_TTL,
          token_type: 'Bearer',
          scope: 'mcp:read',
        });
      global.fetch = mockServer.fetch;
    }

    const signedTtl = (nthCall: number) => mockJwtSign.mock.calls[nthCall - 1][2].expiresIn;
    const signedPayload = (nthCall: number) => mockJwtSign.mock.calls[nthCall - 1][0];

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(NOW_MS);

      mockClient = {
        client_id: 'test-client-id',
        redirect_uris: ['https://example.com/callback'],
        scope: 'mcp:read mcp:write',
      } as OAuthClientInformationFull;

      mockCreateForestAdminClient.mockReturnValue({
        authService: {
          getUserInfo: jest.fn().mockResolvedValue({
            id: 123,
            email: 'user@example.com',
            firstName: 'Test',
            lastName: 'User',
            team: 'Operations',
            role: 'Admin',
            tags: {},
            renderingId: 456,
            permissionLevel: 'admin',
          }),
        },
      } as unknown as ReturnType<typeof createForestAdminClient>);

      primeForestTokens();
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.clearAllMocks();
    });

    it('shortens both token lifetimes to the configured caps', async () => {
      const provider = createProvider(undefined, undefined, {
        accessTokenSeconds: 900,
        refreshTokenSeconds: 86400,
      });

      const result = await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(signedTtl(1)).toBe(900);
      expect(signedTtl(2)).toBe(86400);
      expect(result.expires_in).toBe(900);
    });

    it('never extends beyond the lifetimes Forest granted', async () => {
      const provider = createProvider(undefined, undefined, {
        accessTokenSeconds: 7200,
        refreshTokenSeconds: 30 * 24 * 3600,
      });

      const result = await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(signedTtl(1)).toBe(FOREST_ACCESS_TTL);
      expect(signedTtl(2)).toBe(FOREST_REFRESH_TTL);
      expect(result.expires_in).toBe(FOREST_ACCESS_TTL);
    });

    it('warns when the access cap exceeds the lifetime Forest granted', async () => {
      const logger = jest.fn();
      const provider = createProvider(undefined, undefined, { accessTokenSeconds: 7200 }, logger);

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining(`tokenTtl.accessTokenSeconds=7200 exceeds the 3600s`),
      );
    });

    it('stays silent when the refresh cap exceeds one Forest refresh lifetime', async () => {
      const logger = jest.fn();
      const provider = createProvider(
        undefined,
        undefined,
        { refreshTokenSeconds: 30 * 24 * 3600 },
        logger,
      );

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(logger).not.toHaveBeenCalled();
    });

    it('warns once per field instead of on every token issuance', async () => {
      const logger = jest.fn();
      const provider = createProvider(undefined, undefined, { accessTokenSeconds: 7200 }, logger);

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');
      primeForestTokens();
      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-456');

      expect(logger).toHaveBeenCalledTimes(1);
    });

    it('stays silent when the caps are effective', async () => {
      const logger = jest.fn();
      const provider = createProvider(
        undefined,
        undefined,
        { accessTokenSeconds: 900, refreshTokenSeconds: 86400 },
        logger,
      );

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(logger).not.toHaveBeenCalled();
    });

    it('stays silent when the Forest token is already expired', async () => {
      const logger = jest.fn();
      mockJwtDecode.mockReset();
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: 456 },
          exp: nowInSeconds - 10,
          iat: nowInSeconds - 3610,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({ exp: nowInSeconds + FOREST_REFRESH_TTL, iat: nowInSeconds });
      const provider = createProvider(undefined, undefined, { accessTokenSeconds: 7200 }, logger);

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(logger).not.toHaveBeenCalled();
    });

    it('leaves both lifetimes untouched when no cap is configured', async () => {
      const provider = createProvider();

      const result = await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(signedTtl(1)).toBe(FOREST_ACCESS_TTL);
      expect(signedTtl(2)).toBe(FOREST_REFRESH_TTL);
      expect(result.expires_in).toBe(FOREST_ACCESS_TTL);
    });

    it('stamps the session start on the refresh token issued at login', async () => {
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(signedPayload(2)).toEqual(
        expect.objectContaining({ type: 'refresh', sessionStartedAt: nowInSeconds }),
      );
    });

    it('anchors on the stamped session start, not on the refresh token issue date', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
        sessionStartedAt: nowInSeconds - 80000,
        iat: nowInSeconds - 300,
      });
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      await provider.exchangeRefreshToken(mockClient, 'our-refresh-token');

      expect(signedTtl(2)).toBe(6400);
      expect(signedPayload(2)).toEqual(
        expect.objectContaining({ sessionStartedAt: nowInSeconds - 80000 }),
      );
    });

    it('keeps the access token inside the session window', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
        sessionStartedAt: nowInSeconds - 86340,
      });
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      const result = await provider.exchangeRefreshToken(mockClient, 'our-refresh-token');

      expect(signedTtl(1)).toBe(60);
      expect(result.expires_in).toBe(60);
    });

    it('rejects when the session elapses while talking to Forest', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
        sessionStartedAt: nowInSeconds - 86399,
      });
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      const pending = provider.exchangeRefreshToken(mockClient, 'our-refresh-token');
      jest.setSystemTime(NOW_MS + 5000);

      await expect(pending).rejects.toMatchObject({ errorCode: 'invalid_grant' });
      expect(mockJwtSign).not.toHaveBeenCalled();
    });

    it('rejects a refresh once the session window has elapsed, without calling Forest', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
        sessionStartedAt: nowInSeconds - 90000,
      });
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      await expect(
        provider.exchangeRefreshToken(mockClient, 'our-refresh-token'),
      ).rejects.toMatchObject({ errorCode: 'invalid_grant' });
      expect(mockServer.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/oauth/token'),
        expect.anything(),
      );
    });

    it('falls back to the issue date for a refresh token minted before the anchor existed', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 123,
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
        iat: nowInSeconds - 1000,
      });
      const provider = createProvider(undefined, undefined, { refreshTokenSeconds: 86400 });

      await provider.exchangeRefreshToken(mockClient, 'our-refresh-token');

      expect(signedTtl(2)).toBe(85400);
    });

    it('accepts a Forest access token whose renderingId is a string', async () => {
      mockJwtDecode.mockReset();
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: '456' },
          exp: nowInSeconds + FOREST_ACCESS_TTL,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({ exp: nowInSeconds + FOREST_REFRESH_TTL });
      const provider = createProvider();

      const result = await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(result.expires_in).toBe(FOREST_ACCESS_TTL);
      expect(signedPayload(1)).toEqual(expect.objectContaining({ rendering_id: '456' }));
    });

    it.each([
      ['access', [null, { exp: 1_000_000 }], /Failed to decode access token from Forest/],
      [
        'refresh',
        [{ meta: { renderingId: 456 }, exp: 1_000_000, scope: 'mcp:read' }, null],
        /Failed to decode refresh token from Forest/,
      ],
    ])(
      'throws when the Forest %s token is not a decodable JWT',
      async (_label, decoded, message) => {
        mockJwtDecode.mockReset();
        mockJwtDecode.mockReturnValueOnce(decoded[0]).mockReturnValueOnce(decoded[1]);
        const provider = createProvider();

        await expect(
          provider.exchangeAuthorizationCode(mockClient, 'auth-code-123'),
        ).rejects.toThrow(message);
      },
    );

    it('rejects our refresh token when the payload shape is unusable', async () => {
      (jsonwebtoken.verify as jest.Mock).mockReturnValue({
        type: 'refresh',
        clientId: 'test-client-id',
        userId: 'not-a-number',
        renderingId: 456,
        serverRefreshToken: 'forest-refresh-token',
      });
      const provider = createProvider();

      await expect(provider.exchangeRefreshToken(mockClient, 'our-refresh-token')).rejects.toThrow(
        'Invalid token type',
      );
      expect(mockServer.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/oauth/token'),
        expect.anything(),
      );
    });

    it('still advertises the 3600 fallback when the Forest token is already expired', async () => {
      mockJwtDecode.mockReset();
      mockJwtDecode
        .mockReturnValueOnce({
          meta: { renderingId: 456 },
          exp: nowInSeconds - 10,
          iat: nowInSeconds - 3610,
          scope: 'mcp:read',
        })
        .mockReturnValueOnce({ exp: nowInSeconds + FOREST_REFRESH_TTL, iat: nowInSeconds });
      const provider = createProvider();

      const result = await provider.exchangeAuthorizationCode(mockClient, 'auth-code-123');

      expect(signedTtl(1)).toBe(-10);
      expect(result.expires_in).toBe(3600);
    });
  });

  describe('allowedOAuthClients', () => {
    const CLIENT_ID = 'client-1';

    function createRestrictedProvider(
      allowedOAuthClients: string[] | undefined,
      logger: Logger = console.info,
    ) {
      return new ForestOAuthProvider({
        forestServerUrl: 'https://api.forestadmin.com',
        forestAppUrl: TEST_FOREST_APP_URL,
        envSecret: TEST_ENV_SECRET,
        authSecret: TEST_AUTH_SECRET,
        logger,
        allowedOAuthClients,
      });
    }

    function registerClient(redirectUris?: string[]) {
      const clientData: Record<string, unknown> = {
        client_id: CLIENT_ID,
        client_name: 'Some Client',
      };
      if (redirectUris) clientData.redirect_uris = redirectUris;
      mockServer.get(`/oauth/register/${CLIENT_ID}`, clientData);
      global.fetch = mockServer.fetch;

      return clientData;
    }

    async function getClientError(provider: ForestOAuthProvider): Promise<InvalidClientError> {
      const error = await Promise.resolve()
        .then(() => provider.clientsStore.getClient(CLIENT_ID))
        .then(() => undefined)
        .catch(caught => caught);

      expect(error).toBeInstanceOf(InvalidClientError);

      return error;
    }

    it('returns the client when every redirect URI is on an allowed domain', async () => {
      const clientData = registerClient(['https://dust.tt/oauth/mcp_static/finalize']);
      const provider = createRestrictedProvider(['dust.tt']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
      expect(mockServer.fetch).toHaveBeenCalledTimes(1);
    });

    it('returns the client when redirect URIs are on subdomains of an allowed domain', async () => {
      const clientData = registerClient([
        'https://eu.dust.tt/oauth/mcp_static/finalize',
        'https://app.dust.tt/oauth/mcp_static/finalize',
        'https://mcp.front.eu.dust.tt/oauth/mcp_static/finalize',
      ]);
      const provider = createRestrictedProvider(['dust.tt']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
    });

    it('matches domains case-insensitively', async () => {
      const clientData = registerClient(['https://EU.Dust.TT/callback']);
      const provider = createRestrictedProvider(['DUST.tt']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
    });

    it('returns the client when it is allowed by any of several domains', async () => {
      const clientData = registerClient(['https://claude.ai/api/mcp/auth_callback']);
      const provider = createRestrictedProvider(['dust.tt', 'claude.ai']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
    });

    it('rejects a client having one redirect URI outside the allowed domains', async () => {
      registerClient(['https://eu.dust.tt/oauth/mcp_static/finalize', 'https://evil.example/cb']);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.message).toMatch(/approved client applications/i);
      expect(error.message).toMatch(/administrator/i);
      expect(error.message).not.toContain('dust.tt');
    });

    it('rejects a lookalike domain that merely ends with an allowed domain', async () => {
      registerClient(['https://evil-dust.tt/callback']);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('matches subdomains under a split top-level domain', async () => {
      const clientData = registerClient(['https://app.myvendor.co.uk/callback']);
      const provider = createRestrictedProvider(['myvendor.co.uk']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
    });

    it('rejects a sibling domain that only shares a split top-level domain', async () => {
      registerClient(['https://othervendor.co.uk/callback']);
      const provider = createRestrictedProvider(['myvendor.co.uk']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('rejects a custom-scheme redirect URI even when its hostname is on an allowed domain', async () => {
      registerClient(['attacker-app://dust.tt/callback']);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('rejects a client registered with an empty redirect URI list', async () => {
      registerClient([]);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('rejects a client registered without redirect URIs', async () => {
      registerClient(undefined);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('rejects a client whose redirect URI is not a parseable URL', async () => {
      registerClient(['not-a-valid-url']);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('rejects a loopback redirect URI since localhost is never an allowed domain', async () => {
      registerClient(['http://localhost:33418/callback']);
      const provider = createRestrictedProvider(['dust.tt']);

      const error = await getClientError(provider);

      expect(error.errorCode).toBe('invalid_client');
    });

    it('logs the rejected client and its redirect URIs for diagnosability', async () => {
      const logger = jest.fn();
      registerClient(['https://evil.example/cb']);
      const provider = createRestrictedProvider(['dust.tt'], logger);

      await getClientError(provider);

      const loggedMessages = logger.mock.calls.map(([, message]) => message).join('\n');
      expect(loggedMessages).toContain(CLIENT_ID);
      expect(loggedMessages).toContain('https://evil.example/cb');
    });

    it('keeps returning any registered client when the option is omitted', async () => {
      const clientData = registerClient(['http://localhost:33418/callback']);
      const provider = createRestrictedProvider(undefined);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toEqual(clientData);
    });

    it('still returns undefined for an unknown client when the allowlist is set', async () => {
      mockServer.get(`/oauth/register/${CLIENT_ID}`, { error: 'Not found' }, 404);
      global.fetch = mockServer.fetch;
      const provider = createRestrictedProvider(['dust.tt']);

      const client = await provider.clientsStore.getClient(CLIENT_ID);

      expect(client).toBeUndefined();
    });
  });
});
