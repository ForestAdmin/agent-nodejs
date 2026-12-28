import type { AgentDispatchRequest } from '@forestadmin/agent-client';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type * as net from 'net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InsufficientScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import express from 'express';
import * as http from 'http';
import jsonwebtoken from 'jsonwebtoken';

import createMockForestServerClient from './helpers/forest-server-client';
import MockServer from './test-utils/mock-server';
import EndUserScopeWarner from '../src/end-user-scope-warner';
import GatewayApiKeyAuthenticator from '../src/gateway-api-key-authenticator';
import ForestMCPServer from '../src/server';
import { clearSchemaCache } from '../src/utils/schema-fetcher';

const AUTH_SECRET = 'test-auth-secret';
const DELEGATED_KEY = `fgw_${'a'.repeat(16)}_${'b'.repeat(64)}`;
const PLAIN_KEY = `fgw_${'c'.repeat(16)}_${'d'.repeat(64)}`;
const RENDERING_ID = 7;
const WORKFLOW_TOOLS = ['listWorkflows', 'triggerWorkflow', 'getWorkflowRun'];

const RECORDS_BY_END_USER: Record<string, { id: string; name: string }[]> = {
  'user-1': [{ id: '1', name: 'first end user record' }],
  'user-2': [{ id: '2', name: 'second end user record' }],
};

const SCOPES = {
  // A scope naming the end user: no warning.
  orders: {
    scope: {
      aggregator: 'and',
      conditions: [
        { field: 'customerId', operator: 'equal', value: '{{currentUser.tags.endUser.id}}' },
      ],
    },
    segments: [],
  },
  // No scope at all: readable by every end user of the key.
  countries: { scope: null, segments: [] },
  // Unscoped too, read only by the batch test, since the warner warns once per collection.
  cities: { scope: null, segments: [] },
  // Unscoped too, read only without the header.
  regions: { scope: null, segments: [] },
};

function identityFor() {
  return {
    user: {
      id: 42,
      email: 'service-account@forest.local',
      firstName: 'Service',
      lastName: 'Account',
      team: 'Support',
      tags: [{ key: 'endUser.id', value: 'forged-by-a-user-tag' }],
      permissionLevel: 'user',
    },
    renderingId: RENDERING_ID,
    saasAccessToken: 'saas-token',
  };
}

function endUserOf(authorization: string): string | undefined {
  const claims = jsonwebtoken.verify(authorization.replace('Bearer ', ''), AUTH_SECRET) as {
    tags: { key: string; value: string }[];
  };

  return claims.tags.find(tag => tag.key === 'endUser.id')?.value;
}

