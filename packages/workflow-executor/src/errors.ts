/* eslint-disable max-classes-per-file */
import type { MalformedRunInfo } from './ports/workflow-port';
import type { RecordId } from './types/validated/collection';
import type { AwaitingInputReason, ErrorKind } from './types/validated/step-outcome';
import type { z } from 'zod';

import { AgentCallError } from '@forestadmin/agent-client';

export function causeMessage(error: unknown): string | undefined {
  const { cause } = (error ?? {}) as { cause?: unknown };

  return cause instanceof Error ? cause.message : undefined;
}

// Cascades through err.message → err.parent.message (Sequelize) → err.cause.message → err.name,
// so wrapped infra errors (SequelizeConnectionRefusedError has an empty .message) don't log as empty.
export function extractErrorMessage(err?: unknown): string | undefined {
  if (err === undefined) return undefined;
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;

  const { parent } = err as { parent?: unknown };
  if (parent instanceof Error && parent.message) return parent.message;

  const { cause } = err as { cause?: unknown };
  if (cause instanceof Error && cause.message) return cause.message;

  return err.name || 'Unknown error';
}

export abstract class WorkflowExecutorError extends Error {
  readonly userMessage: string;
  cause?: unknown;

  // The kind of failure, declared once by each family below via defaultErrorKind. The throw site
  // overrides it only where the same error can be either kind depending on why it was raised.
  errorKind?: ErrorKind;
  static readonly defaultErrorKind?: ErrorKind;

  // Set when the error is about a different step than the one being executed.
  errorSourceStepIndex?: number;

  constructor(message: string, userMessage?: string) {
    super(message);
    this.name = this.constructor.name;
    this.userMessage = userMessage ?? message;
    this.errorKind = (this.constructor as typeof WorkflowExecutorError).defaultErrorKind;
  }
}

// Domain error CATEGORIES (transport-agnostic). toHttpError maps each category to one HTTP status,
// so a new request-level error gets the right status simply by extending the right category — no
// per-error binding in the HTTP layer. These are for Runner/request-level outcomes that surface
// over HTTP; step-execution failures (RecordNotFoundError, …) stay plain WorkflowExecutorError —
// they never reach toHttpError (the step executor turns them into a step error outcome).
export abstract class NotFoundError extends WorkflowExecutorError {}
export abstract class AccessDeniedError extends WorkflowExecutorError {}
export abstract class UnavailableError extends WorkflowExecutorError {}

// One abstract per classified kind: the family declares it once and a new member joins by extending
// it. An error extending neither stays unclassified, which is what preserves today's framing.
export abstract class WorkflowConfigurationError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'configuration';
}

export abstract class WorkflowOperatorError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'operator';
}

// Kept apart from configuration because its members name the calling Sub-workflow step as the
// remedy, where most configuration errors name a fix only an Admin can make.
export abstract class WorkflowCallSiteError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'call-site';
}

export class MissingToolCallError extends WorkflowExecutorError {
  constructor() {
    super(
      'AI did not return a tool call',
      "The AI couldn't decide what to do. Try rephrasing the step's prompt.",
    );
  }
}

export class MalformedToolCallError extends WorkflowExecutorError {
  readonly toolName: string;

  constructor(toolName: string, details: string) {
    super(
      `AI returned a malformed tool call for "${toolName}": ${details}`,
      "The AI returned an unexpected response. Try rephrasing the step's prompt.",
    );
    this.toolName = toolName;
  }
}

export class RecordNotFoundError extends WorkflowOperatorError {
  constructor(collectionName: string, recordId: RecordId) {
    super(
      `Record not found: collection "${collectionName}", id "${recordId.join('|')}"`,
      'The record no longer exists. It may have been deleted.',
    );
  }
}

export class NoRecordsError extends WorkflowOperatorError {
  constructor() {
    super('No records available');
  }
}

export class NoReadableFieldsError extends WorkflowConfigurationError {
  constructor(collectionName: string) {
    super(
      `No readable fields on record from collection "${collectionName}"`,
      'This record type has no readable fields configured in Forest Admin.',
    );
  }
}

export class NoResolvedFieldsError extends WorkflowExecutorError {
  constructor(fieldNames: string[]) {
    super(
      `None of the requested fields could be resolved: ${fieldNames.join(', ')}`,
      "The AI selected fields that don't exist on this record. Try rephrasing the step's prompt.",
    );
  }
}

export class NoWritableFieldsError extends WorkflowConfigurationError {
  constructor(collectionName: string) {
    super(
      `No writable fields on record from collection "${collectionName}"`,
      'This record type has no editable fields configured in Forest Admin.',
    );
  }
}

export class NoActionsError extends WorkflowConfigurationError {
  constructor(collectionName: string) {
    super(
      `No actions available on collection "${collectionName}"`,
      'No actions are available on this record.',
    );
  }
}

export class UnsupportedActionFormError extends WorkflowExecutorError {
  constructor(actionDisplayName: string) {
    super(
      `Action "${actionDisplayName}" requires a form which is not supported by the executor`,
      'This action requires user input via a form, which is not yet supported in workflows.',
    );
  }
}

