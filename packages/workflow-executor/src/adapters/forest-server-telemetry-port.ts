import type { TelemetryPort } from '../ports/telemetry-port';
import type { StepMetricsSnapshot } from '../types/validated/step-metrics';
import type { HttpOptions } from '@forestadmin/forestadmin-client';

import { sendTelemetryWindow } from '@forestadmin/forestadmin-client';

export default class ForestServerTelemetryPort implements TelemetryPort {
  private readonly options: HttpOptions;

  constructor(params: { envSecret: string; forestServerUrl: string }) {
    this.options = { envSecret: params.envSecret, forestServerUrl: params.forestServerUrl };
  }

  async sendStepMetrics(snapshot: StepMetricsSnapshot): Promise<void> {
    await sendTelemetryWindow(this.options, 'workflow-executor', snapshot);
  }
}
