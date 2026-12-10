import type EphemeralStorage from '../src/file-uploads/ephemeral-storage';
import type * as net from 'net';

import { drainActivityLogs } from '@forestadmin/forestadmin-client';
import * as http from 'http';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';

import createMockForestServerClient from './helpers/forest-server-client';
import getAvailablePort from './test-utils/get-available-port';
import MockServer from './test-utils/mock-server';
import ForestMCPServer, { LOGO_URL } from '../src/server';
import { COLLECTION_NAMES_RETRY_COOLDOWN_MS } from '../src/utils/collection-names';
import { clearSchemaCache } from '../src/utils/schema-fetcher';

const MCP_SCOPES = ['mcp:read', 'mcp:write', 'mcp:action'];
const MCP_ACCESS_CLAIMS = { serverToken: 'forest-server-token', scopes: MCP_SCOPES };

function shutDownHttpServer(server: http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();

  return new Promise(resolve => {
    server.close(() => {
      resolve();
    });
  });
}

/**
 * Integration tests for ForestMCPServer instance
 * Tests the actual server class and its behavior
 */
describe('ForestMCPServer Instance', () => {
  let server: ForestMCPServer;
  let mockServer: MockServer;
  const originalFetch = global.fetch;

  beforeAll(() => {
    // Setup mock for Forest Admin server
    mockServer = new MockServer();
    mockServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
          {
            id: 'products',
            type: 'collections',
            attributes: { name: 'products', fields: [{ field: 'name', type: 'String' }] },
          },
        ],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\/registered-client/, {
        client_id: 'registered-client',
        redirect_uris: ['https://example.com/callback'],
        client_name: 'Test Client',
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockServer.fetch;
  });

  afterAll(async () => {
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    mockServer.clear();
  });

  describe('constructor', () => {
    it('should create server instance', () => {
      server = new ForestMCPServer({ authSecret: 'AUTH_SECRET', envSecret: 'ENV_SECRET' });

      expect(server).toBeDefined();
      expect(server).toBeInstanceOf(ForestMCPServer);
    });

    it('should initialize with forestServerUrl', () => {
      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerUrl: 'https://custom.forestadmin.com',
      });

      expect(server.forestServerUrl).toBe('https://custom.forestadmin.com');
    });

    it('should use default URL when neither is provided', () => {
      delete process.env.FOREST_SERVER_URL;
      delete process.env.FOREST_URL;
      server = new ForestMCPServer({ authSecret: 'AUTH_SECRET', envSecret: 'ENV_SECRET' });

      expect(server.forestServerUrl).toBe('https://api.forestadmin.com');
    });
  });

  describe('environment validation', () => {
    it('should throw error when FOREST_ENV_SECRET is missing', () => {
      delete process.env.FOREST_ENV_SECRET;

      expect(() => new ForestMCPServer({ authSecret: 'AUTH_SECRET' })).toThrow(
        'envSecret is required to create ForestServerClient',
      );
    });

    it('should throw error when FOREST_AUTH_SECRET is missing', async () => {
      delete process.env.FOREST_AUTH_SECRET;
      server = new ForestMCPServer({ envSecret: 'ENV_SECRET' });

      await expect(server.run()).rejects.toThrow(
        'FOREST_AUTH_SECRET is not set. Provide it via options.authSecret or FOREST_AUTH_SECRET environment variable.',
      );
    });
  });

  describe('run method', () => {
    afterEach(async () => {
      delete process.env.FOREST_MCP_SERVER_URL;
      delete process.env.MCP_SERVER_PORT;
      await shutDownHttpServer(server?.httpServer as http.Server);
    });

    it('advertises FOREST_MCP_SERVER_URL instead of localhost when set', async () => {
      const testPort = await getAvailablePort();
      process.env.MCP_SERVER_PORT = testPort.toString();
      process.env.FOREST_MCP_SERVER_URL = 'https://mcp.example.com';

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });
      server.run();
      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      // global.fetch is the Forest mock here.
      const response = await originalFetch(
        `http://localhost:${testPort}/.well-known/oauth-authorization-server`,
      );
      const metadata = (await response.json()) as { issuer: string };

      expect(metadata.issuer).toBe('https://mcp.example.com/');

      // The other consumer of the same base url — the half that motivated the option.
      const { ephemeralStorage } = server as unknown as {
        ephemeralStorage: { createUploadUrl(p: { key: string }): Promise<{ url: string }> };
      };
      const { url } = await ephemeralStorage.createUploadUrl({ key: 'k' });

      expect(url.startsWith('https://mcp.example.com/mcp/uploads/')).toBe(true);
    });

    // The OAuth endpoints are concatenated onto the href and the uploads base resolves against the
    // origin, so anything beyond an http(s) origin advertises broken urls instead of failing here.
    it.each([
      ['a trailing slash', 'https://mcp.example.com/', 'https://mcp.example.com/'],
      ['no trailing slash', 'https://mcp.example.com', 'https://mcp.example.com/'],
      ['an explicit default port', 'https://mcp.example.com:443', 'https://mcp.example.com/'],
      ['a custom port', 'https://mcp.example.com:8443', 'https://mcp.example.com:8443/'],
    ])('accepts a FOREST_MCP_SERVER_URL with %s', async (_, value, expected) => {
      const testPort = await getAvailablePort();
      process.env.MCP_SERVER_PORT = testPort.toString();
      process.env.FOREST_MCP_SERVER_URL = value;

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });
      server.run();
      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      const response = await originalFetch(
        `http://localhost:${testPort}/.well-known/oauth-authorization-server`,
      );

      expect(((await response.json()) as { issuer: string }).issuer).toBe(expected);
    });

    it('refuses MCP_SERVER_PORT=0 unless it is told what to advertise', async () => {
      process.env.MCP_SERVER_PORT = '0';

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });

      await expect(server.run()).rejects.toThrow(/MCP_SERVER_PORT=0 binds a port chosen by the OS/);
    });

    it('ignores the ambient option variables when given constructor options', async () => {
      process.env.MCP_SERVER_PORT = '0';
      process.env.FOREST_MCP_SERVER_URL = 'https://mcp.example.com';
      process.env.FOREST_MCP_FILE_UPLOADS = 'invalid';
      process.env.FOREST_MCP_ACCESS_TOKEN_TTL_SECONDS = 'invalid';

      try {
        server = new ForestMCPServer({
          authSecret: 'AUTH_SECRET',
          envSecret: 'ENV_SECRET',
          fileUploads: false,
          forestServerClient: createMockForestServerClient(),
        });

        await expect(server.run()).resolves.toBeUndefined();
        await new Promise(resolve => {
          setTimeout(resolve, 500);
        });

        expect((server.httpServer as http.Server).listening).toBe(true);
      } finally {
        delete process.env.FOREST_MCP_FILE_UPLOADS;
        delete process.env.FOREST_MCP_ACCESS_TOKEN_TTL_SECONDS;
      }
    });

    it('binds an ephemeral port on MCP_SERVER_PORT=0 rather than falling back to 3931', async () => {
      process.env.MCP_SERVER_PORT = '0';
      process.env.FOREST_MCP_SERVER_URL = 'https://mcp.example.com';

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });
      server.run();
      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      const { port } = (server.httpServer as http.Server).address() as net.AddressInfo;

      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(3931);
    });

    it.each([
      ['out of range', '99999'],
      ['fractional', '3931.5'],
      ['negative', '-1'],
      ['non-numeric', 'abc'],
    ])('refuses an %s MCP_SERVER_PORT before doing any work', async (_, value) => {
      process.env.MCP_SERVER_PORT = value;
      process.env.FOREST_MCP_SERVER_URL = 'https://mcp.example.com';

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });

      await expect(server.run()).rejects.toThrow(`Invalid MCP_SERVER_PORT "${value}"`);
    });

    it('does not echo credentials back when rejecting them', async () => {
      process.env.FOREST_MCP_SERVER_URL = 'https://svc:p4ssw0rd@mcp.example.com';

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });
      const error = (await server.run().catch((e: Error) => e)) as Error;

      expect(error.message).toContain('Invalid FOREST_MCP_SERVER_URL "https://mcp.example.com"');
      expect(error.message).not.toContain('p4ssw0rd');
    });

    it.each([
      ['no scheme', 'mcp.example.com', 'mcp.example.com'],
      ['a host-port pair that parses as a scheme', 'mcp.example.com:8080', 'mcp.example.com:8080'],
      ['a path', 'https://example.com/mcp-server', 'https://example.com'],
      ['a query', 'https://example.com?tenant=x', 'https://example.com'],
      ['a fragment', 'https://example.com#prod', 'https://example.com'],
      ['a non-http scheme', 'ftp://example.com', 'ftp://example.com'],
      ['credentials', 'https://user:secret@example.com', 'https://example.com'],
      ['credentials and no scheme', 'user:secret@example.com', 'example.com'],
    ])('refuses a FOREST_MCP_SERVER_URL with %s', async (_, value, shown) => {
      process.env.FOREST_MCP_SERVER_URL = value;

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });

      await expect(server.run()).rejects.toThrow(`Invalid FOREST_MCP_SERVER_URL "${shown}"`);
    });

    it('should start server on specified port', async () => {
      const testPort = await getAvailablePort();
      process.env.MCP_SERVER_PORT = testPort.toString();

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });

      // Start the server without awaiting (it runs indefinitely)
      server.run();

      // Wait a bit for the server to start
      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      // Verify the server is running on the specified port
      const { httpServer } = server;
      expect(httpServer).toBeDefined();
      const address = (httpServer as http.Server).address() as net.AddressInfo;
      expect(address.port).toBe(testPort);

      // Make a request to verify server is responding
      const response = await request(httpServer as http.Server)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(response.status).toBeDefined();
    });

    it('should create server instance when run is called', async () => {
      const testPort = await getAvailablePort();
      process.env.MCP_SERVER_PORT = testPort.toString();

      server = new ForestMCPServer({
        authSecret: 'AUTH_SECRET',
        envSecret: 'ENV_SECRET',
        forestServerClient: createMockForestServerClient(),
      });
      server.run();

      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      expect(server.httpServer).toBeDefined();
    });
  });

  describe('HTTP endpoint', () => {
    let httpServer: http.Server;
    let httpEndpointPort: number;

    beforeAll(async () => {
      process.env.FOREST_ENV_SECRET = 'test-env-secret';
      process.env.FOREST_AUTH_SECRET = 'test-auth-secret';
      process.env.FOREST_SERVER_URL = 'https://test.forestadmin.com';
      httpEndpointPort = await getAvailablePort();
      process.env.MCP_SERVER_PORT = httpEndpointPort.toString();

      server = new ForestMCPServer({
        envSecret: 'test-env-secret',
        authSecret: 'test-auth-secret',
        forestServerUrl: 'https://test.forestadmin.com',
      });
      server.run();

      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      httpServer = server.httpServer as http.Server;
    });

    afterAll(async () => {
      await shutDownHttpServer(server?.httpServer as http.Server);
    });

    it('should handle POST requests to /mcp', async () => {
      const response = await request(httpServer)
        .post('/mcp')
        .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(response.status).not.toBe(404);
    });

    it('should reject GET requests', async () => {
      const response = await request(httpServer).get('/mcp');

      expect(response.status).toBe(405);
    });

    it('should handle CORS', async () => {
      const response = await request(httpServer)
        .post('/mcp')
        .set('Origin', 'https://example.com')
        .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

      expect(response.headers['access-control-allow-origin']).toBe('*');
    });

    it('should return JSON-RPC error on transport failure', async () => {
      // Send invalid request
      const response = await request(httpServer).post('/mcp').send('invalid json');

      // Should handle the error gracefully
      expect(response.status).toBeGreaterThanOrEqual(400);
    });

    describe('OAuth metadata endpoint', () => {
      it('should return OAuth metadata at /.well-known/oauth-authorization-server', async () => {
        const response = await request(server.httpServer).get(
          '/.well-known/oauth-authorization-server',
        );

        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toMatch(/application\/json/);
        expect(response.body.issuer).toBe(`http://localhost:${httpEndpointPort}/`);
        expect(response.body.registration_endpoint).toBe(
          'https://test.forestadmin.com/oauth/register',
        );
        expect(response.body.authorization_endpoint).toBe(
          `http://localhost:${httpEndpointPort}/oauth/authorize`,
        );
        expect(response.body.token_endpoint).toBe(
          `http://localhost:${httpEndpointPort}/oauth/token`,
        );
        expect(response.body.revocation_endpoint).toBeUndefined();
        expect(response.body.scopes_supported).toEqual(['mcp:read']);
        expect(response.body.response_types_supported).toEqual(['code']);
        expect(response.body.grant_types_supported).toEqual([
          'authorization_code',
          'refresh_token',
        ]);
        expect(response.body.code_challenge_methods_supported).toEqual(['S256']);
        expect(response.body.token_endpoint_auth_methods_supported).toEqual(['none']);
      });

      it('should return registration_endpoint with custom FOREST_SERVER_URL', async () => {
        // Clean up previous server
        await shutDownHttpServer(server?.httpServer as http.Server);

        process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();

        server = new ForestMCPServer({
          authSecret: 'AUTH_SECRET',
          envSecret: 'ENV_SECRET',
          forestServerUrl: 'https://custom.forestadmin.com',
        });
        server.run();

        await new Promise(resolve => {
          setTimeout(resolve, 500);
        });

        const response = await request(server.httpServer).get(
          '/.well-known/oauth-authorization-server',
        );

        expect(response.body.registration_endpoint).toBe(
          'https://custom.forestadmin.com/oauth/register',
        );
      });
    });

    describe('/oauth/authorize endpoint', () => {
      it('should return 400 when required parameters are missing', async () => {
        const response = await request(httpServer).get('/oauth/authorize');

        expect(response.status).toBe(400);
      });

      it('should return 400 when client_id is missing', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
        });

        expect(response.status).toBe(400);
      });

      it('should return 400 when redirect_uri is missing', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          client_id: 'test-client',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
        });

        expect(response.status).toBe(400);
      });

      it('should return 400 when code_challenge is missing', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          client_id: 'test-client',
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge_method: 'S256',
          state: 'test-state',
        });

        expect(response.status).toBe(400);
      });

      it('should return 400 when client is not registered', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          client_id: 'unregistered-client',
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
          scope: 'mcp:read',
        });

        expect(response.status).toBe(400);
      });

      it('should redirect to Forest Admin frontend with correct parameters', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          client_id: 'registered-client',
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
          scope: 'mcp:read profile',
        });

        expect(response.status).toBe(302);
        expect(response.headers.location).toContain('https://app.forestadmin.com/oauth/authorize');

        const redirectUrl = new URL(response.headers.location);
        expect(redirectUrl.searchParams.get('redirect_uri')).toBe('https://example.com/callback');
        expect(redirectUrl.searchParams.get('code_challenge')).toBe('test-challenge');
        expect(redirectUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(redirectUrl.searchParams.get('response_type')).toBe('code');
        expect(redirectUrl.searchParams.get('client_id')).toBe('registered-client');
        expect(redirectUrl.searchParams.get('state')).toBe('test-state');
        expect(redirectUrl.searchParams.get('scope')).toBe('mcp:read profile');
        expect(redirectUrl.searchParams.get('environmentId')).toBe('12345');
      });

      it('should redirect to default frontend when FOREST_FRONTEND_HOSTNAME is not set', async () => {
        const response = await request(httpServer).get('/oauth/authorize').query({
          client_id: 'registered-client',
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
          scope: 'mcp:read',
        });

        expect(response.status).toBe(302);
        expect(response.headers.location).toContain('https://app.forestadmin.com/oauth/authorize');
      });

      it('should handle POST method for authorize', async () => {
        // POST /authorize uses form-encoded body
        const response = await request(httpServer).post('/oauth/authorize').type('form').send({
          client_id: 'registered-client',
          redirect_uri: 'https://example.com/callback',
          response_type: 'code',
          code_challenge: 'test-challenge',
          code_challenge_method: 'S256',
          state: 'test-state',
          scope: 'mcp:read',
          resource: 'https://example.com/resource',
        });

        expect(response.status).toBe(302);
        expect(response.headers.location).toStrictEqual(
          `https://app.forestadmin.com/oauth/authorize?redirect_uri=${encodeURIComponent(
            'https://example.com/callback',
          )}&code_challenge=test-challenge&code_challenge_method=S256&response_type=code&client_id=registered-client&state=test-state&scope=${encodeURIComponent(
            'mcp:read',
          )}&resource=${encodeURIComponent('https://example.com/resource')}&environmentId=12345`,
        );
      });
    });
  });

  /**
   * Integration tests for /oauth/token endpoint
   * Uses a separate server instance with mock server for Forest Admin API
   */
  describe('/oauth/token endpoint', () => {
    let mcpServer: ForestMCPServer;
    let mcpHttpServer: http.Server;
    let mcpMockServer: MockServer;

    beforeAll(async () => {
      process.env.FOREST_ENV_SECRET = 'test-env-secret';
      process.env.FOREST_AUTH_SECRET = 'test-auth-secret';
      process.env.FOREST_SERVER_URL = 'https://test.forestadmin.com';
      process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();

      // Setup mock for Forest Admin server API responses
      mcpMockServer = new MockServer();
      mcpMockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .get('/liana/forest-schema', {
          data: [
            {
              id: 'users',
              type: 'collections',
              attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
            },
            {
              id: 'products',
              type: 'collections',
              attributes: { name: 'products', fields: [{ field: 'name', type: 'String' }] },
            },
          ],
          meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
        })
        .get(/\/oauth\/register\/registered-client/, {
          client_id: 'registered-client',
          redirect_uris: ['https://example.com/callback'],
          client_name: 'Test Client',
          scope: 'mcp:read mcp:write',
        })
        .get(/\/oauth\/register\//, { error: 'Client not found' }, 404)
        // Mock Forest Admin OAuth token endpoint - returns valid JWTs with meta.renderingId, exp, iat, scope
        // access_token JWT payload: { meta: { renderingId: 456 }, scope: 'mcp:read mcp:write', iat: 2524608000, exp: 2524611600 }
        // refresh_token JWT payload: { iat: 2524608000, exp: 2525212800 }
        .post('/oauth/token', {
          access_token:
            'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJtZXRhIjp7InJlbmRlcmluZ0lkIjo0NTZ9LCJzY29wZSI6Im1jcDpyZWFkIG1jcDp3cml0ZSIsImlhdCI6MjUyNDYwODAwMCwiZXhwIjoyNTI0NjExNjAwfQ.fake',
          refresh_token:
            'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpYXQiOjI1MjQ2MDgwMDAsImV4cCI6MjUyNTIxMjgwMH0.fake',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'mcp:read mcp:write',
        })
        // Mock Forest Admin user info endpoint (called by forestadmin-client via superagent)
        .get(/\/liana\/v2\/renderings\/\d+\/authorization/, {
          data: {
            id: '123',
            attributes: {
              email: 'user@example.com',
              first_name: 'Test',
              last_name: 'User',
              teams: ['Operations'],
              role: 'Admin',
              permission_level: 'admin',
              tags: [],
            },
          },
        });

      global.fetch = mcpMockServer.fetch;
      // Also mock superagent for forestadmin-client requests
      mcpMockServer.setupSuperagentMock();

      // Create and start server
      mcpServer = new ForestMCPServer({
        envSecret: 'test-env-secret',
        authSecret: 'test-auth-secret',
        forestServerUrl: 'https://test.forestadmin.com',
      });
      mcpServer.run();

      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      mcpHttpServer = mcpServer.httpServer as http.Server;
    });

    afterAll(async () => {
      mcpMockServer.restoreSuperagent();
      await new Promise<void>(resolve => {
        if (mcpServer?.httpServer) {
          (mcpServer.httpServer as http.Server).close(() => resolve());
        } else {
          resolve();
        }
      });
    });

    it('should return 400 when grant_type is missing', async () => {
      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        code: 'auth-code-123',
        redirect_uri: 'https://example.com/callback',
        client_id: 'registered-client',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_request');
    });

    it('should return 400 when code is missing', async () => {
      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'authorization_code',
        redirect_uri: 'https://example.com/callback',
        client_id: 'registered-client',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_request');
    });

    it('should call Forest Admin server to exchange code', async () => {
      mcpMockServer.clear();

      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'authorization_code',
        code: 'valid-auth-code',
        redirect_uri: 'https://example.com/callback',
        client_id: 'registered-client',
        code_verifier: 'test-code-verifier',
      });

      expect(mcpMockServer.fetch).toHaveBeenCalledWith(
        'https://test.forestadmin.com/oauth/token',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"grant_type":"authorization_code"'),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.body.access_token).toBeDefined();
      expect(response.body.refresh_token).toBeDefined();
      expect(response.body.token_type).toBe('Bearer');
      // expires_in is calculated as exp - now from the JWT, so it's a large value for our test tokens
      expect(response.body.expires_in).toBeGreaterThan(0);
      // The scope is returned from the decoded forest token
      expect(response.body.scope).toBe('mcp:read mcp:write');
      const accessToken = response.body.access_token as string;
      expect(
        () =>
          jsonwebtoken.verify(accessToken, process.env.FOREST_AUTH_SECRET) as {
            renderingId: number;
          },
      ).not.toThrow();
      // The forestadmin-client transforms the response from the API
      // (e.g., first_name → firstName, id string → number, teams[0] → team)
      const decoded = jsonwebtoken.decode(accessToken) as Record<string, unknown>;
      expect(decoded).toMatchObject({
        id: 123,
        email: 'user@example.com',
        firstName: 'Test',
        lastName: 'User',
        team: 'Operations',
        role: 'Admin',
        permissionLevel: 'admin',
        renderingId: 456,
        tags: {},
        serverToken:
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJtZXRhIjp7InJlbmRlcmluZ0lkIjo0NTZ9LCJzY29wZSI6Im1jcDpyZWFkIG1jcDp3cml0ZSIsImlhdCI6MjUyNDYwODAwMCwiZXhwIjoyNTI0NjExNjAwfQ.fake',
      });
      // JWT should also have iat and exp claims
      expect(decoded.iat).toBeDefined();
      expect(decoded.exp).toBeDefined();

      // Verify refresh token structure
      const refreshToken = response.body.refresh_token as string;
      const decodedRefreshToken = jsonwebtoken.decode(refreshToken) as Record<string, unknown>;
      expect(decodedRefreshToken).toMatchObject({
        type: 'refresh',
        clientId: 'registered-client',
        userId: 123,
        renderingId: 456,
        // The serverRefreshToken is the JWT returned from Forest Admin
        serverRefreshToken:
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpYXQiOjI1MjQ2MDgwMDAsImV4cCI6MjUyNTIxMjgwMH0.fake',
      });
    });

    it('should accept the access token it issued as a bearer on /mcp', async () => {
      mcpMockServer.clear();

      const tokenResponse = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'authorization_code',
        code: 'valid-auth-code',
        redirect_uri: 'https://example.com/callback',
        client_id: 'registered-client',
        code_verifier: 'test-code-verifier',
      });

      const response = await request(mcpHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${tokenResponse.body.access_token}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
          id: 1,
        });

      expect(tokenResponse.status).toBe(200);
      expect(response.status).toBe(200);
    });

    it('should exchange refresh token for new tokens', async () => {
      mcpMockServer.clear();

      // First, get initial tokens
      const initialResponse = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'authorization_code',
        code: 'valid-auth-code',
        redirect_uri: 'https://example.com/callback',
        client_id: 'registered-client',
        code_verifier: 'test-code-verifier',
      });

      expect(initialResponse.status).toBe(200);
      const refreshToken = initialResponse.body.refresh_token as string;

      // Clear mock to track new calls
      mcpMockServer.clear();

      // Now exchange refresh token for new tokens
      const refreshResponse = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: 'registered-client',
      });

      expect(refreshResponse.status).toBe(200);
      expect(refreshResponse.body.access_token).toBeDefined();
      expect(refreshResponse.body.refresh_token).toBeDefined();
      expect(refreshResponse.body.token_type).toBe('Bearer');
      // expires_in is calculated as exp - now from the JWT (duration in seconds)
      expect(refreshResponse.body.expires_in).toBeGreaterThan(0);

      // Verify the new access token is valid
      const newAccessToken = refreshResponse.body.access_token as string;
      expect(() =>
        jsonwebtoken.verify(newAccessToken, process.env.FOREST_AUTH_SECRET),
      ).not.toThrow();

      // Verify token rotation: new refresh token is returned
      const newRefreshToken = refreshResponse.body.refresh_token as string;
      expect(newRefreshToken).toBeDefined();
      // Verify it's a valid JWT with refresh token structure
      const decodedNewRefresh = jsonwebtoken.decode(newRefreshToken) as Record<string, unknown>;
      expect(decodedNewRefresh.type).toBe('refresh');
      expect(decodedNewRefresh.clientId).toBe('registered-client');

      // Verify Forest Admin token endpoint was called with refresh_token grant
      expect(mcpMockServer.fetch).toHaveBeenCalledWith(
        'https://test.forestadmin.com/oauth/token',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"grant_type":"refresh_token"'),
        }),
      );

      // Note: Token rotation is implemented - the new refresh token should be different
      // However, since both requests use the same mock returning the same forest-server-refresh-token,
      // the generated JWT will have similar claims but different iat/exp timestamps
      const oldDecoded = jsonwebtoken.decode(refreshToken) as { iat: number; exp: number };
      const newDecoded = jsonwebtoken.decode(newRefreshToken) as { iat: number; exp: number };
      expect(newDecoded.iat).toBeGreaterThanOrEqual(oldDecoded.iat);
    });

    it('should return 400 for invalid refresh token', async () => {
      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'refresh_token',
        refresh_token: 'invalid-token',
        client_id: 'registered-client',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it('should return 400 when refresh_token is missing for refresh_token grant', async () => {
      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'refresh_token',
        client_id: 'registered-client',
      });

      expect(response.status).toBe(400);
    });

    it('should return 400 when client_id does not match refresh token', async () => {
      // Create a refresh token for a different client
      const refreshToken = jsonwebtoken.sign(
        {
          type: 'refresh',
          clientId: 'different-client',
          userId: 123,
          renderingId: 456,
          serverRefreshToken: 'forest-refresh-token',
        },
        process.env.FOREST_AUTH_SECRET,
        { expiresIn: '7d' },
      );

      const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: 'registered-client',
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    describe('error handling', () => {
      const setupErrorMock = (errorResponse: object, statusCode: number) => {
        mcpMockServer.reset();
        mcpMockServer
          .get('/liana/environment', {
            data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
          })
          .get('/liana/forest-schema', {
            data: [
              {
                id: 'users',
                type: 'collections',
                attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
              },
            ],
            meta: {
              liana: 'forest-express-sequelize',
              liana_version: '9.0.0',
              liana_features: null,
            },
          })
          .get(/\/oauth\/register\/registered-client/, {
            client_id: 'registered-client',
            redirect_uris: ['https://example.com/callback'],
            client_name: 'Test Client',
            scope: 'mcp:read mcp:write',
          })
          .get(/\/oauth\/register\//, { error: 'Client not found' }, 404)
          .post('/oauth/token', errorResponse, statusCode);
      };

      it('should return error when authorization code is invalid', async () => {
        setupErrorMock(
          {
            error: 'invalid_grant',
            error_description: 'The authorization code has expired or is invalid',
          },
          400,
        );

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'expired-or-invalid-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('invalid_grant');
        expect(response.body.error_description).toContain(
          'The authorization code has expired or is invalid',
        );
      });

      it('should return error when client authentication fails', async () => {
        setupErrorMock(
          {
            error: 'invalid_client',
            error_description: 'Client authentication failed',
          },
          401,
        );

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('invalid_client');
        expect(response.body.error_description).toContain('Client authentication failed');
      });

      it('should return error when requested scope is invalid', async () => {
        setupErrorMock(
          {
            error: 'invalid_scope',
            error_description: 'The requested scope is invalid or unknown',
          },
          400,
        );

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('invalid_scope');
        expect(response.body.error_description).toContain(
          'The requested scope is invalid or unknown',
        );
      });

      it('should return error when client is not authorized', async () => {
        setupErrorMock(
          {
            error: 'unauthorized_client',
            error_description: 'The client is not authorized to use this grant type',
          },
          403,
        );

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('unauthorized_client');
        expect(response.body.error_description).toContain(
          'The client is not authorized to use this grant type',
        );
      });

      it('should return error when Forest Admin server has internal error', async () => {
        setupErrorMock(
          {
            error: 'server_error',
            error_description: 'An unexpected error occurred on the server',
          },
          500,
        );

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('server_error');
        expect(response.body.error_description).toContain(
          'An unexpected error occurred on the server',
        );
      });

      it('should use default error description when not provided by Forest server', async () => {
        setupErrorMock({ error: 'invalid_request' }, 400);

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('invalid_request');
        expect(response.body.error_description).toContain('Failed to exchange authorization code');
      });

      it('should return error when Forest server returns error without error code', async () => {
        setupErrorMock({ message: 'Something went wrong' }, 500);

        const response = await request(mcpHttpServer).post('/oauth/token').type('form').send({
          grant_type: 'authorization_code',
          code: 'some-code',
          redirect_uri: 'https://example.com/callback',
          client_id: 'registered-client',
          code_verifier: 'test-code-verifier',
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('server_error');
        expect(response.body.error_description).toContain('Failed to exchange authorization code');
      });
    });
  });

  /**
   * Integration tests for the list tool
   * Tests that the list tool is properly registered and accessible
   */
  describe('List tool integration', () => {
    let listServer: ForestMCPServer;
    let listHttpServer: http.Server;
    let listMockServer: MockServer;
    let listMockForestServerClient: jest.Mocked<ReturnType<typeof createMockForestServerClient>>;

    beforeAll(async () => {
      // Clear schema cache to ensure our mock data is used
      clearSchemaCache();

      process.env.FOREST_ENV_SECRET = 'test-env-secret';
      process.env.FOREST_AUTH_SECRET = 'test-auth-secret';
      process.env.FOREST_SERVER_URL = 'https://test.forestadmin.com';
      process.env.AGENT_HOSTNAME = 'http://localhost:3310';
      process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();

      listMockServer = new MockServer();
      listMockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .get('/liana/forest-schema', {
          data: [
            {
              id: 'users',
              type: 'collections',
              attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
            },
            {
              id: 'products',
              type: 'collections',
              attributes: { name: 'products', fields: [{ field: 'name', type: 'String' }] },
            },
          ],
          meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
        })
        .get(/\/oauth\/register\/registered-client/, {
          client_id: 'registered-client',
          redirect_uris: ['https://example.com/callback'],
          client_name: 'Test Client',
          scope: 'mcp:read mcp:write',
        })
        .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

      global.fetch = listMockServer.fetch;
      // Setup superagent mock for agent-client RPC calls
      listMockServer.setupSuperagentMock();

      // Inject mock httpClient to return expected collections
      listMockForestServerClient = createMockForestServerClient({
        forestServerUrl: 'https://test.forestadmin.com',
        fetchSchema: jest.fn().mockResolvedValue([
          { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          { name: 'products', fields: [{ field: 'name', type: 'String' }] },
        ]),
      });

      listServer = new ForestMCPServer({
        envSecret: 'test-env-secret',
        authSecret: 'test-auth-secret',
        forestServerUrl: 'https://test.forestadmin.com',
        forestServerClient: listMockForestServerClient,
      });
      listServer.run();

      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      listHttpServer = listServer.httpServer as http.Server;
    });

    afterAll(async () => {
      await drainActivityLogs();
      listMockServer.restoreSuperagent();
      await new Promise<void>(resolve => {
        if (listServer?.httpServer) {
          (listServer.httpServer as http.Server).close(() => resolve());
        } else {
          resolve();
        }
      });
    });

    it('should have list tool registered in the MCP server', () => {
      expect(listServer).toBeInstanceOf(ForestMCPServer);
      expect(listHttpServer).toBeDefined();
    });

    it('should require authentication to access /mcp endpoint', async () => {
      const response = await request(listHttpServer).post('/mcp').send({
        jsonrpc: '2.0',
        method: 'tools/list',
        id: 1,
      });

      // Without a valid bearer token, we should get an authentication error
      expect(response.status).toBe(401);
    });

    it('should include resource_metadata in WWW-Authenticate header on 401', async () => {
      const response = await request(listHttpServer).post('/mcp').send({
        jsonrpc: '2.0',
        method: 'tools/list',
        id: 1,
      });

      expect(response.status).toBe(401);
      const wwwAuth = response.headers['www-authenticate'];
      expect(wwwAuth).toBeDefined();
      expect(wwwAuth).toContain('resource_metadata=');
      expect(wwwAuth).toContain('/.well-known/oauth-protected-resource/mcp');
    });

    it('should reject requests with invalid bearer token', async () => {
      const response = await request(listHttpServer)
        .post('/mcp')
        .set('Authorization', 'Bearer invalid-token')
        .send({
          jsonrpc: '2.0',
          method: 'tools/list',
          id: 1,
        });

      expect(response.status).toBe(401);
    });

    describe('when the bearer is signed with authSecret but is not an MCP access token', () => {
      const foreignTokens: Array<[string, Record<string, unknown>]> = [
        [
          'a BFF session token',
          {
            type: 'bff_access',
            sid: 'session-1',
            id: 123,
            email: 'user@example.com',
            rendering_id: '456',
            permission_level: 'admin',
          },
        ],
        [
          'an agent session token',
          { id: 123, email: 'user@example.com', renderingId: 456, permissionLevel: 'admin' },
        ],
        [
          'a BFF api-key agent token',
          { id: 123, email: 'user@example.com', renderingId: 456, rendering_id: 456 },
        ],
        [
          'an MCP-shaped token without scopes',
          { id: 123, email: 'user@example.com', renderingId: 456, serverToken: 'server-token' },
        ],
      ];

      it.each(foreignTokens)('should reject %s with 401', async (_label, claims) => {
        const token = jsonwebtoken.sign(claims, 'test-auth-secret', { expiresIn: '1h' });

        const response = await request(listHttpServer)
          .post('/mcp')
          .set('Authorization', `Bearer ${token}`)
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

        expect(response.status).toBe(401);
        expect(response.body).toEqual(expect.objectContaining({ error: 'invalid_token' }));
      });
    });

    it('should accept requests with valid bearer token and list available tools', async () => {
      // Create a valid JWT token
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          ...MCP_ACCESS_CLAIMS,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      const response = await request(listHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/list',
          id: 1,
        });

      expect(response.status).toBe(200);

      // The MCP SDK returns the response as text that needs to be parsed
      // The response may be in JSON-RPC format or as a newline-delimited JSON stream
      let responseData: {
        jsonrpc: string;
        id: number;
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: { properties: Record<string, unknown> };
          }>;
        };
      };

      if (response.body && Object.keys(response.body).length > 0) {
        responseData = response.body;
      } else {
        // Parse the text response - MCP returns Server-Sent Events format with "data: " prefix
        const textResponse = response.text;
        const lines = textResponse.split('\n').filter((line: string) => line.trim());
        // Find the line with the actual JSON-RPC response (starts with "data: ")
        const dataLine = lines.find((line: string) => line.startsWith('data: '));

        if (dataLine) {
          responseData = JSON.parse(dataLine.replace('data: ', ''));
        } else {
          responseData = JSON.parse(lines[lines.length - 1]);
        }
      }

      expect(responseData.jsonrpc).toBe('2.0');
      expect(responseData.id).toBe(1);
      expect(responseData.result).toBeDefined();
      expect(responseData.result.tools).toBeDefined();
      expect(Array.isArray(responseData.result.tools)).toBe(true);

      // Verify the 'list' tool is registered
      const listTool = responseData.result.tools.find(
        (tool: { name: string }) => tool.name === 'list',
      );
      expect(listTool).toBeDefined();
      expect(listTool.description).toBe(
        'Retrieve a list of records from the specified collection. Send schema field names; read each value under its `recordKey` when describeCollection publishes one. Never read a field whose `recordKey` is null; project a field listing `sharesRecordKeyWith` without the fields it lists.',
      );
      expect(listTool.inputSchema).toBeDefined();
      expect(listTool.inputSchema.properties).toHaveProperty('collectionName');
      expect(listTool.inputSchema.properties).toHaveProperty('search');
      expect(listTool.inputSchema.properties).toHaveProperty('filters');
      expect(listTool.inputSchema.properties).toHaveProperty('sort');
      expect(listTool.inputSchema.properties).toHaveProperty('enableCount');

      // Verify collectionName has enum with the collection names from the mocked schema
      const collectionNameSchema = listTool.inputSchema.properties.collectionName as {
        type: string;
        enum?: string[];
      };
      expect(collectionNameSchema.type).toBe('string');
      expect(collectionNameSchema.enum).toBeDefined();
      expect(collectionNameSchema.enum).toEqual(['users', 'products']);
    });

    it('should create activity log with forestServerToken when calling list tool', async () => {
      // This test verifies that the activity log API is called with the forestServerToken
      // (the original Forest server token) and NOT the MCP JWT token.
      // The forestServerToken is embedded in the MCP JWT during token exchange and extracted
      // by verifyAccessToken into authInfo.extra.forestServerToken

      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const forestServerToken = 'original-forest-server-token-for-activity-log';

      // Create MCP JWT with embedded serverToken (as done during OAuth token exchange)
      const mcpToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          serverToken: forestServerToken,
          scopes: MCP_SCOPES,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      // Setup mock to capture the activity log API call and mock agent response
      const createActivityLog = jest.fn(() => ({
        data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
      }));
      listMockServer.clear();
      listMockServer
        .post('/api/activity-logs-requests/mcp', createActivityLog)
        .patch('/api/activity-logs-requests/', {})
        .post('/forest/rpc', { result: [{ id: 1, name: 'Test' }] });

      const response = await request(listHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${mcpToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            name: 'list',
            arguments: { collectionName: 'users' },
          },
          id: 2,
        });

      // The tool call should succeed (or fail on agent call, but activity log should be created first)
      expect(response.status).toBe(200);

      expect(createActivityLog).toHaveBeenCalledWith(
        'https://test.forestadmin.com/api/activity-logs-requests/mcp',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${forestServerToken}`,
            'Forest-Application-Source': 'MCP',
          }),
          body: expect.objectContaining({ action: 'index', collectionModelName: 'users' }),
        }),
      );
    });

    it('should include shouldSearchInRelation and fields in list tool schema', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          ...MCP_ACCESS_CLAIMS,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      const response = await request(listHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/list',
          id: 6,
        });

      expect(response.status).toBe(200);

      // Parse the response
      let responseData: {
        result: {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown> };
          }>;
        };
      };

      if (response.body && Object.keys(response.body).length > 0) {
        responseData = response.body;
      } else {
        const textResponse = response.text;
        const lines = textResponse.split('\n').filter((line: string) => line.trim());
        const dataLine = lines.find((line: string) => line.startsWith('data: '));

        if (dataLine) {
          responseData = JSON.parse(dataLine.replace('data: ', ''));
        } else {
          responseData = JSON.parse(lines[lines.length - 1]);
        }
      }

      const listTool = responseData.result.tools.find(
        (tool: { name: string }) => tool.name === 'list',
      );
      expect(listTool).toBeDefined();

      // Verify shouldSearchInRelation is in the schema
      expect(listTool.inputSchema.properties).toHaveProperty('shouldSearchInRelation');
      const shouldSearchInRelationSchema = listTool.inputSchema.properties
        .shouldSearchInRelation as {
        type: string;
        description?: string;
      };
      expect(shouldSearchInRelationSchema.type).toBe('boolean');
      expect(shouldSearchInRelationSchema.description).toContain('related collections');

      // Verify fields is in the schema
      expect(listTool.inputSchema.properties).toHaveProperty('fields');
      const fieldsSchema = listTool.inputSchema.properties.fields as {
        type: string;
        description?: string;
      };
      expect(fieldsSchema.type).toBe('array');
      expect(fieldsSchema.description).toContain('@@@');
      expect(fieldsSchema.description).toContain('relationName@@@fieldName');
    });

    describe('list tool call integration', () => {
      let validToken: string;
      let capturedQueryParams: Record<string, unknown>;

      beforeEach(() => {
        const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
        validToken = jsonwebtoken.sign(
          {
            id: 123,
            email: 'user@example.com',
            renderingId: 456,
            serverToken: 'forest-server-token',
            scopes: MCP_SCOPES,
          },
          authSecret,
          { expiresIn: '1h' },
        );

        // Reset captured params
        capturedQueryParams = {};

        // Reset mock server and capture query parameters from GET requests to /forest/*
        listMockServer.reset();
        listMockServer
          .get('/liana/environment', {
            data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
          })
          .get('/liana/forest-schema', {
            data: [
              {
                id: 'users',
                type: 'collections',
                attributes: {
                  name: 'users',
                  fields: [
                    { field: 'id', type: 'Number', isSortable: true },
                    { field: 'name', type: 'String', isSortable: true },
                    { field: 'email', type: 'String', isSortable: true },
                    { field: 'createdAt', type: 'Date', isSortable: true },
                  ],
                },
              },
              {
                id: 'orders',
                type: 'collections',
                attributes: {
                  name: 'orders',
                  fields: [
                    { field: 'id', type: 'Number', isSortable: true },
                    { field: 'total', type: 'Number', isSortable: true },
                    { field: 'customer', type: 'BelongsTo', isSortable: false },
                  ],
                },
              },
            ],
            meta: {
              liana: 'forest-express-sequelize',
              liana_version: '9.0.0',
              liana_features: null,
            },
          })
          .post('/api/activity-logs-requests', {
            data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
          })
          .patch('/api/activity-logs-requests/', {})
          // Capture GET requests to /forest/* collections (via superagent mock)
          // The superagent mock passes query params as the body
          .get(/\/forest\/\w+/, (_url, options) => {
            capturedQueryParams = (options?.body as unknown as Record<string, unknown>) ?? {};

            return {
              data: [
                {
                  id: '1',
                  type: 'users',
                  attributes: { id: 1, name: 'Test User', email: 'test@example.com' },
                },
              ],
            };
          });

        listMockServer.setupSuperagentMock();
      });

      const parseResponse = (response: request.Response) => {
        if (response.body && Object.keys(response.body).length > 0) {
          return response.body;
        }

        const textResponse = response.text;
        const lines = textResponse.split('\n').filter((line: string) => line.trim());
        const dataLine = lines.find((line: string) => line.startsWith('data: '));

        if (dataLine) {
          return JSON.parse(dataLine.replace('data: ', ''));
        }

        return JSON.parse(lines[lines.length - 1]);
      };

      describe('pagination', () => {
        it('should pass pagination parameters to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  pagination: { size: 25, number: 3 },
                },
              },
              id: 10,
            });

          expect(response.status).toBe(200);
          const responseData = parseResponse(response);
          expect(responseData.result).toBeDefined();

          // Verify query params were captured with pagination
          expect(capturedQueryParams['page[size]']).toBe(25);
          expect(capturedQueryParams['page[number]']).toBe(3);
        });

        it('should handle pagination with only size', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  pagination: { size: 50 },
                },
              },
              id: 11,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams['page[size]']).toBe(50);
        });

        it('should handle pagination with only page number', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  pagination: { number: 5 },
                },
              },
              id: 12,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams['page[number]']).toBe(5);
        });

        it('should handle large pagination values', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  pagination: { size: 1000, number: 999 },
                },
              },
              id: 13,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams['page[size]']).toBe(1000);
          expect(capturedQueryParams['page[number]']).toBe(999);
        });
      });

      describe('search', () => {
        it('should pass search parameter to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  search: 'john doe',
                  pagination: {},
                },
              },
              id: 20,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams.search).toBe('john doe');
        });

        it('should pass shouldSearchInRelation with search', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  search: 'test',
                  shouldSearchInRelation: true,
                  pagination: {},
                },
              },
              id: 21,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams.search).toBe('test');
          expect(capturedQueryParams.searchExtended).toBe(true);
        });
      });

      describe('filters', () => {
        it('should pass simple filter to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  filters: {
                    aggregator: 'And',
                    conditions: [{ field: 'name', operator: 'Equal', value: 'John' }],
                  },
                  pagination: {},
                },
              },
              id: 30,
            });

          expect(response.status).toBe(200);
          const filters = JSON.parse(capturedQueryParams.filters as string);
          expect(filters).toEqual({
            aggregator: 'and',
            conditions: [{ field: 'name', operator: 'equal', value: 'John' }],
          });
        });

        it('should pass complex filter with aggregator to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  filters: {
                    aggregator: 'And',
                    conditions: [
                      { field: 'name', operator: 'Contains', value: 'John' },
                      { field: 'email', operator: 'EndsWith', value: '@example.com' },
                    ],
                  },
                  pagination: {},
                },
              },
              id: 31,
            });

          expect(response.status).toBe(200);
          const filters = JSON.parse(capturedQueryParams.filters as string);
          expect(filters).toEqual({
            aggregator: 'and',
            conditions: [
              { field: 'name', operator: 'contains', value: 'John' },
              { field: 'email', operator: 'ends_with', value: '@example.com' },
            ],
          });
        });

        it('should pass nested filters with Or aggregator', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  filters: {
                    aggregator: 'Or',
                    conditions: [
                      { field: 'name', operator: 'Equal', value: 'Admin' },
                      {
                        aggregator: 'And',
                        conditions: [
                          { field: 'email', operator: 'Present' },
                          { field: 'createdAt', operator: 'After', value: '2024-01-01' },
                        ],
                      },
                    ],
                  },
                  pagination: {},
                },
              },
              id: 32,
            });

          expect(response.status).toBe(200);
          const filters = JSON.parse(capturedQueryParams.filters as string);
          expect(filters.aggregator).toBe('or');
          expect(filters.conditions).toHaveLength(2);
        });

        it('should parse filters sent as JSON string (LLM workaround)', async () => {
          // LLMs sometimes send filters as a JSON string instead of an object
          const filterObject = {
            aggregator: 'And',
            conditions: [{ field: 'name', operator: 'Equal', value: 'Jane' }],
          };

          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  // Send filters as a JSON string instead of an object
                  filters: JSON.stringify(filterObject),
                  pagination: {},
                },
              },
              id: 33,
            });

          expect(response.status).toBe(200);
          const filters = JSON.parse(capturedQueryParams.filters as string);
          expect(filters).toEqual({
            aggregator: 'and',
            conditions: [{ field: 'name', operator: 'equal', value: 'Jane' }],
          });
        });
      });

      describe('sort', () => {
        it('should pass ascending sort to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  sort: { field: 'name', ascending: true },
                  pagination: {},
                },
              },
              id: 40,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams.sort).toBe('name');
        });

        it('should pass descending sort to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  sort: { field: 'createdAt', ascending: false },
                  pagination: {},
                },
              },
              id: 41,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams.sort).toBe('-createdAt');
        });
      });

      describe('fields', () => {
        it('should pass simple fields to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  fields: ['id', 'name', 'email'],
                  pagination: {},
                },
              },
              id: 50,
            });

          expect(response.status).toBe(200);
          expect(capturedQueryParams['fields[users]']).toBe('id,name,email');
        });

        it('should pass relation fields with @@@ separator to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  fields: ['id', 'name', 'company@@@name', 'company@@@address'],
                  pagination: {},
                },
              },
              id: 51,
            });

          expect(response.status).toBe(200);
          const usersFields = (capturedQueryParams['fields[users]'] as string).split(',');
          const companyFields = (capturedQueryParams['fields[company]'] as string).split(',');
          expect(usersFields).toEqual(expect.arrayContaining(['id', 'name', 'company']));
          expect(companyFields).toEqual(expect.arrayContaining(['name', 'address']));
        });
      });

      describe('enableCount', () => {
        it('should return records wrapped in object when enableCount is false (default)', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                },
              },
              id: 70,
            });

          expect(response.status).toBe(200);
          const responseData = parseResponse(response);
          expect(responseData.result).toBeDefined();

          // Parse the content text to get the actual result
          const content = responseData.result.content[0];
          expect(content.type).toBe('text');
          const resultData = JSON.parse(content.text);

          // Should have records property but NOT totalCount
          expect(resultData).toHaveProperty('records');
          expect(resultData).not.toHaveProperty('totalCount');
          expect(Array.isArray(resultData.records)).toBe(true);
        });

        it('should return records with totalCount when enableCount is true', async () => {
          // Setup mock to also handle /count endpoint
          listMockServer.reset();
          listMockServer
            .get('/liana/environment', {
              data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
            })
            .get('/liana/forest-schema', {
              data: [
                {
                  id: 'users',
                  type: 'collections',
                  attributes: {
                    name: 'users',
                    fields: [
                      { field: 'id', type: 'Number', isSortable: true },
                      { field: 'name', type: 'String', isSortable: true },
                    ],
                  },
                },
              ],
              meta: {
                liana: 'forest-express-sequelize',
                liana_version: '9.0.0',
                liana_features: null,
              },
            })
            .post('/api/activity-logs-requests', {
              data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
            })
            .patch('/api/activity-logs-requests/', {})
            .get(/\/forest\/users\/count/, () => ({
              count: 42,
            }))
            .get(/\/forest\/users/, () => ({
              data: [
                {
                  id: '1',
                  type: 'users',
                  attributes: { id: 1, name: 'Test User' },
                },
                {
                  id: '2',
                  type: 'users',
                  attributes: { id: 2, name: 'Another User' },
                },
              ],
            }));

          listMockServer.setupSuperagentMock();

          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  enableCount: true,
                },
              },
              id: 71,
            });

          expect(response.status).toBe(200);
          const responseData = parseResponse(response);
          expect(responseData.result).toBeDefined();

          // Parse the content text to get the actual result
          const content = responseData.result.content[0];
          expect(content.type).toBe('text');
          const resultData = JSON.parse(content.text);

          // Should have both records and totalCount
          expect(resultData).toHaveProperty('records');
          expect(resultData).toHaveProperty('totalCount');
          expect(Array.isArray(resultData.records)).toBe(true);
          expect(resultData.totalCount).toBe(42);
        });

        it('should pass filters to both list and count when enableCount is true', async () => {
          const listCalls: string[] = [];
          const countCalls: string[] = [];

          listMockServer.reset();
          listMockServer
            .get('/liana/environment', {
              data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
            })
            .get('/liana/forest-schema', {
              data: [
                {
                  id: 'users',
                  type: 'collections',
                  attributes: {
                    name: 'users',
                    fields: [{ field: 'id', type: 'Number', isSortable: true }],
                  },
                },
              ],
              meta: {
                liana: 'forest-express-sequelize',
                liana_version: '9.0.0',
                liana_features: null,
              },
            })
            .post('/api/activity-logs-requests', {
              data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
            })
            .patch('/api/activity-logs-requests/', {})
            .get(/\/forest\/users\/count/, (_url, options) => {
              countCalls.push(JSON.stringify(options?.body));

              return { count: 10 };
            })
            .get(/\/forest\/users/, (_url, options) => {
              listCalls.push(JSON.stringify(options?.body));

              return {
                data: [{ id: '1', type: 'users', attributes: { id: 1 } }],
              };
            });

          listMockServer.setupSuperagentMock();

          const filterCondition = {
            aggregator: 'And',
            conditions: [{ field: 'id', operator: 'GreaterThan', value: 5 }],
          };

          await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  filters: filterCondition,
                  enableCount: true,
                },
              },
              id: 72,
            });

          // Both list and count should have been called
          expect(listCalls.length).toBeGreaterThan(0);
          expect(countCalls.length).toBeGreaterThan(0);

          // Both should have received the same filters
          const listParams = JSON.parse(listCalls[0]);
          const countParams = JSON.parse(countCalls[0]);

          const expectedSnakeCase = {
            aggregator: 'and',
            conditions: [{ field: 'id', operator: 'greater_than', value: 5 }],
          };
          expect(JSON.parse(listParams.filters)).toEqual(expectedSnakeCase);
          expect(JSON.parse(countParams.filters)).toEqual(expectedSnakeCase);
        });
      });

      describe('combined parameters', () => {
        it('should pass all parameters together to the agent', async () => {
          const response = await request(listHttpServer)
            .post('/mcp')
            .set('Authorization', `Bearer ${validToken}`)
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                name: 'list',
                arguments: {
                  collectionName: 'users',
                  search: 'john',
                  shouldSearchInRelation: true,
                  filters: {
                    aggregator: 'And',
                    conditions: [{ field: 'email', operator: 'Present' }],
                  },
                  sort: { field: 'name', ascending: true },
                  fields: ['id', 'name', 'email'],
                  pagination: { size: 20, number: 2 },
                },
              },
              id: 60,
            });

          expect(response.status).toBe(200);

          expect(capturedQueryParams.search).toBe('john');
          expect(capturedQueryParams.searchExtended).toBe(true);
          expect(capturedQueryParams.sort).toBe('name');
          expect(capturedQueryParams['fields[users]']).toBe('id,name,email');
          expect(capturedQueryParams['page[size]']).toBe(20);
          expect(capturedQueryParams['page[number]']).toBe(2);

          const filters = JSON.parse(capturedQueryParams.filters as string);
          expect(filters).toEqual({
            aggregator: 'and',
            conditions: [{ field: 'email', operator: 'present', value: null }],
          });
        });
      });
    });
  });

  describe('Logging', () => {
    let loggingServer: ForestMCPServer;
    let loggingHttpServer: http.Server;
    let loggingMockServer: MockServer;
    let mockLogger: jest.Mock;

    beforeAll(async () => {
      process.env.FOREST_ENV_SECRET = 'test-env-secret';
      process.env.FOREST_AUTH_SECRET = 'test-auth-secret';
      process.env.FOREST_SERVER_URL = 'https://test.forestadmin.com';
      process.env.AGENT_HOSTNAME = 'http://localhost:3310';
      process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();

      loggingMockServer = new MockServer();
      loggingMockServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .get('/liana/forest-schema', {
          data: [
            {
              id: 'users',
              type: 'collections',
              attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
            },
          ],
          meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
        })
        .get(/\/oauth\/register\/registered-client/, {
          client_id: 'registered-client',
          redirect_uris: ['https://example.com/callback'],
          client_name: 'Test Client',
          scope: 'mcp:read mcp:write',
        })
        .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

      global.fetch = loggingMockServer.fetch;

      mockLogger = jest.fn();
      loggingServer = new ForestMCPServer({
        envSecret: 'test-env-secret',
        authSecret: 'test-auth-secret',
        forestServerUrl: 'https://test.forestadmin.com',
        logger: mockLogger,
      });
      loggingServer.run();

      await new Promise(resolve => {
        setTimeout(resolve, 500);
      });

      loggingHttpServer = loggingServer.httpServer as http.Server;
    });

    afterAll(async () => {
      await new Promise<void>(resolve => {
        if (loggingServer?.httpServer) {
          (loggingServer.httpServer as http.Server).close(() => resolve());
        } else {
          resolve();
        }
      });
    });

    beforeEach(() => {
      mockLogger.mockClear();
    });

    it('should log incoming request at the start of /mcp processing', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        authSecret,
        { expiresIn: '1h' },
      );

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(mockLogger).toHaveBeenCalledWith('Info', 'Incoming POST /mcp [tools/list]');
    });

    it('should log tool calls with safe parameters', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          serverToken: 'test-token',
          scopes: MCP_SCOPES,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      loggingMockServer
        .post('/api/activity-logs-requests', {
          data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
        })
        .post('/forest/rpc', { result: [{ id: 1, name: 'Test' }] });

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'list', arguments: { collectionName: 'users', search: 'secret' } },
          id: 2,
        });

      // Should log the tool call with only safe arguments (collectionName, not search)
      expect(mockLogger).toHaveBeenCalledWith(
        'Info',
        'Tool call: list - params: {"collectionName":"users"}',
      );
    });

    it('should log tool errors from SSE response', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          serverToken: 'test-token',
          scopes: MCP_SCOPES,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      // Mock agent to return an error
      loggingMockServer
        .post('/api/activity-logs-requests', {
          data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
        })
        .post('/forest/rpc', { error: 'Collection not found' }, 400);

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'list', arguments: { collectionName: 'nonexistent' } },
          id: 3,
        });

      // Should log the error from the tool response
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('Tool error:'));
    });

    it('should log HTTP response at the end with status and duration', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        authSecret,
        { expiresIn: '1h' },
      );

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      // Should log HTTP response with status code and duration
      expect(mockLogger).toHaveBeenCalledWith(
        'Info',
        expect.stringMatching(/\[200\] POST \/mcp - \d+ms/),
      );
    });

    it('should log with Warn level for 4xx responses', async () => {
      // Send unauthenticated request to trigger 401
      await request(loggingHttpServer)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(mockLogger).toHaveBeenCalledWith(
        'Warn',
        expect.stringMatching(/\[401\] POST \/mcp - \d+ms/),
      );
    });

    it('should log MCP error with method name and stack trace when handleMcpRequest fails', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        authSecret,
        { expiresIn: '1h' },
      );

      // Break createMcpServer to force an error in handleMcpRequest
      const serverRecord = loggingServer as unknown as Record<string, unknown>;
      const originalCreateMcpServer = serverRecord.createMcpServer;

      serverRecord.createMcpServer = () => {
        throw new Error('Transport error');
      };

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      // Restore
      serverRecord.createMcpServer = originalCreateMcpServer;

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining("MCP Error on method 'tools/list'"),
      );
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('Stack:'));
    });

    it('should log warning when headersSent prevents MCP error response', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        authSecret,
        { expiresIn: '1h' },
      );

      // Mock handleMcpRequest to send headers, end response, then throw
      const serverRecord = loggingServer as unknown as Record<string, unknown>;
      const originalHandle = serverRecord.handleMcpRequest;

      serverRecord.handleMcpRequest = async (
        _req: unknown,
        res: { writeHead: (s: number) => void; end: () => void },
      ) => {
        res.writeHead(200);
        res.end();
        throw new Error('Error after headers sent');
      };

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      // Restore
      serverRecord.handleMcpRequest = originalHandle;

      expect(mockLogger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining('Cannot send error response (headers already sent)'),
      );
    });

    it('should log when transport silently returns HTTP 500', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        authSecret,
        { expiresIn: '1h' },
      );

      // Mock handleMcpRequest to simulate transport returning 500 without throwing
      const serverRecord = loggingServer as unknown as Record<string, unknown>;
      const originalHandle = serverRecord.handleMcpRequest;

      serverRecord.handleMcpRequest = async (
        req: { method: string; path: string; body: { method?: string } },
        res: { statusCode: number; end: () => void },
      ) => {
        res.statusCode = 500;
        res.end();
      };

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', method: 'notifications/initialized', id: 1 });

      // Restore
      serverRecord.handleMcpRequest = originalHandle;

      // With the mocked handleMcpRequest, the logging middleware still logs the response status
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('[500]'));
    });

    it('should log unhandled Express error with stack trace', async () => {
      // Send malformed JSON to trigger express.json() parse error,
      // which calls next(err) and reaches the global error handler
      await request(loggingHttpServer)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .send('invalid json');

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining('Unhandled error on POST /mcp'),
      );
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('Stack:'));
    });

    it('should log in correct order: incoming, tool call, response', async () => {
      const authSecret = process.env.FOREST_AUTH_SECRET || 'test-auth-secret';
      const validToken = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          serverToken: 'test-token',
          scopes: MCP_SCOPES,
        },
        authSecret,
        { expiresIn: '1h' },
      );

      loggingMockServer
        .post('/api/activity-logs-requests', {
          data: { id: 'activity-log-1', attributes: { index: 'logs-2024' } },
        })
        .post('/forest/rpc', { result: [{ id: 1 }] });

      await request(loggingHttpServer)
        .post('/mcp')
        .set('Authorization', `Bearer ${validToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'list', arguments: { collectionName: 'users' } },
          id: 4,
        });

      const { calls } = mockLogger.mock;
      const incomingIndex = calls.findIndex((c: [string, string]) =>
        c[1].startsWith('Incoming POST /mcp'),
      );
      const toolCallIndex = calls.findIndex((c: [string, string]) =>
        c[1].includes('Tool call: list'),
      );
      const responseIndex = calls.findIndex((c: [string, string]) =>
        c[1].match(/\[200\] POST \/mcp/),
      );

      expect(incomingIndex).toBeGreaterThanOrEqual(0);
      expect(toolCallIndex).toBeGreaterThan(incomingIndex);
      expect(responseIndex).toBeGreaterThan(toolCallIndex);
    });
  });
});

