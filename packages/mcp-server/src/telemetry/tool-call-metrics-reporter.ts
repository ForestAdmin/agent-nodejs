import type { ToolCallMetricsSnapshot } from './tool-call-metrics';
import type ToolCallMetricsAggregator from './tool-call-metrics-aggregator';
import type { Logger } from '../server';
import type { HttpOptions } from '@forestadmin/forestadmin-client';

import { TelemetryReporter, sendTelemetryWindow } from '@forestadmin/forestadmin-client';

import { ToolCallMetricsSnapshotSchema } from './tool-call-metrics';

function takeWindow(
  aggregator: ToolCallMetricsAggregator,
  logger: Logger,
): ToolCallMetricsSnapshot | null {
  const snapshot = aggregator.takeSnapshot();

  if (snapshot.entries.length === 0) return null;

  const parsed = ToolCallMetricsSnapshotSchema.safeParse(snapshot);

  if (!parsed.success) {
    logger(
      'Warn',
      `Tool telemetry window dropped: it does not match the allowlist (${parsed.error.issues
        .map(({ path, code }) => `${path.join('.')}: ${code}`)
        .join(', ')})`,
    );

    return null;
  }

  return parsed.data;
}

export default class ToolCallMetricsReporter extends TelemetryReporter<ToolCallMetricsSnapshot> {
  constructor({
    aggregator,
    httpOptions,
    logger,
  }: {
    aggregator: ToolCallMetricsAggregator;
    httpOptions: HttpOptions;
    logger: Logger;
  }) {
    super({
      label: 'Tool',
      takeWindow: () => takeWindow(aggregator, logger),
      send: window => sendTelemetryWindow(httpOptions, 'mcp-server', window),
      logger: (level, message, context) =>
        logger(level, context ? `${message} ${JSON.stringify(context)}` : message),
    });
  }
}
