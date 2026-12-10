import type { TelemetryEvent } from './catalog';
import type { LoggerLevel } from '../types';

import TELEMETRY_CATALOG from './catalog';
import ServerUtils from '../utils/server';

export const DURATION_BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

export interface TelemetrySeries {
  event: TelemetryEvent;
  attributes: Record<string, string>;
  count: number;
  sumMs: number;
  bucketCounts: number[];
}

export interface TelemetryPayload {
  source: TelemetrySource;
  version: string;
  runtime: string;
  intervalStart: string;
  intervalEnd: string;
  series: TelemetrySeries[];
}

export type TelemetrySource = 'workflow-executor' | 'mcp-server' | 'agent';

export interface TelemetryOptions {
  envSecret: string;
  forestServerUrl: string;
  source: TelemetrySource;
  version: string;
  flushIntervalMs?: number;
  maxSeries?: number;
  send?: (payload: TelemetryPayload) => Promise<unknown>;
  logger?: (level: LoggerLevel, message: string) => void;
}

// ponytail: endpoint not served by forestadmin-server yet; the path and the body shape are both
// open decisions (custom JSON vs OTLP).
export const TELEMETRY_PATH = '/liana/v1/telemetry';
const SEND_TIMEOUT_MS = 5000;

function pickAllowed(event: TelemetryEvent, attributes: Record<string, unknown>) {
  const allowed: Record<string, string> = {};

  TELEMETRY_CATALOG[event].forEach(key => {
    const value = attributes[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) allowed[key] = String(value);
  });

  return allowed;
}

function bucketIndex(durationMs: number): number {
  const index = DURATION_BUCKETS_MS.findIndex(bound => durationMs <= bound);

  return index === -1 ? DURATION_BUCKETS_MS.length : index;
}

// ponytail: one instance per consumer, so an agent embedding the MCP server and the executor
// sends up to three small POSTs a minute. Share one instance if that ever matters.
export default class Telemetry {
  private series = new Map<string, TelemetrySeries>();
  private intervalStart = new Date();
  private pendingFlush: Promise<void> = Promise.resolve();
  private readonly timer: NodeJS.Timeout;
  private readonly send: (payload: TelemetryPayload) => Promise<unknown>;

  constructor(private readonly options: TelemetryOptions) {
    this.send =
      options.send ??
      (payload => ServerUtils.query(options, 'post', TELEMETRY_PATH, {}, payload, SEND_TIMEOUT_MS));
    this.timer = setInterval(() => {
      void this.flush();
    }, options.flushIntervalMs ?? 60_000);
    this.timer.unref();
  }

  record(event: TelemetryEvent, attributes: Record<string, unknown>, durationMs: number): void {
    const allowed = pickAllowed(event, attributes);
    const key = `${event}${JSON.stringify(allowed)}`;
    let series = this.series.get(key);

    if (!series) {
      if (this.series.size >= (this.options.maxSeries ?? 500)) return;

      series = {
        event,
        attributes: allowed,
        count: 0,
        sumMs: 0,
        bucketCounts: new Array(DURATION_BUCKETS_MS.length + 1).fill(0),
      };
      this.series.set(key, series);
    }

    series.count += 1;
    series.sumMs += durationMs;
    series.bucketCounts[bucketIndex(durationMs)] += 1;
  }

  flush(): Promise<void> {
    this.pendingFlush = this.pendingFlush.then(() => this.sendSeries());

    return this.pendingFlush;
  }

  private async sendSeries(): Promise<void> {
    if (this.series.size === 0) return;

    const payload: TelemetryPayload = {
      source: this.options.source,
      version: this.options.version,
      runtime: process.version,
      intervalStart: this.intervalStart.toISOString(),
      intervalEnd: new Date().toISOString(),
      series: [...this.series.values()],
    };
    this.series = new Map();
    this.intervalStart = new Date();

    try {
      await this.send(payload);
    } catch (error) {
      // A dead Forest endpoint must change nothing for the client: the interval is dropped.
      this.options.logger?.(
        'Warn',
        `Telemetry not sent, ${payload.series.length} series dropped: ${(error as Error).message}`,
      );
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}

export { TELEMETRY_CATALOG, TelemetryEvent };
