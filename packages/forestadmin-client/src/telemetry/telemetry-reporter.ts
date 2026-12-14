import type { HttpOptions } from '../utils/http-options';

import ServerUtils from '../utils/server';

export const TELEMETRY_REPORT_INTERVAL_MS = 60_000;

const SEND_TIMEOUT_MS = 5_000;

export type TelemetryRuntime = 'workflow-executor' | 'mcp-server';

export type TelemetryLogger = (
  level: 'Debug' | 'Info' | 'Warn' | 'Error',
  message: string,
  context?: Record<string, unknown>,
) => void;

export interface TelemetryReporterOptions<Window extends object> {
  label: string;
  takeWindow: () => Window | null;
  send: (window: Window) => Promise<void>;
  logger: TelemetryLogger;
}

export async function sendTelemetryWindow(
  options: HttpOptions,
  runtime: TelemetryRuntime,
  window: object,
): Promise<void> {
  await ServerUtils.query<void>(
    options,
    'post',
    `/api/telemetry/${runtime}`,
    {},
    window,
    SEND_TIMEOUT_MS,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default class TelemetryReporter<Window extends object> {
  private readonly options: TelemetryReporterOptions<Window>;
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  constructor(options: TelemetryReporterOptions<Window>) {
    this.options = options;
  }

  start(): void {
    if (this.timer || this.stopped) return;

    this.timer = setInterval(() => {
      this.track(this.reportWindowNeverRejecting());
    }, TELEMETRY_REPORT_INTERVAL_MS);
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
    // Reached only when the runtime's logger itself threw: a tick must never reject, and that
    // logger cannot report its own failure, so Node's warning channel carries it instead.
    return this.reportWindow().catch(error => {
      process.emitWarning(`${this.options.label} telemetry reporter failed: ${messageOf(error)}`);
    });
  }

  private async reportWindow(): Promise<void> {
    const { label, takeWindow, send, logger } = this.options;
    let window: Window | null;

    try {
      window = takeWindow();
    } catch (error) {
      // Telemetry never fails the runtime: this window is dropped and the next one is built anew.
      logger('Warn', `${label} telemetry window dropped: it could not be built`, {
        error: messageOf(error),
      });

      return;
    }

    if (window === null) return;

    try {
      await send(window);
    } catch (error) {
      // No retry: this window is dropped and the next tick sends a fresh one.
      logger('Warn', `${label} telemetry window dropped: send failed`, {
        httpStatus: (error as { status?: number } | null)?.status,
        error: messageOf(error),
      });
    }
  }
}
