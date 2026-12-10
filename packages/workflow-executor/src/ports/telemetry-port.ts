import type { StepMetricsSnapshot } from '../types/validated/step-metrics';

export interface TelemetryPort {
  sendStepMetrics(snapshot: StepMetricsSnapshot): Promise<void>;
}
