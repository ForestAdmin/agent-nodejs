import type { ForestServerClient } from '../../src/http-client';
import type { Logger } from '../../src/server';
import type { PermissionService } from '../../src/tool-context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createRemoteAgentClient } from '@forestadmin/agent-client';
import { buildApplicationServices } from '@forestadmin/forestadmin-client';

import declareGetAvailableActionsTool from '../../src/tools/get-available-actions';
import buildClient from '../../src/utils/agent-caller';
import { clearSchemaCache } from '../../src/utils/schema-fetcher';

jest.mock('../../src/utils/agent-caller');

const mockBuildClient = buildClient as jest.MockedFunction<typeof buildClient>;
const mockLogger: Logger = jest.fn();

const USER_ID = 7;
const ROLE_ID = 3;
const RISK_CONDITION = {
  aggregator: 'and',
  conditions: [{ field: 'status', operator: 'equal', value: 'open', source: 'data' }],
};

const schema = [
  {
    name: 'loans',
    fields: [
      { field: 'id', type: 'Number', isPrimaryKey: true },
      { field: 'status', type: 'String', isPrimaryKey: false },
    ],
    actions: [
      { id: 'loans-0', name: 'Rate the risk', endpoint: '/forest/actions/rate', fields: [] },
      { id: 'loans-1', name: 'Upload document', endpoint: '/forest/actions/upload', fields: [] },
    ],
  },
];

const forestServerClient: ForestServerClient = {
  forestServerUrl: 'https://api.forestadmin.com',
  fetchSchema: jest.fn().mockResolvedValue(schema),
  listMcpEnabledWorkflows: jest.fn(),
  getMcpWorkflowById: jest.fn(),
  triggerMcpWorkflow: jest.fn(),
  getMcpWorkflowRun: jest.fn(),
  getSemanticLayerCollection: jest.fn(),
  getSemanticLayerActionDescription: jest.fn(),
};

const activityLogger = {
  forestServer: { url: 'https://api.forestadmin.com', source: 'mcp' },
  run: jest.fn(),
  record: jest.fn(),
};

type Handler = (options: unknown, extra: unknown) => Promise<{ content: { text: string }[] }>;

