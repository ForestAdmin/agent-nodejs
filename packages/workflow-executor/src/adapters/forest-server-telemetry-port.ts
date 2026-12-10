import type { TelemetryPort } from '../ports/telemetry-port';
import type { StepMetricsSnapshot } from '../types/validated/step-metrics';
import type { HttpOptions } from '@forestadmin/forestadmin-client';

import { ServerUtils } from '@forestadmin/forestadmin-client';

const ROUTES = {
  stepMetrics: '/api/telemetry/workflow-executor',
};

const SEND_TIMEOUT_MS = 5_000;

export default class ForestServerTelemetryPort implements TelemetryPort {
  private readonly options: HttpOptions;

  constructor(params: { envSecret: string; forestServerUrl: string }) {
    this.options = { envSecret: params.envSecret, forestServerUrl: params.forestServerUrl };
  }

  async sendStepMetrics(snapshot: StepMetricsSnapshot): Promise<void> {
    await ServerUtils.query<void>(
      this.options,
      'post',
      ROUTES.stepMetrics,
      {},
      snapshot,
      SEND_TIMEOUT_MS,
    );
  }
}
