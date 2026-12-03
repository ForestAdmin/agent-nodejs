import type { Logger } from '../ports/logger-port';

import {
  AgentCallError,
  AgentHttpError,
  InProcessStreamingUnsupportedError,
} from '@forestadmin/agent-client';

import { BffHttpError } from './bff-http-error';
import { streamingUnsupported } from './bff-local-errors';

const TYPE_INVALID_REQUEST = 'invalid_request';
const TYPE_VALIDATION_ERROR = 'validation_error';
const TYPE_UNAUTHORIZED = 'unauthorized';
const TYPE_FORBIDDEN = 'forbidden';
const TYPE_NOT_FOUND = 'not_found';
const TYPE_UNPROCESSABLE = 'unprocessable_entity';
const TYPE_TOO_MANY_REQUESTS = 'too_many_requests';
const TYPE_NETWORK_ERROR = 'network_error';
const TYPE_AGENT_TIMEOUT = 'agent_timeout';
const TYPE_AGENT_UNAVAILABLE = 'agent_unavailable';

type BffErrorType =
  | typeof TYPE_INVALID_REQUEST
  | typeof TYPE_VALIDATION_ERROR
  | typeof TYPE_UNAUTHORIZED
  | typeof TYPE_FORBIDDEN
  | typeof TYPE_NOT_FOUND
  | typeof TYPE_UNPROCESSABLE
  | typeof TYPE_TOO_MANY_REQUESTS
  | typeof TYPE_NETWORK_ERROR
  | typeof TYPE_AGENT_TIMEOUT
  | typeof TYPE_AGENT_UNAVAILABLE;

const DEFAULT_NETWORK_MESSAGE = 'The agent could not be reached';
const DEFAULT_TIMEOUT_MESSAGE = 'The agent did not respond in time';
const DEFAULT_UNAVAILABLE_MESSAGE = 'The agent is unavailable';
const DEFAULT_ERROR_MESSAGE = 'Unexpected error';

export const AGENT_ERROR_TYPE_MAP: Record<string, BffErrorType> = {
  ValidationError: TYPE_VALIDATION_ERROR,
  BadRequestError: TYPE_INVALID_REQUEST,
  UnauthorizedError: TYPE_UNAUTHORIZED,
  ForbiddenError: TYPE_FORBIDDEN,
  NotFoundError: TYPE_NOT_FOUND,
  UnprocessableError: TYPE_UNPROCESSABLE,
  TooManyRequestsError: TYPE_TOO_MANY_REQUESTS,
};

const FALLBACK_TYPE_BY_STATUS: Record<number, BffErrorType> = {
  400: TYPE_INVALID_REQUEST,
  401: TYPE_UNAUTHORIZED,
  403: TYPE_FORBIDDEN,
  404: TYPE_NOT_FOUND,
  422: TYPE_UNPROCESSABLE,
  429: TYPE_TOO_MANY_REQUESTS,
};

interface AgentJsonApiError {
  name?: string;
  detail?: string;
  message?: string;
  status?: number | string;
  data?: unknown;
}

function coerceStatus(status: number | string | undefined, fallback: number): number {
  const parsed = typeof status === 'string' ? Number(status) : status;

  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : fallback;
}

function fallbackTypeByStatus(status: number): BffErrorType {
  return FALLBACK_TYPE_BY_STATUS[status] ?? TYPE_INVALID_REQUEST;
}

function logCauseAndReturnAgentUnavailable(
  logger: Logger,
  status: number,
  cause: string,
): BffHttpError {
  logger('Warn', 'Agent 5xx mapped to agent_unavailable; client message is generic', {
    httpStatus: status,
    cause,
  });

  return new BffHttpError(503, TYPE_AGENT_UNAVAILABLE, DEFAULT_UNAVAILABLE_MESSAGE);
}

function firstJsonApiError(body: unknown): AgentJsonApiError | undefined {
  if (typeof body !== 'object' || body === null) return undefined;

  const { errors } = body as { errors?: unknown };

  return Array.isArray(errors) ? (errors[0] as AgentJsonApiError) : undefined;
}

