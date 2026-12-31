import type {
  ServerExecutionStatus,
  ServerStepHistoryUpdate,
  ServerUpdateStepRequest,
} from './server-types';
import type { StepOutcome } from '../types/validated/step-outcome';

function toExecutionStatus(outcome: StepOutcome): ServerExecutionStatus {
  if (outcome.status === 'error') {
    // Joi.string().required() on the server rejects empty strings — fall back
    // so an executor that produces error='' doesn't trigger an infinite re-dispatch.
    return { type: 'error', message: outcome.error || 'Unknown error' };
  }

  if (outcome.status === 'awaiting-input') {
    return { type: 'awaiting-input' };
  }

  return { type: 'success' };
}

// Write to `context` so the round-trip with run-to-available-step-mapper stays ISO (reverse mapper
// reads status/error/selectedOption from ServerStepHistory.context).
export default function toUpdateStepRequest(
  runId: string,
  outcome: StepOutcome,
  options?: { clearsError?: boolean },
): ServerUpdateStepRequest {
  const context: Record<string, unknown> = { status: outcome.status };

  // The orchestrator merges each report into the context the error left, and keeps a null where
  // it drops an undefined key, so only a null clears it. A new error sets its own fields below.
  if (options?.clearsError) {
    context.error = null;
    context.errorKind = null;
    context.errorSourceStepIndex = null;
  }

  if (outcome.error !== undefined) context.error = outcome.error;
  if (outcome.errorKind !== undefined) context.errorKind = outcome.errorKind;

  // Index 0 is a real step, so this cannot be a truthiness check.
  if (outcome.errorSourceStepIndex !== undefined) {
    context.errorSourceStepIndex = outcome.errorSourceStepIndex;
  }

  if (outcome.type === 'condition' && outcome.selectedOption !== undefined) {
    context.selectedOption = outcome.selectedOption;
  }

  if (outcome.type === 'guidance' && outcome.selectedOptions !== undefined) {
    context.selectedOptions = outcome.selectedOptions;
    context.generatedByAi = outcome.generatedByAi;
  }

  if (outcome.type === 'record') {
    const {
      approvalRequest,
      approvalRequests,
      actionTarget,
      awaitingInputReason,
      selectedOption,
      approverId,
    } = outcome;

    if (approvalRequest !== undefined) context.approvalRequest = approvalRequest;
    if (approvalRequests !== undefined) context.approvalRequests = approvalRequests;
    if (actionTarget !== undefined) context.actionTarget = actionTarget;
    if (awaitingInputReason !== undefined) context.awaitingInputReason = awaitingInputReason;
    if (selectedOption !== undefined) context.selectedOption = selectedOption;
    if (approverId !== undefined) context.approverId = approverId;
  }

  if (outcome.type === 'record' && outcome.loadedRecordCount !== undefined) {
    context.loadedRecordCount = outcome.loadedRecordCount;
  }

  if (outcome.type === 'record' && outcome.skippedForNoRecord) {
    context.skippedForNoRecord = true;
  }

  if (outcome.type === 'mcp' && outcome.awaitingInputReason !== undefined) {
    context.awaitingInputReason = outcome.awaitingInputReason;
  }

  if (outcome.type === 'named-outcome') {
    const { selectedOption, awaitingInputReason, wakeAt } = outcome;

    if (selectedOption !== undefined) context.selectedOption = selectedOption;
    if (awaitingInputReason !== undefined) context.awaitingInputReason = awaitingInputReason;
    if (wakeAt !== undefined) context.wakeAt = wakeAt;
  }

  const attributes: ServerStepHistoryUpdate = {
    done: outcome.status !== 'awaiting-input',
    context,
  };

  return {
    runId: Number(runId),
    stepUpdate: { stepIndex: outcome.stepIndex, attributes },
    executionStatus: toExecutionStatus(outcome),
  };
}
