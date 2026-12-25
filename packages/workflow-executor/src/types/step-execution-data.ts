import type { ActionFormField } from '../ports/agent-port';
import type { RecordId, RecordRef } from './validated/collection';
import type { ApprovalOutcome, ErrorKind } from './validated/step-outcome';
import type {
  LoadRelatedRecordConfirmation,
  McpConfirmation,
  TriggerActionConfirmation,
  UpdateRecordConfirmation,
} from '../http/pending-data-validators';

// -- Base --

interface BaseStepExecutionData {
  stepIndex: number;
}

// Extended by executors that write a side effect (update-record, trigger-action, mcp).
// Write-ahead log: 'executing' = side effect may have fired; 'done' = completed, safe to replay.
interface MutatingStepExecutionData extends BaseStepExecutionData {
  idempotencyPhase?: 'executing' | 'done';
}

// Validated POST body stored alongside `pendingData` (AI suggestion) so executors
// can read user input without overwriting the AI suggestion.
export interface WithUserConfirmation<T extends Record<string, unknown> = Record<string, unknown>> {
  userConfirmation?: T;
}

// -- Condition --

// A code rather than a sentence: executionParams is replayed into the AI context of later steps,
// and the run view is what words this for the operator.
// 'record-not-found': a record source's step loaded no record, or its relation path led to none.
export type ConditionNotLoadedReason =
  | 'source-step-not-reached'
  | 'field-not-loaded'
  | 'record-not-found';

/**
 * `index` is the position in the definition's conditions at the same level. `met: null` = the
 * value could not be evaluated. `reason` accompanies `met: null` only when nothing was read at all:
 * a value read as null carries none, which is how the run view tells the two apart.
 */
interface ConditionLeafResult {
  index: number;
  met: boolean | null;
  reason?: ConditionNotLoadedReason;
  // A quantified condition: how many of the records it read matched, out of those it could read,
  // and the records without a value, by serialized source record id.
  records?: { matched: number; evaluated: number; unchecked?: string[] };
}

// A group carries its own result, so the run view never re-derives the aggregation.
interface ConditionGroupResult {
  index: number;
  met: boolean;
  conditions: ConditionResult[];
}

export type ConditionResult = ConditionLeafResult | ConditionGroupResult;

export interface ConditionEvaluation {
  option: string;
  outcome: 'matched' | 'not-matched' | 'not-evaluated';
  /** Absent when outcome is 'not-evaluated'. */
  conditions?: ConditionResult[];
}

// Deterministic evaluation trace read by the run view (PRD-472 contract shape). The fallback
// never appears in `evaluations` — the front derives its display from `usedFallback`.
export interface DeterministicConditionExecutionParams {
  evaluations: ConditionEvaluation[];
  selectedOption: string;
  usedFallback: boolean;
  // Without the instant, a check on "previous 7 days" cannot be explained a day later.
  evaluatedAt: string;
  timezone: string;
  // Set when a condition met records without a value and the operator picked the branch instead.
  unchecked?: string[];
  selectedBy?: 'operator';
}

// A deterministic decision that met records without a value decides nothing: it waits for the
// operator, naming those records by their serialized source record id.
export interface PausedConditionExecutionParams {
  evaluations: ConditionEvaluation[];
  evaluatedAt: string;
  timezone: string;
  unchecked: string[];
}

export interface ConditionStepExecutionData extends BaseStepExecutionData {
  type: 'condition';
  executionParams:
    | { answer: string | null; reasoning?: string }
    | DeterministicConditionExecutionParams
    | PausedConditionExecutionParams;
  executionResult?: { answer: string };
}

// -- Shared --

export interface FieldRef {
  name: string;
  displayName: string;
}

export type FieldWithValue = FieldRef & { value: unknown };

// -- Read Record --

export interface FieldReadSuccess extends FieldRef {
  value: unknown;
}

export interface FieldReadError extends FieldRef {
  error: string;
}

export type FieldReadResult = FieldReadSuccess | FieldReadError;

export interface ReadRecordStepExecutionData extends BaseStepExecutionData {
  type: 'read-record';
  executionParams: { fields: FieldRef[] };
  executionResult: { fields: FieldReadResult[] };
  // Absent when a relation path led to no record: no record was read.
  selectedRecordRef?: RecordRef;
}

// -- Update Record --

export type PendingFieldWithValue = FieldWithValue & { previousValue: unknown };

export interface UpdateRecordFieldsPendingData {
  fields: PendingFieldWithValue[];
}