// The backend refused the submission (a 400/422: bad values or a business refusal), NOT an infra
// failure. Full AI treats this as a fallback-to-AI-assisted reason so a human can resubmit.
// backendMessage is the customer's own wording and may name client data: it stays out of
// userMessage, which reaches the orchestrator through stepOutcome.error.
export class ActionFormValidationError extends WorkflowOperatorError {
  readonly backendMessage?: string;

  constructor(actionName: string, cause?: unknown, backendMessage?: string) {
    super(
      backendMessage
        ? `Action "${actionName}" was refused by the backend: ${backendMessage}`
        : `Action "${actionName}" rejected the submitted form values`,
      backendMessage
        ? 'The backend refused this action.'
        : 'The submitted form values were rejected. Please review the form and try again.',
    );
    this.cause = cause;
    this.backendMessage = backendMessage;
  }
}

// The action requires an Approval: the agent rejects a programmatic submit upfront with HTTP 403
// CustomActionRequiresApprovalError. Distinct from a plain permission 403 — Full AI
// falls back to AI-assisted so the native front handles the approval flow. The executor
// MUST NOT self-sign an approval request.
export class ActionRequiresApprovalError extends WorkflowOperatorError {
  readonly roleIdsAllowedToApprove?: number[];

  constructor(actionName: string, roleIdsAllowedToApprove?: number[]) {
    super(
      `Action "${actionName}" requires an approval and cannot be submitted programmatically`,
      'This action requires an approval. Please review and submit it manually.',
    );
    this.roleIdsAllowedToApprove = roleIdsAllowedToApprove;
  }
}

// The request was filed, but without its id the step can neither wait for it nor learn its review.
export class ApprovalRequestUntrackedError extends WorkflowExecutorError {
  constructor(actionName: string) {
    super(
      `Action "${actionName}" was submitted for approval, but the approval request id was not returned`,
      'This action was submitted for approval, but the workflow cannot follow its review. Check the approval requests, then revise the step.',
    );
  }
}

// The editor saved the step without Approved and Rejected branches, then the rights changed: the
// run cannot follow a review it has no branch for (product question Q14).
// Checked before the per-record wrapper runs: it keeps only each record's status, so a pause on an
// approval would lose the request to review and never resume.
export class ApprovalOutcomesPerRecordError extends WorkflowConfigurationError {
  constructor() {
    super(
      'Trigger Action step with approval branches runs once per record',
      'This step runs once for each record of a Multiple step, where approval branches are not supported. Set its record to a step that loads one record.',
    );
  }
}

export class SourceListCutError extends WorkflowConfigurationError {
  constructor(sourceStepTitle?: string) {
    const source = sourceStepTitle ? `"${sourceStepTitle}"` : 'The step loading the records';
    super(
      'A Bulk action would run once on a Multiple step whose list was cut at its cap',
      `${source} listed only part of its records, and this action runs once on all of them. Add filters to that step so it lists every record the action needs.`,
    );
  }
}

export class ConfirmedRecordsMismatchError extends WorkflowOperatorError {
  constructor(runId: string, stepIndex: number, approvalRequestId?: string) {
    // A request filed from the form ran nothing yet, and stays open linked to no run: naming it is
    // the only way the user finds it to reject it.
    const outcome = approvalRequestId
      ? ` Nothing ran yet: approval request ${approvalRequestId} stays open, reject it in Approvals if the action must not run.`
      : ' The action may already have run: check the records it was submitted on.';

    super(
      `Frontend did not confirm the action on the records the step listed (run "${runId}", step ${stepIndex}${
        approvalRequestId ? `, approval request ${approvalRequestId} left open` : ''
      })`,
      `The form was not submitted on exactly the records this step listed, so the step did not record it.${outcome}`,
    );
  }
}

export class ApprovalBranchesMissingError extends WorkflowConfigurationError {
  constructor(actionName: string, approvalRequestId?: string) {
    // A request filed before the error stays open and linked to no run: naming it is the only way
    // the user finds it to reject it.
    const openRequest = approvalRequestId
      ? ` Approval request ${approvalRequestId} stays open: reject it in Approvals if the action must not run.`
      : '';

    super(
      `Action "${actionName}" requires an approval, but the step was saved without Approved and Rejected branches${
        approvalRequestId ? ` (approval request ${approvalRequestId} left open)` : ''
      }`,
      `This action now requires an approval. Re-save the workflow in the editor to add the Approved and Rejected branches.${openRequest}`,
    );
  }
}

export class ApprovalRequestFailedError extends WorkflowOperatorError {
  constructor(approvalRequestId: string) {
    super(
      `Approval request ${approvalRequestId} was approved but the action failed when it ran`,
      'The action was approved, but it failed when it ran. Check the approval request, then revise the step.',
    );
  }
}

export class ApprovalRequestCanceledError extends WorkflowOperatorError {
  constructor(approvalRequestId: string) {
    super(
      `Approval request ${approvalRequestId} was canceled by its requester`,
      'The approval request of this step was canceled by its requester. Abort the run, or revise the step to submit the action again.',
    );
  }
}