describe('buildExpressApp edge cases', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('should throw when envSecret is missing but forestServerClient is injected', async () => {
    const server = new ForestMCPServer({
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
    });

    await expect(server.buildExpressApp(new URL('http://localhost:3000'))).rejects.toThrow(
      'FOREST_ENV_SECRET is not set',
    );
  });

  it('should log warning and continue when schema fetch fails', async () => {
    clearSchemaCache();

    const mockLogger = jest.fn();
    const failingClient = createMockForestServerClient({
      fetchSchema: jest.fn().mockRejectedValue(new Error('Network error')),
    });

    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockFetchServer.fetch;

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: failingClient,
      logger: mockLogger,
    });

    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    expect(app).toBeDefined();
    expect(mockLogger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('Failed to fetch the Forest schema'),
    );
  });

  describe('when the boot misses the collection names', () => {
    const BOOT_TIME = 1_000_000;
    let now: jest.SpyInstance<number, []>;

    beforeEach(() => {
      clearSchemaCache();
      now = jest.spyOn(Date, 'now').mockReturnValue(BOOT_TIME);
      const mockFetchServer = new MockServer();
      mockFetchServer
        .get('/liana/environment', {
          data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
        })
        .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);
      global.fetch = mockFetchServer.fetch;
    });

    afterEach(() => {
      now.mockRestore();
    });

    async function bootWith(fetchSchema: jest.Mock, logger: jest.Mock = jest.fn()) {
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient({ fetchSchema }),
        logger,
      });
      const app = await server.buildExpressApp(new URL('http://localhost:3000'));
      const token = jsonwebtoken.sign(
        { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
        'AUTH_SECRET',
        { expiresIn: '1h' },
      );

      return async () => {
        const response = await request(app)
          .post('/mcp')
          .set('Authorization', `Bearer ${token}`)
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
        const dataLine = response.text.split('\n').find(line => line.startsWith('data: '));
        const { result } = JSON.parse((dataLine as string).replace('data: ', ''));
        const describeTool = result.tools.find(
          (tool: { name: string }) => tool.name === 'describeCollection',
        );

        return {
          status: response.status,
          collectionName: describeTool.inputSchema.properties.collectionName,
        };
      };
    }

    it('offers the collection names once the schema becomes available', async () => {
      const listTools = await bootWith(
        jest
          .fn()
          .mockResolvedValueOnce({})
          .mockResolvedValue([{ name: 'users', fields: [{ field: 'id', type: 'Number' }] }]),
      );
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS);

      const { collectionName } = await listTools();

      expect(collectionName.enum).toEqual(['users']);
    });

    it('answers without the collection names, with one warning, while the schema is missing', async () => {
      const logger = jest.fn();
      const listTools = await bootWith(jest.fn().mockResolvedValue({}), logger);
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS);

      const { status, collectionName } = await listTools();

      expect(status).toBe(200);
      expect(collectionName.enum).toBeUndefined();
      expect(logger.mock.calls.filter(([level]) => level === 'Warn')).toEqual([
        ['Warn', expect.stringContaining('Failed to fetch the Forest schema')],
      ]);
    });
  });

  it('should throw when no baseUrl is provided and provider returns no URL', async () => {
    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: {} },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockFetchServer.fetch;

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
    });

    await expect(server.buildExpressApp()).rejects.toThrow(
      'Could not determine base URL for MCP server',
    );
  });
});