export interface UpdateRecordStepExecutionData
  extends MutatingStepExecutionData,
    WithUserConfirmation<UpdateRecordConfirmation> {
  type: 'update-record';
  executionParams?: FieldWithValue | { fields: FieldWithValue[] };
  // User confirmed → values returned by updateRecord. User rejected → skipped.
  executionResult?: { updatedValues: Record<string, unknown> } | { skipped: true };
  pendingData?: FieldWithValue | UpdateRecordFieldsPendingData;
  selectedRecordRef: RecordRef;
}

// -- Trigger Action --

export interface ActionRef {
  name: string;
  displayName: string;
}

// One AI-prefilled form value. Kept as an ORDERED list (not a map) so the front can
// replay it sequentially — setting a field fires its change hook, which may reveal dependent fields.
export interface AiFilledFormValue {
  field: string;
  value: unknown;
}

// Pending payload for a form-bearing Trigger Action paused for review. `form` is absent
// for formless actions and for Manual mode (no AI prefill at all).
export interface TriggerActionPendingData extends ActionRef {
  form?: {
    fields: ActionFormField[];
    aiFilledValues: AiFilledFormValue[];
  };
  fullAiFallback?: FullAiFallback;
}

export type FullAiFallback =
  | { reason: 'required-fields-missing' }
  | { reason: 'backend-refused'; backendMessage?: string }
  | { reason: 'approval-required' };

// Submission outcome reported by the native front: `executed` = the action ran and a
// result exists; `pending-approval` = the submit only created an approval request (no result yet).
export type TriggerActionSubmissionOutcome = 'executed' | 'pending-approval';

// Intentionally separate from ActionRef/FieldRef: expected to gain relation-specific
// fields (e.g. relationType) in a future iteration.
export interface RelationRef {
  name: string;
  displayName: string;
}

export interface TriggerRecordActionStepExecutionData
  extends MutatingStepExecutionData,
    WithUserConfirmation<TriggerActionConfirmation> {
  type: 'trigger-action';
  executionParams?: ActionRef;
  executionResult?:
    | {
        success: true;
        // On 'pending-approval' no result exists yet: holds at most the `fieldLabels` of the submission.
        actionResult?: unknown;
        // Defaults to 'executed' semantics when absent (formless / legacy flows).
        submissionOutcome?: TriggerActionSubmissionOutcome;
        // Final values the front submitted + the ordered AI prefill — audit (human-edit diff).
        submittedValues?: Record<string, unknown>;
        aiFilledValues?: AiFilledFormValue[];
        // Who submitted the action (audit): 'ai' = Full AI (executor), 'user' = AI-assisted
        // (human via the native front). Absent for formless/legacy flows.
        submittedBy?: 'ai' | 'user';
        approvalRequest?: { id: string };
        // Set once the request is reviewed, on a step saved with approval outcomes.
        approvalOutcome?: ApprovalOutcome;
      }
    // selectedOption: the branch picked when declining the form of a step with approval outcomes.
    | { skipped: true; selectedOption?: ApprovalOutcome };
  pendingData?: TriggerActionPendingData;
  selectedRecordRef: RecordRef;
  // A Bulk action run once on every record of a Multiple step: all of them, selectedRecordRef the first.
  selectedRecordRefs?: RecordRef[];
}

// -- Mcp --

// `name` is the OpenAI-safe sanitized MCP tool name (alphanumeric + underscores/hyphens).
export interface McpToolRef {
  name: string;
  sourceId: string;
}

export interface McpToolCall extends McpToolRef {
  input: Record<string, unknown>;
}

export interface McpExecutedToolCall extends McpToolCall {
  result: unknown;
}

export interface McpStepExecutionData
  extends MutatingStepExecutionData,
    WithUserConfirmation<McpConfirmation> {
  type: 'mcp';
  // Every call the step ran, oldest first; absent on records written before a step made several.
  toolCalls?: McpExecutedToolCall[];
  // The last executed call, kept so readers of the single-call shape still show one.
  executionParams?: McpToolCall;
  executionResult?:
    | { success: true; toolResult: unknown; formattedResponse?: string }
    | { skipped: true };
  pendingData?: McpToolCall;
}

// -- Generic AI Task (fallback for untyped steps) --

export interface RecordStepExecutionData extends BaseStepExecutionData {
  type: 'record';
  executionParams?: Record<string, unknown>;
  executionResult?: Record<string, unknown>;
  toolConfirmationInterruption?: Record<string, unknown>;
}

