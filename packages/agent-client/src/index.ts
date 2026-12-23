import type { ActionEndpointsByCollection } from './domains/action';
import type {
  CollectionPermissionsOverride,
  PermissionsOverride,
  SmartActionPermissionsOverride,
} from './domains/remote-agent-client';
import type { AgentDispatcher } from './in-process-http-requester';
import type { ClientOptions } from './types';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import makeCreateApprovalRequest from './approval-request-creator';
import remoteAgentClientOf from './client-factory';
import HttpRequester from './http-requester';
import InProcessHttpRequester from './in-process-http-requester';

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
  const { agent } = params;
  const forestServer = params.activityLogger?.forestServer;

  if (!agent?.dispatcher && !agent?.url) {
    throw new Error('An agent client needs `agent: { url }` or `agent: { dispatcher }`');
  }

  return remoteAgentClientOf(params, {
    requesterOf: (token, options) =>
      agent.dispatcher
        ? new InProcessHttpRequester(token, agent.dispatcher, options)
        : new HttpRequester(token, { ...options, url: agent.url }),
    createApprovalRequest: forestServer ? makeCreateApprovalRequest(forestServer) : undefined,
  });
}

export { default as toAgentTokenClaims } from './agent-token-claims';
export {
  END_USER_HEADER,
  END_USER_ID_TAG,
  endUserHeaderOf,
  resolveEndUser,
  withEndUserTags,
} from './end-user';
export type { EndUserHeader } from './end-user';
export { default as EndUserScopeWarner } from './end-user-scope-warner';
export type { EndUserRead } from './end-user-scope-warner';
export { isSearchExtended, projectedFieldsOf } from './query-serializer';
export { AGENT_DISPATCH_TIMEOUT_CODE } from './in-process-http-requester';
export { InProcessStreamingUnsupportedError } from './errors';
export type {
  AgentDispatcher,
  AgentDispatchRequest,
  AgentDispatchResponse,
} from './in-process-http-requester';
export type { File } from '@forestadmin/datasource-toolkit';
