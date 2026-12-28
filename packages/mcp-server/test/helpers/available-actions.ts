import type { RegisteredToolConfig } from './registered-tool-config';
import type { Logger } from '../../src/server';
import type { PermissionService } from '../../src/tool-context';
import type { ForestCollection } from '../../src/utils/schema-fetcher';
import type { AgentDispatchRequest } from '@forestadmin/agent-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createRemoteAgentClient } from '@forestadmin/agent-client';

import createMockForestServerClient from './forest-server-client';
import declareGetAvailableActionsTool from '../../src/tools/get-available-actions';
import buildClient from '../../src/utils/agent-caller';

export type Handler = (
  options: unknown,
  extra: unknown,
) => Promise<{ content: { text: string }[]; isError?: boolean }>;

export const USER_ID = 7;

export const RISK_CONDITION = {
  aggregator: 'and',
  conditions: [{ field: 'status', operator: 'equal', value: 'open', source: 'data' }],
};

export const AMOUNT_CONDITION = {
  aggregator: 'and',
  conditions: [{ field: 'amount', operator: 'greater_than', value: 100, source: 'data' }],
};

export function actionOf(name: string, type: 'single' | 'bulk' | 'global' = 'bulk') {
  return { id: name, name, type, endpoint: `/forest/actions/${name}`, download: false, fields: [] };
}

export function loansWith(
  actions = [actionOf('Rate the risk'), actionOf('Upload document')],
  primaryKeys = ['id'],
): ForestCollection[] {
  return [
    {
      name: 'loans',
      fields: [
        ...primaryKeys.map(field => ({ field, type: 'Number', isPrimaryKey: true })),
        { field: 'status', type: 'String', isPrimaryKey: false },
        { field: 'amount', type: 'Number', isPrimaryKey: false },
      ],
      actions,
    },
  ] as unknown as ForestCollection[];
}

export const forestServerClient = createMockForestServerClient();

export const activityLogger = {
  forestServer: { url: 'https://api.forestadmin.com', source: 'mcp' },
  run: jest.fn(),
  record: jest.fn(),
};

export const mockLogger: jest.MockedFunction<Logger> = jest.fn();

export const extra = { authInfo: { token: 't', extra: { userId: USER_ID, renderingId: 1 } } };

export function useSchema(collections: ForestCollection[]): void {
  forestServerClient.fetchSchema.mockResolvedValue(collections);
}

export function permissionServiceOf({
  canTrigger = () => true,
  conditionOf = () => undefined,
}: {
  canTrigger?: (actionName: string) => boolean;
  conditionOf?: (actionName: string) => unknown;
}): PermissionService {
  return {
    canTriggerCustomAction: jest.fn(async ({ customActionName }) => canTrigger(customActionName)),
    getConditionalTriggerCondition: jest.fn(async ({ customActionName }) =>
      conditionOf(customActionName),
    ),
  } as unknown as PermissionService;
}

export function agentAnswering(
  answer: (filters: string | undefined) => { status?: number; body: unknown },
) {
  const query = jest.fn(async (request: AgentDispatchRequest) => ({
    status: 200,
    ...answer(request.query?.filters as string | undefined),
  }));

  jest.mocked(buildClient).mockReturnValue({
    rpcClient: createRemoteAgentClient({
      agent: { dispatcher: { request: query } },
      schema: loansWith() as never,
      activityLogger: activityLogger as never,
    }),
    authData: undefined,
  });

  return query;
}

export function countingAgent(countOf: (filters: string | undefined) => number) {
  return agentAnswering(filters => ({ body: { count: countOf(filters) } }));
}

export function filtersSentBy(query: ReturnType<typeof agentAnswering>): unknown[] {
  return query.mock.calls.map(([request]) => {
    const filters = request.query?.filters;

    return typeof filters === 'string' ? JSON.parse(filters) : undefined;
  });
}

export function declare(permissionService?: PermissionService): {
  handler: Handler;
  config: RegisteredToolConfig;
} {
  let handler: Handler;
  let config: RegisteredToolConfig;
  const mcpServer = {
    registerTool: jest.fn((name, registeredConfig, registered) => {
      config = registeredConfig;
      handler = registered;
    }),
  } as unknown as McpServer;

  declareGetAvailableActionsTool(mcpServer, {
    forestServerClient,
    logger: mockLogger,
    collectionNames: ['loans'],
    permissionService,
  });

  return { handler, config };
}

export function call(permissionService: PermissionService | undefined, recordIds: unknown[]) {
  return declare(permissionService).handler({ collectionName: 'loans', recordIds }, extra);
}

export function actionsOf(result: { content: { text: string }[] }): string[] {
  return JSON.parse(result.content[0].text).actions;
}
