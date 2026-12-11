import type { Logger } from '../../src/ports/logger-port';

import ForestServerTelemetryPort from '../../src/adapters/forest-server-telemetry-port';
import buildStepTelemetry from '../../src/telemetry/build-step-telemetry';
import StepMetricsAggregator from '../../src/telemetry/step-metrics-aggregator';
import StepMetricsReporter from '../../src/telemetry/step-metrics-reporter';
import { StepType } from '../../src/types/validated/step-definition';

jest.mock('../../src/adapters/forest-server-telemetry-port');

const MockedTelemetryPort = ForestServerTelemetryPort as jest.MockedClass<
  typeof ForestServerTelemetryPort
>;

// eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
const { version: EXECUTOR_VERSION } = require('../../package.json') as { version: string };

const ENV_SECRET = 'a'.repeat(64);
const FOREST_SERVER_URL = 'https://api.test.forestadmin.com';

function setup(enabled: boolean) {
  const logger: jest.MockedFunction<Logger> = jest.fn();
  const telemetry = buildStepTelemetry({
    enabled,
    envSecret: ENV_SECRET,
    forestServerUrl: FOREST_SERVER_URL,
    logger,
  });

  return { logger, telemetry };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('buildStepTelemetry', () => {
  describe('when off', () => {
    it('returns no recorder and no reporter', () => {
      const { telemetry } = setup(false);

      expect(telemetry).toEqual({});
    });

    it('never builds the telemetry port', () => {
      setup(false);

      expect(MockedTelemetryPort).not.toHaveBeenCalled();
    });

    it('logs nothing', () => {
      const { logger } = setup(false);

      expect(logger).not.toHaveBeenCalled();
    });
  });

  describe('when on', () => {
    it('returns a recorder and a reporter', () => {
      const { telemetry } = setup(true);

      expect(telemetry).toEqual({
        stepMetrics: expect.any(StepMetricsAggregator),
        stepMetricsReporter: expect.any(StepMetricsReporter),
      });
    });

    it('builds the telemetry port from the env secret and the Forest server url', () => {
      setup(true);

      expect(MockedTelemetryPort).toHaveBeenCalledWith({
        envSecret: ENV_SECRET,
        forestServerUrl: FOREST_SERVER_URL,
      });
    });

    it('sends a window holding the recorded step through the port', async () => {
      const { telemetry } = setup(true);
      const [port] = MockedTelemetryPort.mock.instances as jest.Mocked<ForestServerTelemetryPort>[];

      telemetry.stepMetrics?.record({
        stepType: StepType.ReadRecord,
        status: 'success',
        unexpected: false,
        durationMs: 5,
        runId: '1',
      });
      await telemetry.stepMetricsReporter?.stop();

      expect(port.sendStepMetrics).toHaveBeenCalledTimes(1);
      expect(port.sendStepMetrics).toHaveBeenCalledWith(
        expect.objectContaining({
          executorVersion: EXECUTOR_VERSION,
          entries: [
            expect.objectContaining({
              stepType: StepType.ReadRecord,
              status: 'success',
              unexpected: false,
              count: 1,
            }),
          ],
        }),
      );
    });

    it('logs once at Info that aggregated step metrics are sent to Forest', () => {
      const { logger } = setup(true);

      expect(logger).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith(
        'Info',
        expect.stringContaining('AI token counts are sent to Forest every minute'),
      );
    });
  });
});
