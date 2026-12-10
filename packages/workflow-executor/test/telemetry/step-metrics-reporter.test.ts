import type { Logger } from '../../src/ports/logger-port';
import type { TelemetryPort } from '../../src/ports/telemetry-port';
import type { StepSample } from '../../src/telemetry/step-metrics-aggregator';
import type { StepMetricsSnapshot } from '../../src/types/validated/step-metrics';

import { HttpError } from '@forestadmin/forestadmin-client';

import StepMetricsAggregator from '../../src/telemetry/step-metrics-aggregator';
import StepMetricsReporter, {
  STEP_METRICS_REPORT_INTERVAL_MS,
} from '../../src/telemetry/step-metrics-reporter';
import { StepType } from '../../src/types/validated/step-definition';

const EMPTY_BUCKETS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

function sample(overrides: Partial<StepSample> = {}): StepSample {
  return {
    stepType: StepType.UpdateRecord,
    status: 'error',
    errorKind: 'configuration',
    errorClass: 'StepTimeoutError',
    unexpected: false,
    durationMs: 5,
    runId: '1',
    ...overrides,
  };
}

function snapshotWith(overrides: Partial<StepMetricsSnapshot>): StepMetricsSnapshot {
  return {
    windowStart: '2026-12-10T10:00:00.000Z',
    windowEnd: '2026-12-10T10:01:00.000Z',
    executorVersion: '1.47.0',
    entries: [],
    overflow: { count: 0, durationBuckets: EMPTY_BUCKETS },
    tokens: [],
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });

  return { promise, resolve };
}

function createTelemetryPort() {
  const sent: StepMetricsSnapshot[] = [];
  const telemetryPort: jest.Mocked<TelemetryPort> = {
    sendStepMetrics: jest.fn(async snapshot => {
      sent.push(snapshot);
    }),
  };

  return { telemetryPort, sent };
}