export class ApprovalRequestGoneError extends WorkflowExecutorError {
  constructor(approvalRequestId: string) {
    super(
      `Approval request ${approvalRequestId} no longer exists`,
      'The approval request of this step no longer exists. Revise the step to submit the action again.',
    );
  }
}

// Approval-gated action whose approval request couldn't be filed — neither executed nor approved.
export class ApprovalRequestCreationError extends WorkflowExecutorError {
  constructor(actionName: string, cause?: unknown) {
    super(
      `Action "${actionName}" requires an approval, but the approval request could not be created`,
      'This action requires an approval, but the approval request could not be created. Please retry.',
    );
    this.cause = cause;
  }
}

export class ActionMayHaveRunError extends WorkflowExecutorError {
  constructor(actionName: string, outcomeUnknown: { message: string; cause?: unknown }) {
    super(
      `Action "${actionName}" got no answer from the agent: it may have run`,
      outcomeUnknown.message,
    );
    this.cause = outcomeUnknown.cause;
  }
}

export class RunStorePortError extends UnavailableError {
  constructor(operation: string, cause: unknown) {
    super(
      `Run store "${operation}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      'The step state could not be accessed. Please retry.',
    );
    this.cause = cause;
  }
}

export class NoRelationshipFieldsError extends WorkflowConfigurationError {
  constructor(collectionName: string) {
    super(
      `No relationship fields on record from collection "${collectionName}"`,
      'This record type has no relations configured in Forest Admin.',
    );
  }
}

export class RelatedRecordNotFoundError extends WorkflowOperatorError {
  constructor(collectionName: string, relationName: string) {
    super(
      `No related record found for relation "${relationName}" on collection "${collectionName}"`,
      'The related record could not be found. It may have been deleted.',
    );
  }
}

export class InvalidAIResponseError extends WorkflowExecutorError {
  constructor(message: string) {
    super(message, "The AI made an unexpected choice. Try rephrasing the step's prompt.");
  }
}

export class InvalidAiRequestError extends WorkflowConfigurationError {
  constructor(message: string) {
    super(message, 'Step configuration error — please contact your administrator.');
  }
}

// The three errors below stay unclassified on purpose. A name that doesn't resolve has two possible
// causes with opposite remedies -- a vague prompt (configuration) or the AI simply missing on a
// retryable call -- and the throw site cannot tell them apart. 'configuration' would assert the step
// can never succeed as configured, which a re-run may disprove. Their pinned counterpart is
// PinnedArgNotFoundError, where the name was fixed by the workflow and the kind is knowable.
export class RelationNotFoundError extends WorkflowExecutorError {
  constructor(name: string, collectionName: string) {
    super(
      `Relation "${name}" not found in collection "${collectionName}"`,
      "The AI selected a relation that doesn't exist on this record. Try rephrasing the step's prompt.",
    );
  }
}

export class FieldNotFoundError extends WorkflowExecutorError {
  constructor(name: string, collectionName: string) {
    super(
      `Field "${name}" not found in collection "${collectionName}"`,
      "The AI selected a field that doesn't exist on this record. Try rephrasing the step's prompt.",
    );
  }
}

// Something the step pinned in preRecordedArgs no longer resolves -- the collection changed under a
// saved workflow. Distinct from the Field/Action variants because the remedy is the opposite: the
// name was never the AI's to choose, so rephrasing the prompt cannot reach it. Editing the step can.
// One class for every pinned kind: the diagnosis differs, the thing the operator must do does not.
export class PinnedArgNotFoundError extends WorkflowConfigurationError {
  constructor(kind: 'field' | 'action', name: string, collectionName: string) {
    super(
      `Pinned ${kind} "${name}" not found in collection "${collectionName}"`,
      `The ${kind} pinned on this step no longer exists on this record. ` +
        'Edit the step to pick another one.',
    );
  }
}

export class RelationshipFieldNotUpdatableError extends WorkflowConfigurationError {
  constructor(fieldDisplayName: string, collectionName: string) {
    super(
      `Field "${fieldDisplayName}" in collection "${collectionName}" is a relationship`,
      `The "${fieldDisplayName}" field is a relationship, which this step can't update. ` +
        'Edit the step to pick another field.',
    );
  }
}

export class PendingFieldNotFoundError extends WorkflowConfigurationError {
  constructor(displayName: string, name: string, collectionName: string) {
    super(
      `Field "${name}" awaiting confirmation not found in collection "${collectionName}"`,
      `The "${displayName}" field this step was about to update no longer exists on this record.`,
    );
  }
}

export class FieldTypeMissingError extends WorkflowConfigurationError {
  constructor(name: string, collectionName: string) {
    super(
      `Field "${name}" in collection "${collectionName}" has no column type`,
      "This field can't be updated because its type is missing from the schema. " +
        'Contact your administrator if the problem persists.',
    );
  }
}

export class ActionNotFoundError extends WorkflowExecutorError {
  constructor(name: string, collectionName: string) {
    super(
      `Action "${name}" not found in collection "${collectionName}"`,
      "The AI selected an action that doesn't exist on this record. Try rephrasing the step's prompt.",
    );
  }
}

export class StepStateError extends WorkflowExecutorError {
  constructor(message: string) {
    super(message, 'An unexpected error occurred while processing this step.');
  }
}