describe('getHttpCallback', () => {
  const originalFetch = global.fetch;
  let callback: (req: http.IncomingMessage, res: http.ServerResponse, next?: () => void) => void;
  let callbackServer: http.Server;

  beforeAll(async () => {
    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockFetchServer.fetch;

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
    });

    callback = await server.getHttpCallback(new URL('http://localhost:3000'));
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await shutDownHttpServer(callbackServer);
  });

  it('should delegate MCP routes to the Express app', async () => {
    callbackServer = http.createServer(callback);
    callbackServer.listen(0);

    await new Promise(resolve => {
      callbackServer.on('listening', resolve);
    });

    const response = await request(callbackServer)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    expect(response.status).toBe(401);
  });

  it('should call next() for non-MCP routes', () => {
    const req = { url: '/api/other' } as http.IncomingMessage;
    const res = {} as http.ServerResponse;
    const next = jest.fn();

    callback(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('should return 404 for non-MCP routes when no next callback is provided', async () => {
    const req = { url: '/api/other' } as http.IncomingMessage;
    const mockWriteHead = jest.fn();
    const mockEnd = jest.fn();
    const res = { writeHead: mockWriteHead, end: mockEnd } as unknown as http.ServerResponse;

    callback(req, res);

    expect(mockWriteHead).toHaveBeenCalledWith(404, { 'Content-Type': 'application/json' });
    expect(JSON.parse(mockEnd.mock.calls[0][0])).toEqual({ error: 'Not found' });
  });

  it('should patch _readableState.pipes to array when pipes is not an array', async () => {
    const patchServer = http.createServer((req, res) => {
      // eslint-disable-next-line no-underscore-dangle, @typescript-eslint/no-explicit-any
      (req as any)._readableState.pipes = null;
      callback(req, res);
    });
    patchServer.listen(0);
    await new Promise(resolve => {
      patchServer.on('listening', resolve);
    });

    try {
      const response = await request(patchServer)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(response.status).toBe(401);
    } finally {
      await shutDownHttpServer(patchServer);
    }
  });

  it('should not patch _readableState.pipes when it is already an array', async () => {
    let capturedPipes: unknown;
    const patchServer = http.createServer((req, res) => {
      // eslint-disable-next-line no-underscore-dangle, @typescript-eslint/no-explicit-any
      capturedPipes = (req as any)._readableState.pipes;
      callback(req, res);
    });
    patchServer.listen(0);
    await new Promise(resolve => {
      patchServer.on('listening', resolve);
    });

    try {
      const response = await request(patchServer)
        .post('/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(response.status).toBe(401);
      expect(Array.isArray(capturedPipes)).toBe(true);
    } finally {
      await shutDownHttpServer(patchServer);
    }
  });
});

describe('basePath prefix', () => {
  const originalFetch = global.fetch;

  function mockForestFetch(): void {
    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockFetchServer.fetch;
  }

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe('metadata and routes under /mcp', () => {
    let app: Awaited<ReturnType<ForestMCPServer['buildExpressApp']>>;

    beforeEach(async () => {
      mockForestFetch();
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath: '/mcp',
      });
      app = await server.buildExpressApp(new URL('http://localhost:3000'));
    });

    it('serves authorization-server metadata at the RFC 8414 suffixed path with prefixed endpoints', async () => {
      const response = await request(app).get('/.well-known/oauth-authorization-server/mcp');

      expect(response.status).toBe(200);
      expect(response.body.issuer).toBe('http://localhost:3000/mcp');
      expect(response.body.authorization_endpoint).toBe(
        'http://localhost:3000/mcp/oauth/authorize',
      );
      expect(response.body.token_endpoint).toBe('http://localhost:3000/mcp/oauth/token');
      // registration_endpoint must stay the unprefixed Forest server URL.
      expect(response.body.registration_endpoint).toBe(
        'https://api.forestadmin.com/oauth/register',
      );
    });

    it('serves protected-resource metadata pointing at the prefixed issuer', async () => {
      const response = await request(app).get('/.well-known/oauth-protected-resource/mcp/mcp');

      expect(response.status).toBe(200);
      expect(response.body.resource).toBe('http://localhost:3000/mcp/mcp');
      // authorization_servers is the field the client follows to reach the issuer.
      expect(response.body.authorization_servers).toEqual(['http://localhost:3000/mcp']);
    });

    it('does not serve authorization-server metadata at the bare origin root', async () => {
      const response = await request(app).get('/.well-known/oauth-authorization-server');

      // The root discovery document is left to the host app, not shadowed by the MCP server.
      expect(response.status).not.toBe(200);
      expect(response.body.issuer).toBeUndefined();
    });

    it('mounts the MCP endpoint at the prefixed path with a prefixed resource metadata url', async () => {
      const response = await request(app)
        .post('/mcp/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain(
        '/.well-known/oauth-protected-resource/mcp/mcp',
      );
    });
  });

  describe('nested prefix and base-path resolution', () => {
    beforeEach(() => {
      mockForestFetch();
    });

    it('scopes routes and metadata under a nested prefix', async () => {
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath: '/api/mcp',
      });
      const app = await server.buildExpressApp(new URL('http://localhost:3000'));

      const metadata = await request(app).get('/.well-known/oauth-authorization-server/api/mcp');
      expect(metadata.status).toBe(200);
      expect(metadata.body.issuer).toBe('http://localhost:3000/api/mcp');
      expect(metadata.body.token_endpoint).toBe('http://localhost:3000/api/mcp/oauth/token');

      const mcp = await request(app)
        .post('/api/mcp/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
      expect(mcp.status).toBe(401);
    });

    it('rejects a basePath when the base URL is not at the domain root', async () => {
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath: '/mcp',
      });

      await expect(server.buildExpressApp(new URL('http://localhost:3000/agent'))).rejects.toThrow(
        /requires the agent to be served at the domain root/,
      );
    });

    it('names the basePath and the agent path in the rejection, not an MCP-only option', async () => {
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath: '/ai',
      });

      await expect(server.buildExpressApp(new URL('https://host/app'))).rejects.toThrow(
        /^basePath "\/ai" requires the agent to be served at the domain root, .*\("\/app"\)/,
      );
    });
  });

  describe('getHttpCallback route filtering under /mcp', () => {
    let callback: (req: http.IncomingMessage, res: http.ServerResponse, next?: () => void) => void;
    let callbackServer: http.Server;

    beforeEach(async () => {
      mockForestFetch();
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath: '/mcp',
      });
      callback = await server.getHttpCallback(new URL('http://localhost:3000'));
    });

    afterEach(async () => {
      await shutDownHttpServer(callbackServer);
    });

    it('delegates the prefixed MCP endpoint to the Express app', async () => {
      callbackServer = http.createServer(callback);
      callbackServer.listen(0);
      await new Promise(resolve => {
        callbackServer.on('listening', resolve);
      });

      const response = await request(callbackServer)
        .post('/mcp/mcp')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

      expect(response.status).toBe(401);
    });

    it.each(['/oauth/token', '/mcp', '/.well-known/oauth-authorization-server', '/api/other'])(
      'passes host route %p through to next()',
      url => {
        const req = { url } as http.IncomingMessage;
        const res = {} as http.ServerResponse;
        const next = jest.fn();

        callback(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe.each([
    ['', '/.well-known/oauth-protected-resource/mcp'],
    ['/ai', '/.well-known/oauth-protected-resource/ai/mcp'],
  ])('started callback with basePath %p and the host .well-known', (basePath, resourcePath) => {
    let callbackServer: http.Server;

    beforeEach(async () => {
      mockForestFetch();
      const server = new ForestMCPServer({
        envSecret: 'ENV_SECRET',
        authSecret: 'AUTH_SECRET',
        forestServerClient: createMockForestServerClient(),
        basePath,
      });
      const callback = await server.getHttpCallback(new URL('http://localhost:3000'));
      callbackServer = http.createServer((req, res) =>
        callback(req, res, () => {
          res.setHeader('x-target', 'host');
          res.end('host');
        }),
      );
    });

    afterEach(async () => {
      await shutDownHttpServer(callbackServer);
    });

    it.each([
      '/.well-known/acme-challenge/tok123',
      '/.well-known/security.txt',
      '/.well-known/openid-configuration',
      `/.well-known/oauth-protected-resource${basePath}`,
      `${resourcePath}/extra`,
    ])('lets %p reach the host', async url => {
      const response = await request(callbackServer).get(url);

      expect(response.status).toBe(200);
      expect(response.headers['x-target']).toBe('host');
    });

    it('still serves its own RFC 9728 protected-resource document', async () => {
      const response = await request(callbackServer).get(resourcePath);

      expect(response.status).toBe(200);
      expect(response.headers['x-target']).toBeUndefined();
      expect(response.body.resource).toBe(`http://localhost:3000${basePath}/mcp`);
    });

    it('answers the CORS preflight of its own discovery document', async () => {
      const response = await request(callbackServer).options(
        `/.well-known/oauth-authorization-server${basePath}`,
      );

      expect(response.status).toBe(204);
      expect(response.headers['x-target']).toBeUndefined();
      expect(response.headers['access-control-allow-origin']).toBe('*');
    });

    it('keeps HEAD on its own discovery document instead of handing it to the host', async () => {
      const response = await request(callbackServer).head(resourcePath);

      expect(response.headers['x-target']).toBeUndefined();
    });
  });
});

describe('agentUrl option', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('does not affect the advertised OAuth metadata URLs', async () => {
    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '1', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);
    global.fetch = mockFetchServer.fetch;

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
      agentUrl: 'http://forest-agent.internal:3310',
    });
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).get('/.well-known/oauth-authorization-server');

    expect(response.status).toBe(200);
    expect(response.body.issuer).toBe('http://localhost:3000/');
    expect(response.body.authorization_endpoint).toBe('http://localhost:3000/oauth/authorize');
    expect(response.body.token_endpoint).toBe('http://localhost:3000/oauth/token');
  });

  it('routes tool calls to agentUrl instead of the public api_endpoint', async () => {
    clearSchemaCache();
    process.env.FOREST_ENV_SECRET = 'test-env-secret';
    process.env.FOREST_AUTH_SECRET = 'test-auth-secret';
    process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();

    let capturedForestUrl: string | undefined;
    const mockServer = new MockServer();
    mockServer
      // Public endpoint Forest has on file — the tool must NOT use this one.
      .get('/liana/environment', {
        data: { id: '1', attributes: { api_endpoint: 'https://public.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: {
              name: 'users',
              fields: [{ field: 'id', type: 'Number', isSortable: true }],
            },
          },
        ],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .post('/api/activity-logs-requests', {
        data: { id: 'log-1', attributes: { index: 'logs' } },
      })
      .get(/\/forest\/\w+/, url => {
        capturedForestUrl = url;

        return { data: [] };
      });
    global.fetch = mockServer.fetch;
    mockServer.setupSuperagentMock();

    const server = new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      forestServerUrl: 'https://test.forestadmin.com',
      forestServerClient: createMockForestServerClient({
        fetchSchema: jest
          .fn()
          .mockResolvedValue([
            { name: 'users', fields: [{ field: 'id', type: 'Number', isSortable: true }] },
          ]),
      }),
      agentUrl: 'http://internal-agent:9999',
    });
    server.run();
    await new Promise(resolve => {
      setTimeout(resolve, 500);
    });

    try {
      const token = jsonwebtoken.sign(
        {
          id: 123,
          email: 'user@example.com',
          renderingId: 456,
          serverToken: 'forest-server-token',
          scopes: MCP_SCOPES,
        },
        'test-auth-secret',
        { expiresIn: '1h' },
      );

      const response = await request(server.httpServer as http.Server)
        .post('/mcp')
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          id: 1,
          params: { name: 'list', arguments: { collectionName: 'users' } },
        });

      expect(response.status).toBe(200);
      expect(capturedForestUrl).toContain('http://internal-agent:9999/forest/');
      expect(capturedForestUrl).not.toContain('public.example.com');
    } finally {
      mockServer.restoreSuperagent();
      await shutDownHttpServer(server.httpServer as http.Server);
    }
  });
});

