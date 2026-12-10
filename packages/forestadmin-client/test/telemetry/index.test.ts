import type { TelemetryOptions, TelemetryPayload } from '../../src/telemetry';

import Telemetry, { DURATION_BUCKETS_MS, TELEMETRY_PATH } from '../../src/telemetry';
import ServerUtils from '../../src/utils/server';

jest.mock('../../src/utils/server');

function build(overrides: Partial<TelemetryOptions> = {}) {
  const sent: TelemetryPayload[] = [];
  const telemetry = new Telemetry({
    envSecret: 'secret',
    forestServerUrl: 'https://api.forestadmin.test',
    source: 'workflow-executor',
    version: '1.0.0',
    send: async payload => {
      sent.push(payload);
    },
    ...overrides,
  });

  return { telemetry, sent };
}

describe('Telemetry', () => {
  afterEach(() => jest.clearAllMocks());

  it('sends only the catalog attributes, never client data', async () => {
    const { telemetry, sent } = build();

    telemetry.record(
      'step',
      {
        step_type: 'update-record',
        outcome: 'error',
        error_kind: 'agent_error',
        collection: 'customers',
        record_id: '4242',
        workflow_name: 'Refund Jane Doe',
        prompt: 'jane.doe@example.com',
        user_id: 7,
      },
      120,
    );
    await telemetry.stop();

    const wire = JSON.stringify(sent);
    ['customers', '4242', 'Refund Jane Doe', 'jane.doe@example.com', 'user_id'].forEach(leak =>
      expect(wire).not.toContain(leak),
    );
    expect(sent[0].series[0].attributes).toEqual({
      step_type: 'update-record',
      outcome: 'error',
      error_kind: 'agent_error',
    });
  });

  it('drops attribute values that are not scalars', async () => {
    const { telemetry, sent } = build();

    telemetry.record('step', { step_type: { nested: 'record data' }, outcome: 'success' }, 1);
    await telemetry.stop();

    expect(sent[0].series[0].attributes).toEqual({ outcome: 'success' });
  });

  it('aggregates counts and duration buckets per attribute set', async () => {
    const { telemetry, sent } = build();

    telemetry.record('step', { step_type: 'mcp', outcome: 'success' }, 5);
    telemetry.record('step', { step_type: 'mcp', outcome: 'success' }, 700);
    telemetry.record('step', { step_type: 'mcp', outcome: 'error' }, 60_000);
    await telemetry.stop();

    const [success, error] = sent[0].series;
    expect(success).toMatchObject({ count: 2, sumMs: 705 });
    expect(success.bucketCounts[0]).toBe(1);
    expect(success.bucketCounts[DURATION_BUCKETS_MS.indexOf(1000)]).toBe(1);
    expect(error.bucketCounts[DURATION_BUCKETS_MS.length]).toBe(1);
  });

  it('caps the number of series', async () => {
    const { telemetry, sent } = build({ maxSeries: 2 });

    ['a', 'b', 'c'].forEach(kind => telemetry.record('step', { error_kind: kind }, 1));
    await telemetry.stop();

    expect(sent[0].series).toHaveLength(2);
  });

  it('starts a fresh interval after each flush and sends nothing when empty', async () => {
    const { telemetry, sent } = build();

    telemetry.record('mcp_tool', { tool: 'list', outcome: 'success' }, 1);
    await telemetry.flush();
    await telemetry.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ source: 'workflow-executor', version: '1.0.0' });
  });

  it('drops the interval and warns when the endpoint fails', async () => {
    const logger = jest.fn();
    const { telemetry } = build({ send: () => Promise.reject(new Error('down')), logger });

    telemetry.record('step', { outcome: 'success' }, 1);

    await expect(telemetry.stop()).resolves.toBeUndefined();
    expect(logger).toHaveBeenCalledWith('Warn', 'Telemetry not sent, 1 series dropped: down');
  });

  it('waits for the flush in flight before sending what is left on stop', async () => {
    const delivered: TelemetryPayload[] = [];

    let releaseFirstSend: () => void = () => {};

    const firstSend = new Promise<void>(resolve => {
      releaseFirstSend = resolve;
    });
    const { telemetry } = build({
      send: async payload => {
        if (delivered.length === 0) await firstSend;
        delivered.push(payload);
      },
    });

    telemetry.record('step', { outcome: 'success' }, 1);
    void telemetry.flush();
    await new Promise(setImmediate);
    telemetry.record('step', { outcome: 'error' }, 1);

    let stopped = false;
    const stopping = telemetry.stop().then(() => {
      stopped = true;
    });
    await new Promise(setImmediate);

    expect(stopped).toBe(false);

    releaseFirstSend();
    await stopping;

    expect(delivered.map(payload => payload.series[0].attributes.outcome)).toEqual([
      'success',
      'error',
    ]);
  });

  it('flushes on its interval', async () => {
    jest.useFakeTimers();
    const { telemetry, sent } = build({ flushIntervalMs: 1000 });

    telemetry.record('step', { outcome: 'success' }, 1);
    await jest.advanceTimersByTimeAsync(1000);

    expect(sent).toHaveLength(1);
    await telemetry.stop();
    jest.useRealTimers();
  });

  it('posts through ServerUtils with the env secret by default', async () => {
    const options = {
      envSecret: 'secret',
      forestServerUrl: 'https://api.forestadmin.test',
      source: 'mcp-server' as const,
      version: '1.0.0',
    };
    const telemetry = new Telemetry(options);

    telemetry.record('mcp_tool', { tool: 'list', outcome: 'success' }, 1);
    await telemetry.stop();

    expect(ServerUtils.query).toHaveBeenCalledWith(
      options,
      'post',
      TELEMETRY_PATH,
      {},
      expect.objectContaining({ source: 'mcp-server' }),
      5000,
    );
  });
});