// Bubbles from base-step-executor, which converts it to a step error — no step runs without an audit log.
export class ActivityLogCreationError extends WorkflowExecutorError {
  constructor(cause: unknown) {
    super(
      'Failed to create activity log',
      'Could not record this step in the audit log. Please try again, or contact your administrator if the problem persists.',
    );
    this.cause = cause;
  }
}

export class StepTimeoutError extends WorkflowExecutorError {
  constructor(timeoutS: number) {
    super(
      `Step execution exceeded timeout of ${timeoutS}s`,
      'The step took too long to complete. Please try again, or contact your administrator if the problem persists.',
    );
  }
}

// Bedrock rejects a model the region does not serve, or one the account/role cannot invoke. Both
// are configuration mistakes the operator can fix, but they only surface on the first AI step,
// where the generic message sends them to look at the workflow rather than at AI_MODEL and
// AWS_REGION. The provider's own sentence is the actionable part, so it is carried through — these
// AWS messages name the model and the reason, never a credential.
const AI_CONFIGURATION_ERROR_NAMES = ['ResourceNotFoundException', 'AccessDeniedException'];

// ValidationException is Bedrock's catch-all, and the exception object carries nothing to tell its
// two causes apart: a model id it does not serve (configuration — an AI_MODEL typo the allowlist
// cannot catch, since it validates the shape and not the existence) and a prompt too big for the
// model (not configuration — a large record on a model that works). Only the sentence separates
// them, so the match is narrow and the default is "not configuration": a reworded AWS message
// costs one classification, while a loose pattern would push an oversized prompt down the
// no-degrade path and stop a workflow a human could have finished by hand.
// Pinned against the live API by ai-proxy's bedrock.integration.test.ts, which turns red if AWS
// rewords this — the only way we learn before a customer does.
const BEDROCK_MODEL_IDENTITY_SENTENCE = /model identifier/i;

export function isAiConfigurationError(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: string; message?: string };

  if (name === 'ValidationException') return BEDROCK_MODEL_IDENTITY_SENTENCE.test(message ?? '');

  return AI_CONFIGURATION_ERROR_NAMES.includes(name ?? '');
}

export class AiModelUnusableError extends WorkflowConfigurationError {
  constructor(model: string, cause: Error) {
    super(
      `AI model "${model}" cannot be invoked: ${cause.message}`,
      // The provider's sentence stays out of userMessage: an AccessDeniedException spells out the
      // caller's IAM role ARN and AWS account id, which would then sit in the Forest UI and the
      // audit trail for every reader of the run. It is in the technical message, for ops logs.
      `The configured AI model "${model}" was refused by the provider (${cause.name}). ` +
        'See the executor logs for the provider’s own message.',
    );
    this.cause = cause;
  }
}

// Thrown when the AI provider does not respond within the configured timeout — distinct from
// StepTimeoutError so we can surface a provider-specific message and tune the AI timeout
// independently of the step timeout (AI hangs are common; record fetches are not).
export class AiInvokeTimeoutError extends WorkflowExecutorError {
  constructor(timeoutS: number) {
    super(
      `AI provider did not respond within ${timeoutS}s`,
      'The AI provider did not respond in time. Please try again, or contact your administrator if the problem persists.',
    );
  }
}

// Wraps any AI-call failure (timeout, outage, malformed/missing tool call, out-of-range pick) so
// handlers degrade to the Manual path. Caught internally — never HTTP-mapped; not exported from index.
export class AiAssistUnavailableError extends WorkflowExecutorError {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super('AI assistance unavailable');
    this.reason = reason;
  }
}

export class NoMcpToolsError extends WorkflowExecutorError {
  constructor(requestedMcpServerId: string) {
    super(
      `No MCP tools available for mcpServerId="${requestedMcpServerId}"`,
      'Tools could not be loaded for the targeted server. Please try again, or contact your administrator if the problem persists.',
    );
  }
}

export class McpToolsNotAllowedError extends WorkflowConfigurationError {
  constructor(mcpServerId: string, missingTools: string[]) {
    const names = missingTools.join(', ');
    super(
      `No loaded MCP tool is allowed for mcpServerId="${mcpServerId}": ${names}`,
      `None of the tools this step is allowed to use are available on its server: ${names}.`,
    );
  }
}

export class McpToolNotFoundError extends WorkflowExecutorError {
  constructor(name: string) {
    super(
      `MCP tool "${name}" not found`,
      "The AI selected a tool that doesn't exist. Try rephrasing the step's prompt.",
    );
  }
}

export class McpToolCallLimitError extends WorkflowExecutorError {
  constructor(limit: number) {
    super(
      `AI asked for more than ${limit} MCP tool calls in one step`,
      `The AI needed more than ${limit} tool calls to complete this step. Try narrowing the step's prompt.`,
    );
  }
}

export class AgentPortError extends WorkflowExecutorError {
  readonly httpStatus?: number;

