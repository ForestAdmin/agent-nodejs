import type { SegmentReadFailureKind } from '../errors';

import {
  ActionOutcomeUnknownError,
  AgentCallError,
  AgentHttpError,
  ActionFormValidationError as ClientActionFormValidationError,
  ActionRequiresApprovalError as ClientActionRequiresApprovalError,
  ApprovalRequestCreationError as ClientApprovalRequestCreationError,
} from '@forestadmin/agent-client';

import {
  ActionFormValidationError,
  ActionMayHaveRunError,
  ActionRequiresApprovalError,
  AgentPortError,
  ApprovalRequestCreationError,
  SegmentReadError,
} from '../errors';

const AGENT_ERROR_MESSAGE_MAX_LENGTH = 500;

export function flattenAgentMessage(detail: string): string {
  const flat = Array.from(detail.slice(0, AGENT_ERROR_MESSAGE_MAX_LENGTH * 4), char =>
    char < ' ' || (char >= '\u007f' && char <= '\u009f') ? ' ' : char,
  )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

  return flat.length > AGENT_ERROR_MESSAGE_MAX_LENGTH
    ? `${flat.slice(0, AGENT_ERROR_MESSAGE_MAX_LENGTH)}…`
    : flat;
}

export function agentErrorDetail(cause: unknown): string | undefined {
  const detail = cause instanceof AgentHttpError ? cause.detail : undefined;

  return detail ? flattenAgentMessage(detail) : undefined;
}

function agentErrorMessage(cause: unknown): string | undefined {
  return cause instanceof AgentHttpError && cause.status >= 500
    ? agentErrorDetail(cause)
    : undefined;
}

export function agentPortError(operation: string, cause: unknown): AgentPortError {
  return new AgentPortError(operation, cause, agentErrorMessage(cause), {
    retryable: cause instanceof AgentCallError && cause.retryable,
  });
}

export function classifyAgentFailure(cause: unknown): {
  failure: SegmentReadFailureKind;
  httpStatus?: number;
} {
  if (!(cause instanceof AgentCallError)) return { failure: 'failed' };

  const { kind, httpStatus } = cause;
  const failure = kind === 'timeout' ? 'unreachable' : kind;

  return { failure, ...(httpStatus !== undefined && { httpStatus }) };
}

export function segmentReadError(operation: string, cause: unknown): SegmentReadError {
  return new SegmentReadError(operation, cause, {
    ...classifyAgentFailure(cause),
    agentDetail: agentErrorDetail(cause),
    agentMessage: agentErrorMessage(cause),
  });
}

// agent-client keeps the agent's own wording as the message only when the body had one; otherwise
// the message is its generic fallback and unstructuredCause holds the raw response.
export function backendRefusalMessage(cause: unknown): string | undefined {
  let detail: string | undefined;

  if (cause instanceof ClientActionFormValidationError) {
    detail = cause.unstructuredCause ? undefined : cause.message;
  } else if (cause instanceof AgentHttpError) {
    detail = cause.detail;
  }

  return detail ? flattenAgentMessage(detail) : undefined;
}

// Re-wrap agent-client's semantic action error into the executor's domain error (carries userMessage
// + drives the step fallback). Anything else stays raw → AgentPortError = step error.
export function mapActionExecutionError(action: string, cause: unknown): unknown {
  if (cause instanceof ClientActionRequiresApprovalError) {
    return new ActionRequiresApprovalError(action, cause.roleIdsAllowedToApprove);
  }

  if (cause instanceof ClientActionFormValidationError) {
    return new ActionFormValidationError(action, cause, backendRefusalMessage(cause));
  }

  if (cause instanceof ClientApprovalRequestCreationError) {
    return new ApprovalRequestCreationError(action, cause);
  }

  if (cause instanceof ActionOutcomeUnknownError) {
    return new ActionMayHaveRunError(action, cause);
  }

  return cause;
}
