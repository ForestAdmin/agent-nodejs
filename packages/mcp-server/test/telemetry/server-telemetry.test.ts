import type { HttpOptions } from '@forestadmin/forestadmin-client';

import {
  HttpError,
  TELEMETRY_REPORT_INTERVAL_MS,
  sendTelemetryWindow,
} from '@forestadmin/forestadmin-client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';

import ForestMCPServer from '../../src/server';
import { VERSION } from '../../src/version';
import createMockForestServerClient from '../helpers/forest-server-client';
import MockServer from '../test-utils/mock-server';

jest.mock('@forestadmin/forestadmin-client', () => {
  const actual = jest.requireActual('@forestadmin/forestadmin-client');

  return { __esModule: true, ...actual, default: actual.default, sendTelemetryWindow: jest.fn() };
});

const mockSend = sendTelemetryWindow as jest.MockedFunction<typeof sendTelemetryWindow>;

const token = jsonwebtoken.sign(
  {
    id: 123,
    email: 'user@example.com',
    renderingId: 456,
    serverToken: 'forest-server-token',
    scopes: ['mcp:read'],
  },
  'AUTH_SECRET',
  { expiresIn: '1h' },
);

function callGetWorkflowRun(app: Parameters<typeof request>[0], runId: string) {
  return request(app)
    .post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .send({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'getWorkflowRun', arguments: { runId } },
      id: 1,
    });
}

describe('MCP server tool-call telemetry', () => {
  const originalFetch = global.fetch;
  let reportTick: (() => void) | undefined;
  let setIntervalSpy: jest.SpyInstance;

  beforeAll(() => {
    const mockServer = new MockServer();
    mockServer.get('/liana/environment', {
      data: { id: '12345', attributes: { api_endpoint: 'https://api.example.com' } },
    });
    global.fetch = mockServer.fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue(undefined);
    reportTick = undefined;
    setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      if (ms === TELEMETRY_REPORT_INTERVAL_MS) reportTick = fn;

      return { unref: jest.fn() } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval);
  });

  afterEach(() => {
    setIntervalSpy.mockRestore();
  });

  async function buildApp(options: { telemetry?: boolean }) {
    const forestServerClient = createMockForestServerClient();
    const run = await createMockForestServerClient().getMcpWorkflowRun({
      forestServerToken: '',
      renderingId: '',
      runId: '',
    });
    forestServerClient.getMcpWorkflowRun.mockImplementation(async ({ runId }) => {
      if (runId === '404') throw new HttpError('Workflow run not found', 404);
      if (runId === 'boom') throw new Error('socket hang up');

      return run;
    });

    const server = new ForestMCPServer({
      envSecret: 'ENV_SECRET',
      authSecret: 'AUTH_SECRET',
      forestServerUrl: 'https://test.forestadmin.com',
      forestServerClient,
      ...options,
    });

    return server.buildExpressApp(new URL('https://mcp.example.com'));
  }

  const flushPromises = async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve();
    }
  };

  it('sends one window counting the calls of several requests, per tool and outcome', async () => {
    const app = await buildApp({ telemetry: true });

    await callGetWorkflowRun(app, '1');
    await callGetWorkflowRun(app, '2');
    await callGetWorkflowRun(app, '404');
    await callGetWorkflowRun(app, 'boom');
    reportTick?.();
    await flushPromises();

    expect(mockSend).toHaveBeenCalledTimes(1);
    const [httpOptions, runtime, window] = mockSend.mock.calls[0];
    expect(httpOptions as HttpOptions).toEqual({
      envSecret: 'ENV_SECRET',
      forestServerUrl: 'https://test.forestadmin.com',
    });
    expect(runtime).toBe('mcp-server');
    expect(window).toEqual({
      windowStart: expect.any(String),
      windowEnd: expect.any(String),
      mcpServerVersion: VERSION,
      entries: [
        {
          tool: 'getWorkflowRun',
          outcome: 'success',
          unexpected: false,
          count: 2,
          durationBuckets: expect.any(Array),
        },
        {
          tool: 'getWorkflowRun',
          outcome: 'error',
          errorClass: 'HttpError',
          unexpected: false,
          count: 1,
          durationBuckets: expect.any(Array),
        },
        {
          tool: 'getWorkflowRun',
          outcome: 'error',
          errorClass: 'Unexpected',
          unexpected: true,
          count: 1,
          durationBuckets: expect.any(Array),
        },
      ],
    });
    expect(JSON.stringify(window)).not.toMatch(/socket hang up|not found|404|boom/);
  });

  it('keeps answering tool calls after a send that hangs and one that fails', async () => {
    mockSend.mockReturnValue(new Promise<void>(jest.fn()));
    const app = await buildApp({ telemetry: true });

    await callGetWorkflowRun(app, '1');
    reportTick?.();
    mockSend.mockRejectedValue(new Error('Service Unavailable'));
    await callGetWorkflowRun(app, '1');
    reportTick?.();
    await flushPromises();
    const response = await callGetWorkflowRun(app, '1');

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(200);
    expect(response.text).toContain('"runState\\":\\"started\\"');
  });

  it('sends nothing for a window without calls', async () => {
    await buildApp({ telemetry: true });

    reportTick?.();
    await flushPromises();

    expect(mockSend).not.toHaveBeenCalled();
  });

  it('starts no reporter and sends nothing when telemetry is off', async () => {
    const app = await buildApp({});

    await callGetWorkflowRun(app, '1');
    await flushPromises();

    expect(reportTick).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
