import type { StepMetricsSnapshot } from '../../src/types/validated/step-metrics';

import { ServerUtils } from '@forestadmin/forestadmin-client';

import ForestServerTelemetryPort from '../../src/adapters/forest-server-telemetry-port';
import { StepType } from '../../src/types/validated/step-definition';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ServerUtils: { query: jest.fn() },
}));

const mockQuery = ServerUtils.query as jest.Mock;

const snapshot: StepMetricsSnapshot = {
  windowStart: '2026-12-10T10:00:00.000Z',
  windowEnd: '2026-12-10T10:01:00.000Z',
  executorVersion: '1.47.0',
  entries: [
    {
      stepType: StepType.UpdateRecord,
      status: 'error',
      errorKind: 'configuration',
      errorClass: 'StepTimeoutError',
      unexpected: false,
      count: 1,
      durationBuckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    },
  ],
  overflow: { count: 0, durationBuckets: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  tokens: [],
};

function makePort() {
  return new ForestServerTelemetryPort({
    envSecret: 'env-secret-123',
    forestServerUrl: 'https://api.forestadmin.com',
  });
}

describe('ForestServerTelemetryPort', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('posts the snapshot unchanged to the workflow-executor telemetry route, within 5 s', async () => {
    mockQuery.mockResolvedValue(undefined);

    await makePort().sendStepMetrics(snapshot);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery).toHaveBeenCalledWith(
      { envSecret: 'env-secret-123', forestServerUrl: 'https://api.forestadmin.com' },
      'post',
      '/api/telemetry/workflow-executor',
      {},
      snapshot,
      5_000,
    );
  });

  it('rejects with the server error and does not retry it', async () => {
    const error = Object.assign(new Error('Service Unavailable'), { status: 503 });
    mockQuery.mockRejectedValue(error);

    await expect(makePort().sendStepMetrics(snapshot)).rejects.toBe(error);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
