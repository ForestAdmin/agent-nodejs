import type { StepMetricsRecorder } from './step-metrics-aggregator';
import type { Logger } from '../ports/logger-port';

import StepMetricsAggregator from './step-metrics-aggregator';
import StepMetricsReporter from './step-metrics-reporter';
import ForestServerTelemetryPort from '../adapters/forest-server-telemetry-port';

// eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-dynamic-require, global-require
const { version: EXECUTOR_VERSION } = require('../../package.json') as { version: string };

export interface StepTelemetryOptions {
  enabled: boolean;
  envSecret: string;
  forestServerUrl: string;
  logger: Logger;
}

export interface StepTelemetry {
  stepMetrics?: StepMetricsRecorder;
  stepMetricsReporter?: StepMetricsReporter;
}

export default function buildStepTelemetry({
  enabled,
  envSecret,
  forestServerUrl,
  logger,
}: StepTelemetryOptions): StepTelemetry {
  if (!enabled) return {};

  const aggregator = new StepMetricsAggregator({ executorVersion: EXECUTOR_VERSION });
  const stepMetricsReporter = new StepMetricsReporter({
    aggregator,
    telemetryPort: new ForestServerTelemetryPort({ envSecret, forestServerUrl }),
    logger,
  });

  logger(
    'Info',
    'Telemetry is on: aggregated step counts, durations and AI token counts are sent to Forest every minute, never record data, names or messages. Set FOREST_TELEMETRY=false (standalone) or telemetry: false (embedded) to turn it off.',
  );

  return { stepMetrics: aggregator, stepMetricsReporter };
}
