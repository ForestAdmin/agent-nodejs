import type { ToolCallMetricsSnapshot } from '../../src/telemetry/tool-call-metrics';
import type ToolCallMetricsAggregator from '../../src/telemetry/tool-call-metrics-aggregator';

import { sendTelemetryWindow } from '@forestadmin/forestadmin-client';

import ToolCallMetricsReporter from '../../src/telemetry/tool-call-metrics-reporter';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  sendTelemetryWindow: jest.fn(),
}));

const mockSend = sendTelemetryWindow as jest.MockedFunction<typeof sendTelemetryWindow>;
const httpOptions = { envSecret: 'a'.repeat(64), forestServerUrl: 'https://api.example.com' };

const entry = {
  tool: 'list',
  outcome: 'success',
  unexpected: false,
  count: 1,
  durationBuckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

function snapshotWith(entries: object[]): ToolCallMetricsSnapshot {
  return {
    windowStart: '2026-12-10T10:00:00.000Z',
    windowEnd: '2026-12-10T10:01:00.000Z',
    mcpServerVersion: '1.0.0',
    entries,
  } as ToolCallMetricsSnapshot;
}

function setup(snapshot: ToolCallMetricsSnapshot) {
  const aggregator = { takeSnapshot: () => snapshot } as unknown as ToolCallMetricsAggregator;
  const logger = jest.fn();
  const reporter = new ToolCallMetricsReporter({ aggregator, httpOptions, logger });

  return { reporter, logger };
}

describe('ToolCallMetricsReporter', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue(undefined);
  });

  it('sends a window matching the allowlist as the mcp-server runtime', async () => {
    const snapshot = snapshotWith([entry]);
    const { reporter } = setup(snapshot);

    await reporter.stop();

    expect(mockSend).toHaveBeenCalledWith(httpOptions, 'mcp-server', snapshot);
  });

  it('sends nothing for a window with no calls', async () => {
    const { reporter, logger } = setup(snapshotWith([]));

    await reporter.stop();

    expect(mockSend).not.toHaveBeenCalled();
    expect(logger).not.toHaveBeenCalled();
  });

  it('drops a window outside the allowlist with a warning naming the failing path', async () => {
    const { reporter, logger } = setup(snapshotWith([{ ...entry, tool: 'unknownTool' }]));

    await reporter.stop();

    expect(mockSend).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Tool telemetry window dropped: it does not match the allowlist (entries.0.tool: invalid_value)',
    );
  });

  it('logs a failed send with its context appended as JSON', async () => {
    mockSend.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const { reporter, logger } = setup(snapshotWith([entry]));

    await reporter.stop();

    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Tool telemetry window dropped: send failed {"httpStatus":404,"error":"Not found"}',
    );
  });
});
