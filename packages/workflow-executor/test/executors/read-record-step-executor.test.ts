import type { AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext } from '../../src/types/execution-context';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { CallScope, Step } from '../../src/types/validated/execution';
import type { ReadRecordStepDefinition } from '../../src/types/validated/step-definition';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import activityLogContext from './activity-log-context';
import { AgentPortError, NoRecordsError, RecordNotFoundError } from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import CallRecordRunStore from '../../src/executors/call-record-run-store';
import ReadRecordStepExecutor from '../../src/executors/read-record-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import {
  StepExecutionMode,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

function makeStep(overrides: Partial<ReadRecordStepDefinition> = {}): ReadRecordStepDefinition {
  return {
    type: StepType.ReadRecord,
    executionType: StepExecutionMode.FullyAutomated,
    prompt: 'Read the customer email',
    ...overrides,
  };
}

function makeRecordRef(overrides: Partial<RecordRef> = {}): RecordRef {
  return {
    collectionName: 'customers',
    recordId: [42],
    stepIndex: 0,
    ...overrides,
  };
}

function makeMockAgentPort(
  recordsByCollection: Record<string, { values: Record<string, unknown> }> = {
    customers: { values: { email: 'john@example.com', name: 'John Doe', orders: null } },
  },
): AgentPort {
  return {
    getRecord: jest
      .fn()
      .mockImplementation(({ collection }: { collection: string }) =>
        Promise.resolve(recordsByCollection[collection] ?? { values: {} }),
      ),
    updateRecord: jest.fn(),
    getRelatedData: jest.fn(),
    executeAction: jest.fn(),
  } as unknown as AgentPort;
}

function makeCollectionSchema(overrides: Partial<CollectionSchema> = {}): CollectionSchema {
  return {
    collectionName: 'customers',
    collectionId: 'col-customers',
    collectionDisplayName: 'Customers',
    primaryKeyFields: ['id'],
    fields: [
      { fieldName: 'email', displayName: 'Email', isRelationship: false },
      { fieldName: 'name', displayName: 'Full Name', isRelationship: false },
      { fieldName: 'orders', displayName: 'Orders', isRelationship: true },
    ],
    actions: [],
    ...overrides,
  };
}

function makeMockRunStore(overrides: Partial<RunStore> = {}): RunStore {
  return {
    init: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getStepExecutions: jest.fn().mockResolvedValue([]),
    saveStepExecution: jest.fn().mockResolvedValue(undefined),
    deleteStepExecution: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeMockWorkflowPort(
  schemasByCollection: Record<string, CollectionSchema> = {
    customers: makeCollectionSchema(),
  },
): WorkflowPort {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn().mockResolvedValue(null),
    updateStepExecution: jest.fn().mockResolvedValue(undefined),
    getCollectionSchema: jest
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve(
          schemasByCollection[name] ?? makeCollectionSchema({ collectionName: name }),
        ),
      ),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'renewed-lock' }),
  };
}

function makeMockModel(
  toolCallArgs?: Record<string, unknown>,
  toolName = 'read-selected-record-fields',
) {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: toolCallArgs ? [{ name: toolName, args: toolCallArgs, id: 'call_1' }] : undefined,
  });
  const bindTools = jest.fn().mockReturnValue({ invoke });
  const model = { bindTools } as unknown as ExecutionContext['model'];

  return { model, bindTools, invoke };
}

function makeContext(
  overrides: Partial<ExecutionContext<ReadRecordStepDefinition>> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext<ReadRecordStepDefinition> {
  const runId = overrides.runId ?? 'run-1';
  const workflowPort = overrides.workflowPort ?? makeMockWorkflowPort();
  const schemaCache = new SchemaCache();
  const schemaResolver =
    overrides.schemaResolver ?? new SchemaResolver(schemaCache, workflowPort, runId, 1);

  const base: Omit<ExecutionContext<ReadRecordStepDefinition>, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'read-1',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: makeRecordRef(),
    stepDefinition: makeStep(),
    model: makeMockModel({ fieldNames: ['email'] }).model,
    runStore: makeMockRunStore(),
    user: {
      id: 1,
      email: 'test@example.com',
      firstName: 'Test',
      lastName: 'User',
      team: 'admin',
      renderingId: 1,
      role: 'admin',
      permissionLevel: 'admin',
      tags: {},
    },
    schemaResolver,
    previousSteps: [],
    timezone: 'UTC',
    logger: jest.fn(),
    ...overrides,
  };

  const activityLogger = overrides.activityLogger ?? activityLogContext();

  return {
    ...base,
    activityLogger,
    agent:
      overrides.agent ??
      new AgentWithLog({
        agentPort: overrides.agentPort ?? makeMockAgentPort(),
        schemaResolver,
        user: base.user,
        activityLogger,
      }),
  };
}

function makeLoadRelatedPreviousStep(stepIndex: number, originalStepIndex?: number): Step {
  return {
    stepDefinition: {
      type: StepType.LoadRelatedRecord,
      executionType: StepExecutionMode.FullyAutomated,
      prompt: 'Load the order',
    },
    stepOutcome: {
      type: 'record',
      stepId: `load-${stepIndex}`,
      stepIndex,
      status: 'success',
    },
    ...(originalStepIndex !== undefined && { originalStepIndex }),
  };
}