describe('tokenTtl option', () => {
  const originalFetch = global.fetch;
  const FOREST_SECRET = 'forest-signing-secret';
  let mockFetchServer: MockServer;

  afterEach(() => {
    global.fetch = originalFetch;
    mockFetchServer?.restoreSuperagent();
  });

  function stubForestServer() {
    mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '1', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get(/\/oauth\/register\//, {
        client_id: 'test-client',
        redirect_uris: ['https://example.com/callback'],
      })
      .post('/oauth/token', {
        access_token: jsonwebtoken.sign(
          { meta: { renderingId: 456 }, scope: 'mcp:read' },
          FOREST_SECRET,
          { expiresIn: 3600 },
        ),
        refresh_token: jsonwebtoken.sign({}, FOREST_SECRET, { expiresIn: '7d' }),
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'mcp:read',
      })
      .get(/\/liana\/v2\/renderings\/\d+\/authorization/, {
        data: {
          id: '123',
          attributes: {
            email: 'user@example.com',
            first_name: 'Test',
            last_name: 'User',
            teams: ['Operations'],
            role: 'Admin',
            permission_level: 'admin',
            tags: [],
          },
        },
      });
    global.fetch = mockFetchServer.fetch;
    mockFetchServer.setupSuperagentMock();
  }

  it('shortens the issued access token down to the configured cap', async () => {
    stubForestServer();
    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
      tokenTtl: { accessTokenSeconds: 120 },
    });
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'auth-code',
      code_verifier: 'code-verifier',
      client_id: 'test-client',
    });

    expect(response.status).toBe(200);
    expect(response.body.expires_in).toBe(120);

    const { exp, iat } = jsonwebtoken.decode(response.body.access_token) as {
      exp: number;
      iat: number;
    };
    expect(exp - iat).toBe(120);
  });

  it('rejects an invalid value at construction rather than issuing uncapped tokens', () => {
    expect(
      () =>
        new ForestMCPServer({
          envSecret: 'ENV_SECRET',
          authSecret: 'AUTH_SECRET',
          forestServerClient: createMockForestServerClient(),
          tokenTtl: { accessTokenSeconds: 0 },
        }),
    ).toThrow(/Invalid tokenTtl\.accessTokenSeconds/);
  });
});

