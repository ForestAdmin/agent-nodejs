import type { ToolName } from '../server';

import {
  TELEMETRY_DURATION_BUCKETS_MS,
  TELEMETRY_ERROR_CLASS_PATTERN,
  TELEMETRY_UNEXPECTED_ERROR_CLASS,
} from '@forestadmin/forestadmin-client';
import { z } from 'zod';

// The allowlist of what tool-call telemetry may send to Forest: every object is strict, so a key
// outside it is refused rather than dropped. The Forest server keeps a strict copy, so it learns a
// new tool name before an MCP server sends it.

export const UNEXPECTED_ERROR_CLASS = TELEMETRY_UNEXPECTED_ERROR_CLASS;

export const ERROR_CLASS_PATTERN = TELEMETRY_ERROR_CLASS_PATTERN;

// A Record keyed by ToolName fails to compile when a tool is added without being listed here.
const TELEMETRY_TOOLS: Record<ToolName, true> = {
  describeCollection: true,
  list: true,
  listRelated: true,
  create: true,
  update: true,
  delete: true,
  associate: true,
  dissociate: true,
  getActionForm: true,
  executeAction: true,
  listWorkflows: true,
  triggerWorkflow: true,
  getWorkflowRun: true,
  requestActionFileUpload: true,
};

export const TELEMETRY_TOOL_NAMES = Object.keys(TELEMETRY_TOOLS) as [ToolName, ...ToolName[]];

const DurationBucketsSchema = z
  .array(z.number().int().nonnegative())
  .length(TELEMETRY_DURATION_BUCKETS_MS.length + 1);

export const ToolCallMetricsEntrySchema = z
  .strictObject({
    tool: z.enum(TELEMETRY_TOOL_NAMES),
    outcome: z.enum(['success', 'error']),
    errorClass: z
      .union([z.literal(UNEXPECTED_ERROR_CLASS), z.string().regex(ERROR_CLASS_PATTERN)])
      .optional(),
    unexpected: z.boolean(),
    count: z.number().int().positive(),
    durationBuckets: DurationBucketsSchema,
  })
  .refine(entry => entry.durationBuckets.reduce((sum, n) => sum + n, 0) === entry.count, {
    message: 'durationBuckets must sum to count',
  });
export type ToolCallMetricsEntry = z.infer<typeof ToolCallMetricsEntrySchema>;

export const ToolCallMetricsSnapshotSchema = z.strictObject({
  windowStart: z.iso.datetime(),
  windowEnd: z.iso.datetime(),
  mcpServerVersion: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/),
  entries: z.array(ToolCallMetricsEntrySchema),
});
export type ToolCallMetricsSnapshot = z.infer<typeof ToolCallMetricsSnapshotSchema>;
