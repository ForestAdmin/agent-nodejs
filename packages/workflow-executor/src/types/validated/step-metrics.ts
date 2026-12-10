import { z } from 'zod';

import { StepType } from './step-definition';
import { BaseStepStatusSchema, ErrorKindSchema, RecordStepStatusSchema } from './step-outcome';

// The allowlist of what step telemetry may send to Forest: every object is strict, so a key
// outside this schema is refused rather than dropped. Nothing typed by the client fits here —
// error classes are Forest's own class names, never a thrown error's `name` or message.

export const STEP_DURATION_BUCKETS_MS = [
  10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;

export const UNEXPECTED_ERROR_CLASS = 'Unexpected';

export const StepErrorClassSchema = z.union([
  z.literal(UNEXPECTED_ERROR_CLASS),
  z.string().regex(/^[A-Z][A-Za-z]+Error$/),
]);

// One count per bucket of STEP_DURATION_BUCKETS_MS, plus a last one for anything slower.
const DurationBucketsSchema = z
  .array(z.number().int().nonnegative())
  .length(STEP_DURATION_BUCKETS_MS.length + 1);

export const StepMetricsEntrySchema = z.strictObject({
  stepType: z.enum(StepType),
  status: z.union([BaseStepStatusSchema, RecordStepStatusSchema]),
  errorKind: ErrorKindSchema.optional(),
  errorClass: StepErrorClassSchema.optional(),
  unexpected: z.boolean(),
  count: z.number().int().positive(),
  durationBuckets: DurationBucketsSchema,
});
export type StepMetricsEntry = z.infer<typeof StepMetricsEntrySchema>;

export const StepMetricsSnapshotSchema = z.strictObject({
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  executorVersion: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/),
  entries: z.array(StepMetricsEntrySchema),
  overflow: z.strictObject({
    count: z.number().int().nonnegative(),
    durationBuckets: DurationBucketsSchema,
  }),
});
export type StepMetricsSnapshot = z.infer<typeof StepMetricsSnapshotSchema>;