describe('allowedOAuthClients option', () => {
  const originalFetch = global.fetch;
  const FOREST_SECRET = 'forest-signing-secret';
  let mockFetchServer: MockServer;

  afterEach(() => {
    global.fetch = originalFetch;
    mockFetchServer?.restoreSuperagent();
  });

  function stubForestServer(redirectUris: string[]) {
    mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '1', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get(/\/oauth\/register\//, {
        client_id: 'test-client',
        redirect_uris: redirectUris,
      })
      .post('/oauth/token', {
        access_token: jsonwebtoken.sign(
          { meta: { renderingId: 456 }, scope: 'mcp:read' },
          FOREST_SECRET,
          { expiresIn: 3600 },
        ),
        refresh_token: jsonwebtoken.sign({}, FOREST_SECRET, { expiresIn: '7d' }),
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'mcp:read',
      })
      .get(/\/liana\/v2\/renderings\/\d+\/authorization/, {
        data: {
          id: '123',
          attributes: {
            email: 'user@example.com',
            first_name: 'Test',
            last_name: 'User',
            teams: ['Operations'],
            role: 'Admin',
            permission_level: 'admin',
            tags: [],
          },
        },
      });
    global.fetch = mockFetchServer.fetch;
    mockFetchServer.setupSuperagentMock();
  }

  function createRestrictedServer(allowedOAuthClients: string[]) {
    return new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerClient: createMockForestServerClient(),
      allowedOAuthClients,
    });
  }

  it('completes the token exchange and refresh for a client on an allowed domain', async () => {
    stubForestServer(['https://eu.dust.tt/oauth/mcp_static/finalize']);
    const server = createRestrictedServer(['dust.tt']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const exchangeResponse = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'auth-code',
      code_verifier: 'code-verifier',
      client_id: 'test-client',
    });

    expect(exchangeResponse.status).toBe(200);
    expect(exchangeResponse.body.access_token).toBeDefined();
    expect(exchangeResponse.body.error).toBeUndefined();

    const refreshResponse = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: exchangeResponse.body.refresh_token,
      client_id: 'test-client',
    });

    expect(refreshResponse.status).toBe(200);
    expect(refreshResponse.body.access_token).toBeDefined();
    expect(refreshResponse.body.error).toBeUndefined();
  });

  it('redirects an allowed client to the Forest Admin login on authorization', async () => {
    stubForestServer(['https://eu.dust.tt/oauth/mcp_static/finalize']);
    const server = createRestrictedServer(['dust.tt']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).get('/oauth/authorize').query({
      response_type: 'code',
      client_id: 'test-client',
      redirect_uri: 'https://eu.dust.tt/oauth/mcp_static/finalize',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      state: 'some-state',
    });

    expect(response.status).toBe(302);
    expect(response.headers.location).toContain('/oauth/authorize');
  });

  it('rejects the token exchange of a disallowed client with a targeted invalid_client error', async () => {
    stubForestServer(['https://claude.ai/api/mcp/auth_callback']);
    const server = createRestrictedServer(['dust.tt']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'auth-code',
      code_verifier: 'code-verifier',
      client_id: 'test-client',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_client');
    expect(response.body.error_description).toMatch(/approved client applications/i);
    expect(response.body.error_description).not.toContain('dust.tt');
  });

  it('rejects the authorization of a disallowed client directly, without redirecting', async () => {
    stubForestServer(['https://claude.ai/api/mcp/auth_callback']);
    const server = createRestrictedServer(['dust.tt']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).get('/oauth/authorize').query({
      response_type: 'code',
      client_id: 'test-client',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      state: 'some-state',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_client');
    expect(response.body.error_description).toMatch(/approved client applications/i);
  });

  it('rejects the refresh grant of a disallowed client before touching the refresh token', async () => {
    stubForestServer(['https://claude.ai/api/mcp/auth_callback']);
    const server = createRestrictedServer(['dust.tt']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-token-issued-before-the-allowlist-existed',
      client_id: 'test-client',
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_client');
  });

  it('rejects an empty allowlist at construction rather than silently blocking every client', () => {
    expect(
      () =>
        new ForestMCPServer({
          envSecret: 'ENV_SECRET',
          authSecret: 'AUTH_SECRET',
          forestServerClient: createMockForestServerClient(),
          allowedOAuthClients: [],
        }),
    ).toThrow(/allowedOAuthClients/);
  });

  it('rejects a blank-only allowlist at construction rather than silently blocking every client', () => {
    expect(
      () =>
        new ForestMCPServer({
          envSecret: 'ENV_SECRET',
          authSecret: 'AUTH_SECRET',
          forestServerClient: createMockForestServerClient(),
          allowedOAuthClients: ['  '],
        }),
    ).toThrow(/allowedOAuthClients/);
  });

  it('rejects an allowlist entry carrying a scheme at construction', () => {
    expect(
      () =>
        new ForestMCPServer({
          envSecret: 'ENV_SECRET',
          authSecret: 'AUTH_SECRET',
          forestServerClient: createMockForestServerClient(),
          allowedOAuthClients: ['https://dust.tt'],
        }),
    ).toThrow(/bare domains/);
  });

  it('matches a unicode allowlist entry against its punycode hostname', async () => {
    stubForestServer(['https://xn--bcher-kva.de/oauth/callback']);
    const server = createRestrictedServer(['bücher.de']);
    const app = await server.buildExpressApp(new URL('http://localhost:3000'));

    const response = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'auth-code',
      code_verifier: 'code-verifier',
      client_id: 'test-client',
    });

    expect(response.status).toBe(200);
    expect(response.body.access_token).toBeDefined();
  });
});

