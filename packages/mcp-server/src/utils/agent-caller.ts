import type { ForestSchema } from './schema-fetcher';
import type { ToolContext } from '../tool-context';
import type { AgentConnection } from '@forestadmin/agent-client';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';

import { createRemoteAgentClient } from '@forestadmin/agent-client';
import { ActivityLogSource, createActivityLogger } from '@forestadmin/forestadmin-client';

import getAuthContext from './auth-context';
import { fetchForestSchema } from './schema-fetcher';

type McpRequest = RequestHandlerExtra<ServerRequest, ServerNotification>;
type ClientToolContext = Pick<ToolContext, 'forestServerClient' | 'logger' | 'agentDispatcher'>;

export type AuthData = {
  userId: number;
  renderingId: number;
  environmentId?: number;
  projectId?: number;
  environmentApiEndpoint: string;
  forestServerToken?: string;
};

export function activityLoggerOf(
  request: McpRequest,
  { forestServerClient, logger }: Pick<ToolContext, 'forestServerClient' | 'logger'>,
): ActivityLogger {
  const { forestServerToken, renderingId } = getAuthContext(request);

  return createActivityLogger({
    serverUrl: forestServerClient.forestServerUrl,
    serverToken: forestServerToken,
    renderingId,
    source: ActivityLogSource.MCP,
    logger,
  });
}

export function agentConnectionOf(
  dispatcher: ClientToolContext['agentDispatcher'],
  url: unknown,
): AgentConnection {
  if (dispatcher) return { dispatcher };
  if (url && typeof url === 'string') return { url };

  throw new Error('Environment API endpoint is missing or invalid');
}

export default function buildClient(
  request: McpRequest,
  ctx: ClientToolContext,
  schema?: ForestSchema,
) {
  const token = request.authInfo?.token;
  const url = request.authInfo?.extra?.environmentApiEndpoint;

  if (!token) {
    throw new Error('Authentication token is missing');
  }

  const activityLogger = activityLoggerOf(request, ctx);
  const agent = agentConnectionOf(ctx.agentDispatcher, url);

  const rpcClient = createRemoteAgentClient({
    agent,
    token,
    schema: schema?.collections,
    activityLogger,
  });

  return {
    rpcClient,
    authData: request.authInfo?.extra as AuthData,
  };
}

/**
 * Builds a client with action endpoints loaded from the Forest schema.
 * Use this for tools that need to execute actions.
 */
export async function buildClientWithActions(request: McpRequest, ctx: ClientToolContext) {
  const schema = await fetchForestSchema(ctx.forestServerClient);

  return buildClient(request, ctx, schema);
}
