import type StepMetricsAggregator from './step-metrics-aggregator';
import type { Logger } from '../ports/logger-port';
import type { TelemetryPort } from '../ports/telemetry-port';
import type { StepMetricsSnapshot } from '../types/validated/step-metrics';

import { extractErrorMessage } from '../errors';
import { StepMetricsSnapshotSchema } from '../types/validated/step-metrics';

export const STEP_METRICS_REPORT_INTERVAL_MS = 60_000;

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

export default class StepMetricsReporter {
  private readonly aggregator: StepMetricsAggregator;
  private readonly telemetryPort: TelemetryPort;
  private readonly logger: Logger;
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  constructor({ aggregator, telemetryPort, logger }: StepMetricsReporterOptions) {
    this.aggregator = aggregator;
    this.telemetryPort = telemetryPort;
    this.logger = logger;
  }

  start(): void {
    if (this.timer || this.stopped) return;

    this.timer = setInterval(() => {
      this.track(this.reportWindowNeverRejecting());
    }, STEP_METRICS_REPORT_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;

    this.stopped = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    await Promise.all(this.inFlight);
    await this.reportWindowNeverRejecting();
  }

  private track(sending: Promise<void>): void {
    this.inFlight.add(sending);
    sending.finally(() => this.inFlight.delete(sending));
  }

  private reportWindowNeverRejecting(): Promise<void> {
    return this.reportWindow().catch(() => undefined);
  }

  private async reportWindow(): Promise<void> {
    let snapshot: StepMetricsSnapshot;

    try {
      snapshot = this.aggregator.takeSnapshot();
    } catch (error) {
      this.logger('Warn', 'Step telemetry window dropped: it could not be built', {
        error: extractErrorMessage(error),
      });

      return;
    }

    if (isEmpty(snapshot)) return;

    const parsed = StepMetricsSnapshotSchema.safeParse(snapshot);

    if (!parsed.success) {
      this.logger('Warn', 'Step telemetry window dropped: it does not match the allowlist', {
        issues: parsed.error.issues.map(({ path, code }) => ({ path: path.join('.'), code })),
      });

      return;
    }

    try {
      await this.telemetryPort.sendStepMetrics(parsed.data);
    } catch (error) {
      this.logger('Debug', 'Step telemetry window dropped: send failed', {
        httpStatus: (error as { status?: number }).status,
        error: extractErrorMessage(error),
      });
    }
  }
}