// -- Load Related Record --
export interface LoadRelatedRecordCandidate {
  recordId: RecordId;
  referenceFieldValue: string | null;
}

export interface LoadRelatedRecordPendingData {
  availableFields: RelationRef[];
  suggestedField: RelationRef;
  availableRecordIds: LoadRelatedRecordCandidate[];
  // Absent when the relation has no linked record(s): the list is empty and there's nothing to suggest.
  suggestedRecord?: LoadRelatedRecordCandidate;
  // The AI actively judged no candidate relevant (incl. Full AI degrading to confirmation) → the front
  // pre-checks "No X to load". Distinct from a plain absent suggestedRecord (Manual: the user picks).
  suggestNoRecord?: boolean;
  // A Multiple step: the AI's pick to pre-check, absent in Manual mode.
  suggestedRecords?: LoadRelatedRecordCandidate[];
  // A Multiple step: the list stopped at its cap while the relation holds more records.
  hasMoreRecords?: true;
}

export interface LoadRelatedRecordStepExecutionData
  extends BaseStepExecutionData,
    WithUserConfirmation<LoadRelatedRecordConfirmation> {
  type: 'load-related-record';
  pendingData?: LoadRelatedRecordPendingData;
  // Set on every await/load path (and preserved through the user-initiated "continue without" skip).
  selectedRecordRef?: RecordRef;
  executionParams?: RelationRef;
  executionResult?:
    | { relation: RelationRef; record: RecordRef }
    | { relation: RelationRef; records: RecordRef[] }
    // emptySourceStepIndex: set on one record's run of a load running once per record that loaded
    // nothing for that record.
    | { skipped: true; emptySourceStepIndex?: number };
  // What a step left empty by its relation path was to load, when its relation was pinned.
  loadedCollectionName?: string;
}

// -- Guidance --

export interface GuidanceStepExecutionData extends BaseStepExecutionData {
  type: 'guidance';
  // aiGenerated → front shows the "AI" badge until first edit. aiFallback marks an AI degrade: field
  // opens empty, no badge, AI not retried on re-dispatch.
  pendingData?: {
    userInput?: string;
    aiGenerated?: boolean;
    suggestedOptions?: GuidanceSelectedOption[];
    reasoning?: string;
    aiFallback?: GuidanceAiFallback;
  };
  executionResult?: {
    userInput?: string;
    generatedByAi?: boolean;
    selectedOptions?: GuidanceSelectedOption[];
    reasoning?: string;
  };
}

export interface GuidanceAiFallback {
  reason: 'ai-unavailable' | 'no-usable-answer' | 'record-not-loaded';
}

export interface GuidanceSelectedOption {
  id: string;
  label: string;
}

// -- Checklist --

export interface ComparedValue {
  label: string;
  value: unknown;
}

export interface ChecklistPointState {
  id: string;
  label: string;
  verifiedBy: 'code' | 'ai' | 'person';
  instructions?: string;
  status: 'passed' | 'failed' | 'unsure' | 'to-check';
  reason?: string;
  compared?: ComparedValue[];
}

export interface ChecklistPointResult extends ChecklistPointState {
  verdict: 'ok' | 'problem';
  decidedBy: 'code' | 'ai' | 'person';
  note?: string;
}

export interface ChecklistStepExecutionData extends BaseStepExecutionData {
  type: 'checklist';
  pendingData?: { points: ChecklistPointState[] };
  executionResult?: { points: ChecklistPointResult[] };
}

// -- Customer Request --

export interface CustomerRequestItem {
  pointId: string;
  label: string;
  verifiedBy: 'code' | 'ai' | 'person';
  compared?: ComparedValue[];
  status: 'missing' | 'received';
  reason?: string;
  decidedBy?: 'code' | 'person';
}

// Recorded once due, before anything is sent: without `sentAt`, nothing could send it.
export interface CustomerRequestReminder {
  day: number;
  dueAt: string;
  sentAt?: string;
}

export interface CustomerRequestDraft {
  phase: 'draft';
  message: string;
  aiGenerated: boolean;
  canSend: boolean;
}

export interface CustomerRequestWaiting {
  phase: 'waiting';
  message: string;
  canSend: boolean;
  sentAt: string;
  reminders: CustomerRequestReminder[];
  items: CustomerRequestItem[];
  deadlineAt: string;
  nextReminderAt?: string;
  deadlineDays?: number;
}

