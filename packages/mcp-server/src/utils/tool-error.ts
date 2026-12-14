import type { Logger } from '../server';
import type { HttpError } from '@forestadmin/forestadmin-client';

import {
  ActionOutcomeUnknownError,
  AgentCallError,
  AgentHttpError,
} from '@forestadmin/agent-client';
import { ActivityLogBlockedError } from '@forestadmin/forestadmin-client';

import parseAgentError from './error-parser';
import { withOriginalError } from './tool-error-class';
import { carriesTransportDetail } from './workflow-error';

/**
 * Sent instead of the cause when a write is blocked by an audit failure whose message carries
 * transport detail. Retrying is safe advice here, unlike a failure of the operation itself: the
 * operation was refused before it ran, so nothing has happened yet.
 */
export const AUDIT_UNAVAILABLE_MESSAGE =
  'Forest could not be reached to write the audit trail, so the operation was not performed. ' +
  'This is a temporary server-side failure — retry later, and report it to your Forest ' +
  'administrator if it persists.';

const BLOCKED_OPERATION_MESSAGE =
  'The activity log could not be written, so the operation was not performed';

const DROPPED_AUDIT_MESSAGE =
  'Failed to create activity log: the server returned no activity log id. ' +
  'Blocking the operation to preserve the audit trail.';

const LOGGED_DETAIL_MAX = 500;

const AGENT_TIMEOUT_MESSAGE = 'The agent did not answer in time.';

const AGENT_UNREACHABLE_MESSAGE = 'The agent could not be reached.';

const AGENT_NO_ANSWER_MESSAGE = 'The agent gave no answer.';

const MAY_HAVE_RUN_ADVICE =
  'The request was sent, so it may have run. Check whether it did before running it again.';

// A failure without an HTTP answer names the host and port it tried; the model gets the kind only.
function unansweredMessageOf(error: AgentCallError): string | undefined {
  if (error instanceof ActionOutcomeUnknownError || error.httpStatus !== undefined) {
    return undefined;
  }

  switch (error.kind) {
    case 'timeout':
      return AGENT_TIMEOUT_MESSAGE;
    case 'unreachable':
      return AGENT_UNREACHABLE_MESSAGE;
    default:
      return undefined;
  }
}

function agentCallMessageOf(error: AgentCallError, isWrite: boolean): string | undefined {
  if (error instanceof ActionOutcomeUnknownError) return error.message;

  if (isWrite && error.mayHaveRun) {
    const unanswered = error.kind === 'timeout' ? AGENT_TIMEOUT_MESSAGE : AGENT_NO_ANSWER_MESSAGE;

    return `${unanswered} ${MAY_HAVE_RUN_ADVICE}`;
  }

  return unansweredMessageOf(error);
}

function messageOf(error: unknown, isWrite: boolean): string {
  return (
    (error instanceof AgentCallError && agentCallMessageOf(error, isWrite)) ||
    parseAgentError(error) ||
    (error instanceof Error ? error.message : String(error))
  );
}

function logAgentCallFailure(error: AgentCallError, logger: Logger): void {
  if (error instanceof ActionOutcomeUnknownError) {
    logger('Warn', `Action execute got no answer: ${error.cause.message}`);

    return;
  }

  if (unansweredMessageOf(error)) {
    logger('Warn', `Agent call failed without an answer: ${error.message}`);
  } else if (error instanceof AgentHttpError && error.status >= 500) {
    const detail = (error.detail ?? error.responseText)?.slice(0, LOGGED_DETAIL_MAX);
    logger('Warn', `Agent answered HTTP ${error.status}: ${detail || 'no detail'}`);
  }
}

export type ErrorEnhancer = (parsedMessage: string, originalError: unknown) => Promise<string>;

function blockedOperationMessage(error: ActivityLogBlockedError): string {
  if (error.reason === 'dropped') return DROPPED_AUDIT_MESSAGE;
  if (carriesTransportDetail(error.cause)) return AUDIT_UNAVAILABLE_MESSAGE;

  return `${BLOCKED_OPERATION_MESSAGE}: ${(error.cause as HttpError).message}`;
}

/**
 * The caller is a model: an agent error is reduced to its readable detail, and an audit failure
 * never carries the Forest server URL, an internal host:port or a TLS chain into its context.
 */
export default async function toToolError(
  error: unknown,
  {
    logger,
    errorEnhancer,
    isWrite = false,
  }: { logger: Logger; errorEnhancer?: ErrorEnhancer; isWrite?: boolean },
): Promise<unknown> {
  if (error instanceof ActivityLogBlockedError) {
    return withOriginalError(new Error(blockedOperationMessage(error)), error);
  }

  if (error instanceof AgentCallError) logAgentCallFailure(error, logger);

  let errorMessage = messageOf(error, isWrite);

  if (errorEnhancer) {
    try {
      errorMessage = await errorEnhancer(errorMessage, error);
    } catch (enhancerError) {
      logger(
        'Warn',
        `Error enhancement failed (using original error message): ${
          enhancerError instanceof Error ? enhancerError.message : String(enhancerError)
        }`,
      );
    }
  }

  return withOriginalError(new Error(errorMessage), error);
}
