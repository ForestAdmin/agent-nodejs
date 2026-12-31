import type { AgentPort } from '../../src/ports/agent-port';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext } from '../../src/types/execution-context';
import type { StepDefinition } from '../../src/types/validated/step-definition';

import activityLogContext from './activity-log-context';
import AgentWithLog from '../../src/executors/agent-with-log';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import InMemoryStore from '../../src/stores/in-memory-store';

const customers = {
  collectionName: 'customers',
  collectionId: 'col-customers',
  collectionDisplayName: 'Customers',
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'email', displayName: 'Email', isRelationship: false, type: 'String' },
    { fieldName: 'balance', displayName: 'Balance', isRelationship: false, type: 'Number' },
  ],
  actions: [{ name: 'send-message', displayName: 'Send message', endpoint: '/forest/send' }],
};

export function toolCallModel(args?: Record<string, unknown>) {
  const invoke = args
    ? jest.fn().mockResolvedValue({ tool_calls: [{ name: 'tool', args, id: 'call_1' }] })
    : jest.fn().mockRejectedValue(new Error('unavailable'));

  return {
    invoke,
    model: { bindTools: () => ({ invoke }) } as unknown as ExecutionContext['model'],
  };
}

export default function makeNamedOutcomeContext<TStep extends StepDefinition>(
  stepDefinition: TStep,
  agentPort: Partial<AgentPort>,
  overrides: Partial<ExecutionContext<TStep>> = {},
): ExecutionContext<TStep> {
  const user = {
    id: 1,
    email: 'test@example.com',
    firstName: 'Test',
    lastName: 'User',
    team: 'admin',
    renderingId: 1,
    role: 'admin',
    permissionLevel: 'admin',
    tags: {},
  };
  const activityLogger = activityLogContext();
  const workflowPort = {
    getCollectionSchema: jest.fn().mockResolvedValue(customers),
  } as unknown as WorkflowPort;

  return {
    runId: 'run-1',
    stepId: 'step-1',
    stepIndex: 1,
    collectionId: 'col-customers',
    baseRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
    stepDefinition,
    model: toolCallModel().model,
    agent: new AgentWithLog({ agentPort: agentPort as AgentPort, user, activityLogger }),
    activityLogger,
    runStore: new InMemoryStore(),
    user,
    timezone: 'UTC',
    schemaResolver: new SchemaResolver(new SchemaCache(), workflowPort, 'run-1', 1),
    previousSteps: [],
    logger: jest.fn(),
    ...overrides,
  };
}