export interface CustomerRequestStepExecutionData extends MutatingStepExecutionData {
  type: 'customer-request';
  pendingData?: CustomerRequestDraft | CustomerRequestWaiting;
  executionResult?: {
    outcome: 'received' | 'no-answer';
    items: CustomerRequestItem[];
  } & Partial<Pick<CustomerRequestWaiting, 'message' | 'sentAt' | 'reminders' | 'deadlineAt'>>;
}

// -- Code --

export interface CodeStepExecutionData extends BaseStepExecutionData {
  type: 'code';
  executionParams: {
    rules: string;
    reads: { name: string; count: number }[];
    evaluatedAt: string;
  };
  executionResult?: { outcome: string; reason: string };
  // Why the code failed. It can hold record values, so it stays here and out of the outcome.
  error?: string;
}

// -- A step running once per record --

type PerRecordExecution =
  | ReadRecordStepExecutionData
  | UpdateRecordStepExecutionData
  | TriggerRecordActionStepExecutionData
  | LoadRelatedRecordStepExecutionData;

type IterationField<K extends string> = PerRecordExecution extends infer E
  ? E extends unknown
    ? K extends keyof E
      ? E[K]
      : never
    : never
  : never;

// One record's run of a step that runs once per record. It holds the fields the step's own
// execution would, so the single-record executor reads and writes it unchanged.
export interface StepIteration {
  // The record the Multiple step loaded, which identifies the iteration across the steps after it.
  sourceRecordRef: RecordRef;
  // The record this step acted on: absent when none was reached.
  selectedRecordRef?: RecordRef;
  attempt: number;
  executionParams?: IterationField<'executionParams'>;
  pendingData?: IterationField<'pendingData'>;
  userConfirmation?: IterationField<'userConfirmation'>;
  executionResult?: IterationField<'executionResult'>;
  error?: string;
  errorKind?: ErrorKind;
  idempotencyPhase?: 'executing' | 'done';
  finishedAt?: string;
}

// No status field: a result means done or skipped, an error failed, a pause awaiting input.
export interface PerRecordStepExecutionData extends BaseStepExecutionData {
  type: PerRecordExecution['type'];
  iterations: StepIteration[];
  selectedRecordRef?: undefined;
  executionParams?: undefined;
  pendingData?: undefined;
  userConfirmation?: undefined;
  executionResult?: undefined;
  idempotencyPhase?: undefined;
}

// A step skipped because the load it reads loaded no record (PRD-2790): it ran on no
// record, so it holds only the load that came back empty, which the run view names.
export interface SkippedForNoRecordStepExecutionData extends BaseStepExecutionData {
  type: PerRecordExecution['type'];
  executionResult: { skipped: true; emptySourceStepIndex: number };
  iterations?: undefined;
  loadedCollectionName?: undefined;
  selectedRecordRef?: undefined;
  executionParams?: undefined;
  pendingData?: undefined;
  userConfirmation?: undefined;
  idempotencyPhase?: undefined;
}

// The empty load a step or record skipped for names, by index (PRD-2790).
export function emptySourceStepIndexOf(result: unknown): number | undefined {
  const index = (result as { emptySourceStepIndex?: unknown } | null | undefined)
    ?.emptySourceStepIndex;

  return typeof index === 'number' ? index : undefined;
}

export function isSkippedForNoRecord(
  execution: StepExecutionData | undefined,
): execution is SkippedForNoRecordStepExecutionData {
  return emptySourceStepIndexOf(execution?.executionResult) !== undefined;
}

export function isPerRecordExecution(
  execution: StepExecutionData | undefined,
): execution is PerRecordStepExecutionData {
  return Array.isArray((execution as PerRecordStepExecutionData | undefined)?.iterations);
}

export type ConfirmableStepExecutionData =
  | UpdateRecordStepExecutionData
  | TriggerRecordActionStepExecutionData
  | McpStepExecutionData
  | LoadRelatedRecordStepExecutionData;

export type StepExecutionData =
  | ConditionStepExecutionData
  | ReadRecordStepExecutionData
  | UpdateRecordStepExecutionData
  | TriggerRecordActionStepExecutionData
  | RecordStepExecutionData
  | LoadRelatedRecordStepExecutionData
  | McpStepExecutionData
  | GuidanceStepExecutionData
  | ChecklistStepExecutionData
  | CustomerRequestStepExecutionData
  | CodeStepExecutionData
  | PerRecordStepExecutionData
  | SkippedForNoRecordStepExecutionData;

export type ExecutedStepExecutionData = StepExecutionData;
