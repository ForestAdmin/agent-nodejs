import type StepMetricsAggregator from './step-metrics-aggregator';
import type { Logger } from '../ports/logger-port';
import type { TelemetryPort } from '../ports/telemetry-port';
import type { StepMetricsSnapshot } from '../types/validated/step-metrics';

import { TELEMETRY_REPORT_INTERVAL_MS, TelemetryReporter } from '@forestadmin/forestadmin-client';

import { StepMetricsSnapshotSchema } from '../types/validated/step-metrics';

export const STEP_METRICS_REPORT_INTERVAL_MS = TELEMETRY_REPORT_INTERVAL_MS;

export interface StepMetricsReporterOptions {
  aggregator: StepMetricsAggregator;
  telemetryPort: TelemetryPort;
  logger: Logger;
}

function isEmpty(snapshot: StepMetricsSnapshot): boolean {
  return (
    snapshot.entries.length === 0 && snapshot.overflow.count === 0 && snapshot.tokens.length === 0
  );
}

function takeWindow(aggregator: StepMetricsAggregator, logger: Logger): StepMetricsSnapshot | null {
  const snapshot = aggregator.takeSnapshot();

  if (isEmpty(snapshot)) return null;

  const parsed = StepMetricsSnapshotSchema.safeParse(snapshot);

  if (!parsed.success) {
    logger('Warn', 'Step telemetry window dropped: it does not match the allowlist', {
      issues: parsed.error.issues.map(({ path, code }) => ({ path: path.join('.'), code })),
    });

    return null;
  }

  return parsed.data;
}

export default class StepMetricsReporter extends TelemetryReporter<StepMetricsSnapshot> {
  constructor({ aggregator, telemetryPort, logger }: StepMetricsReporterOptions) {
    super({
      label: 'Step',
      takeWindow: () => takeWindow(aggregator, logger),
      send: snapshot => telemetryPort.sendStepMetrics(snapshot),
      logger,
    });
  }
}
