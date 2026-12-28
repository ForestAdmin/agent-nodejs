import type { ForestServer } from './browser-activity-logger';
import type RemoteAgentClient from './domains/remote-agent-client';
import type { AgentToken } from './http-requester';
import type { ClientOptions } from './types';

import approvalRequestCreator from './approval-request';
import {
  createActivityLogger,
  queryForestServer,
  resolveForestServerToken,
} from './browser-activity-logger';
import remoteAgentClientOf from './client-factory';
import HttpRequester from './http-requester';

export * from './shared-exports';
export { ActivityLogBlockedError } from './errors';
export type { ActivityLogBlockedReason } from './errors';
export type { ForestServer, ForestServerToken } from './browser-activity-logger';
export type { AgentToken };
export type { File, RecordId } from './types';

const NO_TIMEOUT = 0;

function makeCreateApprovalRequest(forestServer: ForestServer) {
  const headers = { 'forest-rendering-id': String(forestServer.renderingId) };

  return approvalRequestCreator(async () => {
    const token = await resolveForestServerToken(forestServer.token);

    return (path, body) =>
      queryForestServer(forestServer.url, { method: 'post', path, token, headers, body });
  });
}

/**
 * The client a browser page uses to reach the agent of the environment it shows. It sends the
 * session cookie along with the bearer token, as the admin UI does, and waits for an answer as long
 * as it takes unless given a timeout. A `token` function must return the same token while the
 * session lasts: a 401 is reported only for the current one. Every logged call is logged to
 * `forestServer`, which approval requests are also filed with.
 */
export function createRemoteAgentClient(
  params: ClientOptions & {
    agent: { url: string };
    /** Called on a 401 answered to the token still in use, e.g. to log the agent session out. */
    onUnauthorized?: () => void | Promise<void>;
    forestServer: ForestServer;
  },
): RemoteAgentClient {
  const { agent, onUnauthorized, forestServer } = params;

  if (!agent?.url) throw new Error('An agent client needs `agent: { url }`');

  if (
    forestServer?.source !== 'front' ||
    !forestServer.url ||
    !forestServer.token ||
    (!forestServer.renderingId && forestServer.renderingId !== 0) ||
    typeof forestServer.collectionIds !== 'object' ||
    forestServer.collectionIds === null
  ) {
    throw new Error(
      "An agent client needs `forestServer: { source: 'front', url, token, renderingId, collectionIds }`",
    );
  }

  return remoteAgentClientOf(
    { ...params, activityLogger: createActivityLogger(forestServer) },
    {
      requesterOf: (token, options) =>
        new HttpRequester(token, {
          ...options,
          url: agent.url,
          withCredentials: true,
          onUnauthorized,
        }),
      defaultTimeoutMs: NO_TIMEOUT,
      createApprovalRequest: makeCreateApprovalRequest(forestServer),
    },
  );
}
