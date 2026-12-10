import type {
  StepMetricsEntry,
  StepMetricsSnapshot,
  TokenUsageEntry,
} from '../types/validated/step-metrics';

import * as executorErrors from '../errors';
import {
  ForestRunIdSchema,
  KNOWN_AI_MODELS,
  MAX_RUN_IDS_PER_ENTRY,
  OTHER_AI_MODEL,
  STEP_DURATION_BUCKETS_MS,
  StepErrorClassSchema,
  UNEXPECTED_ERROR_CLASS,
} from '../types/validated/step-metrics';

export const MAX_DISTINCT_KEYS = 200;

export type StepSample = Omit<StepMetricsEntry, 'count' | 'durationBuckets' | 'runIds'> & {
  durationMs: number;
  runId: string;
};

// `model` is the raw name the AI call used: only its known-list form ever leaves the aggregator.
export type TokenUsageSample = Omit<TokenUsageEntry, 'model'> & { model: string };

export interface StepMetricsRecorder {
  record(sample: StepSample): void;
  recordTokenUsage(sample: TokenUsageSample): void;
}

export interface StepMetricsAggregatorOptions {
  executorVersion: string;
  now?: () => Date;
}

type Counter = { count: number; durationBuckets: number[] };
type Key = Omit<StepMetricsEntry, 'count' | 'durationBuckets' | 'runIds'>;
type Entry = { key: Key; counter: Counter; runIds: string[] };

const SLOWER_THAN_LAST_BOUND_BUCKET = STEP_DURATION_BUCKETS_MS.length;

const EXECUTOR_ERROR_CLASS_NAMES: ReadonlySet<string> = new Set(
  Object.values(executorErrors)
    .filter(
      (value): value is typeof Error =>
        typeof value === 'function' && value.prototype instanceof Error,
    )
    .map(errorClass => errorClass.name)
    .filter(name => StepErrorClassSchema.safeParse(name).success),
);

const KNOWN_AI_MODEL_IDS: ReadonlySet<string> = new Set(KNOWN_AI_MODELS);
const DATED_SNAPSHOT_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

function toKnownModel(model: string): TokenUsageEntry['model'] {
  const baseModel = model.replace(DATED_SNAPSHOT_SUFFIX, '');

  return KNOWN_AI_MODEL_IDS.has(baseModel)
    ? (baseModel as TokenUsageEntry['model'])
    : OTHER_AI_MODEL;
}

function emptyCounter(): Counter {
  return { count: 0, durationBuckets: new Array(STEP_DURATION_BUCKETS_MS.length + 1).fill(0) };
}

function bucketIndexUpperBoundInclusive(durationMs: number): number {
  const index = STEP_DURATION_BUCKETS_MS.findIndex(bound => durationMs <= bound);

  return index === -1 ? SLOWER_THAN_LAST_BOUND_BUCKET : index;
}

function addTo(counter: Counter, durationMs: number): void {
  counter.count += 1;
  counter.durationBuckets[bucketIndexUpperBoundInclusive(durationMs)] += 1;
}

function keepRunId(entry: Entry, { status, runId }: StepSample): void {
  if (status !== 'error' || entry.runIds.length >= MAX_RUN_IDS_PER_ENTRY) return;
  if (entry.runIds.includes(runId) || !ForestRunIdSchema.safeParse(runId).success) return;

  entry.runIds.push(runId);
}

function toKey({ stepType, status, errorKind, errorClass, unexpected }: StepSample): Key {
  const key: Key = { stepType, status, unexpected };

  if (errorKind !== undefined) key.errorKind = errorKind;

  if (errorClass !== undefined) {
    key.errorClass = EXECUTOR_ERROR_CLASS_NAMES.has(errorClass)
      ? errorClass
      : UNEXPECTED_ERROR_CLASS;
  }

  return key;
}

export default class StepMetricsAggregator implements StepMetricsRecorder {
  private readonly executorVersion: string;
  private readonly now: () => Date;
  private windowStart: Date;
  private entries = new Map<string, Entry>();
  private overflow = emptyCounter();
  private tokens = new Map<string, TokenUsageEntry>();

  constructor({ executorVersion, now = () => new Date() }: StepMetricsAggregatorOptions) {
    this.executorVersion = executorVersion;
    this.now = now;
    this.windowStart = now();
  }

  record(sample: StepSample): void {
    const key = toKey(sample);
    const id = JSON.stringify([
      key.stepType,
      key.status,
      key.errorKind ?? null,
      key.errorClass ?? null,
      key.unexpected,
    ]);
    let entry = this.entries.get(id);

    if (!entry && this.entries.size < MAX_DISTINCT_KEYS) {
      entry = { key, counter: emptyCounter(), runIds: [] };
      this.entries.set(id, entry);
    }

    if (entry) keepRunId(entry, sample);
    addTo(entry ? entry.counter : this.overflow, sample.durationMs);
  }

  recordTokenUsage({
    stepType,
    model,
    inputTokens,
    outputTokens,
    cachedTokens,
  }: TokenUsageSample): void {
    const knownModel = toKnownModel(model);
    const id = JSON.stringify([stepType, knownModel]);
    const entry = this.tokens.get(id) ?? {
      stepType,
      model: knownModel,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
    };

    entry.inputTokens += inputTokens;
    entry.outputTokens += outputTokens;
    entry.cachedTokens += cachedTokens;
    this.tokens.set(id, entry);
  }

  takeSnapshot(): StepMetricsSnapshot {
    const windowEnd = this.now();
    const snapshot: StepMetricsSnapshot = {
      windowStart: this.windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      executorVersion: this.executorVersion,
      entries: [...this.entries.values()].map(({ key, counter, runIds }) => ({
        ...key,
        ...counter,
        ...(runIds.length > 0 && { runIds }),
      })),
      overflow: this.overflow,
      tokens: [...this.tokens.values()],
    };

    this.windowStart = windowEnd;
    this.entries = new Map();
    this.overflow = emptyCounter();
    this.tokens = new Map();

    return snapshot;
  }
}