describe('handleMcpRequest cleanup', () => {
  const originalFetch = global.fetch;
  let cleanupServer: ForestMCPServer;
  let cleanupHttpServer: http.Server;
  let cleanupMockLogger: jest.Mock;

  beforeAll(async () => {
    const mockFetchServer = new MockServer();
    mockFetchServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\/registered-client/, {
        client_id: 'registered-client',
        redirect_uris: ['https://example.com/callback'],
        client_name: 'Test Client',
        scope: 'mcp:read mcp:write',
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockFetchServer.fetch;

    cleanupMockLogger = jest.fn();
    cleanupServer = new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      forestServerClient: createMockForestServerClient(),
      logger: cleanupMockLogger,
    });

    const port = await getAvailablePort();
    process.env.MCP_SERVER_PORT = port.toString();
    cleanupServer.run();

    await new Promise(resolve => {
      setTimeout(resolve, 500);
    });

    cleanupHttpServer = cleanupServer.httpServer as http.Server;
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    await shutDownHttpServer(cleanupHttpServer);
  });

  beforeEach(() => {
    cleanupMockLogger.mockClear();
  });

  it('should log warning when cleanup fails after response has ended', async () => {
    const authSecret = 'test-auth-secret';
    const validToken = jsonwebtoken.sign(
      { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
      authSecret,
      { expiresIn: '1h' },
    );

    const serverRecord = cleanupServer as unknown as Record<string, unknown>;
    const originalCreateMcpServer = serverRecord.createMcpServer;

    serverRecord.createMcpServer = function createMcpServer() {
      const mcpServer = (originalCreateMcpServer as () => unknown).call(cleanupServer);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mcpAny = mcpServer as any;
      const originalConnect = mcpAny.connect;

      mcpAny.connect = async function connect(transport: { close: () => Promise<void> }) {
        const originalClose = transport.close.bind(transport);

        transport.close = async () => {
          await originalClose();
          throw new Error('Cleanup failure');
        };

        return originalConnect.call(mcpAny, transport);
      };

      return mcpServer;
    };

    await request(cleanupHttpServer)
      .post('/mcp')
      .set('Authorization', `Bearer ${validToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    serverRecord.createMcpServer = originalCreateMcpServer;

    await new Promise(resolve => {
      setTimeout(resolve, 100);
    });

    expect(cleanupMockLogger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('Error during MCP cleanup'),
    );
  });

  it('should log error when transport silently returns HTTP 500', async () => {
    const authSecret = 'test-auth-secret';
    const validToken = jsonwebtoken.sign(
      { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
      authSecret,
      { expiresIn: '1h' },
    );

    const serverRecord = cleanupServer as unknown as Record<string, unknown>;
    const originalCreateMcpServer = serverRecord.createMcpServer;

    serverRecord.createMcpServer = function createMcpServer() {
      const mcpServer = (originalCreateMcpServer as () => unknown).call(cleanupServer);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mcpAny = mcpServer as any;
      const originalConnect = mcpAny.connect;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mcpAny.connect = async function connect(transport: any) {
        await originalConnect.call(mcpAny, transport);
        const originalHandleRequest = transport.handleRequest.bind(transport);

        transport.handleRequest = async (
          req: unknown,
          res: { statusCode: number },
          body: unknown,
        ) => {
          await originalHandleRequest(req, res, body);
          res.statusCode = 500;
        };
      };

      return mcpServer;
    };

    await request(cleanupHttpServer)
      .post('/mcp')
      .set('Authorization', `Bearer ${validToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    serverRecord.createMcpServer = originalCreateMcpServer;

    expect(cleanupMockLogger).toHaveBeenCalledWith(
      'Error',
      expect.stringContaining('Transport returned HTTP 500'),
    );
  });

  it('should log cleanup error via res close event when response is still streaming', async () => {
    const serverRecord = cleanupServer as unknown as Record<string, unknown>;
    const originalCreateMcpServer = serverRecord.createMcpServer;

    serverRecord.createMcpServer = () => ({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      connect: async (transport: any) => {
        transport.handleRequest = async () => {};

        transport.close = async () => {
          throw new Error('Close failed during streaming');
        };
      },
    });

    const closeListeners: (() => void)[] = [];
    const mockReq = {
      method: 'POST',
      path: '/mcp',
      body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    };
    const mockRes = {
      statusCode: 200,
      writableEnded: false,
      write: jest.fn(),
      end: jest.fn(),
      on: jest.fn((event: string, cb: () => void) => {
        if (event === 'close') closeListeners.push(cb);
      }),
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handleMcpRequest = (serverRecord.handleMcpRequest as any).bind(cleanupServer);
    await handleMcpRequest(mockReq, mockRes);

    for (const listener of closeListeners) {
      listener();
    }

    await new Promise(resolve => {
      setTimeout(resolve, 100);
    });

    serverRecord.createMcpServer = originalCreateMcpServer;

    expect(cleanupMockLogger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('Error during MCP cleanup'),
    );
  });
});

describe('enabledTools', () => {
  const savedFetch = global.fetch;
  const savedPort = process.env.MCP_SERVER_PORT;
  let enabledToolsServer: ForestMCPServer;
  let enabledToolsHttpServer: http.Server;
  let mockServer: MockServer;

  beforeAll(async () => {
    process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();
    mockServer = new MockServer();
    mockServer
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        included: [],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockServer.fetch;

    enabledToolsServer = new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      enabledTools: ['list', 'listRelated'],
    });

    const app = await enabledToolsServer.buildExpressApp();
    enabledToolsHttpServer = app.listen(Number(process.env.MCP_SERVER_PORT)) as http.Server;

    await new Promise<void>(resolve => {
      enabledToolsHttpServer.on('listening', resolve);
    });
  });

  afterAll(async () => {
    global.fetch = savedFetch;
    process.env.MCP_SERVER_PORT = savedPort;
    await new Promise<void>(resolve => {
      if (enabledToolsHttpServer) {
        enabledToolsHttpServer.close(() => resolve());
      } else {
        resolve();
      }
    });
  });

  it('should only expose enabled tools plus describeCollection', async () => {
    const validToken = jsonwebtoken.sign(
      { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
      'test-auth-secret',
      { expiresIn: '1h' },
    );

    const response = await request(enabledToolsHttpServer)
      .post('/mcp')
      .set('Authorization', `Bearer ${validToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    expect(response.status).toBe(200);

    let responseData: { result: { tools: Array<{ name: string }> } };

    if (response.body && Object.keys(response.body).length > 0) {
      responseData = response.body;
    } else {
      const dataLine = response.text.split('\n').find((line: string) => line.startsWith('data: '));
      if (!dataLine) throw new Error('Expected SSE data line not found in response');
      responseData = JSON.parse(dataLine.replace('data: ', ''));
    }

    const toolNames = responseData.result.tools.map(t => t.name);

    // Only enabled tools + describeCollection (always forced)
    expect(toolNames).toContain('describeCollection');
    expect(toolNames).toContain('list');
    expect(toolNames).toContain('listRelated');
    expect(toolNames).toHaveLength(3);

    // Write tools should NOT be present
    expect(toolNames).not.toContain('create');
    expect(toolNames).not.toContain('update');
    expect(toolNames).not.toContain('delete');
  });

  it('should warn when describeCollection is not in enabledTools', () => {
    const logger = jest.fn();

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      logger,
      enabledTools: ['list'],
    });

    expect(server).toBeDefined();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'describeCollection was automatically enabled — it is required for the MCP server to function properly.',
    );
  });

  it('should log available tools not included in enabledTools', () => {
    const logger = jest.fn();

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      logger,
      enabledTools: ['describeCollection', 'list', 'listRelated'],
    });

    expect(server).toBeDefined();
    expect(logger).toHaveBeenCalledWith(
      'Info',
      expect.stringContaining('Available tools not enabled:'),
    );
    expect(logger).toHaveBeenCalledWith('Info', expect.stringContaining('create'));
    expect(logger).toHaveBeenCalledWith(
      'Info',
      expect.stringContaining('Add them to enabledTools to use them.'),
    );
  });

  it('should not log discovery message when all tools are enabled', () => {
    const logger = jest.fn();

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      logger,
      enabledTools: [
        'describeCollection',
        'list',
        'listRelated',
        'create',
        'update',
        'delete',
        'associate',
        'dissociate',
        'getActionForm',
        'executeAction',
        'listWorkflows',
        'triggerWorkflow',
        'getWorkflowRun',
        'requestActionFileUpload',
      ],
    });

    expect(server).toBeDefined();
    const infoCalls = logger.mock.calls.filter(
      ([level, msg]: [string, string]) =>
        level === 'Info' && msg.includes('Available tools not enabled'),
    );
    expect(infoCalls).toHaveLength(0);
  });

  it('should warn about unknown tool names in enabledTools', () => {
    const logger = jest.fn();

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      logger,
      enabledTools: ['list', 'lst', 'creat' as any],
    });

    expect(server).toBeDefined();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Unknown tool names in enabledTools: lst, creat. These will be ignored.',
    );
  });

  // Registration, the ToolName union and allToolNames are three separate edits in server.ts; the
  // union and the list are type-checked, the registration call is not. Without this, dropping the
  // registerTool line leaves a tool that is advertised as available, never registered, and green.
  it('should register the three workflow tools by default, with their annotations', async () => {
    const savedFetch3 = global.fetch;
    const savedPort3 = process.env.MCP_SERVER_PORT;
    process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();
    const mockServer3 = new MockServer();
    mockServer3
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        included: [],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockServer3.fetch;

    // No enabledTools: exercises the default-on path the release notes describe.
    const defaultServer = new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
    });

    const defaultApp = await defaultServer.buildExpressApp();
    const defaultHttpServer = defaultApp.listen(Number(process.env.MCP_SERVER_PORT)) as http.Server;

    await new Promise<void>(resolve => {
      defaultHttpServer.on('listening', resolve);
    });

    const validToken = jsonwebtoken.sign(
      { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
      'test-auth-secret',
      { expiresIn: '1h' },
    );

    const response = await request(defaultHttpServer)
      .post('/mcp')
      .set('Authorization', `Bearer ${validToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    expect(response.status).toBe(200);

    let responseData: {
      result: { tools: Array<{ name: string; annotations?: Record<string, boolean> }> };
    };

    if (response.body && Object.keys(response.body).length > 0) {
      responseData = response.body;
    } else {
      const dataLine = response.text.split('\n').find((line: string) => line.startsWith('data: '));
      if (!dataLine) throw new Error('Expected SSE data line not found in response');
      responseData = JSON.parse(dataLine.replace('data: ', ''));
    }

    const { tools } = responseData.result;
    const toolNames = tools.map(t => t.name);

    expect(toolNames).toContain('listWorkflows');
    expect(toolNames).toContain('triggerWorkflow');
    expect(toolNames).toContain('getWorkflowRun');

    // The annotations are what lets a client tell the side-effectful tool from the two reads, so
    // they travel over the wire or they do not exist.
    expect(tools.find(t => t.name === 'triggerWorkflow')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tools.find(t => t.name === 'listWorkflows')?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    expect(tools.find(t => t.name === 'getWorkflowRun')?.annotations).toMatchObject({
      readOnlyHint: true,
    });

    await new Promise<void>(resolve => {
      defaultHttpServer.close(() => resolve());
    });
    global.fetch = savedFetch3;
    process.env.MCP_SERVER_PORT = savedPort3;
  });

  it('should only expose describeCollection when enabledTools is empty', async () => {
    const savedFetch2 = global.fetch;
    const savedPort2 = process.env.MCP_SERVER_PORT;
    process.env.MCP_SERVER_PORT = (await getAvailablePort()).toString();
    const mockServer2 = new MockServer();
    mockServer2
      .get('/liana/environment', {
        data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
      })
      .get('/liana/forest-schema', {
        data: [
          {
            id: 'users',
            type: 'collections',
            attributes: { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
          },
        ],
        included: [],
        meta: { liana: 'forest-express-sequelize', liana_version: '9.0.0', liana_features: null },
      })
      .get(/\/oauth\/register\//, { error: 'Client not found' }, 404);

    global.fetch = mockServer2.fetch;

    const emptyServer = new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      enabledTools: [],
    });

    const emptyApp = await emptyServer.buildExpressApp();
    const emptyHttpServer = emptyApp.listen(Number(process.env.MCP_SERVER_PORT)) as http.Server;

    await new Promise<void>(resolve => {
      emptyHttpServer.on('listening', resolve);
    });

    const validToken = jsonwebtoken.sign(
      { id: 123, email: 'user@example.com', renderingId: 456, ...MCP_ACCESS_CLAIMS },
      'test-auth-secret',
      { expiresIn: '1h' },
    );

    const response = await request(emptyHttpServer)
      .post('/mcp')
      .set('Authorization', `Bearer ${validToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 });

    expect(response.status).toBe(200);

    let responseData: { result: { tools: Array<{ name: string }> } };

    if (response.body && Object.keys(response.body).length > 0) {
      responseData = response.body;
    } else {
      const dataLine = response.text.split('\n').find((line: string) => line.startsWith('data: '));
      if (!dataLine) throw new Error('Expected SSE data line not found in response');
      responseData = JSON.parse(dataLine.replace('data: ', ''));
    }

    const toolNames = responseData.result.tools.map(t => t.name);

    expect(toolNames).toEqual(['describeCollection']);

    await new Promise<void>(resolve => {
      emptyHttpServer.close(() => resolve());
    });
    global.fetch = savedFetch2;
    process.env.MCP_SERVER_PORT = savedPort2;
  });
});

describe('Logo URL', () => {
  it('should reference an accessible PNG image', async () => {
    const response = await fetch(LOGO_URL, { method: 'HEAD' });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('image/png');
  });
});

describe('file uploads without a storage backend', () => {
  const build = (options: Record<string, unknown> = {}) =>
    new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      forestServerUrl: 'https://test.forestadmin.com',
      ...options,
    });

  const buildApp = async (options: Record<string, unknown> = {}) =>
    build(options).buildExpressApp(new URL('https://agent.example'));

  // No option to set: the whole point is that an agent gets this without asking.
  it('is enabled without any configuration', async () => {
    const response = await request(await buildApp())
      .put('/mcp/uploads/never-issued')
      .send('hello');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: expect.stringContaining('no upload was authorized') });
  });

  // Boot-time would reach every agent, including those whose actions have no file field.
  it('stays quiet at startup and announces the single instance on first use', async () => {
    const logger = jest.fn();
    const server = build({ logger });
    await server.buildExpressApp(new URL('https://agent.example'));

    expect(logger).not.toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('held in memory, on this instance only'),
    );

    const { ephemeralStorage: storage } = server as unknown as {
      ephemeralStorage: EphemeralStorage;
    };
    await storage.createUploadUrl({ key: 'k' });

    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('held in memory, on this instance only'),
    );
  });

  // The tool reports maxBytes to the model verbatim, so this would promise a size the store always
  // refuses — with "the store is full", on an empty store.
  it('warns when maxBytes exceeds what the in-memory store can ever hold', async () => {
    const logger = jest.fn();

    await buildApp({ logger, fileUploads: { maxBytes: 100 * 1024 * 1024 } });

    expect(logger).toHaveBeenCalledWith('Warn', expect.stringContaining('always refused'));
  });

  // enabledTools is the off switch, and it has to take the endpoint with it.
  it('serves no upload endpoint when the tool is not enabled', async () => {
    const app = await buildApp({ enabledTools: ['describeCollection', 'list'] });

    const response = await request(app).put('/mcp/uploads/anything').send('hello');

    expect(response.status).toBe(405);
  });

  it('turns the whole feature off on fileUploads: false, without touching enabledTools', async () => {
    const server = build({ fileUploads: false });
    const app = await server.buildExpressApp(new URL('https://agent.example'));

    await expect(request(app).put('/mcp/uploads/anything').send('hello')).resolves.toMatchObject({
      status: 405,
    });
    expect((server as unknown as { enabledTools: Set<string> }).enabledTools).not.toContain(
      'requestActionFileUpload',
    );
    // Every other tool is untouched, which is the point of not going through enabledTools.
    expect((server as unknown as { enabledTools: Set<string> }).enabledTools).toContain('list');
  });

  // Config often merges from two layers; when they contradict each other, false wins — and says so,
  // because a tool the caller named vanishing without a log line reads as a bug in the losing layer.
  it('lets fileUploads: false override an enabledTools that lists the tool, and warns', async () => {
    const logger = jest.fn();
    const server = build({
      logger,
      fileUploads: false,
      enabledTools: ['describeCollection', 'list', 'requestActionFileUpload'],
    });
    await server.buildExpressApp(new URL('https://agent.example'));

    expect((server as unknown as { enabledTools: Set<string> }).enabledTools).not.toContain(
      'requestActionFileUpload',
    );
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('even though enabledTools lists it'),
    );
  });

  // 404 comes from the uploads router itself, for a key it never handed out. A 405 would mean
  // allowedMethods(['POST']) claimed the PUT first, and a hang would mean a body parser did.
  it('serves the upload endpoint under /mcp/uploads', async () => {
    const response = await request(await buildApp())
      .put('/mcp/uploads/mcp-uploads%2Fuuid%2Fa.txt')
      .send('hello');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: expect.stringContaining('no upload was authorized') });
  });

  // The url handed to the client is built from the server's own base url, while the route is
  // mounted from the prefix. Uploading to the url it actually returns is the only check that the
  // two agree — everything else here asks the route about a path the test itself wrote.
  it('accepts an upload at the url it hands out, and serves those exact bytes back', async () => {
    const server = build();
    const app = await server.buildExpressApp(new URL('https://agent.example'));
    const { ephemeralStorage: storage } = server as unknown as {
      ephemeralStorage: EphemeralStorage;
    };
    const body = Buffer.from('CONTENU-BINAIRE- ÿ');

    const { url } = await storage.createUploadUrl({ key: 'mcp-uploads/uuid/rapport final;v2.pdf' });
    const response = await request(app).put(new URL(url).pathname).send(body);

    expect(response.status).toBe(200);
    await expect(storage.download('mcp-uploads/uuid/rapport final;v2.pdf')).resolves.toEqual(body);
  });

  it('leaves /mcp itself bearer-protected', async () => {
    const response = await request(await buildApp())
      .post('/mcp')
      .send({});

    expect(response.status).toBe(401);
  });
});

describe('file uploads tool', () => {
  const storage = {
    createUploadUrl: jest.fn().mockResolvedValue({ url: 'https://storage.example/put' }),
    download: jest.fn(),
    getSize: jest.fn(),
  };

  const buildApp = async (fileUploads?: { storage: typeof storage }) =>
    new ForestMCPServer({
      envSecret: 'test-env-secret',
      authSecret: 'test-auth-secret',
      forestServerUrl: 'https://test.forestadmin.com',
      ...(fileUploads && { fileUploads }),
    }).buildExpressApp(new URL('https://agent.example'));

  it.each([[undefined], [{ storage }]])('does not serve /files (fileUploads: %p)', async opts => {
    const response = await request(await buildApp(opts))
      .post('/files')
      .send({});

    expect(response.status).toBe(404);
  });

  it('still requires a bearer token on /mcp when uploads are enabled', async () => {
    const response = await request(await buildApp({ storage }))
      .post('/mcp')
      .send({});

    expect(response.status).toBe(401);
  });
});
