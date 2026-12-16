import type { AgentToken } from './http-requester';
import type { SchemaCollection } from './schema/agent-schema';

import RemoteAgentClient from './domains/remote-agent-client';
import HttpRequester from './http-requester';
import agentSchemaOf from './schema/agent-schema';

export {
  default as AgentHttpError,
  ActionFormValidationError,
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  ActionValuesNotExecutableError,
  AgentCallError,
  AgentTimeoutError,
  AgentUnreachableError,
  InvalidActionFileValueError,
  RecordNotFoundError,
  UnknownActionFieldError,
} from './errors';
export { RemoteAgentClient };
export { default as serializeRecordId, deserializeRecordId } from './record-id';
export * as schemaHelpers from './schema/helpers';
export { isApprovalRequested } from './approval-requested';
export type { AgentToken };
export type { AgentErrorPayload } from './errors';
export type { AgentSchema, SchemaCollection } from './schema/agent-schema';
export type { ApprovalRequestedResult } from './approval-requested';
export type { ActionExecuteResult } from './domains/action';
export type { default as Action } from './domains/action';
export type { ActionFormDescription } from './action-fields/form-description';
export type { File, RecordId, SelectOptions } from './types';

const NO_TIMEOUT = 0;

/**
 * The client a browser page uses to reach the agent of the environment it shows. It sends the
 * session cookie along with the bearer token, as the admin UI does, and waits for an answer as long
 * as it takes unless given a timeout.
 */
export function createRemoteAgentClient(params: {
  agent: { url: string };
  /**
   * A function is called on every request, so a refreshed or switched session is picked up. It must
   * return the same token while the session lasts: a 401 is reported only for the current one.
   */
  token?: AgentToken;
  /** Default timezone sent on every agent request. Defaults to `Europe/Paris`. */
  timezone?: string;
  schema?: readonly SchemaCollection[];
  timeoutMs?: number;
  actionTimeoutMs?: number;
  /** Called on a 401 answered to the token still in use, e.g. to log the agent session out. */
  onUnauthorized?: () => void;
}): RemoteAgentClient {
  if (!params.agent?.url) throw new Error('An agent client needs `agent: { url }`');

  return new RemoteAgentClient({
    schema: params.schema && agentSchemaOf(params.schema),
    httpRequester: new HttpRequester(params.token, {
      url: params.agent.url,
      timezone: params.timezone,
      defaultTimeoutMs: params.timeoutMs ?? NO_TIMEOUT,
      withCredentials: true,
      onUnauthorized: params.onUnauthorized,
    }),
    actionTimeoutMs: params.actionTimeoutMs ?? NO_TIMEOUT,
  });
}