function mapJsonApiError(
  agentError: AgentJsonApiError,
  fallbackStatus: number,
  logger: Logger,
): BffHttpError {
  const bodyStatus = coerceStatus(agentError.status, fallbackStatus);
  // Never surface an upstream failure as a 2xx/3xx: ignore a non-error body status.
  const status = bodyStatus >= 400 ? bodyStatus : fallbackStatus;

  // The wrapped-message path skips the outer AgentHttpError 5xx check, so normalize here too.
  if (status >= 500) {
    return logCauseAndReturnAgentUnavailable(
      logger,
      status,
      agentError.detail ?? agentError.message ?? DEFAULT_ERROR_MESSAGE,
    );
  }

  const message = agentError.detail ?? agentError.message ?? DEFAULT_ERROR_MESSAGE;
  const mappedType = agentError.name ? AGENT_ERROR_TYPE_MAP[agentError.name] : undefined;

  if (agentError.name && mappedType === undefined) {
    logger('Warn', 'Unmapped agent error name; using status-derived type', {
      name: agentError.name,
      httpStatus: status,
    });
  }

  return new BffHttpError(status, mappedType ?? fallbackTypeByStatus(status), message, {
    details: agentError.data,
  });
}

function parseJsonApiFromMessage(error: unknown): AgentJsonApiError | undefined {
  if (!(error instanceof Error)) return undefined;

  try {
    return firstJsonApiError(JSON.parse(error.message));
  } catch {
    return undefined;
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  return value || undefined;
}

function mapFlatBody(error: AgentHttpError, logger: Logger): BffHttpError {
  const { status, body, responseText } = error;
  const flat = (typeof body === 'object' && body !== null ? body : {}) as {
    error?: unknown;
    message?: unknown;
  };
  const message = asNonEmptyString(flat.error) ?? asNonEmptyString(flat.message);

  // An unstructured 4xx body is whatever the agent's host framework emitted: an HTML error page, a
  // proxy notice, a stack trace. It is not a message for the client, and it leaks the agent's
  // internals, so it is logged as the cause and answered generically -- the same treatment the 5xx
  // path already gives.
  if (message === undefined) {
    logger('Warn', 'Agent 4xx carried no structured error; client message is generic', {
      httpStatus: status,
      cause: asNonEmptyString(responseText),
    });
  }

  return new BffHttpError(status, fallbackTypeByStatus(status), message ?? DEFAULT_ERROR_MESSAGE);
}

function mapErrorWithoutHttpResponse(error: unknown, logger: Logger): BffHttpError {
  if (error instanceof AgentCallError && error.kind === 'timeout') {
    logger('Warn', 'Agent timeout mapped to agent_timeout', { cause: error.message });

    return new BffHttpError(504, TYPE_AGENT_TIMEOUT, DEFAULT_TIMEOUT_MESSAGE);
  }

  const agentError = parseJsonApiFromMessage(error);
  if (agentError) return mapJsonApiError(agentError, 400, logger);

  // No HTTP response: treated as a transport failure reaching the agent. Log the real cause but
  // return a generic message — transport errors embed internal topology (hostnames/IPs) that must
  // not leak to the client. Semantic agent-client errors (action form validation / approval
  // outcomes) are NOT transport failures: the action endpoint catches and maps those before this
  // fallback. Callers must scope their try/catch to the agent call so a local BFF bug surfaces as
  // a 500 through the error middleware rather than being mislabelled here.
  logger('Warn', 'Agent transport failure mapped to network_error', {
    cause: error instanceof Error ? error.message : String(error),
  });

  return new BffHttpError(502, TYPE_NETWORK_ERROR, DEFAULT_NETWORK_MESSAGE);
}

export function mapAgentError(error: unknown, { logger }: { logger: Logger }): BffHttpError {
  // A BFF-origin error that reached here (e.g. thrown inside a caller's agent-call try/catch) keeps
  // its own type — it must not be recategorized as a transport/agent error.
  if (error instanceof BffHttpError) return error;

  if (error instanceof InProcessStreamingUnsupportedError) {
    return streamingUnsupported(error.message);
  }

  if (!(error instanceof AgentHttpError)) return mapErrorWithoutHttpResponse(error, logger);

  if (error.status >= 500) {
    return logCauseAndReturnAgentUnavailable(
      logger,
      error.status,
      firstJsonApiError(error.body)?.detail ?? error.responseText ?? DEFAULT_ERROR_MESSAGE,
    );
  }

  const agentError = firstJsonApiError(error.body);
  if (agentError) return mapJsonApiError(agentError, error.status, logger);

  return mapFlatBody(error, logger);
}
