import type { ToolCallMetricsEntry, ToolCallMetricsSnapshot } from './tool-call-metrics';

import { addToDurationBuckets, emptyDurationBuckets } from '@forestadmin/forestadmin-client';

import { UNEXPECTED_ERROR_CLASS } from './tool-call-metrics';

export type ToolCallSample = {
  tool: string;
  outcome: 'success' | 'error';
  errorClass?: string;
  durationMs: number;
};

export interface ToolCallRecorder {
  record(sample: ToolCallSample): void;
}

type Entry = Omit<ToolCallMetricsEntry, 'tool'> & { tool: string };

// ponytail: no cap on distinct keys, since tools and Forest error classes are a fixed set; a cap
// like the executor's is needed only if a key ever takes client-typed text.
export default class ToolCallMetricsAggregator implements ToolCallRecorder {
  private readonly mcpServerVersion: string;
  private readonly now: () => Date;
  private windowStart: Date;
  private entries = new Map<string, Entry>();

  constructor({
    mcpServerVersion,
    now = () => new Date(),
  }: {
    mcpServerVersion: string;
    now?: () => Date;
  }) {
    this.mcpServerVersion = mcpServerVersion;
    this.now = now;
    this.windowStart = now();
  }

  record({ tool, outcome, errorClass, durationMs }: ToolCallSample): void {
    const id = JSON.stringify([tool, outcome, errorClass ?? null]);
    let entry = this.entries.get(id);

    if (!entry) {
      entry = {
        tool,
        outcome,
        ...(errorClass !== undefined && { errorClass }),
        unexpected: errorClass === UNEXPECTED_ERROR_CLASS,
        count: 0,
        durationBuckets: emptyDurationBuckets(),
      };
      this.entries.set(id, entry);
    }

    entry.count += 1;
    addToDurationBuckets(entry.durationBuckets, durationMs);
  }

  // The tool name is checked against the allowlist by the reporter, before anything is sent.
  takeSnapshot(): ToolCallMetricsSnapshot {
    const windowEnd = this.now();
    const snapshot = {
      windowStart: this.windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      mcpServerVersion: this.mcpServerVersion,
      entries: [...this.entries.values()],
    } as ToolCallMetricsSnapshot;

    this.windowStart = windowEnd;
    this.entries = new Map();

    return snapshot;
  }
}