  constructor(
    operation: string,
    cause: unknown,
    agentMessage?: string,
    { retryable = true }: { retryable?: boolean } = {},
  ) {
    const causeText = cause instanceof Error ? cause.message : String(cause);

    super(
      `Agent port "${operation}" failed: ${causeText}${
        agentMessage ? ` | agent error: ${agentMessage}` : ''
      }`,
      retryable
        ? 'An error occurred while accessing your data. Please try again.'
        : 'An error occurred while accessing your data.',
    );
    this.cause = cause;

    if (cause instanceof AgentCallError) this.httpStatus = cause.httpStatus;
  }
}

export type SegmentReadFailureKind = 'forbidden' | 'unreachable' | 'overloaded' | 'failed';

export class SegmentReadError extends Error {
  readonly cause: unknown;
  readonly failure: SegmentReadFailureKind;
  readonly httpStatus?: number;
  readonly agentDetail?: string;

  constructor(
    operation: string,
    cause: unknown,
    details: {
      failure: SegmentReadFailureKind;
      httpStatus?: number;
      agentDetail?: string;
      agentMessage?: string;
    },
  ) {
    const causeText = cause instanceof Error ? cause.message : String(cause);

    super(
      `Agent port "${operation}" failed: ${causeText}${
        details.agentMessage ? ` | agent error: ${details.agentMessage}` : ''
      }`,
    );
    this.name = 'SegmentReadError';
    this.cause = cause;
    this.failure = details.failure;
    this.httpStatus = details.httpStatus;
    this.agentDetail = details.agentDetail;
  }
}

// Invariant guard: the agent port reads a collection's schema (for its primary keys) from the
// cache, which the executor must populate via getCollectionSchema before any record access.
export class SchemaNotCachedError extends WorkflowExecutorError {
  constructor(collectionName: string) {
    super(
      `Collection schema for "${collectionName}" was not loaded before access — call getCollectionSchema first`,
      'An error occurred while accessing your data. Please try again.',
    );
  }
}

export class WorkflowPortError extends UnavailableError {
  constructor(operation: string, cause: unknown) {
    super(
      `Workflow port "${operation}" failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      "This step couldn't be completed. Please try again, and contact your administrator if the problem continues.",
    );
    this.cause = cause;
  }
}

export class AiModelPortError extends WorkflowExecutorError {
  constructor(operation: string, cause: unknown) {
    super(
      `AI model "${operation}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      'The AI service is unavailable. Please try again or contact your administrator.',
    );
    this.cause = cause;
  }
}

