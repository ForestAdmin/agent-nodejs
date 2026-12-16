import type { AgentToken } from './http-requester';
import type { ClientOptions } from './types';

import RemoteAgentClient from './domains/remote-agent-client';
import HttpRequester from './http-requester';
import agentSchemaOf from './schema/agent-schema';

export * from './shared-exports';
export type { AgentToken };
export type { File, RecordId } from './types';

const NO_TIMEOUT = 0;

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
  },
): RemoteAgentClient {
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