describe('ReadRecordStepExecutor', () => {
  describe('single record, single field', () => {
    it('reads a single field and returns success', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'read-record',
          stepIndex: 0,
          executionParams: { fields: [{ name: 'email', displayName: 'Email' }] },
          executionResult: {
            fields: [{ value: 'john@example.com', name: 'email', displayName: 'Email' }],
          },
        }),
      );
    });
  });

  describe('single record, multiple fields', () => {
    it('reads multiple fields in one call and returns success', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email', 'name'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: {
            fields: [
              { name: 'email', displayName: 'Email' },
              { name: 'name', displayName: 'Full Name' },
            ],
          },
          executionResult: {
            fields: [
              { value: 'john@example.com', name: 'email', displayName: 'Email' },
              { value: 'John Doe', name: 'name', displayName: 'Full Name' },
            ],
          },
        }),
      );
    });
  });

  describe('field resolution by displayName', () => {
    it('resolves fields by displayName', async () => {
      const mockModel = makeMockModel({ fieldNames: ['Full Name'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { fields: [{ name: 'name', displayName: 'Full Name' }] },
          executionResult: {
            fields: [{ value: 'John Doe', name: 'name', displayName: 'Full Name' }],
          },
        }),
      );
    });
  });

  describe('getRecord receives resolved field names', () => {
    it('passes resolved field names (not display names) to getRecord', async () => {
      const mockModel = makeMockModel({ fieldNames: ['Full Name', 'Email'] });
      const agentPort = makeMockAgentPort();
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, agentPort, runStore });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      expect(agentPort.getRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], fields: ['name', 'email'] },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('passes only resolved field names when some fields are unresolved', async () => {
      const mockModel = makeMockModel({ fieldNames: ['Email', 'nonexistent'] });
      const agentPort = makeMockAgentPort();
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, agentPort, runStore });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      expect(agentPort.getRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], fields: ['email'] },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('returns error when no fields can be resolved', async () => {
      const mockModel = makeMockModel({ fieldNames: ['nonexistent', 'unknown'] });
      const agentPort = makeMockAgentPort();
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, agentPort, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI selected fields that don't exist on this record. Try rephrasing the step's prompt.",
      );
      // The AI picking a name that doesn't exist is its own miss, not a workflow edit.
      expect(result.stepOutcome).not.toHaveProperty('errorKind');
      expect(agentPort.getRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('field not found', () => {
    it('returns error per field without failing globally', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email', 'nonexistent'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            fields: [
              { value: 'john@example.com', name: 'email', displayName: 'Email' },
              {
                error: 'Field not found: nonexistent',
                name: 'nonexistent',
                displayName: 'nonexistent',
              },
            ],
          },
        }),
      );
    });
  });

  describe('relationship fields excluded', () => {
    it('excludes relationship fields from tool schema', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      const tool = mockModel.bindTools.mock.calls[0][0][0];
      expect(tool.name).toBe('read-selected-record-fields');

      // Valid field names (displayNames and fieldNames) should be accepted in an array
      expect(tool.schema.parse({ fieldNames: ['Email'] })).toBeTruthy();
      expect(tool.schema.parse({ fieldNames: ['Full Name'] })).toBeTruthy();
      expect(tool.schema.parse({ fieldNames: ['email'] })).toBeTruthy();
      expect(tool.schema.parse({ fieldNames: ['email', 'name'] })).toBeTruthy();

      // Schema accepts any strings (per-field errors handled in readFieldValues, ISO frontend)
      expect(tool.schema.parse({ fieldNames: ['Orders'] })).toBeTruthy();

      // But rejects non-array values
      expect(() => tool.schema.parse({ fieldNames: 'email' })).toThrow();
    });
  });

  describe('no records available', () => {
    it('returns error when no records are available', () => {
      const error = new NoRecordsError();

      expect(error).toBeInstanceOf(NoRecordsError);
      expect(error.message).toBe('No records available');
    });
  });

  describe('no readable fields', () => {
    it('returns error when all fields are relationships', async () => {
      const schema = makeCollectionSchema({
        fields: [{ fieldName: 'orders', displayName: 'Orders', isRelationship: true }],
      });
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore();
      const workflowPort = makeMockWorkflowPort({ customers: schema });
      const context = makeContext({ model: mockModel.model, runStore, workflowPort });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This record type has no readable fields configured in Forest Admin.',
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('multi-record AI selection', () => {
    it('uses AI to select among multiple records then reads fields', async () => {
      const baseRecordRef = makeRecordRef({ stepIndex: 1 });
      const relatedRecord = makeRecordRef({
        stepIndex: 2,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
      });

      // First call: select-record, second call: read-selected-record-fields
      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'select-record',
              args: { recordIdentifier: 'Step 1 - Customers #42' },
              id: 'call_1',
            },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'read-selected-record-fields',
              args: { fieldNames: ['email'] },
              id: 'call_2',
            },
          ],
        });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 2,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRecord,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: ordersSchema,
      });
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        workflowPort,
        previousSteps: [makeLoadRelatedPreviousStep(2)],
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(bindTools).toHaveBeenCalledTimes(2);

      // First call: select-record tool
      const selectTool = bindTools.mock.calls[0][0][0];
      expect(selectTool.name).toBe('select-record');

      // Second call: read-selected-record-fields tool
      const readTool = bindTools.mock.calls[1][0][0];
      expect(readTool.name).toBe('read-selected-record-fields');

      const selectMessages = invoke.mock.calls[0][0];
      expect(selectMessages).toHaveLength(2);
      expect(selectMessages[0].content).toContain('Step executed by');
      expect(selectMessages[0].content).toContain('selecting the most relevant record');
      expect(selectMessages[0].content).not.toContain('Sub-workflow call on');
      expect(selectMessages[1].content).toContain('Read the customer email');

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            fields: [{ value: 'john@example.com', name: 'email', displayName: 'Email' }],
          },
          selectedRecordRef: expect.objectContaining({
            recordId: [42],
            collectionName: 'customers',
          }),
        }),
      );
    });

    it('reads fields from the second record when AI selects it', async () => {
      const baseRecordRef = makeRecordRef({ stepIndex: 1 });
      const relatedRecord = makeRecordRef({
        stepIndex: 2,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionId: 'col-orders',
        collectionDisplayName: 'Orders',
        fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
      });

      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'select-record',
              args: { recordIdentifier: 'Step 2 - Orders #99' },
              id: 'call_1',
            },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'read-selected-record-fields',
              args: { fieldNames: ['total'] },
              id: 'call_2',
            },
          ],
        });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 2,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRecord,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: ordersSchema,
      });
      const agentPort = makeMockAgentPort({
        orders: { values: { total: 150 } },
      });
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        workflowPort,
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(2)],
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            fields: [{ value: 150, name: 'total', displayName: 'Total' }],
          },
          selectedRecordRef: expect.objectContaining({
            recordId: [99],
            collectionName: 'orders',
          }),
        }),
      );
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.anything(),
        { activityLogger: context.activityLogger },
      );
    });

    it('includes step index in select-record tool schema when records have stepIndex', async () => {
      const baseRecordRef = makeRecordRef({ stepIndex: 3 });
      const relatedRecord = makeRecordRef({
        stepIndex: 5,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
      });

      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'select-record',
              args: { recordIdentifier: 'Step 3 - Customers #42' },
              id: 'call_1',
            },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'read-selected-record-fields',
              args: { fieldNames: ['email'] },
              id: 'call_2',
            },
          ],
        });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 5,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRecord,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: ordersSchema,
      });
      const executor = new ReadRecordStepExecutor(
        makeContext({
          baseRecordRef,
          model,
          runStore,
          workflowPort,
          previousSteps: [makeLoadRelatedPreviousStep(5)],
        }),
      );

      await executor.execute();

      const selectTool = bindTools.mock.calls[0][0][0];
      const schemaShape = selectTool.schema.shape;
      // Enum values should include step-prefixed identifiers
      expect(schemaShape.recordIdentifier.options).toEqual([
        'Step 3 - Customers #42',
        'Step 5 - Orders #99',
      ]);
    });
  });

  describe('AI record selection failure', () => {
    it('returns error when AI selects a non-existent record identifier', async () => {
      const baseRecordRef = makeRecordRef();
      const relatedRecord = makeRecordRef({
        stepIndex: 1,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
      });

      const invoke = jest.fn().mockResolvedValueOnce({
        tool_calls: [
          { name: 'select-record', args: { recordIdentifier: 'NonExistent #999' }, id: 'call_1' },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 1,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRecord,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: ordersSchema,
      });
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        workflowPort,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI made an unexpected choice. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('agentPort.getRecord error', () => {
    it('returns error when agentPort.getRecord throws a WorkflowExecutorError', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getRecord as jest.Mock).mockRejectedValue(
        new RecordNotFoundError('customers', [42]),
      );
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore, agentPort });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'The record no longer exists. It may have been deleted.',
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error outcome for infrastructure errors', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getRecord as jest.Mock).mockRejectedValue(new Error('Connection refused'));
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const context = makeContext({ model: mockModel.model, agentPort });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns user message and logs cause when agentPort.getRecord throws an infra error', async () => {
      const logger = jest.fn();
      const agentPort = makeMockAgentPort();
      // Prod adapter normalizes infra errors into AgentPortError — simulate here.
      (agentPort.getRecord as jest.Mock).mockRejectedValue(
        new AgentPortError('getRecord', new Error('DB connection lost')),
      );
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const context = makeContext({ model: mockModel.model, agentPort, logger });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An error occurred while accessing your data. Please try again.',
      );
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Agent port "getRecord" failed: DB connection lost',
        expect.objectContaining({ cause: 'DB connection lost' }),
      );
    });
  });

  describe('model error', () => {
    it('returns error outcome for non-WorkflowExecutorError from AI invocation', async () => {
      const invoke = jest.fn().mockRejectedValue(new Error('API timeout'));
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });
  });

  describe('malformed tool call', () => {
    it('returns error status on malformed tool call', async () => {
      const invoke = jest.fn().mockResolvedValue({
        tool_calls: [],
        invalid_tool_calls: [
          { name: 'read-selected-record-fields', args: '{bad json', error: 'JSON parse error' },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI returned an unexpected response. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error status when AI returns no tool call at all', async () => {
      const invoke = jest.fn().mockResolvedValue({ tool_calls: [] });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI couldn't decide what to do. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('RunStore error propagation', () => {
    it('returns error outcome when saveStepExecution fails', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        saveStepExecution: jest.fn().mockRejectedValue(new Error('Storage full')),
      });
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome when getStepExecutions fails', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockRejectedValue(new Error('Connection lost')),
      });
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });
  });

  describe('previous steps context', () => {
    it('includes previous steps summary in read-field messages', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'condition',
            stepIndex: 0,
            executionParams: { answer: 'Yes', reasoning: 'Approved' },
          },
        ]),
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        previousSteps: [
          {
            stepDefinition: {
              type: StepType.Condition,
              executionType: StepExecutionMode.Manual,
              options: ['Yes', 'No'],
              prompt: 'Should we proceed?',
            },
            stepOutcome: {
              type: 'condition',
              stepId: 'prev-step',
              stepIndex: 0,
              status: 'success',
            },
          },
        ],
      });
      const executor = new ReadRecordStepExecutor({
        ...context,
        stepId: 'read-2',
        stepIndex: 1,
      });

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toContain('Step executed by');
      expect(messages[0].content).toContain('Should we proceed?');
      expect(messages[0].content).toContain('"answer":"Yes"');
      expect(messages[0].content).toContain('reading fields from a record');
    });
  });

  describe('default prompt', () => {
    it('uses default prompt when step.prompt is undefined', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ prompt: undefined }),
      });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      const humanMessage = messages[messages.length - 1];
      expect(humanMessage.content).toBe('**Request**: Read the relevant fields.');
    });
  });

  describe('saveStepExecution arguments', () => {
    it('saves executionParams, executionResult, and selectedRecord', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email', 'name'] });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepIndex: 3,
      });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'read-record',
        stepIndex: 3,
        executionParams: {
          fields: [
            { name: 'email', displayName: 'Email' },
            { name: 'name', displayName: 'Full Name' },
          ],
        },
        executionResult: {
          fields: [
            { value: 'john@example.com', name: 'email', displayName: 'Email' },
            { value: 'John Doe', name: 'name', displayName: 'Full Name' },
          ],
        },
        selectedRecordRef: {
          collectionName: 'customers',
          recordId: [42],
          stepIndex: 0,
        },
      });
    });
  });

  describe('pre-recorded args', () => {
    it('skips AI calls when fieldNames are pre-recorded', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepDefinition: makeStep({
          preRecordedArgs: { fieldNames: ['email'] },
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      // Pre-recorded reference is the technical name 'email'; the persisted displayName 'Email'
      // is resolved from the schema, not received on the wire.
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            fields: [{ value: 'john@example.com', name: 'email', displayName: 'Email' }],
          },
        }),
      );
    });

    it('skips record selection AI when selectedRecordStepIndex is pre-recorded', async () => {
      const relatedRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
      const mockModel = makeMockModel({ fieldNames: ['Email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 1,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRef,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
        stepDefinition: makeStep({
          preRecordedArgs: { selectedRecordStepIndex: 1 },
        }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: makeCollectionSchema({
            collectionName: 'orders',
            collectionDisplayName: 'Orders',
          }),
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Only 1 AI call (selectFields), not 2 (no selectRecordRef)
      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
    });

    it('skips all AI calls when both selectedRecordStepIndex and fieldNames are pre-recorded', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepDefinition: makeStep({
          preRecordedArgs: { selectedRecordStepIndex: 0, fieldNames: ['email'] },
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('returns error when pre-recorded stepIndex does not match any record', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          preRecordedArgs: { selectedRecordStepIndex: 99 },
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
    });

    it('classifies invalid pre-recorded fieldNames as a configuration error', async () => {
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({
          preRecordedArgs: { fieldNames: ['non_existent_field'] },
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      // Names the pin, not the prompt: the operator cannot rephrase their way to a field the
      // workflow fixed in preRecordedArgs. Same wording Update Data gives for the same rename.
      expect(result.stepOutcome.error).toBe(
        'The field pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
    });

    it('resolves a pre-recorded technical fieldName to its own field, not another whose displayName collides', async () => {
      const runStore = makeMockRunStore();
      // Field B's displayName ('status') equals field A's technical fieldName ('status').
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [
            { fieldName: 'status', displayName: 'Internal Note', isRelationship: false },
            { fieldName: 'note', displayName: 'status', isRelationship: false },
          ],
        }),
      });
      const agentPort = makeMockAgentPort({
        customers: { values: { status: 'active', note: 'B' } },
      });
      const context = makeContext({
        model: makeMockModel().model,
        runStore,
        workflowPort,
        agentPort,
        stepDefinition: makeStep({ preRecordedArgs: { fieldNames: ['status'] } }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Reads field A ('status'), not field B ('note' / displayName 'status').
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            fields: [{ value: 'active', name: 'status', displayName: 'Internal Note' }],
          },
        }),
      );
    });

    it('falls back to AI when no preRecordedArgs', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const context = makeContext({ model: mockModel.model });
      const executor = new ReadRecordStepExecutor(context);

      await executor.execute();

      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
    });

    it('resolves the source record deterministically from selectedRecordStepId (no select-record AI)', async () => {
      const relatedRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
      const mockModel = makeMockModel({ fieldNames: ['Email'] });
      const agentPort = makeMockAgentPort({ orders: { values: { email: 'ord@example.com' } } });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 1,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRef,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
        stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepId: 'load-1' } }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: makeCollectionSchema({
            collectionName: 'orders',
            collectionDisplayName: 'Orders',
          }),
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Only selectFields ran (1 AI call); no select-record round.
      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('resolves WORKFLOW_START_STEP_ID to the base record', async () => {
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          preRecordedArgs: { selectedRecordStepId: WORKFLOW_START_STEP_ID },
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('returns error when selectedRecordStepId matches no source step', async () => {
      const context = makeContext({
        stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepId: 'nope' } }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The pre-configured step parameters are invalid');
    });

    // An empty id is a pin that lost its target, not an absent pin: falling back to AI selection
    // would silently read a different record than the workflow was configured to read.
    it('rejects an empty selectedRecordStepId instead of selecting a record with AI', async () => {
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepId: '' } }),
      });

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The pre-configured step parameters are invalid');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('returns SourceRecordMissingError when the pinned source step loaded no record', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([
            { type: 'load-related-record', stepIndex: 1, executionResult: undefined },
          ]),
      });
      const context = makeContext({
        runStore,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
        stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepId: 'load-1' } }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "This step uses its source step as its source, but that step didn't load any record.",
      );
    });

    it('says the pinned source loads several records when it ran once per record', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([{ type: 'load-related-record', stepIndex: 1, iterations: [] }]),
      });
      const context = makeContext({
        runStore,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
        stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepId: 'load-1' } }),
      });

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toContain('several');
    });

    it('runs zero AI rounds when both selectedRecordStepId and fieldNames are pre-recorded', async () => {
      const relatedRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
      const mockModel = makeMockModel({ fieldNames: [] });
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 1,
            executionResult: {
              relation: { name: 'order', displayName: 'Order' },
              record: relatedRef,
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(1)],
        stepDefinition: makeStep({
          preRecordedArgs: { selectedRecordStepId: 'load-1', fieldNames: ['total'] },
        }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: makeCollectionSchema({
            collectionName: 'orders',
            collectionDisplayName: 'Orders',
            fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
          }),
        }),
      });
      const executor = new ReadRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).toHaveBeenCalledTimes(0);
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99], fields: ['total'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });
  });

  describe('record pool after revision', () => {
    // After a revision, dead-branch records must leave the pool. A live clone (new stepIndex,
    // never run by the executor) inherits its record from the copied step (originalStepIndex);
    // a re-executed step uses its OWN entry and never resurfaces the superseded original's
    // record — own-index-first resolution.
    function makeLoadRelatedExecution(stepIndex: number, recordId: number) {
      return {
        type: 'load-related-record',
        stepIndex,
        executionResult: {
          relation: { name: 'order', displayName: 'Order' },
          record: makeRecordRef({ collectionName: 'orders', recordId: [recordId], stepIndex }),
        },
        selectedRecordRef: makeRecordRef(),
      };
    }

    const ordersSchema = () =>
      makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
      });

    it('ignores records persisted by dead-branch steps when no live step claims them', async () => {
      // Given: the RunStore still holds a record loaded before the revision, but the cleaned
      // previousSteps no longer contains any load-related step.
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([makeLoadRelatedExecution(2, 99)]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        previousSteps: [],
      });
      const executor = new ReadRecordStepExecutor(context);

      // When
      const result = await executor.execute();

      // Then: the pool collapsed to the base record — no select-record AI round happened,
      // and the read targeted the base record, not the stale order.
      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
      expect((mockModel.bindTools.mock.calls[0][0][0] as { name: string }).name).toBe(
        'read-selected-record-fields',
      );
      expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it("resolves a clone's record from the copied step's original RunStore entry", async () => {
      // Given: the live previous step is a clone at idx 7 (never run by the executor) that
      // copies idx 3, where its execution and record are stored.
      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'select-record', args: { recordIdentifier: 'Step 3 - Orders #99' }, id: 'c1' },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'read-selected-record-fields', args: { fieldNames: ['total'] }, id: 'c2' },
          ],
        });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([makeLoadRelatedExecution(3, 99)]),
      });
      const agentPort = makeMockAgentPort({ orders: { values: { total: 150 } } });
      const context = makeContext({
        model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: ordersSchema(),
        }),
        previousSteps: [makeLoadRelatedPreviousStep(7, 3)],
      });
      const executor = new ReadRecordStepExecutor(context);

      // When
      const result = await executor.execute();

      // Then: the clone's record was offered and readable.
      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('does not resurface the copied original record when the re-executed step has no record (Alban repro)', async () => {
      // Given: a re-executed load step at idx 10 that copies idx 3 (originalStepIndex 3, where a
      // record was loaded before the revision) but produced no record of its own (skipped /
      // handled manually — its own entry has no executionResult.record).
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([
            makeLoadRelatedExecution(3, 99),
            { type: 'load-related-record', stepIndex: 10, executionResult: { skipped: true } },
          ]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(10, 3)],
      });
      const executor = new ReadRecordStepExecutor(context);

      // When
      const result = await executor.execute();

      // Then: own-index-first resolves idx 10 (record-less), so the dead idx-3 record never
      // enters the pool — it collapses to the base record, no select-record round.
      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
      expect((mockModel.bindTools.mock.calls[0][0][0] as { name: string }).name).toBe(
        'read-selected-record-fields',
      );
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('does not resurface the copied original record when the re-executed step errored (no own entry)', async () => {
      // Given: the user revised "Load related", whose re-run ERRORED. A fully-automated
      // load-related persists nothing on error, so the clone at idx 10 (originalStepIndex 3) has
      // no own RunStore entry — only the pre-revision idx-3 record survives in the store.
      const mockModel = makeMockModel({ fieldNames: ['email'] });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([makeLoadRelatedExecution(3, 99)]),
      });
      const agentPort = makeMockAgentPort();
      const erroredClone: Step = {
        ...makeLoadRelatedPreviousStep(10, 3),
        stepOutcome: { type: 'record', stepId: 'load-10', stepIndex: 10, status: 'error' },
      };
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        previousSteps: [erroredClone],
      });
      const executor = new ReadRecordStepExecutor(context);

      // When
      const result = await executor.execute();

      // Then: the errored clone inherits nothing, so the dead idx-3 record never enters the pool —
      // it collapses to the base record, no select-record round.
      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
      expect((mockModel.bindTools.mock.calls[0][0][0] as { name: string }).name).toBe(
        'read-selected-record-fields',
      );
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('offers both records when the same step ran twice on the live path (LinkTo loop)', async () => {
      // Given: a loop executed the same load step at idx 0 and idx 2 — two distinct live
      // instances, two distinct records, each resolved from its own index; neither shadows the other.
      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'select-record', args: { recordIdentifier: 'Step 2 - Orders #77' }, id: 'c1' },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'read-selected-record-fields', args: { fieldNames: ['total'] }, id: 'c2' },
          ],
        });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const model = { bindTools } as unknown as ExecutionContext['model'];

      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([makeLoadRelatedExecution(0, 99), makeLoadRelatedExecution(2, 77)]),
      });
      const agentPort = makeMockAgentPort({ orders: { values: { total: 150 } } });
      const context = makeContext({
        model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: ordersSchema(),
        }),
        previousSteps: [makeLoadRelatedPreviousStep(0), makeLoadRelatedPreviousStep(2)],
        baseRecordRef: makeRecordRef({ stepIndex: 4 }),
      });
      const executor = new ReadRecordStepExecutor(context);

      // When
      const result = await executor.execute();

      // Then
      const selectTool = bindTools.mock.calls[0][0][0] as {
        schema: { shape: { recordIdentifier: { options: string[] } } };
      };
      expect(selectTool.schema.shape.recordIdentifier.options).toEqual([
        'Step 4 - Customers #42',
        'Step 0 - Orders #99',
        'Step 2 - Orders #77',
      ]);
      expect(result.stepOutcome.status).toBe('success');
    });
  });

  // The calling step's pin wins over the run's record, and another collection's record is refused.
  describe('workflow-start inside a sub-workflow call', () => {
    const pinnedOrderRef = makeRecordRef({
      collectionName: 'orders',
      recordId: [99],
      stepIndex: 1,
    });

    function makeCalledContext(
      callScope: CallScope,
      overrides: Parameters<typeof makeContext>[0] = {},
    ): ExecutionContext<ReadRecordStepDefinition> {
      return makeContext({ callScope, ...overrides });
    }

    function makePinnedSourceStep(title: string): Step {
      return {
        stepDefinition: {
          type: StepType.LoadRelatedRecord,
          executionType: StepExecutionMode.FullyAutomated,
          title,
          prompt: 'Load the order',
        },
        stepOutcome: { type: 'record', stepId: 'load-1', stepIndex: 1, status: 'success' },
      };
    }

    function makeSourceRunStore(record: RecordRef = pinnedOrderRef): RunStore {
      return makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'load-related-record',
            stepIndex: 1,
            executionResult: { relation: { name: 'order', displayName: 'Order' }, record },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
    }

    function makeOrdersWorkflowPort(): WorkflowPort {
      return makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: makeCollectionSchema({
          collectionName: 'orders',
          collectionDisplayName: 'Orders',
          fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
        }),
      });
    }

    function makeWorkflowStartStep(fieldNames: string[]) {
      return makeStep({
        preRecordedArgs: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldNames },
      });
    }

    it('resolves workflow-start to the record the call pinned, not the run record', async () => {
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['total']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99], fields: ['total'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome.status).toBe('success');
    });

    describe('a call opened once per record of a Multiple step', () => {
      const uboRef = (id: number) =>
        makeRecordRef({ collectionName: 'ubos', recordId: [id], stepIndex: 1 });
      const multipleExecution = {
        type: 'load-related-record',
        stepIndex: 1,
        executionResult: {
          relation: { name: 'ubos', displayName: 'UBOs' },
          records: [uboRef(1), uboRef(2), uboRef(3)],
        },
        selectedRecordRef: makeRecordRef(),
      };
      const ubosWorkflowPort = () =>
        makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          ubos: makeCollectionSchema({
            collectionName: 'ubos',
            collectionDisplayName: 'UBOs',
            fields: [{ fieldName: 'share', displayName: 'Share', isRelationship: false }],
          }),
          orders: makeCollectionSchema({
            collectionName: 'orders',
            collectionDisplayName: 'Orders',
            fields: [{ fieldName: 'total', displayName: 'Total', isRelationship: false }],
          }),
        });
      const callContext = (overrides: Parameters<typeof makeContext>[0] = {}) =>
        makeCalledContext(
          { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'ubos' },
          {
            runStore: makeMockRunStore({
              getStepExecutions: jest.fn().mockResolvedValue([multipleExecution]),
            }),
            previousSteps: [makePinnedSourceStep('Load UBOs')],
            workflowPort: ubosWorkflowPort(),
            stepDefinition: makeWorkflowStartStep(['share']),
            ...overrides,
          },
        );

      // The factory narrows the run store to the call's record, so the pin reads that record alone.
      it("resolves workflow-start to the call's record of the Multiple step", async () => {
        const agentPort = makeMockAgentPort({ ubos: { values: { share: 30 } } });
        const runStore = new CallRecordRunStore(
          makeMockRunStore({ getStepExecutions: jest.fn().mockResolvedValue([multipleExecution]) }),
          uboRef(2),
          2,
        );

        const result = await new ReadRecordStepExecutor(
          callContext({ agentPort, runStore }),
        ).execute();

        expect(agentPort.getRecord).toHaveBeenCalledWith(
          expect.objectContaining({ collection: 'ubos', id: [2], fields: ['share'] }),
          expect.objectContaining({ id: 1 }),
          expect.anything(),
        );
        expect(result.stepOutcome.status).toBe('success');
      });

      it('still refuses a call on a Multiple step opened once for all its records', async () => {
        const result = await new ReadRecordStepExecutor(callContext()).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          errorKind: 'call-site',
          error:
            'The Sub-workflow step that called this workflow takes its record from "Load UBOs", ' +
            'which loads several records. Set its record to a step that loads one.',
        });
      });

      // With no record loaded the orchestrator opens one call without an index.
      it('says the Multiple step loaded no record for the Sub-workflow to run for', async () => {
        const multipleStep = makePinnedSourceStep('Load UBOs');
        const emptyExecution = {
          type: 'load-related-record',
          stepIndex: 1,
          executionParams: { name: 'ubos', displayName: 'UBOs' },
          executionResult: { skipped: true },
          selectedRecordRef: makeRecordRef(),
        };

        const result = await new ReadRecordStepExecutor(
          callContext({
            runStore: makeMockRunStore({
              getStepExecutions: jest.fn().mockResolvedValue([emptyExecution]),
            }),
            previousSteps: [
              {
                ...multipleStep,
                stepDefinition: {
                  ...multipleStep.stepDefinition,
                  preRecordedArgs: { multiple: true },
                },
              } as Step,
            ],
          }),
        ).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          errorKind: 'empty-source',
          errorSourceStepIndex: 1,
          error:
            '"Load UBOs" loaded no UBOs, so the Sub-workflow that runs once for each has none to run for.',
        });
      });

      it('refuses a call pinned to a step that runs once per record without being Multiple', async () => {
        const perRecordExecution = {
          type: 'load-related-record',
          stepIndex: 1,
          iterations: [
            {
              sourceRecordRef: uboRef(1),
              attempt: 1,
              executionResult: {
                relation: { name: 'address', displayName: 'Address' },
                record: makeRecordRef({ collectionName: 'ubos', recordId: [10], stepIndex: 1 }),
              },
            },
          ],
        };

        const result = await new ReadRecordStepExecutor(
          callContext({
            runStore: makeMockRunStore({
              getStepExecutions: jest.fn().mockResolvedValue([perRecordExecution]),
            }),
            previousSteps: [makePinnedSourceStep('Load each address')],
          }),
        ).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          errorKind: 'call-site',
          error:
            'The Sub-workflow step that called this workflow takes its record from "Load each address", ' +
            'which runs once for each record of a Multiple step. Set its record to a step that loads one record.',
        });
      });

      // The factory wraps the run store of a step inside a call opened once per record.
      it("offers the AI the call's record and the calling workflow's single loads, never the other records", async () => {
        const invoke = jest
          .fn()
          .mockResolvedValueOnce({
            tool_calls: [
              { name: 'select-record', args: { recordIdentifier: 'Step 1 - UBOs #2' }, id: 'c1' },
            ],
          })
          .mockResolvedValueOnce({
            tool_calls: [
              { name: 'read-selected-record-fields', args: { fieldNames: ['Share'] }, id: 'c2' },
            ],
          });
        const bindTools = jest.fn().mockReturnValue({ invoke });
        const orderLoad: Step = {
          stepDefinition: {
            type: StepType.LoadRelatedRecord,
            executionType: StepExecutionMode.FullyAutomated,
            prompt: 'Load the order',
          },
          stepOutcome: { type: 'record', stepId: 'load-2', stepIndex: 2, status: 'success' },
        };
        const orderExecution = {
          type: 'load-related-record',
          stepIndex: 2,
          executionResult: {
            relation: { name: 'order', displayName: 'Order' },
            record: makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 2 }),
          },
          selectedRecordRef: makeRecordRef(),
        };
        const agentPort = makeMockAgentPort({ ubos: { values: { share: 30 } } });
        const baseStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([multipleExecution, orderExecution]),
        });

        const result = await new ReadRecordStepExecutor(
          callContext({
            agentPort,
            model: { bindTools } as unknown as ExecutionContext['model'],
            runStore: new CallRecordRunStore(baseStore, uboRef(2), 2),
            previousSteps: [makePinnedSourceStep('Load UBOs'), orderLoad],
            stepDefinition: makeStep({ prompt: "Read the UBO's share" }),
          }),
        ).execute();

        const selectTool = bindTools.mock.calls[0][0][0];
        expect(selectTool.schema.shape.recordIdentifier.options).toEqual([
          'Step 1 - UBOs #2',
          'Step 0 - Customers #42',
          'Step 2 - Orders #99',
        ]);
        expect(agentPort.getRecord).toHaveBeenCalledWith(
          expect.objectContaining({ collection: 'ubos', id: [2], fields: ['share'] }),
          expect.objectContaining({ id: 1 }),
          expect.anything(),
        );
        expect(result.stepOutcome.status).toBe('success');
      });
    });

    // Step ids are unique only per workflow, so a copy, a self-call or a closed sibling must not
    // answer the pin its caller wrote.
    it.each([
      { frame: 'inside a call', ownIndex: 4, closedIndex: 1 },
      { frame: 'at the root', ownIndex: 0, closedIndex: 2 },
    ])(
      'resolves a step pinned $frame against its own frame, not a closed call repeating its id',
      async ({ ownIndex, closedIndex }) => {
        const loadStep = (stepIndex: number): Step => ({
          stepDefinition: {
            type: StepType.LoadRelatedRecord,
            executionType: StepExecutionMode.FullyAutomated,
            title: 'Load the order',
            prompt: 'Load the order',
          },
          stepOutcome: { type: 'record', stepId: 'load-1', stepIndex, status: 'success' },
        });
        const execution = (stepIndex: number, recordId: number) => ({
          type: 'load-related-record',
          stepIndex,
          executionResult: {
            relation: { name: 'order', displayName: 'Order' },
            record: makeRecordRef({ collectionName: 'orders', recordId: [recordId], stepIndex }),
          },
          selectedRecordRef: makeRecordRef(),
        });
        const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
        const context = makeCalledContext(
          { currentFrameStepIndexes: [ownIndex] },
          {
            agentPort,
            runStore: makeMockRunStore({
              getStepExecutions: jest
                .fn()
                .mockResolvedValue([execution(ownIndex, 111), execution(closedIndex, 333)]),
            }),
            previousSteps: [loadStep(ownIndex), loadStep(closedIndex)].sort(
              (a, b) => a.stepOutcome.stepIndex - b.stepOutcome.stepIndex,
            ),
            workflowPort: makeOrdersWorkflowPort(),
            stepDefinition: makeStep({
              preRecordedArgs: { selectedRecordStepId: 'load-1', fieldNames: ['total'] },
            }),
          },
        );

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(agentPort.getRecord).toHaveBeenCalledWith(
          expect.objectContaining({ collection: 'orders', id: [111] }),
          expect.anything(),
          expect.anything(),
        );
        expect(result.stepOutcome.status).toBe('success');
      },
    );

    it('resolves the call pin against the caller, not a step of the called workflow repeating its id', async () => {
      const calleeStep = (stepIndex: number): Step => ({
        stepDefinition: {
          type: StepType.LoadRelatedRecord,
          executionType: StepExecutionMode.FullyAutomated,
          title: 'Load the order',
          prompt: 'Load the order',
        },
        stepOutcome: { type: 'record', stepId: 'load-1', stepIndex, status: 'success' },
      });
      const execution = (stepIndex: number, recordId: number) => ({
        type: 'load-related-record',
        stepIndex,
        executionResult: {
          relation: { name: 'order', displayName: 'Order' },
          record: makeRecordRef({ collectionName: 'orders', recordId: [recordId], stepIndex }),
        },
        selectedRecordRef: makeRecordRef(),
      });
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const context = makeCalledContext(
        {
          selectedRecordStepId: 'load-1',
          pinnedFrameStepIndexes: [1],
          calledWorkflowCollectionName: 'orders',
        },
        {
          agentPort,
          runStore: makeMockRunStore({
            getStepExecutions: jest.fn().mockResolvedValue([execution(1, 99), execution(3, 77)]),
          }),
          previousSteps: [calleeStep(1), calleeStep(3)],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['total']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99], fields: ['total'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome.status).toBe('success');
    });

    it('falls back to the run record when the call pins none', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { calledWorkflowCollectionName: 'customers' },
        { agentPort, stepDefinition: makeWorkflowStartStep(['email']) },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42], fields: ['email'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('resolves workflow-start to the run record for a call that sends neither value', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        {},
        {
          agentPort,
          stepDefinition: makeWorkflowStartStep(['email']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42], fields: ['email'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('names both collections when the pinned record is of another collection than the called workflow', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'invoices' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['email']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This workflow runs on invoices, but the step that called it sent a record from orders. ' +
          'Set the record on the Sub-workflow step in the calling workflow.',
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    // An unpinned call is a step built before the pin existed: it keeps today's behaviour until the
    // Editor sets "On record", even across collections.
    it('keeps the run record on an unpinned call whose called workflow is on another collection', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { calledWorkflowCollectionName: 'orders' },
        { agentPort, stepDefinition: makeWorkflowStartStep(['email']) },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42], fields: ['email'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    // A call pinning "workflow start" at the top of the run sends no step to resolve, but it is
    // pinned: the run's record is what it pins, and it is checked like any other pinned record.
    it('refuses the run record for a call pinning workflow-start whose called workflow is on another collection', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { isPinned: true, calledWorkflowCollectionName: 'orders' },
        { agentPort, stepDefinition: makeWorkflowStartStep(['email']) },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This workflow runs on orders, but the step that called it sent a record from customers. ' +
          'Set the record on the Sub-workflow step in the calling workflow.',
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('uses the run record for a call pinning workflow-start whose called workflow is on its collection', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { isPinned: true, calledWorkflowCollectionName: 'customers' },
        { agentPort, stepDefinition: makeWorkflowStartStep(['email']) },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42], fields: ['email'] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    // Collection names are compared as they are written: two names differing only in case are two
    // collections, here as everywhere else in this package.
    it('treats a called collection differing from the record only in case as a mismatch', async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'Orders' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['email']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This workflow runs on Orders, but the step that called it sent a record from orders. ' +
          'Set the record on the Sub-workflow step in the calling workflow.',
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('classifies a collection mismatch as call-site and blames no step', async () => {
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'invoices' },
        {
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['email']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('call-site');
      expect(result.stepOutcome.errorSourceStepIndex).toBeUndefined();
    });

    it('uses the pinned record when the call sends no called collection', async () => {
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['total']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome.status).toBe('success');
    });

    // The called step pins workflow start correctly, so the message has to send the operator to the
    // Sub-workflow step that set the pin rather than blame the step it is shown on.
    it('points at the Sub-workflow step when the call pins a step the run never took', async () => {
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-404', calledWorkflowCollectionName: 'orders' },
        {
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['email']),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'The Sub-workflow step that called this workflow takes its record from a step that did ' +
          'not run before it. Change the record on that Sub-workflow step.',
      );
      expect(result.stepOutcome.errorKind).toBe('call-site');
    });

    it('leaves a step pinned to a load-related step unguarded by the called collection', async () => {
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'invoices' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeStep({
            preRecordedArgs: { selectedRecordStepId: 'load-1', fieldNames: ['total'] },
          }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    // With no call record to list first, the AI-chosen step fails like the call's pinned ones.
    it("fails an AI-chosen read when the call's pinned step never ran", async () => {
      const agentPort = makeMockAgentPort();
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'invoices' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeStep({ preRecordedArgs: { fieldNames: ['email'] } }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'The Sub-workflow step that called this workflow takes its record from a step that did not run before it. Change the record on that Sub-workflow step.',
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('resolves the same pinned record on a repeated execution of the step', async () => {
      const agentPort = makeMockAgentPort({ orders: { values: { total: 100 } } });
      const context = makeCalledContext(
        { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
        {
          agentPort,
          runStore: makeSourceRunStore(),
          previousSteps: [makePinnedSourceStep('Load the order')],
          workflowPort: makeOrdersWorkflowPort(),
          stepDefinition: makeWorkflowStartStep(['total']),
        },
      );

      await new ReadRecordStepExecutor(context).execute();
      await new ReadRecordStepExecutor(context).execute();

      expect(agentPort.getRecord).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(agentPort.getRecord).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    // The editor mirrors this literal in app/features/workflow-editor/configuration.ts, and the two
    // repositories share no code, so the literal is the whole agreement.
    it('keeps the workflow-start sentinel the editor mirrors in app/features/workflow-editor/configuration.ts', () => {
      expect(WORKFLOW_START_STEP_ID).toBe('workflow-start');
    });
  });
});

// Inside a call pinned to a record, Get Data still reads any record, the call's record listed first.
describe('ReadRecordStepExecutor inside a Sub-workflow call', () => {
  const ordersRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
  const accountsRef = makeRecordRef({ collectionName: 'accounts', recordId: [5], stepIndex: 2 });
  const itemsRef = makeRecordRef({ collectionName: 'items', recordId: [7], stepIndex: 4 });
  const callScope: CallScope = {
    selectedRecordStepId: 'load-1',
    pinnedFrameStepIndexes: [1, 2],
    currentFrameStepIndexes: [4],
    calledWorkflowCollectionName: 'orders',
    isPinned: true,
    startStepIndex: 3,
  };

  function loadStep(stepIndex: number): Step {
    return {
      stepDefinition: {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Load',
      },
      stepOutcome: { type: 'record', stepId: `load-${stepIndex}`, stepIndex, status: 'success' },
    };
  }

  it("lists the call's record first and still lets the AI read the calling workflow's", async () => {
    const loaded = [ordersRef, accountsRef, itemsRef];
    const invoke = jest.fn().mockResolvedValue({
      tool_calls: [
        { name: 'select-record', args: { recordIdentifier: 'Step 0 - Customers #42' }, id: 'c1' },
      ],
    });
    const bindTools = jest.fn().mockReturnValue({ invoke });
    const agentPort = makeMockAgentPort();
    const context = makeContext({
      stepIndex: 5,
      callScope,
      agentPort,
      model: { bindTools } as unknown as ExecutionContext['model'],
      stepDefinition: makeStep({ preRecordedArgs: { fieldNames: ['email'] } }),
      workflowPort: makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        orders: makeCollectionSchema({ collectionName: 'orders', collectionDisplayName: 'Orders' }),
        accounts: makeCollectionSchema({
          collectionName: 'accounts',
          collectionDisplayName: 'Accounts',
        }),
        items: makeCollectionSchema({ collectionName: 'items', collectionDisplayName: 'Items' }),
      }),
      runStore: makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue(
          loaded.map(record => ({
            type: 'load-related-record',
            stepIndex: record.stepIndex,
            executionResult: { relation: { name: 'rel', displayName: 'Rel' }, record },
            selectedRecordRef: makeRecordRef(),
          })),
        ),
      }),
      previousSteps: loaded.map(record => loadStep(record.stepIndex)),
    });

    const result = await new ReadRecordStepExecutor(context).execute();

    const tool = bindTools.mock.calls[0][0][0] as {
      schema: { shape: { recordIdentifier: { options: string[] } } };
    };
    expect(tool.schema.shape.recordIdentifier.options).toEqual([
      'Step 1 - Orders #99',
      'Step 0 - Customers #42',
      'Step 2 - Accounts #5',
      'Step 4 - Items #7',
    ]);
    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.getRecord).toHaveBeenCalledWith(
      { collection: 'customers', id: [42], fields: ['email'] },
      expect.objectContaining({ id: 1 }),
      expect.anything(),
    );
  });
});