export class McpToolInvocationError extends WorkflowExecutorError {
  constructor(toolName: string, cause: unknown) {
    super(
      `MCP tool "${toolName}" invocation failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      'The tool failed to execute. Please try again or contact your administrator.',
    );
    this.cause = cause;
  }
}

// The connector's provider refused its credentials: the provider's message tells an admin what to fix.
export class McpCredentialsRefusedError extends WorkflowConfigurationError {
  constructor(toolName: string, cause: Error) {
    super(`MCP tool "${toolName}" invocation failed: ${cause.message}`, cause.message);
    this.cause = cause;
  }
}

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

// Carries the typed pause reason so the step executor can emit an awaiting-input outcome (and the
// orchestrator/front can prompt the user to reconnect) instead of a generic error.
export class OAuthReauthRequiredError extends WorkflowExecutorError {
  readonly awaitingInputReason: AwaitingInputReason;

  constructor(
    mcpServerId: string,
    awaitingInputReason: AwaitingInputReason = 'needs-oauth-reauth',
  ) {
    super(
      `OAuth re-authentication required for mcpServerId="${mcpServerId}"`,
      'This tool needs to be reconnected before it can run. Please re-authorize it and try again.',
    );
    this.awaitingInputReason = awaitingInputReason;
  }
}

// Transient refresh failure (network error, 5xx, malformed response). Surfaces as a retryable step
// error rather than a re-auth pause — re-authenticating would not fix a temporarily unreachable endpoint.
export class OAuthRefreshError extends WorkflowExecutorError {
  constructor(message: string, cause?: unknown) {
    super(
      `OAuth token refresh failed: ${message}`,
      'Could not refresh the connection to this tool. Please try again.',
    );
    if (cause !== undefined) this.cause = cause;
  }
}

// The token endpoint rejected the refresh token (RFC 6749 invalid_grant). Internal control-flow
// signal: the token service catches it to drive the re-read + single-retry, then converts a genuine
// failure into OAuthReauthRequiredError.
export class OAuthInvalidGrantError extends WorkflowExecutorError {
  constructor(detail?: string) {
    super(`OAuth refresh token rejected${detail ? `: ${detail}` : ''}`);
  }
}

// The token endpoint is where the executor POSTs the refresh grant (with client credentials), so an
// unconstrained value is an SSRF vector. A rejected one fails closed (terminal) before any network
// call, rather than letting an authenticated caller aim the executor at an internal address.
export class InvalidTokenEndpointError extends WorkflowExecutorError {
  constructor(reason: string) {
    super(
      `Invalid OAuth token endpoint: ${reason}`,
      'This tool is misconfigured (invalid token endpoint). Contact your administrator.',
    );
  }
}

// Boundary error — the deposit endpoint maps it to a typed HTTP response so the frontend can tell
// an operator to provision the key, not a generic or re-consent failure.
export class ExecutorEncryptionKeyMissingError extends Error {
  readonly code = 'executor_encryption_key_missing';

  constructor() {
    super('FOREST_EXECUTOR_ENCRYPTION_KEY is not set');
    this.name = 'ExecutorEncryptionKeyMissingError';
  }
}

// Run lifecycle/access errors raised by the Runner. Each extends a domain category, so toHttpError
// maps them by category (404/409/403) — no per-error HTTP binding.
export class RunNotFoundError extends NotFoundError {
  constructor(runId: string, cause?: unknown) {
    super(`Run "${runId}" not found or unavailable`, 'Run not found or unavailable');
    if (cause !== undefined) this.cause = cause;
  }
}

export class UserMismatchError extends AccessDeniedError {
  // The bearer/owner ids stay in the technical `message` (logged via the cause) but NOT in the
  // userMessage — the HTTP body must never leak who owns a run.
  constructor(runId: string, bearerUserId: number, ownerUserId: number) {
    super(
      `User ${bearerUserId} not authorized for run "${runId}" (owned by user ${ownerUserId})`,
      'You are not authorized to access this run.',
    );
  }
}

// Stays uncategorized: it maps to 400 (see toHttpError) rather than a category status. Kept as a
// distinct class so toHttpError can flag it as expected churn (a double trigger isn't log-worthy).
export class RunAlreadyInFlightError extends WorkflowExecutorError {
  constructor(runId: string) {
    super(`Run "${runId}" is already being processed`, 'This step is already running.');
  }
}

export class PendingDataNotFoundError extends Error {
  constructor(runId: string, stepIndex: number) {
    super(`Step ${stepIndex} in run "${runId}" not found or has no pending data`);
    this.name = 'PendingDataNotFoundError';
  }
}

// Minimal mirror of ZodIssue — avoids importing Zod types into errors.ts.
export interface ValidationIssue {
  path: (string | number)[];
  message: string;
  code: string;
}

export class InvalidPendingDataError extends WorkflowExecutorError {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super('Invalid pending data', 'The request body is invalid.');
    this.issues = issues;
  }
}

export class InvalidPreRecordedArgsError extends WorkflowConfigurationError {
  constructor(detail: string) {
    super(`Invalid pre-recorded args: ${detail}`, 'The pre-configured step parameters are invalid');
  }
}

export class MissingPreRecordedValueError extends WorkflowConfigurationError {
  constructor(fieldDisplayName: string) {
    super(
      `Missing pre-recorded value for field "${fieldDisplayName}"`,
      `No value is set for the "${fieldDisplayName}" field on this step. ` +
        'Edit the step to set one.',
    );
  }
}

export class InvalidPreRecordedValueError extends WorkflowConfigurationError {
  constructor(fieldDisplayName: string, reason: string) {
    super(
      `Invalid pre-recorded value for field "${fieldDisplayName}": ${reason}`,
      `The value set on this step can't be written to the "${fieldDisplayName}" field. ` +
        'Edit the step to set a valid value.',
    );
  }
}

export interface InvalidConfirmedField {
  displayName: string;
  reason: string;
}

export class InvalidConfirmedValueError extends WorkflowOperatorError {
  readonly invalidFields: InvalidConfirmedField[];

  constructor(invalidFields: InvalidConfirmedField[]) {
    const names = invalidFields.map(({ displayName }) => `"${displayName}"`).join(', ');

    super(
      invalidFields
        .map(({ displayName, reason }) => `Invalid value for field "${displayName}": ${reason}`)
        .join('; '),
      invalidFields.length === 1
        ? `The value entered for ${names} isn't valid for this field. Please review it and try again.`
        : `The values entered for ${names} aren't valid for these fields. Please review them and try again.`,
    );
    this.invalidFields = invalidFields;
  }
}

// A "Related to" / "On record" source step ran but loaded no record, so the step that uses it has
// no source to act on ("no source record"). Distinct from a bad config — the
// user can continue without. Wording is step-type-neutral (shared by load-related and trigger-action).
// The kind comes from the throw site: only there is it known whether a candidate was on offer.
// A Multiple source loaded an empty list: what its records are called, and whether a Sub-workflow
// call, rather than the failing step itself, was to run once for each.
export type EmptySourceList = { recordsName?: string; forCall?: boolean };

function emptyListMessage(sourceTitle: string | undefined, list: EmptySourceList): string {
  const source = sourceTitle ? `"${sourceTitle}"` : 'Its source step';
  const runner = list.forCall ? 'the Sub-workflow that runs once for each' : 'this step';

  return `${source} loaded no ${list.recordsName ?? 'records'}, so ${runner} has none to run for.`;
}

export class SourceRecordMissingError extends WorkflowExecutorError {
  readonly emptyList?: EmptySourceList;

  constructor(
    sourceTitle?: string,
    options: {
      errorKind?: ErrorKind;
      errorSourceStepIndex?: number;
      emptyList?: EmptySourceList;
    } = {},
  ) {
    const from = sourceTitle ? `"${sourceTitle}"` : 'its source step';
    super(
      `Source step ${from} loaded no record`,
      options.emptyList
        ? emptyListMessage(sourceTitle, options.emptyList)
        : `This step uses ${from} as its source, but that step didn't load any record.`,
    );
    this.errorKind = options.errorKind ?? this.errorKind;
    this.errorSourceStepIndex = options.errorSourceStepIndex;
    this.emptyList = options.emptyList;
  }
}

