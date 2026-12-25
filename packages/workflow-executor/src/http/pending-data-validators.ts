import { z } from 'zod';

import { deserializeRecordId, serializeRecordId } from '../record-id';
import { ApprovalOutcomeSchema } from '../types/validated/step-outcome';

// Per-step-type schemas for the userConfirmation payload sent by the front via
// POST /runs/:runId/trigger. Validated into `execution.userConfirmation`; schemas
// use .strict() to reject unknown fields.

const updateRecordPatchSchema = z
  .object({
    userConfirmed: z.boolean(),
    value: z.unknown().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine(data => !data.userConfirmed || data.value === undefined || data.values === undefined, {
    message: 'Send either "value" or "values", not both',
  });

const triggerActionPatchSchema = z
  .object({
    userConfirmed: z.boolean(),
    // Opaque action result from the frontend. Required when userConfirmed=true; the
    // presence check lives in the step-executor so a descriptive StepStateError can
    // name the runId/stepIndex — not achievable from inside a zod schema.
    actionResult: z.unknown().optional(),
    // The front executes the action natively, so it self-reports the final form
    // values it submitted (lets the executor diff against the AI prefill for the audit trail).
    submittedValues: z.record(z.string(), z.unknown()).optional(),
    // Whether the native submit actually executed the action, or only created an approval request
    // (non-blocking): downstream AI steps must be told an awaiting-approval action did NOT run.
    submissionOutcome: z.enum(['executed', 'pending-approval']).optional(),
    // The approval request the native submit filed, when submissionOutcome is 'pending-approval'.
    // Persisted so the run panel can deep-link to it (parity with the Full-AI path).
    approvalRequest: z
      .object({ id: z.string().min(1) })
      .strict()
      .optional(),
    // The branch the user picks when declining the form of a step with approval outcomes.
    selectedOption: ApprovalOutcomeSchema.optional(),
    // The records the run view ran a Bulk action on, once on every record of a Multiple step.
    recordIds: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict();

const mcpPatchSchema = z.object({ userConfirmed: z.boolean() }).strict();

// Accepts two shapes:
//   1. Confirmation patch: `userConfirmed: boolean` (+ optional overrides) — finalizes
//      the step or skips it.
//   2. Field-preview patch: `fieldName: string` alone, with `userConfirmed` omitted —
//      asks the executor to re-list candidates for a different relation WITHOUT
//      finalizing. The executor refreshes pendingData and stays awaiting-input.
//      Required when the frontend lets the user switch relations: the IDs originally
//      stored under `availableRecordIds` belong to the AI-suggested relation only.
// The Forest Runtime lists at most this many candidates on a Load Related Record step.
export const MAX_SELECTED_RECORDS = 50;

// Pipe-separated id (e.g. 'id1|id2'), deserialized to an id array; empty segments would build a bogus PK.
const recordIdSchema = z
  .string()
  .min(1)
  .transform(deserializeRecordId)
  .pipe(z.array(z.string().min(1)));

const loadRelatedRecordPatchSchema = z
  .object({
    userConfirmed: z.boolean().optional(),
    // User may intentionally switch to a different relation than the one the AI selected.
    // Sent as the technical fieldName (matches CollectionSchemaField.fieldName from the
    // orchestrator); the executor re-derives displayName + relatedCollectionName from
    // the live schema when processing the confirmation.
    fieldName: z.string().min(1).optional(),
    // User may override the AI-selected record; pipe-separated string (e.g. 'id1|id2'),
    // deserialized to an id array. Required when confirming with a relation override —
    // the original record ID belongs to a different collection and cannot be reused.
    // The .pipe(...) rejects empty segments that would build a bogus PK.
    selectedRecordId: recordIdSchema.optional(),
    // A Multiple step: every record picked, each among the candidates offered.
    // A record picked twice would run every step after it twice on that record.
    selectedRecordIds: z
      .array(recordIdSchema)
      .min(1)
      .max(MAX_SELECTED_RECORDS)
      .refine(ids => new Set(ids.map(serializeRecordId)).size === ids.length, {
        message: 'each record can be picked once',
      })
      .optional(),
  })
  .strict()
  .refine(
    data => {
      // Preview patch (no confirm): fieldName alone is sufficient.
      if (data.userConfirmed === undefined) return data.fieldName !== undefined;

      // Confirm patch with relation override: the record picked is required. A Multiple step's
      // relation is never switched, so the override never comes with selectedRecordIds.
      if (data.fieldName !== undefined) return data.selectedRecordId !== undefined;

      return true;
    },
    {
      message:
        'selectedRecordId is required when confirming with a relation override, ' +
        'or omit userConfirmed to preview candidates for a different relation',
    },
  );
const guidancePatchSchema = z
  .object({
    userInput: z.string().optional(),
    selectedOptions: z
      .array(z.string().min(1))
      .min(1)
      .refine(ids => new Set(ids).size === ids.length, {
        message: 'each option can be selected once',
      })
      .optional(),
  })
  .strict()
  .refine(data => data.userInput === undefined || data.selectedOptions === undefined, {
    message: 'Send either "userInput" or "selectedOptions", not both',
  });

export type GuidanceSubmission = z.infer<typeof guidancePatchSchema>;

const conditionPatchSchema = z.object({ selectedOption: z.string() }).strict();

const MAX_NOTE_LENGTH = 2000;

const checklistPatchSchema = z
  .object({
    answers: z
      .array(
        z
          .object({
            pointId: z.string().min(1),
            verdict: z.enum(['ok', 'problem']),
            note: z.string().trim().max(MAX_NOTE_LENGTH).optional(),
          })
          .strict(),
      )
      .min(1)
      .refine(answers => new Set(answers.map(a => a.pointId)).size === answers.length, {
        message: 'each point can be answered once',
      }),
  })
  .strict();

export type ChecklistSubmission = z.infer<typeof checklistPatchSchema>;

const MAX_CUSTOMER_MESSAGE_LENGTH = 20_000;

const customerRequestPatchSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('send'),
      message: z.string().trim().min(1).max(MAX_CUSTOMER_MESSAGE_LENGTH),
    })
    .strict(),
  z.object({ kind: z.literal('reply'), receivedPointIds: z.array(z.string().min(1)) }).strict(),
  z.object({ kind: z.literal('extend') }).strict(),
  z.object({ kind: z.literal('close') }).strict(),
]);

export type CustomerRequestSubmission = z.infer<typeof customerRequestPatchSchema>;

// Inferred types — consumed by step-execution-data.ts to type `userConfirmation` precisely,
// removing the need for runtime type guards in executors.
export type UpdateRecordConfirmation = z.infer<typeof updateRecordPatchSchema>;
export type TriggerActionConfirmation = z.infer<typeof triggerActionPatchSchema>;
export type McpConfirmation = z.infer<typeof mcpPatchSchema>;
export type LoadRelatedRecordConfirmation = z.infer<typeof loadRelatedRecordPatchSchema>;

type PatchableStepType =
  | 'update-record'
  | 'trigger-action'
  | 'mcp'
  | 'load-related-record'
  | 'guidance'
  | 'condition'
  | 'checklist'
  | 'customer-request';

const patchBodySchemas: Partial<Record<PatchableStepType, z.ZodTypeAny>> = {
  'update-record': updateRecordPatchSchema,
  'trigger-action': triggerActionPatchSchema,
  mcp: mcpPatchSchema,
  'load-related-record': loadRelatedRecordPatchSchema,
  guidance: guidancePatchSchema,
  condition: conditionPatchSchema,
  checklist: checklistPatchSchema,
  'customer-request': customerRequestPatchSchema,
};

export default patchBodySchemas;
