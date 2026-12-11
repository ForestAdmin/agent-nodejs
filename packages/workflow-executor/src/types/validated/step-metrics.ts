import {
  TELEMETRY_DURATION_BUCKETS_MS,
  TELEMETRY_ERROR_CLASS_PATTERN,
  TELEMETRY_UNEXPECTED_ERROR_CLASS,
} from '@forestadmin/forestadmin-client';
import { z } from 'zod';

import { StepType } from './step-definition';
import { BaseStepStatusSchema, ErrorKindSchema, RecordStepStatusSchema } from './step-outcome';

// The allowlist of what step telemetry may send to Forest: every object is strict, so a key
// outside this schema is refused rather than dropped. Nothing typed by the client fits here —
// error classes are Forest's own class names, never a thrown error's `name` or message.

export const STEP_DURATION_BUCKETS_MS = TELEMETRY_DURATION_BUCKETS_MS;

export const UNEXPECTED_ERROR_CLASS = TELEMETRY_UNEXPECTED_ERROR_CLASS;

export const StepErrorClassSchema = z.union([
  z.literal(UNEXPECTED_ERROR_CLASS),
  z.string().regex(TELEMETRY_ERROR_CLASS_PATTERN),
]);

// One count per bucket of STEP_DURATION_BUCKETS_MS, plus a last one for anything slower.
const DurationBucketsSchema = z
  .array(z.number().int().nonnegative())
  .length(STEP_DURATION_BUCKETS_MS.length + 1);

export const MAX_RUN_IDS_PER_ENTRY = 3;

// The decimal string of a Forest workflow run's integer id, never a value the client typed.
export const ForestRunIdSchema = z.string().regex(/^[1-9]\d*$/);

const RunIdsSchema = z
  .array(ForestRunIdSchema)
  .min(1)
  .max(MAX_RUN_IDS_PER_ENTRY)
  .refine(runIds => new Set(runIds).size === runIds.length);

export const StepMetricsEntrySchema = z
  .strictObject({
    stepType: z.enum(StepType),
    status: z.union([BaseStepStatusSchema, RecordStepStatusSchema]),
    errorKind: ErrorKindSchema.optional(),
    errorClass: StepErrorClassSchema.optional(),
    unexpected: z.boolean(),
    count: z.number().int().positive(),
    durationBuckets: DurationBucketsSchema,
    runIds: RunIdsSchema.optional(),
  })
  .refine(entry => entry.status === 'error' || entry.runIds === undefined);
export type StepMetricsEntry = z.infer<typeof StepMetricsEntrySchema>;

// Exact ids only: a pattern such as gpt-* would let an Azure deployment name the client typed
// through. The Forest server keeps a strict copy, so it learns a new id before an executor sends it.
export const KNOWN_AI_MODELS = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-5',
  'gpt-5.1',
  'gpt-5.2',
  'gpt-6-luna',
  'gpt-6-astra',
  'claude-haiku-4-5',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-sonnet-5',
  'claude-opus-5',
] as const;

export const OTHER_AI_MODEL = 'other';

const TokenCountSchema = z.number().int().nonnegative();

export const TokenUsageEntrySchema = z.strictObject({
  stepType: z.enum(StepType),
  model: z.enum([...KNOWN_AI_MODELS, OTHER_AI_MODEL]),
  inputTokens: TokenCountSchema,
  outputTokens: TokenCountSchema,
  cachedTokens: TokenCountSchema,
});
export type TokenUsageEntry = z.infer<typeof TokenUsageEntrySchema>;

export const StepMetricsSnapshotSchema = z.strictObject({
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  executorVersion: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/),
  entries: z.array(StepMetricsEntrySchema),
  overflow: z.strictObject({
    count: z.number().int().nonnegative(),
    durationBuckets: DurationBucketsSchema,
  }),
  tokens: z.array(TokenUsageEntrySchema),
});
export type StepMetricsSnapshot = z.infer<typeof StepMetricsSnapshotSchema>;