// One level of fan-out only: the editor and the orchestrator refuse it too, so only a hand-edited
// or stale workflow gets here.
export class MultipleOnPerRecordSourceError extends WorkflowConfigurationError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'This step';
    super(
      `Load Related Record ${step} is set to Multiple on a source that already runs once per record`,
      `${step} loads multiple records from a source that already runs once per record. Set it to "Single record".`,
    );
  }
}

export class MissingConditionQuantifierError extends WorkflowConfigurationError {
  constructor(option: string, fieldName: string) {
    super(
      `Condition on "${fieldName}" for option "${option}" reads per-record data without a quantifier`,
      `The option "${option}" reads "${fieldName}" from a step that runs once per record without saying whether any, every or no record must match. Reconfigure this decision step.`,
    );
  }
}

export class PerRecordSubWorkflowEndConditionError extends WorkflowConfigurationError {
  constructor(option: string, sourceStepId: string) {
    super(
      `Condition for option "${option}" reads the End of Sub-workflow step "${sourceStepId}", which ran once per record`,
      `The option "${option}" reads the End of a Sub-workflow step that runs once for each record, so it reached several Ends. A decision cannot read them yet. Reconfigure this decision step.`,
    );
  }
}

export class RecordNotOfferedError extends WorkflowExecutorError {
  constructor(recordId: string) {
    super(
      `Record "${recordId}" was not among the candidates offered`,
      'A record picked is not among those this step offered. Pick the records again.',
    );
  }
}

// The write-ahead marker was still set: the change was cut off after it started, by a restart or
// the step timeout, so it may have landed and running it again could apply it twice.
export class RecordChangeInterruptedError extends WorkflowExecutorError {
  constructor() {
    super(
      'Record change was cut off after it started',
      'The change on this record was cut off after it started and may already be applied. Check the record before you retry.',
    );
  }
}

// Not SourceRecordMissingError: the source loaded several records and the call carries no record
// index, as from an orchestrator that opens one call only, so the remedy is the Sub-workflow step.
export class SourceLoadsSeveralRecordsError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call pins ${step}, which loads several records`,
      `The Sub-workflow step that called this workflow takes its record from ${step}, which loads several records. Set its record to a step that loads one.`,
    );
  }
}

// A call opened once per record names its record by position, so a position past the records the
// Multiple step loaded means the call no longer matches that step.
export class CallRecordNotLoadedError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call's record index is past the records ${step} loaded`,
      `The Sub-workflow step that called this workflow runs once for each record of ${step}, but this run's record is not among the records it loaded. Revise ${step} to load them again.`,
    );
  }
}

// A Sub-workflow runs once per record only on the Multiple step itself: a step loading one record
// per record of it may have found none for some, leaving those calls without a record.
export class SourceRunsOncePerRecordError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call pins ${step}, which runs once per record`,
      `The Sub-workflow step that called this workflow takes its record from ${step}, which runs once for each record of a Multiple step. Set its record to a step that loads one record.`,
    );
  }
}

// Not SourceRecordMissingError: a record was found and it is the wrong one, so the remedy is the
// calling Sub-workflow step rather than anything in this workflow.
export class SourceRecordCollectionMismatchError extends WorkflowCallSiteError {
  constructor(recordCollectionName: string, calledWorkflowCollectionName: string) {
    super(
      `Source record is from ${recordCollectionName}, but the called workflow runs on ${calledWorkflowCollectionName}`,
      `This workflow runs on ${calledWorkflowCollectionName}, but the step that called it sent a record from ${recordCollectionName}. Set the record on the Sub-workflow step in the calling workflow.`,
    );
  }
}

// Raised on the called workflow's step, whose configuration is correct, so the message points at
// the Sub-workflow step that set the pin instead.
export class SourceRecordStepNotReachedError extends WorkflowCallSiteError {
  constructor(pinnedStepId: string) {
    super(
      `Sub-workflow call pins step "${pinnedStepId}", which did not run before the call`,
      'The Sub-workflow step that called this workflow takes its record from a step that did not run before it. Change the record on that Sub-workflow step.',
    );
  }
}

export class RelationPathEmptyError extends WorkflowOperatorError {
  constructor(
    stepTitle: string | undefined,
    recordName: string,
    pathLabel: string,
    readonly targetCollectionName?: string,
  ) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    super(
      `No record at relation path ${pathLabel}`,
      `Couldn't run ${step}: no ${recordName} was found at ${pathLabel}.`,
    );
  }
}

export class RelationPathSourceEmptyError extends WorkflowOperatorError {
  constructor(
    stepTitle: string | undefined,
    sourceTitle: string,
    collectionDisplayName: string | undefined,
    readonly targetCollectionName?: string,
  ) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    const loaded = collectionDisplayName ?? 'record';
    super(
      `Source step "${sourceTitle}" of a relation path loaded no record`,
      `Couldn't run ${step}: "${sourceTitle}" didn't load a ${loaded}.`,
    );
  }
}