function permissionServiceOf({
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

function agentAnswering(countOf: (filters: string) => unknown) {
  const query = jest.fn(async request => ({
    status: 200,
    body: countOf(request.query.filters),
  }));

  mockBuildClient.mockReturnValue({
    rpcClient: createRemoteAgentClient({
      agent: { dispatcher: { request: query } },
      schema: schema as never,
      activityLogger: activityLogger as never,
    }),
    authData: undefined,
  });

  return query;
}

function declare(permissionService?: PermissionService): Handler {
  let handler: Handler;
  const mcpServer = {
    registerTool: jest.fn((name, config, registered) => {
      handler = registered;
    }),
  } as unknown as McpServer;

  declareGetAvailableActionsTool(mcpServer, {
    forestServerClient,
    logger: mockLogger,
    collectionNames: ['loans'],
    permissionService,
  });

  return handler;
}

const extra = { authInfo: { token: 't', extra: { userId: USER_ID, renderingId: 1 } } };

function actionsOf(result: { content: { text: string }[] }) {
  return JSON.parse(result.content[0].text).actions;
}

describe('declareGetAvailableActionsTool', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearSchemaCache();
  });

  it('should leave out an action the role cannot trigger', async () => {
    const permissionService = permissionServiceOf({
      canTrigger: name => name !== 'Rate the risk',
    });

    const result = await declare(permissionService)(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(actionsOf(result)).toEqual(['Upload document']);
    expect(permissionService.canTriggerCustomAction).toHaveBeenCalledWith({
      userId: USER_ID,
      collectionName: 'loans',
      customActionName: 'Rate the risk',
    });
  });

  it('should keep every action without a condition, in schema order, without calling the agent', async () => {
    const query = agentAnswering(() => ({ count: 1 }));

    const result = await declare(permissionServiceOf({}))(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
    expect(query).not.toHaveBeenCalled();
  });

  it('should keep an action whose condition every record matches', async () => {
    agentAnswering(() => ({ count: 2 }));
    const permissionService = permissionServiceOf({
      conditionOf: name => (name === 'Rate the risk' ? RISK_CONDITION : undefined),
    });

    const result = await declare(permissionService)(
      { collectionName: 'loans', recordIds: [12, 13] },
      extra,
    );

    expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
    expect(permissionService.getConditionalTriggerCondition).toHaveBeenCalledWith({
      userId: USER_ID,
      collectionName: 'loans',
      customActionName: 'Rate the risk',
    });
  });

  it('should leave out an action whose condition only some records match', async () => {
    agentAnswering(filters => ({ count: filters.includes('status') ? 1 : 2 }));
    const permissionService = permissionServiceOf({
      conditionOf: name => (name === 'Rate the risk' ? RISK_CONDITION : undefined),
    });

    const result = await declare(permissionService)(
      { collectionName: 'loans', recordIds: [12, 13] },
      extra,
    );

    expect(actionsOf(result)).toEqual(['Upload document']);
  });

  it('should count the records and the records matching the condition, without a source key', async () => {
    const query = agentAnswering(() => ({ count: 1 }));
    const permissionService = permissionServiceOf({ conditionOf: () => RISK_CONDITION });

    await declare(permissionService)({ collectionName: 'loans', recordIds: [12] }, extra);

    const idsFilter = { field: 'id', operator: 'in', value: [12] };
    const filtersSent = query.mock.calls.map(([request]) => JSON.parse(request.query.filters));

    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'get', path: '/forest/loans/count' }),
    );
    expect(filtersSent).toEqual(
      expect.arrayContaining([
        idsFilter,
        {
          aggregator: 'and',
          conditions: [
            idsFilter,
            {
              aggregator: 'and',
              conditions: [{ field: 'status', operator: 'equal', value: 'open' }],
            },
          ],
        },
      ]),
    );
  });

  it('should write no activity log entry while counting', async () => {
    agentAnswering(() => ({ count: 1 }));

    await declare(permissionServiceOf({ conditionOf: () => RISK_CONDITION }))(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(activityLogger.run).not.toHaveBeenCalled();
    expect(activityLogger.record).not.toHaveBeenCalled();
  });

  it('should keep every action on a development environment', async () => {
    const forestAdminServer = {
      getEnvironmentPermissions: jest.fn().mockResolvedValue(true),
      getUsers: jest.fn().mockResolvedValue([{ id: USER_ID, roleId: ROLE_ID }]),
      getRenderingPermissions: jest.fn(),
      makeAuthService: jest.fn(),
    };
    const { permission } = buildApplicationServices(forestAdminServer as never, {
      envSecret: 'env-secret',
      logger: jest.fn(),
    });
    const query = agentAnswering(() => ({ count: 1 }));

    const result = await declare(permission)({ collectionName: 'loans', recordIds: [12] }, extra);

    expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
    expect(query).not.toHaveBeenCalled();
  });

  it('should answer an error when the user id is missing', async () => {
    const result = await declare(permissionServiceOf({}))(
      { collectionName: 'loans', recordIds: [12] },
      { authInfo: { token: 't', extra: { renderingId: 1 } } },
    );

    expect(result).toEqual({
      content: [{ type: 'text', text: 'Invalid or missing userId in authentication context' }],
      isError: true,
    });
  });

  it('should answer an error when the permissions cannot be fetched', async () => {
    const permissionService = {
      canTriggerCustomAction: jest.fn().mockRejectedValue(new Error('Forest is unreachable')),
    } as unknown as PermissionService;

    const result = await declare(permissionService)(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(result).toEqual({
      content: [{ type: 'text', text: 'Forest is unreachable' }],
      isError: true,
    });
  });

  it('should answer an error rather than a partial list when the agent fails', async () => {
    mockBuildClient.mockReturnValue({
      rpcClient: createRemoteAgentClient({
        agent: {
          dispatcher: {
            request: async () => ({ status: 500, body: { errors: [{ detail: 'Agent down' }] } }),
          },
        },
        schema: schema as never,
      }),
      authData: undefined,
    });

    const result = await declare(permissionServiceOf({ conditionOf: () => RISK_CONDITION }))(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(result).toEqual({
      content: [{ type: 'text', text: 'Agent responded with HTTP 500' }],
      isError: true,
    });
  });

  it('should answer an error when the agent has count deactivated', async () => {
    agentAnswering(() => ({ meta: { count: 'deactivated' } }));

    const result = await declare(permissionServiceOf({ conditionOf: () => RISK_CONDITION }))(
      { collectionName: 'loans', recordIds: [12] },
      extra,
    );

    expect(result).toEqual(expect.objectContaining({ isError: true }));
  });

  it('should answer an error when no permission service is wired', async () => {
    const result = await declare(undefined)({ collectionName: 'loans', recordIds: [12] }, extra);

    expect(result).toEqual({
      content: [{ type: 'text', text: 'Action permissions are not available on this server' }],
      isError: true,
    });
  });
});