function setup() {
  const aggregator = new StepMetricsAggregator({
    executorVersion: '1.47.0',
    now: () => new Date(Date.now()),
  });
  const { telemetryPort, sent } = createTelemetryPort();
  const logger: jest.MockedFunction<Logger> = jest.fn();
  const reporter = new StepMetricsReporter({ aggregator, telemetryPort, logger });

  return { aggregator, telemetryPort, logger, reporter, sent };
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

describe('StepMetricsReporter', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-10T10:00:00.000Z') });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends the window every 60 s, with the exact snapshot body', async () => {
    const { aggregator, reporter, telemetryPort, sent } = setup();
    reporter.start();
    aggregator.record(sample());

    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS - 1);
    await flushPromises();
    expect(telemetryPort.sendStepMetrics).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    await flushPromises();

    expect(STEP_METRICS_REPORT_INTERVAL_MS).toBe(60_000);
    expect(sent).toEqual([
      {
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
            runIds: ['1'],
          },
        ],
        overflow: { count: 0, durationBuckets: EMPTY_BUCKETS },
        tokens: [],
      },
    ]);
  });

  it('sends nothing for an empty window', async () => {
    const { reporter, telemetryPort } = setup();
    reporter.start();

    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS * 3);
    await reporter.stop();

    expect(telemetryPort.sendStepMetrics).not.toHaveBeenCalled();
  });

  it('sends a window that only holds overflowed samples', async () => {
    const { aggregator, reporter, sent } = setup();
    const overflowOnly = snapshotWith({
      overflow: { count: 1, durationBuckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    });
    jest.spyOn(aggregator, 'takeSnapshot').mockReturnValue(overflowOnly);

    await reporter.stop();

    expect(sent).toEqual([overflowOnly]);
  });

  it('sends a window that only holds token counts', async () => {
    const { aggregator, reporter, sent } = setup();
    aggregator.recordTokenUsage({
      stepType: StepType.Condition,
      model: 'gpt-4o',
      inputTokens: 120,
      outputTokens: 30,
      cachedTokens: 0,
    });

    await reporter.stop();

    expect(sent).toEqual([
      expect.objectContaining({
        entries: [],
        overflow: { count: 0, durationBuckets: EMPTY_BUCKETS },
        tokens: [
          {
            stepType: StepType.Condition,
            model: 'gpt-4o',
            inputTokens: 120,
            outputTokens: 30,
            cachedTokens: 0,
          },
        ],
      }),
    ]);
  });

  it('drops a rejected window without throwing or retrying, logs at debug level, and sends the next window normally', async () => {
    const { aggregator, reporter, telemetryPort, logger, sent } = setup();
    telemetryPort.sendStepMetrics.mockRejectedValueOnce(
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
    );
    reporter.start();

    aggregator.record(sample({ durationMs: 5 }));
    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith('Debug', 'Step telemetry window dropped: send failed', {
      httpStatus: 503,
      error: 'Service Unavailable',
    });

    aggregator.record(sample({ durationMs: 20 }));
    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([
      expect.objectContaining({
        windowStart: '2026-12-10T10:01:00.000Z',
        windowEnd: '2026-12-10T10:02:00.000Z',
        entries: [
          expect.objectContaining({
            count: 1,
            durationBuckets: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          }),
        ],
      }),
    ]);
  });

  it('drops a timed-out window the same way', async () => {
    const { aggregator, reporter, telemetryPort, logger } = setup();
    telemetryPort.sendStepMetrics.mockRejectedValueOnce(
      new HttpError('The request to Forest Admin server has timed out', 408),
    );
    reporter.start();
    aggregator.record(sample());

    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith('Debug', 'Step telemetry window dropped: send failed', {
      httpStatus: 408,
      error: 'The request to Forest Admin server has timed out',
    });
  });

  it('does not send a window outside the allowlist, and warns with the issues but no values', async () => {
    const { aggregator, reporter, telemetryPort, logger } = setup();
    const offAllowlist = snapshotWith({
      entries: [
        {
          stepType: StepType.UpdateRecord,
          status: 'error',
          errorClass: 'customer secret text',
          unexpected: false,
          count: 1,
          durationBuckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      ],
    });
    jest.spyOn(aggregator, 'takeSnapshot').mockReturnValue(offAllowlist);

    await reporter.stop();

    expect(telemetryPort.sendStepMetrics).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Step telemetry window dropped: it does not match the allowlist',
      { issues: [{ path: 'entries.0.errorClass', code: 'invalid_format' }] },
    );
    expect(JSON.stringify(logger.mock.calls)).not.toContain('customer secret text');
  });

  it('flushes the last window once when stopped, and sends nothing afterwards', async () => {
    const { aggregator, reporter, telemetryPort } = setup();
    reporter.start();
    aggregator.record(sample());

    jest.advanceTimersByTime(30_000);
    await reporter.stop();
    await reporter.stop();
    aggregator.record(sample());
    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS * 2);
    await flushPromises();

    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(1);
    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledWith(
      expect.objectContaining({
        windowStart: '2026-12-10T10:00:00.000Z',
        windowEnd: '2026-12-10T10:00:30.000Z',
      }),
    );
  });

  it('waits for a send in flight before flushing the last window', async () => {
    const { aggregator, reporter, telemetryPort } = setup();
    const inFlight = deferred();
    const calls: string[] = [];
    telemetryPort.sendStepMetrics
      .mockImplementationOnce(async () => {
        calls.push('periodic:start');
        await inFlight.promise;
        calls.push('periodic:end');
      })
      .mockImplementationOnce(async () => {
        calls.push('flush');
      });
    reporter.start();
    aggregator.record(sample());
    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();
    aggregator.record(sample());

    const stopping = reporter.stop();
    await flushPromises();
    expect(calls).toEqual(['periodic:start']);

    inFlight.resolve();
    await stopping;

    expect(calls).toEqual(['periodic:start', 'periodic:end', 'flush']);
  });

  it('never keeps the process alive', () => {
    const { reporter } = setup();
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    reporter.start();

    const timer = setIntervalSpy.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    setIntervalSpy.mockRestore();
  });

  it('starts a single timer when started twice', async () => {
    const { aggregator, reporter, telemetryPort } = setup();
    reporter.start();
    reporter.start();
    aggregator.record(sample());

    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();

    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(1);
  });

  it('does not throw when the window cannot be taken, and logs it', async () => {
    const { aggregator, telemetryPort, logger, reporter } = setup();
    jest.spyOn(aggregator, 'takeSnapshot').mockImplementation(() => {
      throw new Error('boom');
    });

    await expect(reporter.stop()).resolves.toBeUndefined();
    expect(telemetryPort.sendStepMetrics).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Step telemetry window dropped: it could not be built',
      { error: 'boom' },
    );
  });

  it('keeps a tick from rejecting when the logger throws on its failed send', async () => {
    const { aggregator, reporter, telemetryPort, logger, sent } = setup();
    let rejectSend!: (error: Error) => void;
    telemetryPort.sendStepMetrics.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectSend = reject;
        }),
    );
    logger.mockImplementation(() => {
      throw new Error('logger down');
    });
    reporter.start();
    aggregator.record(sample());
    jest.advanceTimersByTime(STEP_METRICS_REPORT_INTERVAL_MS);
    await flushPromises();
    aggregator.record(sample());

    const stopping = reporter.stop();
    rejectSend(new Error('Service Unavailable'));

    await expect(stopping).resolves.toBeUndefined();
    expect(logger).toHaveBeenCalledWith('Debug', 'Step telemetry window dropped: send failed', {
      httpStatus: undefined,
      error: 'Service Unavailable',
    });
    expect(sent).toEqual([
      expect.objectContaining({ entries: [expect.objectContaining({ count: 1 })] }),
    ]);
  });

  it('resolves stop when the logger throws while the last window is dropped', async () => {
    const { aggregator, reporter, telemetryPort, logger } = setup();
    telemetryPort.sendStepMetrics.mockRejectedValueOnce(new Error('Service Unavailable'));
    logger.mockImplementation(() => {
      throw new Error('logger down');
    });
    aggregator.record(sample());

    await expect(reporter.stop()).resolves.toBeUndefined();
    expect(telemetryPort.sendStepMetrics).toHaveBeenCalledTimes(1);
  });
});