describe('a service account request naming an end user', () => {
  const savedFetch = global.fetch;
  let httpServer: http.Server;
  let mcpUrl: URL;
  let capabilities: { status: number; body: unknown; text: string };
  let dispatched: AgentDispatchRequest[];
  let logger: jest.Mock;
  let forestServerClient: ReturnType<typeof createMockForestServerClient>;
  let mockServer: MockServer;
  let apiEndpoint: string | undefined = 'https://api.example.com';
  let askedAgents: { url: string; endUser: string | undefined }[] = [];
  const clients: Client[] = [];

  const dispatcher = {
    request: jest.fn(async (agentRequest: AgentDispatchRequest) => {
      dispatched.push(agentRequest);

      if (agentRequest.path === '/forest/_internal/capabilities') return capabilities;

      const endUser = endUserOf(agentRequest.headers.Authorization);
      const collection = agentRequest.path.replace('/forest/', '');
      const records = RECORDS_BY_END_USER[endUser ?? ''] ?? [];

      return {
        status: 200,
        text: '',
        body: {
          data: records.map(record => ({
            type: collection,
            id: record.id,
            attributes: record,
          })),
        },
      };
    }),
  };

  async function connect(headers: () => Record<string, string>, url = mcpUrl): Promise<Client> {
    const client = new Client({ name: 'end-user-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        fetch: (target, init) => {
          const merged = new Headers(init?.headers);
          Object.entries(headers()).forEach(([name, value]) => merged.set(name, value));

          return savedFetch(target, { ...init, headers: merged });
        },
      }),
    );
    clients.push(client);

    return client;
  }

  async function post(
    headers: Record<string, string>,
    body: unknown = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0' },
      },
    },
  ) {
    return savedFetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  function serverOptions() {
    return {
      envSecret: 'test-env-secret',
      authSecret: AUTH_SECRET,
      forestServerUrl: 'https://test.forestadmin.com',
      forestServerClient,
      agentDispatcher: dispatcher,
      logger,
    };
  }

  function oauthTokenFor() {
    return jsonwebtoken.sign(
      {
        id: 123,
        email: 'user@example.com',
        renderingId: RENDERING_ID,
        serverToken: 'forest-server-token',
        scopes: ['mcp:read'],
      },
      AUTH_SECRET,
      { expiresIn: '1h' },
    );
  }

  /** A request sending each value as its own header line, which fetch cannot do. */
  function postRaw(url: URL, headers: http.OutgoingHttpHeaders) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0' },
      },
    });

    return new Promise<{ status: number; body: unknown; wwwAuthenticate: string }>(
      (resolve, reject) => {
        const request = http.request(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              ...headers,
            },
          },
          response => {
            let text = '';
            response.on('data', chunk => {
              text += chunk;
            });
            response.on('end', () =>
              resolve({
                status: response.statusCode as number,
                // A refusal answers JSON, a served request an event stream.
                body: response.headers['content-type']?.includes('json') ? JSON.parse(text) : text,
                wwwAuthenticate: String(response.headers['www-authenticate'] ?? ''),
              }),
            );
          },
        );
        request.on('error', reject);
        request.end(body);
      },
    );
  }

  function recordsOf(result: unknown): unknown {
    const { content } = result as { content: { text: string }[] };

    return JSON.parse(content[0].text).records;
  }

  beforeAll(async () => {
    clearSchemaCache();
    mockServer = new MockServer();
    mockServer
      .get('/liana/environment', () => ({
        data: { id: '12345', attributes: { api_endpoint: apiEndpoint } },
      }))
      .post('/forest/_internal/capabilities', (url: string, options?: RequestInit) => {
        const { Authorization } = options?.headers as unknown as { Authorization: string };
        askedAgents.push({ url, endUser: endUserOf(Authorization) });

        return { agentCapabilities: { resolvesEndUserScopes: true } };
      })
      .post('/liana/v1/bff-api-keys/resolve', identityFor())
      .get(`/liana/v4/permissions/renderings/${RENDERING_ID}`, {
        team: { id: 1, name: 'Support' },
        collections: SCOPES,
        stats: [],
      })
      .post('/api/activity-logs-requests', { data: { id: 'log-1', attributes: { index: 'i' } } })
      .route(/\/api\/activity-logs-requests\/.*\/status/, {}, { method: 'PATCH' });
    mockServer.setupSuperagentMock();
    global.fetch = mockServer.fetch;

    logger = jest.fn();
    forestServerClient = createMockForestServerClient({
      fetchSchema: jest.fn().mockResolvedValue([
        { name: 'orders', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
        { name: 'countries', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
        { name: 'cities', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
        { name: 'regions', fields: [{ field: 'id', type: 'Number', isPrimaryKey: true }] },
      ]),
      listMcpEnabledWorkflows: jest.fn().mockResolvedValue([]),
    });

    const server = new ForestMCPServer(serverOptions());
    const app = await server.buildExpressApp();
    httpServer = await new Promise<http.Server>(resolve => {
      const listening = app.listen(0, () => resolve(listening));
    });
    const { port } = httpServer.address() as net.AddressInfo;
    mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);
  });

  beforeEach(() => {
    capabilities = {
      status: 200,
      body: { agentCapabilities: { resolvesEndUserScopes: true } },
      text: '',
    };
    dispatched = [];
    logger.mockClear();
    forestServerClient.listMcpEnabledWorkflows.mockClear();
  });

  afterAll(async () => {
    global.fetch = savedFetch;
    mockServer.restoreSuperagent();
    await Promise.all(clients.map(client => client.close()));
    await new Promise<void>(resolve => {
      httpServer.close(() => resolve());
    });
  });

  describe('per request, never per connection', () => {
    it('serves two requests on one connection each with the end user its own header names', async () => {
      let endUser = 'user-1';
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': endUser,
      }));

      const first = await client.callTool({
        name: 'list',
        arguments: { collectionName: 'orders' },
      });
      endUser = 'user-2';
      const second = await client.callTool({
        name: 'list',
        arguments: { collectionName: 'orders' },
      });

      expect(recordsOf(first)).toEqual([{ id: '1', name: 'first end user record' }]);
      expect(recordsOf(second)).toEqual([{ id: '2', name: 'second end user record' }]);
    });

    it('keeps two concurrent requests of one key on their own end user', async () => {
      const [clientOne, clientTwo] = await Promise.all(
        ['user-1', 'user-2'].map(endUser =>
          connect(() => ({
            Authorization: `Bearer ${DELEGATED_KEY}`,
            'X-Forest-End-User': endUser,
          })),
        ),
      );

      const [one, two] = await Promise.all(
        [clientOne, clientTwo].map(client =>
          client.callTool({ name: 'list', arguments: { collectionName: 'orders' } }),
        ),
      );

      expect(recordsOf(one)).toEqual([{ id: '1', name: 'first end user record' }]);
      expect(recordsOf(two)).toEqual([{ id: '2', name: 'second end user record' }]);
    });

    it('sends the agent the end user of the header, never a user tag in the same namespace', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-2',
      }));

      await client.callTool({ name: 'list', arguments: { collectionName: 'orders' } });

      const listCall = dispatched.find(call => call.path === '/forest/orders');
      expect(endUserOf(listCall?.headers.Authorization as string)).toBe('user-2');
    });
  });

  it('reads the header beside a lower-case bearer scheme', async () => {
    const client = await connect(() => ({
      Authorization: `bearer ${DELEGATED_KEY}`,
      'X-Forest-End-User': 'user-2',
    }));

    await client.callTool({ name: 'list', arguments: { collectionName: 'orders' } });

    const listCall = dispatched.find(call => call.path === '/forest/orders');
    expect(endUserOf(listCall?.headers.Authorization as string)).toBe('user-2');
  });

  describe('refusals', () => {
    it.each([
      ['with an empty header', { 'X-Forest-End-User': '' }],
      ['with a blank header', { 'X-Forest-End-User': '   ' }],
      ['with a header over 255 characters', { 'X-Forest-End-User': 'a'.repeat(256) }],
      ['with a non-ASCII id', { 'X-Forest-End-User': 'usér' }],
      ['with a comma', { 'X-Forest-End-User': 'user-1, user-2' }],
    ])('answers 400 to a key sent %s, naming the key in the log', async (_, header) => {
      const response = await post({ Authorization: `Bearer ${DELEGATED_KEY}`, ...header });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(expect.objectContaining({ error: 'invalid_request' }));
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining(`MCP request refused for service account key ${'a'.repeat(16)}: `),
      );
      expect(dispatched).toEqual([]);
    });

    it('answers 400 to a key sent with the header repeated, even with one value each', async () => {
      const response = await postRaw(mcpUrl, {
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': ['user-1', 'user-2'],
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(expect.objectContaining({ error: 'invalid_request' }));
      expect(dispatched).toEqual([]);
    });

    it.each([
      ['a blank header', '   ', { agentCapabilities: { resolvesEndUserScopes: true } }],
      ['an agent that cannot enforce the scopes', 'user-1', { agentCapabilities: {} }],
    ])('never sends an OAuth client to a login for %s', async (_, endUser, body) => {
      capabilities = { status: 200, body, text: '' };
      const requested: string[] = [];
      const authProvider = {
        redirectUrl: 'http://127.0.0.1/callback',
        clientMetadata: { redirect_uris: ['http://127.0.0.1/callback'] },
        clientInformation: () => ({ client_id: 'client' }),
        tokens: () => undefined,
        saveTokens: jest.fn(),
        redirectToAuthorization: jest.fn(),
        saveCodeVerifier: jest.fn(),
        codeVerifier: () => 'verifier',
      } as OAuthClientProvider;
      const transport = new StreamableHTTPClientTransport(mcpUrl, {
        authProvider,
        fetch: (url, init) => {
          requested.push(new URL(url).pathname);
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${DELEGATED_KEY}`);
          headers.set('X-Forest-End-User', endUser);

          return savedFetch(url, { ...init, headers });
        },
      });

      await expect(
        new Client({ name: 'oauth-client', version: '1.0.0' }).connect(transport),
      ).rejects.toThrow('Error POSTing to endpoint');

      expect(requested).toEqual(['/mcp']);
      expect(authProvider.redirectToAuthorization).not.toHaveBeenCalled();
    });

    it('still answers 403, never 401, to a key the Forest server refuses for its scope', async () => {
      jest
        .spyOn(GatewayApiKeyAuthenticator.prototype, 'authenticate')
        .mockRejectedValueOnce(new InsufficientScopeError('The plan does not include the MCP'));

      const response = await post({ Authorization: `Bearer ${PLAIN_KEY}` });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        expect.objectContaining({ error: 'insufficient_scope' }),
      );
    });

    it('serves a key sent without the header as the service account, naming no end user', async () => {
      const client = await connect(() => ({ Authorization: `Bearer ${DELEGATED_KEY}` }));

      await client.callTool({ name: 'list', arguments: { collectionName: 'orders' } });

      const listCall = dispatched.find(call => call.path === '/forest/orders');
      expect(endUserOf(listCall?.headers.Authorization as string)).toBeUndefined();
      expect(dispatched.map(call => call.path)).not.toContain('/forest/_internal/capabilities');
    });

    it('answers 400 to an interactive user whose request carries the header', async () => {
      const response = await post({
        Authorization: `Bearer ${oauthTokenFor()}`,
        'X-Forest-End-User': 'user-1',
      });

      expect(response.status).toBe(400);
    });

    it.each([
      [
        'does not advertise resolvesEndUserScopes',
        { status: 200, body: { agentCapabilities: {} }, text: '' },
      ],
      ['serves no capabilities route', { status: 404, body: {}, text: '' }],
    ])('answers 403 when the agent %s', async (_, answer) => {
      capabilities = answer;

      const response = await post({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        expect.objectContaining({ error: 'insufficient_scope' }),
      );
      expect(dispatched.map(call => call.path)).toEqual(['/forest/_internal/capabilities']);
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining(
          `refused for service-account-key:${'a'.repeat(
            16,
          )}, rendering ${RENDERING_ID}, environment 12345: `,
        ),
      );
    });

    it('asks the agent again after a refusal, so an upgraded agent is served at once', async () => {
      capabilities = { status: 404, body: {}, text: '' };
      const refused = await post({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      });
      capabilities = {
        status: 200,
        body: { agentCapabilities: { resolvesEndUserScopes: true } },
        text: '',
      };

      const served = await post({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      });

      expect(refused.status).toBe(403);
      expect(served.status).toBe(200);
    });

    it('serves a request without the header without asking the agent capabilities', async () => {
      const response = await post({ Authorization: `Bearer ${PLAIN_KEY}` });

      expect(response.status).toBe(200);
      expect(dispatched).toEqual([]);
    });
  });

  describe('a header a host app rewrites in front of the embedded MCP', () => {
    let hostServer: http.Server;
    let hostUrl: URL;
    let rewrite: (headers: http.IncomingHttpHeaders) => void;

    beforeAll(async () => {
      const hosted = new ForestMCPServer(serverOptions());
      const hostApp = express();
      hostApp.use((req, _res, next) => {
        rewrite(req.headers);
        next();
      });
      hostApp.use(await hosted.getHttpCallback());
      hostServer = await new Promise<http.Server>(resolve => {
        const listening = hostApp.listen(0, () => resolve(listening));
      });
      const { port } = hostServer.address() as net.AddressInfo;
      hostUrl = new URL(`http://127.0.0.1:${port}/mcp`);
    });

    beforeEach(() => {
      rewrite = () => {};
    });

    afterAll(async () => {
      await new Promise<void>(resolve => {
        hostServer.close(() => resolve());
      });
    });

    it.each([
      [
        'sets a header the request did not carry',
        {},
        (headers: http.IncomingHttpHeaders) => {
          headers['x-forest-end-user'] = 'user-1';
        },
      ],
      [
        'replaces the header the request carried',
        { 'X-Forest-End-User': 'user-1' },
        (headers: http.IncomingHttpHeaders) => {
          headers['x-forest-end-user'] = 'user-2';
        },
      ],
      [
        'deletes the header the request carried',
        { 'X-Forest-End-User': 'user-1' },
        (headers: http.IncomingHttpHeaders) => {
          delete headers['x-forest-end-user'];
        },
      ],
    ])('answers 400 to a key when a host middleware %s', async (_, sent, middleware) => {
      rewrite = middleware;

      const response = await postRaw(hostUrl, {
        Authorization: `Bearer ${DELEGATED_KEY}`,
        ...sent,
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(expect.objectContaining({ error: 'invalid_request' }));
      expect(dispatched).toEqual([]);
    });

    it('answers 400 to an interactive user when a host middleware sets the header', async () => {
      rewrite = headers => {
        headers['x-forest-end-user'] = 'user-1';
      };

      const response = await postRaw(hostUrl, { Authorization: `Bearer ${oauthTokenFor()}` });

      expect(response.status).toBe(400);
    });

    it('serves a key whose header the host middleware leaves alone', async () => {
      const response = await postRaw(hostUrl, {
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      });

      expect(response.status).toBe(200);
      expect(dispatched.map(call => call.path)).toEqual(['/forest/_internal/capabilities']);
    });

    it('serves a key sent without the header through the host app as the service account', async () => {
      const response = await postRaw(hostUrl, { Authorization: `Bearer ${DELEGATED_KEY}` });

      expect(response.status).toBe(200);
      expect(dispatched).toEqual([]);
    });
  });

  describe('a standalone server, which calls the agent over HTTP', () => {
    const AGENT_URL = 'http://standalone-agent.test';
    let standalone: http.Server;

    async function postTo(agentUrl?: string) {
      const server = new ForestMCPServer({
        ...serverOptions(),
        agentDispatcher: undefined,
        agentUrl,
      });
      const app = await server.buildExpressApp(new URL('http://127.0.0.1'));
      standalone = await new Promise<http.Server>(resolve => {
        const listening = app.listen(0, () => resolve(listening));
      });
      const { port } = standalone.address() as net.AddressInfo;

      return postRaw(new URL(`http://127.0.0.1:${port}/mcp`), {
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      });
    }

    beforeEach(() => {
      apiEndpoint = undefined;
      askedAgents = [];
    });

    afterEach(async () => {
      apiEndpoint = 'https://api.example.com';
      await new Promise<void>(resolve => {
        standalone.close(() => resolve());
      });
    });

    it('asks the agent at its url, with the token of the end user', async () => {
      const response = await postTo(AGENT_URL);

      expect(response.status).toBe(200);
      expect(askedAgents[0]).toEqual({
        url: `${AGENT_URL}/forest/_internal/capabilities`,
        endUser: 'user-1',
      });
    });

    it('answers 500, never the request, when it knows no agent url', async () => {
      const response = await postTo();

      expect(response.status).toBe(500);
      expect(askedAgents).toEqual([]);
    });
  });

  describe('workflow tools', () => {
    it('hides the workflow tools from a delegated identity', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));

      const { tools } = await client.listTools();

      expect(tools.map(tool => tool.name)).toIncludeSameMembers([
        'describeCollection',
        'list',
        'listRelated',
        'create',
        'update',
        'delete',
        'associate',
        'dissociate',
        'getActionForm',
        'getAvailableActions',
        'executeAction',
        'requestActionFileUpload',
      ]);
    });

    it('offers a delegated identity only the tools the operator enabled', async () => {
      const server = new ForestMCPServer({
        ...serverOptions(),
        enabledTools: ['list', 'listWorkflows'],
      });
      const app = await server.buildExpressApp();
      const limited = await new Promise<http.Server>(resolve => {
        const listening = app.listen(0, () => resolve(listening));
      });
      const { port } = limited.address() as net.AddressInfo;

      const client = await connect(
        () => ({ Authorization: `Bearer ${DELEGATED_KEY}`, 'X-Forest-End-User': 'user-1' }),
        new URL(`http://127.0.0.1:${port}/mcp`),
      );
      const { tools } = await client.listTools();
      await client.close();
      await new Promise<void>(resolve => {
        limited.close(() => resolve());
      });

      expect(tools.map(tool => tool.name)).toIncludeSameMembers(['describeCollection', 'list']);
    });

    it('refuses a workflow tool called by a delegated identity, without reaching the orchestrator', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));

      const result = await client
        .callTool({ name: 'triggerWorkflow', arguments: { workflowId: 'wf-1', recordId: '1' } })
        .catch(error => ({ isError: true, error: String(error) }));

      expect(result).toEqual(expect.objectContaining({ isError: true }));
      expect(forestServerClient.triggerMcpWorkflow).not.toHaveBeenCalled();
    });

    it('lists no workflow in describeCollection for a delegated identity', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));
      capabilities = {
        status: 200,
        body: {
          agentCapabilities: { resolvesEndUserScopes: true },
          collections: [
            { name: 'orders', fields: [{ name: 'id', type: 'Number', operators: [] }] },
          ],
        },
        text: '',
      };

      const { content } = (await client.callTool({
        name: 'describeCollection',
        arguments: { collectionName: 'orders' },
      })) as { content: { text: string }[] };

      expect(JSON.parse(content[0].text)).toEqual(
        expect.objectContaining({ collection: 'orders', workflows: [] }),
      );

      expect(forestServerClient.listMcpEnabledWorkflows).not.toHaveBeenCalled();
    });

    it('keeps the workflow tools for a request without the header', async () => {
      const client = await connect(() => ({ Authorization: `Bearer ${PLAIN_KEY}` }));

      const { tools } = await client.listTools();

      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(WORKFLOW_TOOLS));
    });
  });

  describe('collections without an end-user scope', () => {
    const warningsAbout = (collection: string) =>
      logger.mock.calls.filter(
        ([level, message]) => level === 'Warn' && String(message).includes(`"${collection}"`),
      );

    it('warns once about a collection read for an end user without an endUser scope', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));

      await client.callTool({ name: 'list', arguments: { collectionName: 'countries' } });
      await client.callTool({ name: 'list', arguments: { collectionName: 'countries' } });
      // The warner runs beside the call, never awaited by it.
      await new Promise(resolve => {
        setTimeout(resolve, 50);
      });

      expect(warningsAbout('countries')).toHaveLength(1);
      expect(warningsAbout('countries')[0][1]).not.toContain('user-1');
    });

    it('warns about a collection a JSON-RPC batch reads for an end user', async () => {
      capabilities = {
        status: 200,
        body: { agentCapabilities: { resolvesEndUserScopes: true } },
        text: '',
      };

      await post({ Authorization: `Bearer ${DELEGATED_KEY}`, 'X-Forest-End-User': 'user-1' }, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list', arguments: { collectionName: 'cities' } },
        },
      ]);
      // The warner runs beside the call, never awaited by it.
      await new Promise(resolve => {
        setTimeout(resolve, 50);
      });

      expect(warningsAbout('cities')).toHaveLength(1);
    });

    it('does not warn about an unscoped collection read without the end-user header', async () => {
      const client = await connect(() => ({ Authorization: `Bearer ${DELEGATED_KEY}` }));

      await client.callTool({ name: 'list', arguments: { collectionName: 'regions' } });
      // The warner runs beside the call, never awaited by it.
      await new Promise(resolve => {
        setTimeout(resolve, 50);
      });

      expect(warningsAbout('regions')).toEqual([]);
    });

    it('answers the call while the scopes are still being read', async () => {
      const warnForToolCall = jest
        .spyOn(EndUserScopeWarner.prototype, 'warnForToolCall')
        .mockReturnValue(new Promise(() => {}));
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));

      const result = await client.callTool({
        name: 'list',
        arguments: { collectionName: 'orders' },
      });

      expect(recordsOf(result)).toEqual([{ id: '1', name: 'first end user record' }]);
      expect(warnForToolCall).toHaveBeenCalledTimes(1);
      warnForToolCall.mockRestore();
    });

    it('does not warn about a collection whose scope names the end user', async () => {
      const client = await connect(() => ({
        Authorization: `Bearer ${DELEGATED_KEY}`,
        'X-Forest-End-User': 'user-1',
      }));

      await client.callTool({ name: 'list', arguments: { collectionName: 'orders' } });
      // The warner runs beside the call, never awaited by it.
      await new Promise(resolve => {
        setTimeout(resolve, 50);
      });

      expect(warningsAbout('orders')).toEqual([]);
    });
  });
});
