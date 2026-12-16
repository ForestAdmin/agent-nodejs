import type { ActionEndpointsByCollection } from './domains/action';
import type {
  CollectionPermissionsOverride,
  PermissionsOverride,
  SmartActionPermissionsOverride,
} from './domains/remote-agent-client';
import type { AgentToken } from './http-requester';
import type { AgentDispatcher } from './in-process-http-requester';
import type { ClientOptions } from './types';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import makeCreateApprovalRequest from './approval-request-creator';
import RemoteAgentClient from './domains/remote-agent-client';
import HttpRequester from './http-requester';
import InProcessHttpRequester from './in-process-http-requester';
import agentSchemaOf from './schema/agent-schema';

export * from './shared-exports';
export { HttpRequester };
export type {
  ActionEndpointsByCollection,
  CollectionPermissionsOverride,
  PermissionsOverride,
  SmartActionPermissionsOverride,
};

export type AgentConnection =
  | { url: string; dispatcher?: never }
  | { dispatcher: AgentDispatcher; url?: never };

function requesterOf(params: {
  agent: AgentConnection;
  token?: AgentToken;
  timeoutMs?: number;
  timezone?: string;
}): HttpRequester {
  const { agent, token, timeoutMs, timezone } = params;

  if (agent?.dispatcher) {
    return new InProcessHttpRequester(token, agent.dispatcher, {
      timezone,
      defaultTimeoutMs: timeoutMs,
    });
  }

  if (!agent?.url) {
    throw new Error('An agent client needs `agent: { url }` or `agent: { dispatcher }`');
  }

  return new HttpRequester(token, { url: agent.url, timezone, defaultTimeoutMs: timeoutMs });
}

export function createRemoteAgentClient(
  params: ClientOptions & {
    agent: AgentConnection;
    overridePermissions?: (permissions: PermissionsOverride) => Promise<void>;
    /**
     * Logs each call to the Forest server it was built for, which approval requests are also filed
     * with. Without it, nothing is logged and an action that needs an approval cannot request one.
     */
    activityLogger?: ActivityLogger;
  },
) {
  const { activityLogger } = params;
  const forestServer = activityLogger?.forestServer;

  return new RemoteAgentClient({
    schema: params.schema && agentSchemaOf(params.schema),
    httpRequester: requesterOf(params),
    overridePermissions: params.overridePermissions,
    activityLogger,
    actionTimeoutMs: params.actionTimeoutMs,
    createApprovalRequest: forestServer ? makeCreateApprovalRequest(forestServer) : undefined,
  });
}

export { default as toAgentTokenClaims } from './agent-token-claims';
export { AGENT_DISPATCH_TIMEOUT_CODE } from './in-process-http-requester';
export { ApprovalRequestCreationError, InProcessStreamingUnsupportedError } from './errors';
export type {
  AgentDispatcher,
  AgentDispatchRequest,
  AgentDispatchResponse,
} from './in-process-http-requester';
export type { File } from '@forestadmin/datasource-toolkit';