export class CollectionAccessDeniedError extends WorkflowConfigurationError {
  constructor(stepTitle: string | undefined, collectionDisplayName: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    super(
      `Access denied to collection ${collectionDisplayName} on a relation path`,
      `Couldn't run ${step}: the user running this workflow can't access ${collectionDisplayName}.`,
    );
  }
}

// Boundary error — surfaces from Runner.start() and is caught at the CLI/HTTP layer, not by step executors.
export class AgentProbeError extends Error {
  // Manual `cause` assignment: our ES2020 TS target doesn't type the native Error `cause` option.
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(`Agent probe failed: ${message}`);
    this.name = 'AgentProbeError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

// Boundary error — the automation poller drops the inbox for this cycle; never reaches a step
// executor. The server answers 404 both for an inbox that is gone and for one it currently refuses
// to serve (disabled, or degraded), so the poller must not treat it as permanent: the next config
// poll is what decides whether the inbox comes back.
export class AutomatedInboxGoneError extends Error {
  readonly inboxId: string;
  readonly operation: string;
  readonly detail?: string;

  constructor(inboxId: string, operation: string, detail?: string) {
    super(`Automated inbox "${inboxId}" is no longer served by the orchestrator`);
    this.name = 'AutomatedInboxGoneError';
    this.inboxId = inboxId;
    this.operation = operation;
    this.detail = detail;
  }
}

// Boundary error — the orchestrator broke the listing's wire contract; ends the poll cycle, never
// reaches a step executor.
export class UnreadableAutomatedInboxListingError extends Error {
  readonly cause: z.ZodError;

  constructor(forestServerUrl: string, zodError: z.ZodError) {
    super(`Unreadable automated inbox listing from ${forestServerUrl}: ${zodError.message}`);
    this.name = 'UnreadableAutomatedInboxListingError';
    this.cause = zodError;
  }
}

export class SegmentRecordIdMissingError extends Error {
  constructor(collectionName: string) {
    super(
      `The agent returned a "${collectionName}" record with no id while reading an automated ` +
        `inbox's segment`,
    );
    this.name = 'SegmentRecordIdMissingError';
  }
}

export class CompositeRecordIdMismatchError extends Error {
  constructor(recordId: string, expectedParts: number) {
    super(
      `Record id "${recordId}" does not split into the ${expectedParts} primary key parts the ` +
        `collection declares`,
    );
    this.name = 'CompositeRecordIdMismatchError';
  }
}

export class UnsupportedStepTypeError extends WorkflowExecutorError {
  constructor(stepType: string) {
    super(
      `Step type "${stepType}" is not supported by the executor`,
      'This step type is not yet supported.',
    );
  }
}

export class RecordIdSerializationError extends WorkflowExecutorError {
  constructor(reason: string) {
    super(reason, 'A record identifier contains an unsupported character and cannot be processed.');
  }
}

export class InvalidStepDefinitionError extends WorkflowExecutorError {
  constructor(detail: string) {
    super(
      `Invalid step definition: ${detail}`,
      'The workflow step configuration is invalid. Please check the workflow designer.',
    );
  }
}

export class HydrationFailedError extends WorkflowExecutorError {
  constructor(detail: string) {
    super(
      `Failed to hydrate run: ${detail}`,
      'This workflow run could not be prepared for execution. Please contact support.',
    );
  }
}

// Thrown when zod validation fails on a domain object produced internally (e.g. by the
// run-to-pending-step mapper). Distinct from InvalidStepDefinitionError (which flags wire-format
// bugs coming from the orchestrator) so the two can be triaged separately in Sentry.
export class DomainValidationError extends WorkflowExecutorError {
  readonly issues: ReadonlyArray<{ path: string; message: string }>;

  constructor(runId: number, zodError: z.ZodError) {
    const issues = zodError.issues.map(i => ({
      path: i.path.join('.') || '(root)',
      message: i.message,
    }));
    const summary = issues.length
      ? issues.map(i => `${i.path}: ${i.message}`).join('; ')
      : '(no zod issues reported — unexpected empty ZodError)';

    super(
      `Run ${runId} mapper produced invalid AvailableStepExecution — ${summary}`,
      'Internal validation error occurred while preparing the step. Please contact support.',
    );
    this.cause = zodError;
    this.issues = issues;
  }
}

// The fields of a step outcome an error sets. Every executor spreads this, so none can drop one.
export function toErrorOutcome(error: WorkflowExecutorError) {
  return {
    error: error.userMessage,
    ...(error.errorKind !== undefined && { errorKind: error.errorKind }),
    ...(error.errorSourceStepIndex !== undefined && {
      errorSourceStepIndex: error.errorSourceStepIndex,
    }),
  };
}

// Carries MalformedRunInfo so the Runner can report the run without re-parsing the message.
export class MalformedRunError extends WorkflowExecutorError {
  readonly info: MalformedRunInfo;

  constructor(info: MalformedRunInfo) {
    super(info.technicalMessage, info.userMessage);
    this.info = info;
  }
}
