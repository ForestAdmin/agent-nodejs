import type { ToolCallMetricsSnapshot } from '../../src/telemetry/tool-call-metrics';

import {
  HttpError,
  TELEMETRY_REPORT_INTERVAL_MS,
  sendTelemetryWindow,
} from '@forestadmin/forestadmin-client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';

import ForestMCPServer from '../../src/server';
import createMockForestServerClient from '../helpers/forest-server-client';
import MockServer from '../test-utils/mock-server';

jest.mock('@forestadmin/forestadmin-client', () => {
  const actual = jest.requireActual('@forestadmin/forestadmin-client');

  return { __esModule: true, ...actual, default: actual.default, sendTelemetryWindow: jest.fn() };
});

const mockSend = sendTelemetryWindow as jest.MockedFunction<typeof sendTelemetryWindow>;

// Letters only, so it also fits the error-class pattern: a marker the allowlist refuses would only
// prove the window is dropped, not that the marker is stripped.
const MARKER = 'Zqxmarker';
const containsMarker = (payload: unknown) =>
  JSON.stringify(payload).toLowerCase().includes(MARKER.toLowerCase());

class ZqxmarkerError extends Error {
  constructor() {
    super(`${MARKER} thrown by the client's own code`);
    this.name = 'ZqxmarkerError';
  }
}

const token = jsonwebtoken.sign(
  {
    id: 123,
    email: `${MARKER}@client.example`,
    renderingId: 456,
    serverToken: 'forest-server-token',
    scopes: ['mcp:read'],
  },
  'AUTH_SECRET',
  { expiresIn: '1h' },
);

function callTool(app: Parameters<typeof request>[0], name: string, args: Record<string, unknown>) {
  return request(app)
    .post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 1 });
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

describe('MCP server telemetry privacy', () => {
  const originalFetch = global.fetch;
  let reportTick: (() => void) | undefined;
  let window: ToolCallMetricsSnapshot;
  let responses: string[];

  beforeAll(async () => {
    const mockServer = new MockServer();
    mockServer.get('/liana/environment', {
      data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
    });
    global.fetch = mockServer.fetch;
    mockSend.mockResolvedValue(undefined);
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      if (ms === TELEMETRY_REPORT_INTERVAL_MS) reportTick = fn;

      return { unref: jest.fn() } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval);

    const forestServerClient = createMockForestServerClient();
    const run = await forestServerClient.getMcpWorkflowRun({
      forestServerToken: '',
      renderingId: '',
      runId: '',
    });
    forestServerClient.getMcpWorkflowRun.mockImplementation(async ({ runId }) => {
      if (runId === `${MARKER}-gone`) throw new HttpError(`${MARKER} run not found`, 404);
      if (runId === `${MARKER}-hang-up`) throw new Error(`${MARKER} socket hang up`);
      if (runId === `${MARKER}-client-error`) throw new ZqxmarkerError();

      return { ...run, collectionId: `${MARKER}_orders`, workflowId: `${MARKER}-workflow` };
    });
    forestServerClient.listMcpEnabledWorkflows.mockResolvedValue([
      {
        workflowId: `${MARKER}-workflow`,
        name: `${MARKER} refund order`,
        collectionName: `${MARKER}_orders`,
      },
    ]);

    const app = await new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerUrl: 'https://test.forestadmin.com',
      forestServerClient,
      telemetry: true,
    }).buildExpressApp(new URL('https://mcp.example.com'));

    responses = await Promise.all(
      [
        callTool(app, 'listWorkflows', { collectionName: `${MARKER}_orders` }),
        callTool(app, 'getWorkflowRun', { runId: `${MARKER}-run` }),
        callTool(app, 'getWorkflowRun', { runId: `${MARKER}-gone` }),
        callTool(app, 'getWorkflowRun', { runId: `${MARKER}-hang-up` }),
        callTool(app, 'getWorkflowRun', { runId: `${MARKER}-client-error` }),
      ].map(async call => (await call).text),
    );
    reportTick?.();
    await flushPromises();

    [, , window] = mockSend.mock.calls[0] as [unknown, unknown, ToolCallMetricsSnapshot];
    setIntervalSpy.mockRestore();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('answered the calls with the marker in their results, so it was there to leak', () => {
    expect(responses.filter(containsMarker)).toHaveLength(responses.length);
  });

  it('sends one window counting every call by tool, outcome and Forest error class', () => {
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(
      { envSecret: 'ENV_SECRET', forestServerUrl: 'https://test.forestadmin.com' },
      'mcp-server',
      expect.anything(),
    );
    expect(window.entries.map(({ durationBuckets, ...entry }) => entry)).toEqual(
      expect.arrayContaining([
        { tool: 'listWorkflows', outcome: 'success', unexpected: false, count: 1 },
        { tool: 'getWorkflowRun', outcome: 'success', unexpected: false, count: 1 },
        {
          tool: 'getWorkflowRun',
          outcome: 'error',
          errorClass: 'HttpError',
          unexpected: false,
          count: 1,
        },
        {
          tool: 'getWorkflowRun',
          outcome: 'error',
          errorClass: 'Unexpected',
          unexpected: true,
          count: 2,
        },
      ]),
    );
    expect(window.entries).toHaveLength(4);
  });

  it('never sends the marker carried by tool arguments, results or thrown errors', () => {
    expect(mockSend.mock.calls.filter(([, , sent]) => containsMarker(sent))).toEqual([]);
  });
});
