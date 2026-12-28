import type { AgentTransport } from '../agent/agent-transport';
import type { ResolvedApiKeyIdentity } from '../api-key/api-key-client';
import type { Logger } from '../ports/logger-port';
import type { Middleware } from 'koa';

import { EndUserRefusedError, createRemoteAgentClient } from '@forestadmin/agent-client';

import endUserErrorOf from './end-user-error';

export interface EndUserGateOptions {
  transport: AgentTransport | undefined;
  logger: Logger;
}

async function assertAgentAppliesEndUserScopes(
  transport: AgentTransport | undefined,
  token: string,
): Promise<void> {
  if (!transport) {
    throw Object.assign(new EndUserRefusedError('agent-cannot-enforce'), {
      cause: 'no agent is configured',
    });
  }

  await createRemoteAgentClient({ ...transport, token }).assertResolvesEndUserScopes();
}

/**
 * Refuses a request made for an end user unless the agent applies end-user scopes. The agent itself
 * is asked, on every request: capabilities synthesized for a v1 agent never answer for it, and an
 * agent that was downgraded is refused at once.
 */
export default function createEndUserGateMiddleware({
  transport,
  logger,
}: EndUserGateOptions): Middleware {
  return async function endUserGateMiddleware(ctx, next) {
    if (ctx.state.endUserId !== undefined) {
      try {
        await assertAgentAppliesEndUserScopes(transport, ctx.state.agentToken as string);
      } catch (error) {
        if (!(error instanceof EndUserRefusedError)) throw error;

        const { cause } = error as { cause?: unknown };
        logger('Warn', 'Request for an end user refused', {
          renderingId: (ctx.state.apiKeyIdentity as ResolvedApiKeyIdentity).renderingId,
          reason: error.reason,
          ...(cause !== undefined && { cause: String(cause) }),
        });

        throw endUserErrorOf(error);
      }
    }

    await next();
  };
}
