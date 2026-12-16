import type { BrowserActivityLogger } from './browser-activity-logger';
import type RemoteAgentClient from './domains/remote-agent-client';
import type { AgentToken } from './http-requester';
import type { ClientOptions } from './types';

import approvalRequestCreator from './approval-request';
import {
  APPLICATION_SOURCE_HEADER,
  queryForestServer,
  resolveForestServerToken,
} from './browser-activity-logger';
import remoteAgentClientOf from './client-factory';
import HttpRequester from './http-requester';

export * from './shared-exports';
export { createActivityLogger } from './browser-activity-logger';
export { ActivityLogBlockedError } from './errors';
export type { ActivityLogBlockedReason } from './errors';
export type {
  BrowserActivityLogger,
  BrowserActivityLoggerOptions,
  BrowserForestServer,
  ForestServerToken,
} from './browser-activity-logger';
export type { AgentToken };
export type { File, RecordId } from './types';

const NO_TIMEOUT = 0;

function makeCreateApprovalRequest({ forestServer }: BrowserActivityLogger) {
  const headers = {
    'forest-rendering-id': String(forestServer.renderingId),
    ...(forestServer.source && { [APPLICATION_SOURCE_HEADER]: forestServer.source }),
  };

  return approvalRequestCreator(async () => {
    const token = await resolveForestServerToken(forestServer.serverToken);

    return (path, body) =>
      queryForestServer(forestServer, { method: 'post', path, token, headers, body });
  });
}

/**
 * The client a browser page uses to reach the agent of the environment it shows. It sends the
 * session cookie along with the bearer token, as the admin UI does, and waits for an answer as long
 * as it takes unless given a timeout. A `token` function must return the same token while the
 * session lasts: a 401 is reported only for the current one.
 */
export function createRemoteAgentClient(
  params: ClientOptions & {
    agent: { url: string };
    /** Called on a 401 answered to the token still in use, e.g. to log the agent session out. */
    onUnauthorized?: () => void | Promise<void>;
    /**
     * Logs each call to the Forest server it was built for, which approval requests are also filed
     * with. Without it, nothing is logged and an action that needs an approval cannot request one.
     */
    activityLogger?: BrowserActivityLogger;
  },
): RemoteAgentClient {
  if (!params.agent?.url) throw new Error('An agent client needs `agent: { url }`');

  const { agent, onUnauthorized, activityLogger } = params;

  return remoteAgentClientOf(params, {
    requesterOf: (token, options) =>
      new HttpRequester(token, {
        ...options,
        url: agent.url,
        withCredentials: true,
        onUnauthorized,
      }),
    defaultTimeoutMs: NO_TIMEOUT,
    createApprovalRequest: activityLogger ? makeCreateApprovalRequest(activityLogger) : undefined,
  });
}
