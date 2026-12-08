import type { AgentAudit, AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext } from '../../src/types/execution-context';
import type { UpdateRecordStepExecutionData } from '../../src/types/step-execution-data';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { UpdateRecordStepDefinition } from '../../src/types/validated/step-definition';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import activityLogContext from './activity-log-context';
import {
  ActivityLogCreationError,
  AgentPortError,
  InvalidPreRecordedArgsError,
  RecordNotFoundError,
  RunStorePortError,
  StepStateError,
} from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import UpdateRecordStepExecutor from '../../src/executors/update-record-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import {
  StepExecutionMode,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

function makeStep(overrides: Partial<UpdateRecordStepDefinition> = {}): UpdateRecordStepDefinition {
  return {
    type: StepType.UpdateRecord,
    executionType: StepExecutionMode.AutomatedWithConfirmation,
    prompt: 'Set the customer status to active',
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
  updatedValues: Record<string, unknown> = { status: 'active', name: 'John Doe' },
): AgentPort {
  return {
    getRecord: jest.fn().mockResolvedValue({ values: updatedValues }),
    updateRecord: jest.fn(async (_query, _user, audit?: AgentAudit) => {
      await audit?.onLogged?.();

      return { collectionName: 'customers', recordId: [42], values: updatedValues };
    }),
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
      { fieldName: 'email', displayName: 'Email', isRelationship: false, type: 'String' },
      { fieldName: 'status', displayName: 'Status', isRelationship: false, type: 'String' },
      { fieldName: 'name', displayName: 'Full Name', isRelationship: false, type: 'String' },
      { fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null },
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

function makeMockModel(toolCallArgs?: Record<string, unknown>, toolName = 'update-record-field') {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: toolCallArgs ? [{ name: toolName, args: toolCallArgs, id: 'call_1' }] : undefined,
  });
  const bindTools = jest.fn().mockReturnValue({ invoke });
  const model = { bindTools } as unknown as ExecutionContext['model'];

  return { model, bindTools, invoke };
}

function makeContext(
  overrides: Partial<ExecutionContext<UpdateRecordStepDefinition>> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext<UpdateRecordStepDefinition> {
  const runId = overrides.runId ?? 'run-1';
  const workflowPort = overrides.workflowPort ?? makeMockWorkflowPort();
  const schemaCache = new SchemaCache();

  const base: Omit<ExecutionContext<UpdateRecordStepDefinition>, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'update-1',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: makeRecordRef(),
    stepDefinition: makeStep(),
    model: makeMockModel({
      input: { fieldName: 'Status', value: 'active', reasoning: 'User requested status change' },
    }).model,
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
    schemaResolver: new SchemaResolver(schemaCache, workflowPort, runId, 1),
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
        schemaResolver: base.schemaResolver,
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

describe('UpdateRecordStepExecutor', () => {
  describe('executionType=FullyAutomated: update direct (Branch B)', () => {
    it('updates the record and returns success', async () => {
      const updatedValues = { status: 'active', name: 'John Doe' };
      const agentPort = makeMockAgentPort(updatedValues);
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'User requested status change' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'update-record',
          stepIndex: 0,
          executionParams: { displayName: 'Status', name: 'status', value: 'active' },
          executionResult: { updatedValues },
          selectedRecordRef: expect.objectContaining({
            collectionName: 'customers',
            recordId: [42],
          }),
        }),
      );
    });
  });

  describe('operation activity log (PRD-442 #1)', () => {
    it('logs the update against the acted record and its collection, not the trigger', async () => {
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: makeMockModel({ input: { fieldName: 'Status', value: 'active', reasoning: 'r' } })
          .model,
        runStore,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      await new UpdateRecordStepExecutor(context).execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'customers', id: [42] }),
        expect.anything(),
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('does not send the update to the agent while only awaiting confirmation', async () => {
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: makeMockModel({ input: { fieldName: 'Status', value: 'active', reasoning: 'r' } })
          .model,
        runStore,
        agentPort,
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('logs against a related record in another collection (cross-collection)', async () => {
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
        fields: [
          { fieldName: 'total', displayName: 'Total', isRelationship: false, type: 'Number' },
        ],
      });

      const invoke = jest
        .fn()
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'select-record', args: { recordIdentifier: 'Step 2 - Orders #99' }, id: 'c1' },
          ],
        })
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'update-record-field',
              args: { input: { fieldName: 'Total', value: 200, reasoning: 'r' } },
              id: 'c2',
            },
          ],
        });
      const model = {
        bindTools: jest.fn().mockReturnValue({ invoke }),
      } as unknown as ExecutionContext['model'];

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
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: ordersSchema,
        }),
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(2)],
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      await new UpdateRecordStepExecutor(context).execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99] }),
        expect.anything(),
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('does not persist the executing marker when the activity log cannot be created', async () => {
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(
        new ActivityLogCreationError(new Error('audit down')),
      );
      const context = makeContext({
        runStore,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'Could not record this step in the audit log. Please try again, or contact your administrator if the problem persists.',
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'executing' }),
      );
    });
  });

  describe('without executionType=FullyAutomated: awaiting-input (Branch C)', () => {
    it('saves execution and returns awaiting-input', async () => {
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'User requested status change' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'update-record',
          stepIndex: 0,
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
          selectedRecordRef: expect.objectContaining({
            collectionName: 'customers',
            recordId: [42],
          }),
        }),
      );
    });
  });

  describe('confirmation accepted (Branch A)', () => {
    it('updates the record when user confirms', async () => {
      const updatedValues = { status: 'active', name: 'John Doe' };
      const agentPort = makeMockAgentPort(updatedValues);
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'active',
        },
        userConfirmation: { userConfirmed: true },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'update-record',
          executionParams: { displayName: 'Status', name: 'status', value: 'active' },
          executionResult: { updatedValues },
          pendingData: {
            displayName: 'Status',
            name: 'status',
            value: 'active',
          },
        }),
      );
    });
  });

  describe('confirmation with user override (Branch A)', () => {
    it('preserves AI suggestion in pendingData and writes user value to executionParams', async () => {
      // Persisted state: AI proposed 'inactive', awaiting confirmation.
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'inactive',
        },
        selectedRecordRef: makeRecordRef(),
      };
      const updatedValues = { status: 'active' };
      const agentPort = makeMockAgentPort(updatedValues);
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      // User confirms with a different value: 'active'.
      const context = makeContext({
        agentPort,
        runStore,
        incomingPendingData: { userConfirmed: true, value: 'active' },
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      // updateRecord must be called with the user-confirmed value.
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );

      // Final persisted execution must keep AI suggestion in pendingData
      // and the user value in executionParams.
      const finalSave = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1];
      expect(finalSave).toEqual(
        expect.objectContaining({
          type: 'update-record',
          pendingData: expect.objectContaining({
            displayName: 'Status',
            name: 'status',
            value: 'inactive', // AI suggestion preserved
          }),
          executionParams: { displayName: 'Status', name: 'status', value: 'active' },
          executionResult: { updatedValues },
        }),
      );
    });
  });

  describe('accept-via-PATCH without value override (Branch A)', () => {
    it('falls back to pendingData.value when userConfirmation has no value key', async () => {
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: 'Status', name: 'status', value: 'active' },
        selectedRecordRef: makeRecordRef(),
      };
      const updatedValues = { status: 'active' };
      const agentPort = makeMockAgentPort(updatedValues);
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({
        agentPort,
        runStore,
        incomingPendingData: { userConfirmed: true },
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      const finalSave = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1];
      expect(finalSave).toEqual(
        expect.objectContaining({
          executionParams: { displayName: 'Status', name: 'status', value: 'active' },
          userConfirmation: { userConfirmed: true },
        }),
      );
    });
  });

  describe('rejection via PATCH with userConfirmation set (Branch A)', () => {
    it('skips the update and ignores any value in userConfirmation', async () => {
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: 'Status', name: 'status', value: 'inactive' },
        selectedRecordRef: makeRecordRef(),
      };
      const agentPort = makeMockAgentPort();
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({
        agentPort,
        runStore,
        incomingPendingData: { userConfirmed: false, value: 'active' },
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
      const finalSave = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1];
      expect(finalSave).toEqual(
        expect.objectContaining({
          executionResult: { skipped: true },
          pendingData: expect.objectContaining({
            value: 'inactive',
          }),
        }),
      );
    });
  });

  describe('confirmation rejected (Branch A)', () => {
    it('skips the update when user rejects', async () => {
      const agentPort = makeMockAgentPort();
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'active',
        },
        userConfirmation: { userConfirmed: false },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: { skipped: true },
          pendingData: {
            displayName: 'Status',
            name: 'status',
            value: 'active',
          },
        }),
      );
    });
  });

  describe('no pending update in phase 2 (Branch A)', () => {
    it('falls through to first-call path when no pending update is found', async () => {
      const runStore = makeMockRunStore({
        init: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        getStepExecutions: jest.fn().mockResolvedValue([]),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
    });

    it('falls through to first-call path when execution exists but stepIndex does not match', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'update-record',
            stepIndex: 5,
            pendingData: { displayName: 'Status', name: 'status', value: 'active' },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
    });

    it('returns error outcome when execution exists but pendingData is absent', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'update-record',
            stepIndex: 0,
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      await expect(executor.execute()).resolves.toMatchObject({
        stepOutcome: {
          type: 'record',
          stepId: 'update-1',
          stepIndex: 0,
          status: 'error',
          error: 'An unexpected error occurred while processing this step.',
        },
      });
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('multi-record AI selection', () => {
    it('uses AI to select among multiple records then selects field', async () => {
      const baseRecordRef = makeRecordRef({ stepIndex: 1 });
      const relatedRecord = makeRecordRef({
        stepIndex: 2,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        fields: [
          { fieldName: 'total', displayName: 'Total', isRelationship: false, type: 'Number' },
          {
            fieldName: 'status',
            displayName: 'Order Status',
            isRelationship: false,
            type: 'String',
          },
        ],
      });

      // First call: select-record, second call: update-record-field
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
              name: 'update-record-field',
              args: {
                input: {
                  fieldName: 'Order Status',
                  value: 'shipped',
                  reasoning: 'Mark as shipped',
                },
              },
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
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(bindTools).toHaveBeenCalledTimes(2);

      const selectTool = bindTools.mock.calls[0][0][0];
      expect(selectTool.name).toBe('select-record');

      const updateTool = bindTools.mock.calls[1][0][0];
      expect(updateTool.name).toBe('update-record-field');

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: {
            displayName: 'Order Status',
            name: 'status',
            value: 'shipped',
          },
          selectedRecordRef: expect.objectContaining({
            recordId: [99],
            collectionName: 'orders',
          }),
        }),
      );
    });
  });

  describe('NoWritableFieldsError', () => {
    it('returns error when all fields are relationships', async () => {
      const schema = makeCollectionSchema({
        fields: [{ fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null }],
      });
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const runStore = makeMockRunStore();
      const workflowPort = makeMockWorkflowPort({ customers: schema });
      const context = makeContext({ model: mockModel.model, runStore, workflowPort });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This record type has no editable fields configured in Forest Admin.',
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('type-less fields (orchestrator drift)', () => {
    it('does not offer a type-less field to the AI, so it never blocks the whole step', async () => {
      const updatedValues = { status: 'active' };
      const agentPort = makeMockAgentPort(updatedValues);
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [
            { fieldName: 'status', displayName: 'Status', isRelationship: false, type: 'String' },
            // Drifted field with no `type`: must be excluded from the AI choices, not fail the step.
            { fieldName: 'age', displayName: 'Age', isRelationship: false },
          ],
        }),
      });
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'r' },
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('throws NoWritableFieldsError when every non-relationship field lacks a type', async () => {
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [{ fieldName: 'age', displayName: 'Age', isRelationship: false }],
        }),
      });
      const context = makeContext({
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'This record type has no editable fields configured in Forest Admin.',
      );
    });
  });

  describe('resolveFieldName failure', () => {
    it('returns error when field is not found during executionType=FullyAutomated (Branch B)', async () => {
      // AI returns a display name that doesn't match any field in the schema
      const mockModel = makeMockModel({
        input: { fieldName: 'NonExistentField', value: 'test', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI selected a field that doesn't exist on this record. Try rephrasing the step's prompt.",
      );
    });
  });

  describe('resolveFieldName fuzzy matching', () => {
    it.each([
      ['snake_case variant', 'full_name', 'Full Name', 'name'],
      ['camelCase variant', 'fullName', 'Full Name', 'name'],
      ['lowercase no separator', 'fullname', 'Full Name', 'name'],
      ['hyphen variant', 'full-name', 'Full Name', 'name'],
    ])(
      'resolves field when LLM returns %s (%s)',
      async (_label, aiReturnedName, _displayName, expectedFieldName) => {
        const agentPort = makeMockAgentPort();
        const mockModel = makeMockModel({
          input: { fieldName: aiReturnedName, value: 'John Doe', reasoning: 'test' },
        });
        const context = makeContext({
          model: mockModel.model,
          agentPort,
          stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
        });
        const executor = new UpdateRecordStepExecutor(context);

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          expect.objectContaining({ values: { [expectedFieldName]: 'John Doe' } }),
          expect.anything(),
          expect.anything(),
        );
      },
    );

    it('returns undefined (field not found) when two fields normalize to the same string', async () => {
      // { displayName: "Full Name", fieldName: "fullname" } and
      // { displayName: "FullName", fieldName: "full_name" } both normalize to "fullname".
      // Returning either one would be a silent wrong pick — undefined is safer.
      const ambiguousSchema = makeCollectionSchema({
        fields: [
          {
            fieldName: 'fullname',
            displayName: 'Full Name',
            isRelationship: false,
            type: 'String',
          },
          {
            fieldName: 'full_name',
            displayName: 'FullName',
            isRelationship: false,
            type: 'String',
          },
        ],
      });
      const mockModel = makeMockModel({
        input: { fieldName: 'Full-Name', value: 'John', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        workflowPort: makeMockWorkflowPort({ customers: ambiguousSchema }),
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
    });
  });

  describe('relationship fields excluded from update tool', () => {
    it('excludes relationship fields from the tool schema', async () => {
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({ model: mockModel.model });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      // Second bindTools call is for update-record-field (first may be select-record)
      const lastCall = mockModel.bindTools.mock.calls[mockModel.bindTools.mock.calls.length - 1];
      const tool = lastCall[0][0];
      expect(tool.name).toBe('update-record-field');

      // Each non-relationship field is a literal in the union — exact displayName required
      expect(
        tool.schema.parse({ input: { fieldName: 'Email', value: 'x', reasoning: 'r' } }),
      ).toBeTruthy();
      expect(
        tool.schema.parse({ input: { fieldName: 'Status', value: 'x', reasoning: 'r' } }),
      ).toBeTruthy();
      expect(
        tool.schema.parse({ input: { fieldName: 'Full Name', value: 'x', reasoning: 'r' } }),
      ).toBeTruthy();

      // Relationship display name rejected — no union variant has fieldName 'Orders'
      expect(() =>
        tool.schema.parse({ input: { fieldName: 'Orders', value: 'x', reasoning: 'r' } }),
      ).toThrow();
    });
  });

  describe('AI malformed/missing tool call', () => {
    it('returns error on malformed tool call', async () => {
      const invoke = jest.fn().mockResolvedValue({
        tool_calls: [],
        invalid_tool_calls: [
          { name: 'update-record-field', args: '{bad json', error: 'JSON parse error' },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('update-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI returned an unexpected response. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error when AI returns no tool call', async () => {
      const invoke = jest.fn().mockResolvedValue({ tool_calls: [] });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('update-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI couldn't decide what to do. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error when the tool call drops the input wrapper', async () => {
      const invoke = jest.fn().mockResolvedValue({
        tool_calls: [
          {
            name: 'update-record-field',
            args: { fieldName: 'Status', value: 'active', reasoning: 'flat args' },
            id: 'call_1',
          },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI returned an unexpected response. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('agentPort.updateRecord WorkflowExecutorError (Branch B)', () => {
    it('returns error when updateRecord throws WorkflowExecutorError', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(new StepStateError('Record locked'));
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('update-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
    });
  });

  describe('agentPort.updateRecord WorkflowExecutorError (Branch A)', () => {
    it('returns error when updateRecord throws WorkflowExecutorError during confirmation', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(new StepStateError('Record locked'));
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'active',
        },
        userConfirmation: { userConfirmed: true },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('update-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
    });
  });

  describe('agentPort.updateRecord infra error', () => {
    it('returns error outcome for infrastructure errors (Branch B)', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(new Error('Connection refused'));
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome for infrastructure errors (Branch A)', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(new Error('Connection refused'));
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'active',
        },
        userConfirmation: { userConfirmed: true },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns user message and logs cause when agentPort.updateRecord throws an infra error', async () => {
      const logger = jest.fn();
      const agentPort = makeMockAgentPort();
      (agentPort.updateRecord as jest.Mock).mockRejectedValue(
        new AgentPortError('updateRecord', new Error('DB connection lost')),
      );
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        logger,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An error occurred while accessing your data. Please try again.',
      );
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Agent port "updateRecord" failed: DB connection lost',
        expect.objectContaining({ cause: 'DB connection lost' }),
      );
    });
  });

  describe('stepOutcome shape', () => {
    it('emits correct type, stepId and stepIndex in the outcome', async () => {
      const context = makeContext({
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome).toMatchObject({
        type: 'record',
        stepId: 'update-1',
        stepIndex: 0,
        status: 'success',
      });
    });
  });

  describe('findField fieldName fallback', () => {
    it('resolves update when AI returns raw fieldName instead of displayName', async () => {
      const agentPort = makeMockAgentPort();
      // AI returns 'status' (fieldName) instead of 'Status' (displayName)
      const mockModel = makeMockModel({
        input: { fieldName: 'status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });
  });

  describe('schema caching', () => {
    it('fetches getCollectionSchema once per collection even when called twice (Branch B)', async () => {
      const workflowPort = makeMockWorkflowPort();
      const context = makeContext({
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      // resolveFieldName is called in handleFirstCall, so getCollectionSchema is only fetched once
      expect(workflowPort.getCollectionSchema).toHaveBeenCalledTimes(1);
    });
  });

  describe('RunStore error propagation', () => {
    it('returns error outcome when getStepExecutions fails (Branch A)', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockRejectedValue(new Error('DB timeout')),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome when saveStepExecution fails on user reject (Branch A)', async () => {
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          displayName: 'Status',
          name: 'status',
          value: 'active',
        },
        userConfirmation: { userConfirmed: false },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
        saveStepExecution: jest.fn().mockRejectedValue(new Error('Disk full')),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome when saveStepExecution fails saving awaiting-input (Branch C)', async () => {
      const runStore = makeMockRunStore({
        saveStepExecution: jest.fn().mockRejectedValue(new Error('Disk full')),
      });
      const context = makeContext({ runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome after successful updateRecord when saveStepExecution fails (Branch B)', async () => {
      const runStore = makeMockRunStore({
        saveStepExecution: jest
          .fn()
          .mockRejectedValue(new RunStorePortError('saveStepExecution', new Error('Disk full'))),
      });
      const context = makeContext({
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The step state could not be accessed. Please retry.');
    });
  });

  describe('default prompt', () => {
    it('uses default prompt when step.prompt is undefined', async () => {
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ prompt: undefined }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      const humanMessage = messages[messages.length - 1];
      expect(humanMessage.content).toBe('**Request**: Update the relevant field.');
    });
  });

  describe('previous steps context', () => {
    it('includes previous steps summary in update-field messages', async () => {
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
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
      const executor = new UpdateRecordStepExecutor({
        ...context,
        stepId: 'update-2',
        stepIndex: 1,
      });

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toContain('Step executed by');
      expect(messages[0].content).toContain('Should we proceed?');
      expect(messages[0].content).toContain('"answer":"Yes"');
      expect(messages[0].content).toContain('updating a field on a record');
    });
  });

  describe('pre-recorded args', () => {
    it('skips AI field selection when fieldName and value are pre-recorded', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'status', value: 'active' },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ values: { status: 'active' } }),
        context.user,
        expect.anything(),
      );
      // Pre-recorded reference is the technical name 'status'; the persisted displayName 'Status'
      // is resolved from the schema, not received on the wire.
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { displayName: 'Status', name: 'status', value: 'active' },
        }),
      );
    });

    it('still goes through awaiting-input when executionType is not FullyAutomated', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepDefinition: makeStep({
          preRecordedArgs: { fieldName: 'status', value: 'active' },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      // displayName 'Status' is resolved from the schema even though only the technical name was sent.
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
        }),
      );
    });

    it('returns error when a pre-recorded fieldName does not resolve', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'does_not_exist', value: 'x' },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The field pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
    });

    it('falls back to AI when preRecordedArgs has no fieldName', async () => {
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'r' },
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { selectedRecordStepIndex: 0 },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
    });

    it('resolves the source record deterministically from selectedRecordStepId (no select-record AI)', async () => {
      const relatedRecord = makeRecordRef({
        stepIndex: 2,
        recordId: [99],
        collectionName: 'orders',
      });
      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionId: 'col-orders',
        collectionDisplayName: 'Orders',
        fields: [
          { fieldName: 'total', displayName: 'Total', isRelationship: false, type: 'Number' },
        ],
      });
      const mockModel = makeMockModel();
      const agentPort = makeMockAgentPort({ total: 150 });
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
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: ordersSchema,
        }),
        previousSteps: [makeLoadRelatedPreviousStep(2)],
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { selectedRecordStepId: 'load-2', fieldName: 'total', value: 150 },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      // No AI at all: source came from selectedRecordStepId, field/value pre-recorded.
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', id: [99], values: { total: 150 } }),
        context.user,
        expect.anything(),
      );
    });

    // An empty id is a pin that lost its target, not an absent pin: falling back to AI selection
    // would silently update a different record than the workflow was configured to update.
    it('rejects an empty selectedRecordStepId instead of selecting a record with AI', async () => {
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        agentPort: makeMockAgentPort({ status: 'active' }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { selectedRecordStepId: '', fieldName: 'status', value: 'active' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The pre-configured step parameters are invalid');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('resolves WORKFLOW_START_STEP_ID to the base record', async () => {
      const mockModel = makeMockModel();
      const agentPort = makeMockAgentPort({ status: 'active' });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: WORKFLOW_START_STEP_ID,
            fieldName: 'status',
            value: 'active',
          },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          collection: 'customers',
          id: [42],
          values: { status: 'active' },
        }),
        context.user,
        expect.anything(),
      );
    });

    it('returns error when selectedRecordStepId matches no source step', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { selectedRecordStepId: 'nope', fieldName: 'status', value: 'x' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
    });

    it('keeps the pre-recorded field and AI-resolves only the value when value is omitted', async () => {
      // AI is asked for the value only, via the field-scoped tool.
      const mockModel = makeMockModel(
        { value: 'active', reasoning: 'r' },
        'set-record-field-value',
      );
      const agentPort = makeMockAgentPort({ status: 'active' });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'status' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      // The value tool was offered (field pinned, value AI-chosen), not the field+value picker.
      const tool = mockModel.bindTools.mock.calls[0][0][0] as { name: string };
      expect(tool.name).toBe('set-record-field-value');
      // The pinned technical field name is written with the AI value.
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ values: { status: 'active' } }),
        context.user,
        expect.anything(),
      );
    });

    // The pinned-field value tool offers the field's exact type to the AI (here: a Number → the
    // schema's value slot parses 5 but rejects a bare word).
    it('offers the pinned field’s exact type to the AI (Number accepts a number, rejects text)', async () => {
      const mockModel = makeMockModel({ value: 5, reasoning: 'r' }, 'set-record-field-value');
      const context = makeContext({
        model: mockModel.model,
        agentPort: makeMockAgentPort({ count: 5 }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            fields: [
              { fieldName: 'count', displayName: 'Count', isRelationship: false, type: 'Number' },
            ],
          }),
        }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'count' },
        }),
      });

      await new UpdateRecordStepExecutor(context).execute();

      const tool = mockModel.bindTools.mock.calls[0][0][0] as {
        schema: { shape: { value: unknown } };
      };
      const valueSchema = tool.schema.shape.value as {
        safeParse: (v: unknown) => { success: boolean };
      };
      expect(valueSchema.safeParse(5).success).toBe(true);
      expect(valueSchema.safeParse(null).success).toBe(true);
      expect(valueSchema.safeParse('not a number').success).toBe(false);
    });

    it('coerces a stringified AI value to the field type before writing (Number from "42")', async () => {
      // Safety net: real LLMs sometimes return "42" even when asked for a number. coerceFieldValue
      // (not the tool schema, which the mock bypasses) normalizes it before the datasource write.
      const mockModel = makeMockModel({ value: '42', reasoning: 'r' }, 'set-record-field-value');
      const agentPort = makeMockAgentPort({ count: 42 });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            fields: [
              { fieldName: 'count', displayName: 'Count', isRelationship: false, type: 'Number' },
            ],
          }),
        }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'count' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ values: { count: 42 } }),
        context.user,
        expect.anything(),
      );
    });

    it('fails the step when the pinned (value-less) field has no type', async () => {
      const context = makeContext({
        model: makeMockModel({ value: 'x', reasoning: 'r' }, 'set-record-field-value').model,
        agentPort: makeMockAgentPort(),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            fields: [{ fieldName: 'age', displayName: 'Age', isRelationship: false }],
          }),
        }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'age' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "This field can't be updated because its type is missing from the schema. " +
          'Contact your administrator if the problem persists.',
      );
    });

    it('returns error when a pre-recorded (value-less) fieldName does not resolve', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'does_not_exist' },
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The field pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
    });

    // Regression: a Boolean field's coercion schema (z.preprocess) crashed langchain's real
    // tool→JSON-Schema conversion ("Transforms cannot be represented in JSON Schema") for the
    // pinned-field tool. Convert the actual bound tool schema through langchain's converter — the
    // exact operation that ran at bind time — to prove it no longer throws.
    it('binds a Boolean pinned-field tool that langchain can convert to JSON Schema', async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require, import/no-extraneous-dependencies
      const { toJsonSchema } = require('@langchain/core/utils/json_schema');
      const mockModel = makeMockModel({ value: true, reasoning: 'r' }, 'set-record-field-value');
      const context = makeContext({
        model: mockModel.model,
        agentPort: makeMockAgentPort({ active: true }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            fields: [
              {
                fieldName: 'active',
                displayName: 'Active',
                isRelationship: false,
                type: 'Boolean',
              },
            ],
          }),
        }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'active' },
        }),
      });

      await new UpdateRecordStepExecutor(context).execute();

      const boundTool = mockModel.bindTools.mock.calls[0][0][0] as { schema: unknown };
      expect(() => toJsonSchema(boundTool.schema)).not.toThrow();
    });

    it('returns error when value is provided without fieldName', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { value: 'active' },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
    });

    it('accepts non-string pre-recorded value (Number) and passes it through to updateRecord', async () => {
      const runStore = makeMockRunStore();
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [{ fieldName: 'age', displayName: 'Age', isRelationship: false, type: 'Number' }],
        }),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        runStore,
        workflowPort,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'age', value: 42 },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ values: { age: 42 } }),
        context.user,
        expect.anything(),
      );
    });

    it('resolves a pre-recorded technical name to its own field, not another field whose displayName collides', async () => {
      const runStore = makeMockRunStore();
      // Field B's displayName ('status') equals field A's technical fieldName ('status').
      // A pre-recorded technical name must resolve field A, never field B.
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [
            {
              fieldName: 'status',
              displayName: 'Internal Note',
              isRelationship: false,
              type: 'String',
            },
            { fieldName: 'note', displayName: 'status', isRelationship: false, type: 'String' },
          ],
        }),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        runStore,
        workflowPort,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { fieldName: 'status', value: 'active' },
        }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Writes field A ('status'), not field B ('note' / displayName 'status').
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        expect.objectContaining({ values: { status: 'active' } }),
        context.user,
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { displayName: 'Internal Note', name: 'status', value: 'active' },
        }),
      );
    });

    describe('build-time value coercion', () => {
      const prerecordedFields: CollectionSchema['fields'] = [
        {
          fieldName: 'status',
          displayName: 'Status',
          isRelationship: false,
          type: 'Enum',
          enumValues: ['active', 'inactive'],
        },
        { fieldName: 'closedAt', displayName: 'Closed At', isRelationship: false, type: 'Date' },
        { fieldName: 'age', displayName: 'Age', isRelationship: false, type: 'Number' },
        { fieldName: 'isActive', displayName: 'Is Active', isRelationship: false, type: 'Boolean' },
        { fieldName: 'legacy', displayName: 'Legacy', isRelationship: false },
        { fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null },
        { fieldName: 'metadata', displayName: 'Metadata', isRelationship: false, type: 'Json' },
        { fieldName: 'location', displayName: 'Location', isRelationship: false, type: 'Point' },
        {
          fieldName: 'address',
          displayName: 'Address',
          isRelationship: false,
          type: { street: 'String' },
        },
        {
          fieldName: 'addresses',
          displayName: 'Addresses',
          isRelationship: false,
          type: [{ street: 'String' }],
        },
      ];

      function makePrerecordedContext(
        fieldName: string,
        value: unknown,
        executionType: UpdateRecordStepDefinition['executionType'] = StepExecutionMode.FullyAutomated,
      ) {
        const runStore = makeMockRunStore();
        const agentPort = makeMockAgentPort();
        const workflowPort = makeMockWorkflowPort({
          customers: makeCollectionSchema({ fields: prerecordedFields }),
        });
        const context = makeContext({
          runStore,
          agentPort,
          workflowPort,
          stepDefinition: makeStep({ executionType, preRecordedArgs: { fieldName, value } }),
        });

        return { executor: new UpdateRecordStepExecutor(context), agentPort, runStore, context };
      }

      it('writes a valid enum value', async () => {
        const { executor, agentPort, context } = makePrerecordedContext('status', 'inactive');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { status: 'inactive' } },
          context.user,
          expect.anything(),
        );
      });

      it('fails as a configuration error naming the field on an invalid enum value', async () => {
        const { executor, agentPort } = makePrerecordedContext('status', 'archived');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(result.stepOutcome.error).toBe(
          'The value set on this step can\'t be written to the "Status" field. ' +
            'Edit the step to set a valid value.',
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('rejects an invalid enum value before asking for confirmation', async () => {
        const { executor, runStore } = makePrerecordedContext(
          'status',
          'archived',
          StepExecutionMode.AutomatedWithConfirmation,
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ pendingData: expect.anything() }),
        );
      });

      it('writes a valid ISO datetime', async () => {
        const { executor, agentPort, context } = makePrerecordedContext(
          'closedAt',
          '2026-06-01T00:00:00Z',
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { closedAt: '2026-06-01T00:00:00Z' } },
          context.user,
          expect.anything(),
        );
      });

      it('writes an ISO datetime carrying a timezone offset', async () => {
        const { executor, agentPort, context } = makePrerecordedContext(
          'closedAt',
          '2026-06-01T10:00:00+02:00',
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { closedAt: '2026-06-01T10:00:00+02:00' } },
          context.user,
          expect.anything(),
        );
      });

      it('fails as a configuration error on a datetime without a timezone', async () => {
        const { executor, agentPort } = makePrerecordedContext('closedAt', '2026-06-01T10:00:00');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails as a configuration error on an impossible date', async () => {
        const { executor, agentPort } = makePrerecordedContext('closedAt', '2026-02-30T00:00:00Z');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(result.stepOutcome.error).toBe(
          'The value set on this step can\'t be written to the "Closed At" field. ' +
            'Edit the step to set a valid value.',
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('coerces a numeric string to a number', async () => {
        const { executor, agentPort, context } = makePrerecordedContext('age', '12');

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { age: 12 } },
          context.user,
          expect.anything(),
        );
      });

      it.each(['', '  '])(
        'fails as a configuration error on the blank string %p instead of writing 0',
        async value => {
          const { executor, agentPort } = makePrerecordedContext('age', value);

          const result = await executor.execute();

          expect(result.stepOutcome.status).toBe('error');
          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(result.stepOutcome.error).toBe(
            'The value set on this step can\'t be written to the "Age" field. ' +
              'Edit the step to set a valid value.',
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it.each([false, true, [], ['12']])(
        'fails as a configuration error on the non-numeric %p instead of coercing it',
        async value => {
          const { executor, agentPort } = makePrerecordedContext('age', value);

          const result = await executor.execute();

          expect(result.stepOutcome.status).toBe('error');
          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(result.stepOutcome.error).toBe(
            'The value set on this step can\'t be written to the "Age" field. ' +
              'Edit the step to set a valid value.',
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it.each(['42', null, undefined])(
        'fails as a configuration error when the pinned field is a relationship (value %p)',
        async value => {
          const { executor, agentPort } = makePrerecordedContext('orders', value);

          const result = await executor.execute();

          expect(result.stepOutcome.status).toBe('error');
          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(result.stepOutcome.error).toBe(
            'The "Orders" field is a relationship, which this step can\'t update. ' +
              'Edit the step to pick another field.',
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['12345678901234567890', '12345678901234567890'],
        ['-12345678901234567890', '-12345678901234567890'],
        ['0.0000001', 1e-7],
        ['9007199254740993.0', '9007199254740993'],
        ['-12345678901234567890.000', '-12345678901234567890'],
        ['12.0', 12],
        ['12.50', 12.5],
        ['007', 7],
        ['-3', -3],
      ])('writes the decimal string %p as %p without losing precision', async (value, written) => {
        const { executor, agentPort, context } = makePrerecordedContext('age', value);

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { age: written } },
          context.user,
          expect.anything(),
        );
      });

      it.each([
        '0x10',
        '0b11',
        '0o17',
        '1e3',
        'Infinity',
        '12abc',
        '12345678901234567890.5',
        '4503599627370496.5',
        '123456789.123456789',
        '0.1000000000000000000001',
        '1.00000000000000000001',
      ])(
        'fails as a configuration error on the string %p, which no Number can take exactly',
        async value => {
          const { executor, agentPort } = makePrerecordedContext('age', value);

          const result = await executor.execute();

          expect(result.stepOutcome.status).toBe('error');
          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(result.stepOutcome.error).toBe(
            'The value set on this step can\'t be written to the "Age" field. ' +
              'Edit the step to set a valid value.',
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it('names the expected number format in the technical message only', async () => {
        const { executor, context } = makePrerecordedContext('age', 'abc');

        const result = await executor.execute();

        expect(result.stepOutcome.error).toBe(
          'The value set on this step can\'t be written to the "Age" field. ' +
            'Edit the step to set a valid value.',
        );
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'Invalid pre-recorded value for field "Age": ' +
            'expected a number or a decimal string, e.g. 12, -3 or 12.5',
          expect.anything(),
        );
      });

      it.each([[{ a: 1 }], [[1, 2]], ['{"a":1}'], [true], [123]])(
        'writes the Json value %p as is',
        async value => {
          const { executor, agentPort, context } = makePrerecordedContext('metadata', value);

          await executor.execute();

          expect(agentPort.updateRecord).toHaveBeenCalledWith(
            { collection: 'customers', id: [42], values: { metadata: value } },
            context.user,
            expect.anything(),
          );
        },
      );

      it.each([
        ['2.35,48.85', '2.35,48.85'],
        [[2.35, 48.85], '2.35,48.85'],
      ])('writes the Point value %p as the string %p the agent takes', async (value, written) => {
        const { executor, agentPort, context } = makePrerecordedContext('location', value);

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { location: written } },
          context.user,
          expect.anything(),
        );
      });

      it.each([['abc'], ['1,2,3'], ['1,'], [[1]]])(
        'fails as a configuration error on the Point value %p',
        async value => {
          const { executor, agentPort, context } = makePrerecordedContext('location', value);

          const result = await executor.execute();

          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(context.logger).toHaveBeenCalledWith(
            'Error',
            'Invalid pre-recorded value for field "Location": ' +
              'expected [longitude, latitude] or "longitude,latitude"',
            expect.anything(),
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it('writes an object value as is on a composite field', async () => {
        const { executor, agentPort, context } = makePrerecordedContext('address', {
          street: 'Main St',
        });

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { address: { street: 'Main St' } } },
          context.user,
          expect.anything(),
        );
      });

      it.each([[[{ street: 'Main St' }, { street: 'Elm St' }]], [['{"street":"Main St"}']], [[]]])(
        'writes the embedded documents %p as is',
        async value => {
          const { executor, agentPort, context } = makePrerecordedContext('addresses', value);

          await executor.execute();

          expect(agentPort.updateRecord).toHaveBeenCalledWith(
            { collection: 'customers', id: [42], values: { addresses: value } },
            context.user,
            { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
          );
        },
      );

      it.each([[['not json']], ['{"street":"Main St"}'], [{ street: 'Main St' }]])(
        'fails as a configuration error naming the field on the embedded documents %p',
        async value => {
          const { executor, agentPort, context } = makePrerecordedContext('addresses', value);

          const result = await executor.execute();

          expect(result.stepOutcome.errorKind).toBe('configuration');
          expect(context.logger).toHaveBeenCalledWith(
            'Error',
            expect.stringMatching(/^Invalid pre-recorded value for field "Addresses": /),
            expect.anything(),
          );
          expect(agentPort.updateRecord).not.toHaveBeenCalled();
        },
      );

      it('fails as a configuration error on a Json string that is not valid JSON', async () => {
        const { executor, agentPort } = makePrerecordedContext('metadata', '{not json');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails as a configuration error when the pinned field has no column type', async () => {
        const { executor, agentPort } = makePrerecordedContext('legacy', 'anything');

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(result.stepOutcome.error).toBe(
          "This field can't be updated because its type is missing from the schema. " +
            'Contact your administrator if the problem persists.',
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('writes 0', async () => {
        const { executor, agentPort, context } = makePrerecordedContext('age', 0);

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { age: 0 } },
          context.user,
          expect.anything(),
        );
      });

      it.each([false, 'false'])('writes boolean false from %p', async value => {
        const { executor, agentPort, context } = makePrerecordedContext('isActive', value);

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { isActive: false } },
          context.user,
          expect.anything(),
        );
      });

      it('passes null through to clear the field', async () => {
        const { executor, agentPort, context } = makePrerecordedContext('closedAt', null);

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { closedAt: null } },
          context.user,
          expect.anything(),
        );
      });
    });
  });

  describe('multi-field pre-recorded args', () => {
    const multiFieldSchema = makeCollectionSchema({
      fields: [
        {
          fieldName: 'status',
          displayName: 'Status',
          isRelationship: false,
          type: 'Enum',
          enumValues: ['active', 'inactive'],
        },
        { fieldName: 'age', displayName: 'Age', isRelationship: false, type: 'Number' },
        { fieldName: 'isActive', displayName: 'Is Active', isRelationship: false, type: 'Boolean' },
        { fieldName: 'note', displayName: 'Note', isRelationship: false, type: 'String' },
        { fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null },
        {
          fieldName: 'constructor',
          displayName: 'Constructor',
          isRelationship: false,
          type: 'String',
        },
      ],
    });

    function makeMultiFieldContext(
      preRecordedArgs: UpdateRecordStepDefinition['preRecordedArgs'],
      executionType: UpdateRecordStepDefinition['executionType'] = StepExecutionMode.FullyAutomated,
    ) {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const workflowPort = makeMockWorkflowPort({ customers: multiFieldSchema });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        workflowPort,
        stepDefinition: makeStep({ executionType, preRecordedArgs }),
      });

      return {
        executor: new UpdateRecordStepExecutor(context),
        mockModel,
        runStore,
        agentPort,
        workflowPort,
        context,
      };
    }

    it('writes every field, coerced to its type, in a single updateRecord call without AI', async () => {
      const { executor, mockModel, agentPort, context } = makeMultiFieldContext({
        fieldNames: ['status', 'age', 'isActive'],
        values: { status: 'inactive', age: '42', isActive: 'true' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.getRecord).not.toHaveBeenCalled();
      expect(agentPort.updateRecord).toHaveBeenCalledTimes(1);
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        {
          collection: 'customers',
          id: [42],
          values: { status: 'inactive', age: 42, isActive: true },
        },
        context.user,
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('lists every written field in executionParams', async () => {
      const { executor, runStore } = makeMultiFieldContext({
        fieldNames: ['status', 'age'],
        values: { status: 'active', age: 7 },
      });

      await executor.execute();

      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          idempotencyPhase: 'done',
          executionParams: {
            fields: [
              { displayName: 'Status', name: 'status', value: 'active' },
              { displayName: 'Age', name: 'age', value: 7 },
            ],
          },
        }),
      );
    });

    it('creates a single activity log entry for the step', async () => {
      const { executor, agentPort, context } = makeMultiFieldContext({
        fieldNames: ['status', 'age', 'note'],
        values: { status: 'active', age: 7, note: 'vip' },
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledTimes(1);
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active', age: 7, note: 'vip' } },
        context.user,
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('writes null to clear a field', async () => {
      const { executor, agentPort, context } = makeMultiFieldContext({
        fieldNames: ['status', 'note'],
        values: { status: 'active', note: null },
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active', note: null } },
        context.user,
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('fails without writing nor asking the AI when values are set without fieldNames', async () => {
      const { executor, mockModel, agentPort } = makeMultiFieldContext({
        values: { status: 'active' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        new InvalidPreRecordedArgsError('values were provided without fieldNames').userMessage,
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('writes a field listed twice only once, and ignores values of unlisted fields', async () => {
      const { executor, agentPort, runStore, context } = makeMultiFieldContext({
        fieldNames: ['status', 'status'],
        values: { status: 'active', note: 'stale row' },
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        context.user,
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { fields: [{ displayName: 'Status', name: 'status', value: 'active' }] },
        }),
      );
    });

    it('uses fieldNames and ignores a legacy fieldName/value left on the definition', async () => {
      const { executor, agentPort, context } = makeMultiFieldContext({
        fieldName: 'note',
        value: 'legacy',
        fieldNames: ['status'],
        values: { status: 'active' },
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { status: 'active' } },
        context.user,
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('fails as a configuration error naming the field when a value cannot be coerced, writing nothing', async () => {
      const { executor, agentPort, runStore } = makeMultiFieldContext({
        fieldNames: ['status', 'age', 'isActive'],
        values: { status: 'active', age: 'forty-two', isActive: true },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The value set on this step can\'t be written to the "Age" field. ' +
          'Edit the step to set a valid value.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('fails with the pinned field not found error when a field no longer exists', async () => {
      const { executor, agentPort } = makeMultiFieldContext({
        fieldNames: ['status', 'removed'],
        values: { status: 'active', removed: 'x' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The field pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails as a configuration error naming the field when its value is missing', async () => {
      const { executor, agentPort } = makeMultiFieldContext({
        fieldNames: ['status', 'age'],
        values: { status: 'active' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'No value is set for the "Age" field on this step. Edit the step to set one.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails as a configuration error naming the first field when values is absent', async () => {
      const { executor, mockModel, agentPort } = makeMultiFieldContext({
        fieldNames: ['status', 'age'],
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'No value is set for the "Status" field on this step. Edit the step to set one.',
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails when a pinned field is a relationship', async () => {
      const { executor, agentPort } = makeMultiFieldContext({
        fieldNames: ['status', 'orders'],
        values: { status: 'active', orders: null },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The "Orders" field is a relationship, which this step can\'t update. ' +
          'Edit the step to pick another field.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('treats a field named after an Object.prototype member as missing when values lacks it', async () => {
      const { executor, agentPort } = makeMultiFieldContext({
        fieldNames: ['status', 'constructor'],
        values: { status: 'active' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.error).toBe(
        'No value is set for the "Constructor" field on this step. Edit the step to set one.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('keeps the single-field executionParams shape for a legacy definition', async () => {
      const { executor, runStore } = makeMultiFieldContext({ fieldName: 'age', value: '7' });

      await executor.execute();

      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { displayName: 'Age', name: 'age', value: 7 },
        }),
      );
    });
  });

  describe('AI-suggested values for pinned fields (AutomatedWithConfirmation)', () => {
    const suggestionSchema = makeCollectionSchema({
      fields: [
        {
          fieldName: 'status',
          displayName: 'Status',
          isRelationship: false,
          type: 'Enum',
          enumValues: ['active', 'inactive'],
        },
        { fieldName: 'age', displayName: 'Age', isRelationship: false, type: 'Number' },
        { fieldName: 'isActive', displayName: 'Is Active', isRelationship: false, type: 'Boolean' },
        { fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null },
        { fieldName: 'legacy', displayName: 'Legacy', isRelationship: false, type: null },
      ],
    });

    const currentValues = { status: 'active', age: 30, isActive: true };

    function makeSuggestionContext(
      preRecordedArgs: UpdateRecordStepDefinition['preRecordedArgs'],
      aiValues?: Record<string, unknown>,
    ) {
      const mockModel = makeMockModel(
        aiValues ? { values: aiValues, reasoning: 'r' } : undefined,
        'set-record-field-values',
      );
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      (agentPort.getRecord as jest.Mock).mockResolvedValue({
        collectionName: 'customers',
        recordId: [42],
        values: currentValues,
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({ customers: suggestionSchema }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Deactivate the customer',
          preRecordedArgs,
        }),
      });

      return {
        executor: new UpdateRecordStepExecutor(context),
        mockModel,
        runStore,
        agentPort,
        context,
      };
    }

    function boundTool(mockModel: ReturnType<typeof makeMockModel>) {
      return mockModel.bindTools.mock.calls[0][0][0];
    }

    it('pauses with one suggestion per pinned field, coerced to its type, without writing', async () => {
      const { executor, runStore, agentPort } = makeSuggestionContext(
        { fieldNames: ['status', 'age', 'isActive'] },
        { field_0: 'inactive', field_1: '42', field_2: 'false' },
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledTimes(1);
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'update-record',
        stepIndex: 0,
        pendingData: {
          fields: [
            { displayName: 'Status', name: 'status', value: 'inactive', previousValue: 'active' },
            { displayName: 'Age', name: 'age', value: 42, previousValue: 30 },
            { displayName: 'Is Active', name: 'isActive', value: false, previousValue: true },
          ],
        },
        selectedRecordRef: makeRecordRef(),
      });
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('asks for every value in a single tool call with one typed property per field', async () => {
      const { executor, mockModel } = makeSuggestionContext(
        { fieldNames: ['status', 'age', 'isActive'] },
        { field_0: 'inactive', field_1: 42, field_2: false },
      );

      await executor.execute();

      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);

      const tool = boundTool(mockModel);
      const valuesShape = tool.schema.shape.values.shape;

      expect(tool.name).toBe('set-record-field-values');
      expect(Object.keys(valuesShape)).toEqual(['field_0', 'field_1', 'field_2']);
      expect(valuesShape.field_0.description).toBe('New value of the "Status" field');
      expect(valuesShape.field_2.description).toBe('New value of the "Is Active" field');
      expect(() => valuesShape.field_0.parse('unknown')).toThrow();
      expect(() => valuesShape.field_2.parse('true')).toThrow();
      expect(valuesShape.field_1.parse(null)).toBeNull();
    });

    it('gives the AI the step instructions and the display name of every field', async () => {
      const { executor, mockModel } = makeSuggestionContext(
        { fieldNames: ['status', 'isActive'] },
        { field_0: 'inactive', field_1: false },
      );

      await executor.execute();

      const prompt = JSON.stringify(mockModel.invoke.mock.calls[0][0]);

      expect(prompt).toContain('updating several fields on a record');
      expect(prompt).toContain(
        'Set the value of each of these fields: \\"Status\\", \\"Is Active\\".',
      );
      expect(prompt).toContain('**Request**: Deactivate the customer');
    });

    it('fails like a single-field AI value when a suggestion cannot be coerced, saving nothing', async () => {
      const { executor, runStore, context } = makeSuggestionContext(
        { fieldNames: ['status', 'age'] },
        { field_0: 'inactive', field_1: 'forty-two' },
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
      expect(context.logger).toHaveBeenCalledWith(
        'Error',
        'Invalid value for field "Age": expected a number or a decimal string, e.g. 12, -3 or 12.5',
        expect.anything(),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('fails naming the field when the AI leaves one out, reading and saving nothing', async () => {
      const { executor, runStore, context, agentPort } = makeSuggestionContext(
        { fieldNames: ['status', 'age'] },
        { field_0: 'inactive' },
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(context.logger).toHaveBeenCalledWith(
        'Error',
        'Invalid value for field "Age": missing from the AI response',
        expect.anything(),
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('keeps the pinned values and asks the AI only for the others, in fieldNames order', async () => {
      const { executor, mockModel, runStore } = makeSuggestionContext(
        { fieldNames: ['status', 'age', 'isActive'], values: { age: '7' } },
        { field_0: 'inactive', field_1: true },
      );

      await executor.execute();

      const valuesShape = boundTool(mockModel).schema.shape.values.shape;

      expect(Object.keys(valuesShape)).toEqual(['field_0', 'field_1']);
      expect(valuesShape.field_0.description).toBe('New value of the "Status" field');
      expect(valuesShape.field_1.description).toBe('New value of the "Is Active" field');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: {
            fields: [
              { displayName: 'Status', name: 'status', value: 'inactive', previousValue: 'active' },
              { displayName: 'Age', name: 'age', value: 7, previousValue: 30 },
              { displayName: 'Is Active', name: 'isActive', value: true, previousValue: true },
            ],
          },
        }),
      );
    });

    it('pauses without calling the AI when every field has a pinned value, still reading the record', async () => {
      const { executor, context, mockModel, runStore, agentPort } = makeSuggestionContext({
        fieldNames: ['status', 'age'],
        values: { status: 'active', age: null },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], fields: ['status', 'age'] },
        expect.objectContaining({ id: 1 }),
        { activityLogger: context.activityLogger },
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: {
            fields: [
              { displayName: 'Status', name: 'status', value: 'active', previousValue: 'active' },
              { displayName: 'Age', name: 'age', value: null, previousValue: 30 },
            ],
          },
        }),
      );
    });

    it('rejects an invalid pinned value before calling the AI', async () => {
      const { executor, mockModel } = makeSuggestionContext({
        fieldNames: ['status', 'age'],
        values: { age: 'forty-two' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The value set on this step can\'t be written to the "Age" field. ' +
          'Edit the step to set a valid value.',
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('rejects a pinned relationship before calling the AI or reading the record', async () => {
      const { executor, mockModel, agentPort } = makeSuggestionContext({
        fieldNames: ['status', 'orders'],
      });

      const result = await executor.execute();

      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The "Orders" field is a relationship, which this step can\'t update. ' +
          'Edit the step to pick another field.',
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('rejects a pinned field missing from the schema before calling the AI', async () => {
      const { executor, mockModel } = makeSuggestionContext({ fieldNames: ['status', 'removed'] });

      const result = await executor.execute();

      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The field pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('rejects a type-less pinned field before calling the AI', async () => {
      const { executor, mockModel } = makeSuggestionContext({ fieldNames: ['status', 'legacy'] });

      const result = await executor.execute();

      expect(result.stepOutcome.error).toBe(
        "This field can't be updated because its type is missing from the schema. " +
          'Contact your administrator if the problem persists.',
      );
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('asks once for a field listed twice', async () => {
      const { executor, mockModel, runStore } = makeSuggestionContext(
        { fieldNames: ['age', 'age'] },
        { field_0: 3 },
      );

      await executor.execute();

      expect(Object.keys(boundTool(mockModel).schema.shape.values.shape)).toEqual(['field_0']);
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: {
            fields: [{ displayName: 'Age', name: 'age', value: 3, previousValue: 30 }],
          },
        }),
      );
    });

    it('keeps the single-field tool and pending data shape for a legacy fieldName', async () => {
      const mockModel = makeMockModel({ value: '42', reasoning: 'r' }, 'set-record-field-value');
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({ customers: suggestionSchema }),
        stepDefinition: makeStep({ preRecordedArgs: { fieldName: 'age' } }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(boundTool(mockModel).name).toBe('set-record-field-value');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: { displayName: 'Age', name: 'age', value: 42 },
        }),
      );
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    describe('current value of each field', () => {
      it('reads every pinned field in one projection after the AI answers', async () => {
        const { executor, context, mockModel, agentPort } = makeSuggestionContext(
          { fieldNames: ['status', 'age', 'isActive'] },
          { field_0: 'inactive', field_1: 42, field_2: false },
        );

        await executor.execute();

        expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
        expect(agentPort.getRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], fields: ['status', 'age', 'isActive'] },
          expect.objectContaining({ id: 1 }),
          { activityLogger: context.activityLogger },
        );
        expect(mockModel.invoke.mock.invocationCallOrder[0]).toBeLessThan(
          (agentPort.getRecord as jest.Mock).mock.invocationCallOrder[0],
        );
      });

      it('stores null for a field that is empty or absent from the read record', async () => {
        const { executor, runStore, agentPort } = makeSuggestionContext(
          { fieldNames: ['status', 'age'] },
          { field_0: 'inactive', field_1: 42 },
        );
        (agentPort.getRecord as jest.Mock).mockResolvedValue({
          collectionName: 'customers',
          recordId: [42],
          values: { status: null },
        });

        await executor.execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            pendingData: {
              fields: [
                { displayName: 'Status', name: 'status', value: 'inactive', previousValue: null },
                { displayName: 'Age', name: 'age', value: 42, previousValue: null },
              ],
            },
          }),
        );
      });

      it('keeps a current value of 0, false or an empty string instead of storing null', async () => {
        const { executor, runStore, agentPort } = makeSuggestionContext(
          { fieldNames: ['status', 'age', 'isActive'] },
          { field_0: 'inactive', field_1: 42, field_2: true },
        );
        (agentPort.getRecord as jest.Mock).mockResolvedValue({
          collectionName: 'customers',
          recordId: [42],
          values: { status: '', age: 0, isActive: false },
        });

        await executor.execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            pendingData: {
              fields: [
                { displayName: 'Status', name: 'status', value: 'inactive', previousValue: '' },
                { displayName: 'Age', name: 'age', value: 42, previousValue: 0 },
                { displayName: 'Is Active', name: 'isActive', value: true, previousValue: false },
              ],
            },
          }),
        );
      });

      it('fails like a failed update when the read fails, saving and writing nothing', async () => {
        const { executor, runStore, agentPort, context } = makeSuggestionContext(
          { fieldNames: ['status', 'age'] },
          { field_0: 'inactive', field_1: 42 },
        );
        (agentPort.getRecord as jest.Mock).mockRejectedValue(
          new AgentPortError('getRecord', new Error('DB connection lost')),
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBeUndefined();
        expect(result.stepOutcome.error).toBe(
          'An error occurred while accessing your data. Please try again.',
        );
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'Agent port "getRecord" failed: DB connection lost',
          expect.objectContaining({ cause: 'DB connection lost' }),
        );
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails as an operator error when the record was deleted before the pause', async () => {
        const { executor, runStore, agentPort } = makeSuggestionContext(
          { fieldNames: ['status', 'age'] },
          { field_0: 'inactive', field_1: 42 },
        );
        (agentPort.getRecord as jest.Mock).mockRejectedValue(
          new RecordNotFoundError('customers', [42]),
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('operator');
        expect(result.stepOutcome.error).toBe(
          'The record no longer exists. It may have been deleted.',
        );
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });

      it('logs the read in the activity log against the selected record', async () => {
        const { executor, agentPort, context } = makeSuggestionContext(
          { fieldNames: ['status', 'age'] },
          { field_0: 'inactive', field_1: 42 },
        );

        await executor.execute();

        expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
        expect(agentPort.getRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], fields: ['status', 'age'] },
          context.user,
          { activityLogger: context.activityLogger },
        );
      });
    });

    describe('confirmation of a multi-field pending update', () => {
      const pendingFields = [
        { displayName: 'Status', name: 'status', value: 'inactive', previousValue: 'active' },
        { displayName: 'Age', name: 'age', value: 42, previousValue: 30 },
        { displayName: 'Is Active', name: 'isActive', value: false, previousValue: true },
      ];

      function makeConfirmationContext(
        incomingPendingData: unknown,
        schema: CollectionSchema = suggestionSchema,
      ) {
        const execution: UpdateRecordStepExecutionData = {
          type: 'update-record',
          stepIndex: 0,
          pendingData: { fields: pendingFields },
          selectedRecordRef: makeRecordRef(),
        };
        const runStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([execution]),
        });
        const updatedValues = { status: 'inactive', age: 50, isActive: false };
        const agentPort = makeMockAgentPort(updatedValues);
        const context = makeContext({
          runStore,
          agentPort,
          incomingPendingData,
          workflowPort: makeMockWorkflowPort({ customers: schema }),
        });

        return {
          executor: new UpdateRecordStepExecutor(context),
          runStore,
          agentPort,
          execution,
          context,
          updatedValues,
        };
      }

      it('writes the override and the kept suggestions in one update, then completes the step', async () => {
        const { executor, context, runStore, agentPort, updatedValues } = makeConfirmationContext({
          userConfirmed: true,
          values: { age: '50' },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledTimes(1);
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          {
            collection: 'customers',
            id: [42],
            values: { status: 'inactive', age: 50, isActive: false },
          },
          expect.objectContaining({ id: 1 }),
          { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
        );
        expect((runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1]).toEqual({
          type: 'update-record',
          stepIndex: 0,
          pendingData: { fields: pendingFields },
          userConfirmation: { userConfirmed: true, values: { age: '50' } },
          selectedRecordRef: makeRecordRef(),
          executionParams: {
            fields: [
              { displayName: 'Status', name: 'status', value: 'inactive' },
              { displayName: 'Age', name: 'age', value: 50 },
              { displayName: 'Is Active', name: 'isActive', value: false },
            ],
          },
          executionResult: { updatedValues },
          idempotencyPhase: 'done',
        });
      });

      it('writes every suggestion when the user confirms without overriding any field', async () => {
        const { executor, context, agentPort } = makeConfirmationContext({ userConfirmed: true });

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          {
            collection: 'customers',
            id: [42],
            values: { status: 'inactive', age: 42, isActive: false },
          },
          expect.objectContaining({ id: 1 }),
          { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
        );
      });

      it('writes every suggestion when values is empty', async () => {
        const { executor, context, agentPort } = makeConfirmationContext({
          userConfirmed: true,
          values: {},
        });

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          {
            collection: 'customers',
            id: [42],
            values: { status: 'inactive', age: 42, isActive: false },
          },
          expect.objectContaining({ id: 1 }),
          { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
        );
      });

      it('clears a field the user overrides with null', async () => {
        const { executor, context, agentPort } = makeConfirmationContext({
          userConfirmed: true,
          values: { status: null },
        });

        await executor.execute();

        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          {
            collection: 'customers',
            id: [42],
            values: { status: null, age: 42, isActive: false },
          },
          expect.objectContaining({ id: 1 }),
          { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
        );
      });

      it('coerces an override strictly, rejecting a fraction a number cannot hold', async () => {
        const { executor, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          values: { age: '4503599627370496.5' },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'Invalid value for field "Age": expected a number or a decimal string, e.g. 12, -3 or 12.5',
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails naming the field and writes nothing when an override cannot be coerced', async () => {
        const { executor, runStore, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          values: { status: 'archived', age: 'forty' },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          expect.stringMatching(/^Invalid value for field "Status": /),
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ idempotencyPhase: expect.anything() }),
        );
      });

      it('fails as an operator error naming every field whose override cannot be coerced', async () => {
        const { executor, agentPort } = makeConfirmationContext({
          userConfirmed: true,
          values: { status: 'archived', age: 'forty', isActive: true },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('operator');
        expect(result.stepOutcome.error).toBe(
          'The values entered for "Status", "Age" aren\'t valid for these fields. Please review them and try again.',
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails naming the key and writes nothing when values holds a field the step does not update', async () => {
        const { executor, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          values: { age: 50, email: 'john@doe.com' },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'Cannot confirm field "email": this step does not update it',
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails and writes nothing when a single value is sent for a multi-field update', async () => {
        const { executor, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          value: 'inactive',
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'A multi-field update must be confirmed with "values", not "value"',
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails and writes nothing when a null single value is sent for a multi-field update', async () => {
        const { executor, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          value: null,
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          'A multi-field update must be confirmed with "values", not "value"',
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('escapes and truncates an unknown key before echoing it in the error', async () => {
        const forgedKey = `x\n[Error] forged line${'a'.repeat(200)}`;
        const { executor, agentPort, context } = makeConfirmationContext({
          userConfirmed: true,
          values: { [forgedKey]: 1 },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(context.logger).toHaveBeenCalledWith(
          'Error',
          `Cannot confirm field ${JSON.stringify(
            forgedKey.slice(0, 100),
          )}: this step does not update it`,
          expect.anything(),
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('fails as a configuration error when a pending field left the schema during the pause', async () => {
        const { executor, agentPort } = makeConfirmationContext(
          { userConfirmed: true },
          makeCollectionSchema({
            fields: suggestionSchema.fields.filter(field => field.fieldName !== 'age'),
          }),
        );

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.errorKind).toBe('configuration');
        expect(result.stepOutcome.error).toBe(
          'The "Age" field this step was about to update no longer exists on this record.',
        );
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('skips the step when the user rejects it, writing nothing', async () => {
        const { executor, runStore, agentPort, execution } = makeConfirmationContext({
          userConfirmed: false,
          values: { age: 50 },
        });

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          ...execution,
          userConfirmation: { userConfirmed: false, values: { age: 50 } },
          executionResult: { skipped: true },
        });
      });
    });
  });

  describe('confirmation of a single-field pending update with values', () => {
    it('fails and writes nothing, since values belongs to a multi-field update', async () => {
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: 'Status', name: 'status', value: 'inactive' },
        selectedRecordRef: makeRecordRef(),
      };
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        agentPort,
        runStore: makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([execution]),
        }),
        incomingPendingData: { userConfirmed: true, values: { status: 'active' } },
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(context.logger).toHaveBeenCalledWith(
        'Error',
        'A single-field update must be confirmed with "value", not "values"',
        expect.anything(),
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });
  });

  describe('AI-returned value coercion', () => {
    function makeAiContext(field: CollectionSchema['fields'][number], aiValue: unknown) {
      const agentPort = makeMockAgentPort();
      const mockModel = makeMockModel({
        input: { fieldName: field.displayName, value: aiValue, reasoning: 'r' },
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({ fields: [field] }),
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      return { executor: new UpdateRecordStepExecutor(context), agentPort, context };
    }

    const ageField = {
      fieldName: 'age',
      displayName: 'Age',
      isRelationship: false,
      type: 'Number' as const,
    };

    it.each([
      ['', 0],
      [true, 1],
    ])(
      'writes the AI value %p on a Number field as %p, as the front does',
      async (aiValue, written) => {
        const { executor, agentPort } = makeAiContext(ageField, aiValue);

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.updateRecord).toHaveBeenCalledWith(
          { collection: 'customers', id: [42], values: { age: written } },
          expect.objectContaining({ id: 1 }),
          expect.anything(),
        );
      },
    );

    it.each([
      [
        'Date',
        { fieldName: 'closedAt', displayName: 'Closed At', type: 'Date' as const },
        '2026-06-01T10:00:00+02:00',
      ],
      ['Json object', { fieldName: 'meta', displayName: 'Meta', type: 'Json' as const }, { a: 1 }],
      ['Json boolean', { fieldName: 'meta', displayName: 'Meta', type: 'Json' as const }, true],
      ['Json number', { fieldName: 'meta', displayName: 'Meta', type: 'Json' as const }, 123],
      ['Number', ageField, '12345678901234567890'],
    ])('writes the AI %s value %p as is', async (_label, field, aiValue) => {
      const { executor, agentPort } = makeAiContext({ ...field, isRelationship: false }, aiValue);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { [field.fieldName]: aiValue } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('writes AI embedded documents given as JSON strings as is', async () => {
      const { executor, context, agentPort } = makeAiContext(
        {
          fieldName: 'addresses',
          displayName: 'Addresses',
          isRelationship: false,
          type: [{ street: 'String' }],
        },
        ['{"street":"Main St"}'],
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { addresses: ['{"street":"Main St"}'] } },
        expect.objectContaining({ id: 1 }),
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('writes an AI Point array as the string the agent takes', async () => {
      const { executor, agentPort } = makeAiContext(
        { fieldName: 'location', displayName: 'Location', isRelationship: false, type: 'Point' },
        [2.35, 48.85],
      );

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { location: '2.35,48.85' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('asks to rephrase the prompt, not to edit the step, when the AI names a relationship', async () => {
      const agentPort = makeMockAgentPort();
      const mockModel = makeMockModel({
        input: { fieldName: 'Orders', value: null, reasoning: 'r' },
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          fields: [
            ageField,
            { fieldName: 'orders', displayName: 'Orders', isRelationship: true, type: null },
          ],
        }),
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).not.toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        "The AI selected a field that doesn't exist on this record. Try rephrasing the step's prompt.",
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('names the expected number format when an AI value is not a number', async () => {
      const { executor, agentPort, context } = makeAiContext(ageField, 'abc');

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(context.logger).toHaveBeenCalledWith(
        'Error',
        'Invalid value for field "Age": expected a number or a decimal string, e.g. 12, -3 or 12.5',
        expect.anything(),
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });
  });

  describe('buildUpdateFieldTool — type-specific schemas', () => {
    async function getToolSchema(fields: CollectionSchema['fields']) {
      const mockModel = makeMockModel({
        input: { fieldName: fields[0].displayName, value: null, reasoning: 'r' },
      });
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({ fields }),
      });
      const context = makeContext({ model: mockModel.model, workflowPort });
      const executor = new UpdateRecordStepExecutor(context);
      await executor.execute();
      const lastCall = mockModel.bindTools.mock.calls[mockModel.bindTools.mock.calls.length - 1];

      return lastCall[0][0].schema;
    }

    it('Boolean: accepts native true/false, rejects strings (AI tool uses a JSON-Schema-safe schema)', async () => {
      // The AI tool schema is plain z.boolean() (no z.preprocess) so langchain can serialize it to
      // JSON Schema across dual zod copies. String→boolean coercion happens later in coerceFieldValue.
      const schema = await getToolSchema([
        { fieldName: 'active', displayName: 'Active', isRelationship: false, type: 'Boolean' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Active', value: true, reasoning: 'r' } }).input.value,
      ).toBe(true);
      expect(
        schema.parse({ input: { fieldName: 'Active', value: false, reasoning: 'r' } }).input.value,
      ).toBe(false);
      expect(() =>
        schema.parse({ input: { fieldName: 'Active', value: 'true', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Date: accepts ISO 8601 datetime, rejects date-only string', async () => {
      const schema = await getToolSchema([
        { fieldName: 'created_at', displayName: 'Created At', isRelationship: false, type: 'Date' },
      ]);

      expect(
        schema.parse({
          input: { fieldName: 'Created At', value: '2024-06-01T00:00:00Z', reasoning: 'r' },
        }).input.value,
      ).toBe('2024-06-01T00:00:00Z');
      expect(() =>
        schema.parse({ input: { fieldName: 'Created At', value: '2024-06-01', reasoning: 'r' } }),
      ).toThrow();
      expect(() =>
        schema.parse({ input: { fieldName: 'Created At', value: 'not-a-date', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Date: the tool schema sent to the model accepts Z and rejects an offset, like the front tool', async () => {
      const schema = await getToolSchema([
        { fieldName: 'created_at', displayName: 'Created At', isRelationship: false, type: 'Date' },
      ]);

      expect(
        schema.parse({
          input: { fieldName: 'Created At', value: '2024-06-01T10:00:00Z', reasoning: 'r' },
        }).input.value,
      ).toBe('2024-06-01T10:00:00Z');
      expect(
        schema.safeParse({
          input: { fieldName: 'Created At', value: '2024-06-01T10:00:00+02:00', reasoning: 'r' },
        }).error?.issues,
      ).toEqual([expect.objectContaining({ path: ['input', 'value'], format: 'datetime' })]);
    });

    it('Dateonly: accepts ISO 8601 date, rejects datetime and free text', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'birth_date',
          displayName: 'Birth Date',
          isRelationship: false,
          type: 'Dateonly',
        },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Birth Date', value: '2024-06-01', reasoning: 'r' } })
          .input.value,
      ).toBe('2024-06-01');
      expect(() =>
        schema.parse({ input: { fieldName: 'Birth Date', value: 'not-a-date', reasoning: 'r' } }),
      ).toThrow();
      // datetime string must be rejected — Dateonly only accepts date-only format
      expect(() =>
        schema.parse({
          input: { fieldName: 'Birth Date', value: '2024-06-01T00:00:00Z', reasoning: 'r' },
        }),
      ).toThrow();
    });

    it('Number: coerces string "42" to 42', async () => {
      const schema = await getToolSchema([
        { fieldName: 'age', displayName: 'Age', isRelationship: false, type: 'Number' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Age', value: 42, reasoning: 'r' } }).input.value,
      ).toBe(42);
      expect(
        schema.parse({ input: { fieldName: 'Age', value: '42', reasoning: 'r' } }).input.value,
      ).toBe(42);
      expect(() =>
        schema.parse({ input: { fieldName: 'Age', value: 'not-a-number', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Enum: accepts valid enum values, rejects unknown ones', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'status',
          displayName: 'Status',
          isRelationship: false,
          type: 'Enum',
          enumValues: ['active', 'inactive', 'pending'],
        },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Status', value: 'active', reasoning: 'r' } }).input
          .value,
      ).toBe('active');
      expect(() =>
        schema.parse({ input: { fieldName: 'Status', value: 'unknown', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Enum with single enumValue: only accepts the one literal', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'flag',
          displayName: 'Flag',
          isRelationship: false,
          type: 'Enum',
          enumValues: ['only'],
        },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Flag', value: 'only', reasoning: 'r' } }).input.value,
      ).toBe('only');
      expect(() =>
        schema.parse({ input: { fieldName: 'Flag', value: 'other', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Enum with no enumValues: falls back to any string', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'tag',
          displayName: 'Tag',
          isRelationship: false,
          type: 'Enum',
          enumValues: [],
        },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Tag', value: 'anything', reasoning: 'r' } }).input
          .value,
      ).toBe('anything');
    });

    it('Json: accepts valid JSON string, rejects non-JSON', async () => {
      const schema = await getToolSchema([
        { fieldName: 'metadata', displayName: 'Metadata', isRelationship: false, type: 'Json' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Metadata', value: '{"key":"val"}', reasoning: 'r' } })
          .input.value,
      ).toBe('{"key":"val"}');
      expect(() =>
        schema.parse({ input: { fieldName: 'Metadata', value: 'not json', reasoning: 'r' } }),
      ).toThrow();
    });

    it('Point: accepts [longitude, latitude] array, rejects wrong length', async () => {
      const schema = await getToolSchema([
        { fieldName: 'location', displayName: 'Location', isRelationship: false, type: 'Point' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Location', value: [-0.5, 44.8], reasoning: 'r' } })
          .input.value,
      ).toEqual([-0.5, 44.8]);
      expect(() =>
        schema.parse({ input: { fieldName: 'Location', value: [1], reasoning: 'r' } }),
      ).toThrow();
    });

    it('String/Uuid/Time/File (default): accepts any string', async () => {
      const schemas = await Promise.all(
        (['String', 'Uuid', 'Time', 'File'] as const).map(type =>
          getToolSchema([{ fieldName: 'f', displayName: 'F', isRelationship: false, type }]),
        ),
      );

      for (const schema of schemas) {
        expect(
          schema.parse({ input: { fieldName: 'F', value: 'anything', reasoning: 'r' } }).input
            .value,
        ).toBe('anything');
      }
    });

    it('type [File]: accepts array of strings', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'attachments',
          displayName: 'Attachments',
          isRelationship: false,
          type: ['File'],
        },
      ]);

      expect(
        schema.parse({
          input: { fieldName: 'Attachments', value: ['file1.pdf', 'file2.pdf'], reasoning: 'r' },
        }).input.value,
      ).toEqual(['file1.pdf', 'file2.pdf']);
      expect(() =>
        schema.parse({
          input: { fieldName: 'Attachments', value: 'not-an-array', reasoning: 'r' },
        }),
      ).toThrow();
    });

    it('any field: accepts null value', async () => {
      const schema = await getToolSchema([
        { fieldName: 'name', displayName: 'Name', isRelationship: false, type: 'String' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Name', value: null, reasoning: 'r' } }).input.value,
      ).toBeNull();
    });

    it('type [[String]] (nested array): treats as array of JSON strings', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'data',
          displayName: 'Data',
          isRelationship: false,
          type: [['String']] as unknown as ['String'],
        },
      ]);

      expect(
        schema.parse({
          input: { fieldName: 'Data', value: ['{"a":1}', '{"b":2}'], reasoning: 'r' },
        }).input.value,
      ).toEqual(['{"a":1}', '{"b":2}']);
      expect(() =>
        schema.parse({ input: { fieldName: 'Data', value: ['not json'], reasoning: 'r' } }),
      ).toThrow();
    });

    it('type [{ ... }] (embedded documents): treats as array of JSON strings', async () => {
      const schema = await getToolSchema([
        {
          fieldName: 'addresses',
          displayName: 'Addresses',
          isRelationship: false,
          type: [{ street: 'String' }],
        },
      ]);

      expect(
        schema.parse({
          input: { fieldName: 'Addresses', value: ['{"street":"Main St"}'], reasoning: 'r' },
        }).input.value,
      ).toEqual(['{"street":"Main St"}']);
      expect(() =>
        schema.parse({ input: { fieldName: 'Addresses', value: ['not json'], reasoning: 'r' } }),
      ).toThrow();
    });

    it('root schema is ZodObject (not union) — satisfies OpenAI type:object requirement', async () => {
      const schema = await getToolSchema([
        { fieldName: 'status', displayName: 'Status', isRelationship: false, type: 'String' },
        { fieldName: 'name', displayName: 'Name', isRelationship: false, type: 'String' },
      ]);

      expect(schema.constructor.name).toBe('ZodObject');
    });

    it('multi-field: both variants accepted under input wrapper, flat payload rejected', async () => {
      const schema = await getToolSchema([
        { fieldName: 'status', displayName: 'Status', isRelationship: false, type: 'String' },
        { fieldName: 'count', displayName: 'Count', isRelationship: false, type: 'Number' },
      ]);

      expect(
        schema.parse({ input: { fieldName: 'Status', value: 'active', reasoning: 'r' } }).input
          .value,
      ).toBe('active');
      expect(
        schema.parse({ input: { fieldName: 'Count', value: '5', reasoning: 'r' } }).input.value,
      ).toBe(5);
      expect(() =>
        schema.parse({ fieldName: 'Status', value: 'active', reasoning: 'r' }),
      ).toThrow();
    });
  });

  describe('patchAndReloadPendingData validation', () => {
    it('returns error when incomingPendingData fails Zod validation', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'update-record',
            stepIndex: 0,
            pendingData: { displayName: 'Status', name: 'status', value: 'active' },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });

      const context = makeContext({
        runStore,
        incomingPendingData: { invalidField: true },
      });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
    });
  });

  describe('idempotency', () => {
    it('returns success without sending the update again when idempotencyPhase is done', async () => {
      const agentPort = makeMockAgentPort();
      const doneExecution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        executionParams: { displayName: 'Status', name: 'status', value: 'active' },
        executionResult: { updatedValues: { status: 'active' } },
        selectedRecordRef: makeRecordRef(),
        idempotencyPhase: 'done',
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([doneExecution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error without sending the update when idempotencyPhase is executing', async () => {
      const agentPort = makeMockAgentPort();
      const executingExecution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        selectedRecordRef: makeRecordRef(),
        idempotencyPhase: 'executing',
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([executingExecution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new UpdateRecordStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('saves executing marker before side effect and done marker with executionResult after', async () => {
      const updatedValues = { status: 'active' };
      const agentPort = makeMockAgentPort(updatedValues);
      const runStore = makeMockRunStore();
      const mockModel = makeMockModel({
        input: { fieldName: 'Status', value: 'active', reasoning: 'test' },
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new UpdateRecordStepExecutor(context);

      await executor.execute();

      const { calls } = (runStore.saveStepExecution as jest.Mock).mock;
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toMatchObject({
        type: 'update-record',
        stepIndex: 0,
        idempotencyPhase: 'executing',
      });
      expect(calls[0][1]).not.toHaveProperty('executionResult');
      expect(calls[1][1]).toMatchObject({
        type: 'update-record',
        stepIndex: 0,
        idempotencyPhase: 'done',
        executionResult: { updatedValues },
      });
    });
  });

  describe('confirmation value coercion (Branch A)', () => {
    // Build a confirmation execution targeting `field` with a given pendingData/userConfirmation value.
    function makeCoercionContext(
      field: CollectionSchema['fields'][number],
      pendingValue: unknown,
      userConfirmation: { userConfirmed: boolean; value?: unknown },
      agentPort = makeMockAgentPort({ [field.fieldName]: pendingValue }),
    ) {
      const schema = makeCollectionSchema({ fields: [field] });
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: field.displayName, name: field.fieldName, value: pendingValue },
        userConfirmation,
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({
        agentPort,
        runStore,
        workflowPort: makeMockWorkflowPort({ customers: schema }),
      });

      return { executor: new UpdateRecordStepExecutor(context), agentPort, context };
    }

    const booleanField = {
      fieldName: 'isActive',
      displayName: 'Is Active',
      isRelationship: false,
      type: 'Boolean' as const,
    };
    const numberArrayField = {
      fieldName: 'scores',
      displayName: 'Scores',
      isRelationship: false,
      type: ['Number'] as ['Number'],
    };
    const stringArrayField = {
      fieldName: 'tags',
      displayName: 'Tags',
      isRelationship: false,
      type: ['String'] as ['String'],
    };
    const enumArrayField = {
      fieldName: 'colors',
      displayName: 'Colors',
      isRelationship: false,
      type: ['Enum'] as ['Enum'],
      enumValues: ['red', 'green', 'blue'],
    };
    const embeddedDocumentsField = {
      fieldName: 'addresses',
      displayName: 'Addresses',
      isRelationship: false,
      type: [{ street: 'String' }],
    };

    it('coerces a native boolean user override', async () => {
      const { executor, agentPort } = makeCoercionContext(booleanField, null, {
        userConfirmed: true,
        value: true,
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { isActive: true } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('coerces "true"/"false" string overrides to booleans', async () => {
      const t = makeCoercionContext(booleanField, null, { userConfirmed: true, value: 'true' });
      await t.executor.execute();
      expect(t.agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { isActive: true } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );

      const f = makeCoercionContext(booleanField, null, { userConfirmed: true, value: 'false' });
      await f.executor.execute();
      expect(f.agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { isActive: false } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('coerces a [Number] array of numeric strings to numbers', async () => {
      const { executor, agentPort } = makeCoercionContext(numberArrayField, null, {
        userConfirmed: true,
        value: ['1', '2'],
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { scores: [1, 2] } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('keeps a native [Number] array unchanged', async () => {
      const { executor, agentPort } = makeCoercionContext(numberArrayField, null, {
        userConfirmed: true,
        value: [1, 2],
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { scores: [1, 2] } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('keeps a [String] array unchanged', async () => {
      const { executor, agentPort } = makeCoercionContext(stringArrayField, null, {
        userConfirmed: true,
        value: ['a', 'b'],
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { tags: ['a', 'b'] } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('accepts a valid [Enum] array', async () => {
      const { executor, agentPort } = makeCoercionContext(enumArrayField, null, {
        userConfirmed: true,
        value: ['red', 'blue'],
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { colors: ['red', 'blue'] } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('coerces a numeric string to a number (non-regression)', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, null, {
        userConfirmed: true,
        value: '42',
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { age: 42 } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('leaves an ISO datetime string unchanged (non-regression)', async () => {
      const dateField = {
        fieldName: 'createdAt',
        displayName: 'Created At',
        isRelationship: false,
        type: 'Date' as const,
      };
      const { executor, agentPort } = makeCoercionContext(dateField, null, {
        userConfirmed: true,
        value: '2026-05-28T00:00:00.000Z',
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { createdAt: '2026-05-28T00:00:00.000Z' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('fails as an operator error naming the field on coercion mismatch without updating', async () => {
      const { executor, agentPort } = makeCoercionContext(numberArrayField, null, {
        userConfirmed: true,
        value: ['abc'],
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('operator');
      expect(result.stepOutcome.error).toBe(
        'The value entered for "Scores" isn\'t valid for this field. Please review it and try again.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('writes embedded documents a user confirmed as is', async () => {
      const { executor, context, agentPort } = makeCoercionContext(embeddedDocumentsField, null, {
        userConfirmed: true,
        value: [{ street: 'Main St' }, '{"street":"Elm St"}'],
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        {
          collection: 'customers',
          id: [42],
          values: { addresses: [{ street: 'Main St' }, '{"street":"Elm St"}'] },
        },
        expect.objectContaining({ id: 1 }),
        { activityLogger: context.activityLogger, onLogged: expect.any(Function) },
      );
    });

    it('fails as an operator error naming the field on an embedded document that is not JSON', async () => {
      const { executor, agentPort } = makeCoercionContext(embeddedDocumentsField, null, {
        userConfirmed: true,
        value: [{ street: 'Main St' }, 'not json'],
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('operator');
      expect(result.stepOutcome.error).toBe(
        'The value entered for "Addresses" isn\'t valid for this field. Please review it and try again.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails on a blank override to a Number field instead of writing 0', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, 30, {
        userConfirmed: true,
        value: '',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('operator');
      expect(result.stepOutcome.error).toBe(
        'The value entered for "Age" isn\'t valid for this field. Please review it and try again.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('coerces the AI/preRecordedArg value when the user confirms without overriding', async () => {
      // pendingData.value is a raw "true" string (e.g. from preRecordedArgs); no user override.
      const { executor, agentPort } = makeCoercionContext(booleanField, 'true', {
        userConfirmed: true,
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { isActive: true } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('passes a null override through without coercion (field clear)', async () => {
      const { executor, agentPort } = makeCoercionContext(booleanField, true, {
        userConfirmed: true,
        value: null,
      });

      await executor.execute();

      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { isActive: null } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('fails on an override to a relationship field instead of writing it raw', async () => {
      const relationshipField = {
        fieldName: 'orders',
        displayName: 'Orders',
        isRelationship: true,
        type: null,
      };
      const { executor, agentPort } = makeCoercionContext(relationshipField, null, {
        userConfirmed: true,
        value: { some: 'object' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The "Orders" field is a relationship, which this step can\'t update. ' +
          'Edit the step to pick another field.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails on a null override to a relationship field, which the agent cannot unlink', async () => {
      const relationshipField = {
        fieldName: 'owner',
        displayName: 'Owner',
        isRelationship: true,
        type: null,
      };
      const { executor, agentPort } = makeCoercionContext(relationshipField, null, {
        userConfirmed: true,
        value: null,
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The "Owner" field is a relationship, which this step can\'t update. ' +
          'Edit the step to pick another field.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails on a hexadecimal override to a Number field instead of writing 16', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, 30, {
        userConfirmed: true,
        value: '0x10',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('coerces a pending blank Number value leniently when a client accepts without sending a value', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, '', {
        userConfirmed: true,
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { age: 0 } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it.each([
      ['Date' as const, '2026-06-01T10:00:00+02:00'],
      ['Json' as const, { a: 1 }],
      ['Number' as const, '12345678901234567890'],
    ])('writes a pending %s value accepted as is', async (type, pendingValue) => {
      const field = { fieldName: 'value', displayName: 'Value', isRelationship: false, type };
      const { executor, agentPort } = makeCoercionContext(field, pendingValue, {
        userConfirmed: true,
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { value: pendingValue } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('coerces strictly when the run view accepts by sending the pending value back', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, '', {
        userConfirmed: true,
        value: '',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('rejects an override with a fraction beyond the safe integer range instead of rounding it', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, 30, {
        userConfirmed: true,
        value: '9007199254740993.5',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('keeps a pending bigint string exact when the run view sends it back', async () => {
      const numberField = {
        fieldName: 'age',
        displayName: 'Age',
        isRelationship: false,
        type: 'Number' as const,
      };
      const { executor, agentPort } = makeCoercionContext(numberField, '12345678901234567890', {
        userConfirmed: true,
        value: '12345678901234567890',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.updateRecord).toHaveBeenCalledWith(
        { collection: 'customers', id: [42], values: { age: '12345678901234567890' } },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('fails without writing when the pending field was removed from the schema', async () => {
      const execution: UpdateRecordStepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: 'Status', name: 'status', value: 'active' },
        userConfirmation: { userConfirmed: true, value: [1, 2] },
        selectedRecordRef: makeRecordRef(),
      };
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        agentPort,
        runStore: makeMockRunStore({ getStepExecutions: jest.fn().mockResolvedValue([execution]) }),
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({ fields: [booleanField] }),
        }),
      });

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The "Status" field this step was about to update no longer exists on this record.',
      );
      expect(context.logger).toHaveBeenCalledWith(
        'Error',
        'Field "status" awaiting confirmation not found in collection "customers"',
        expect.anything(),
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails on a non-boolean string override to a Boolean field (preprocess passes it through, z.boolean rejects)', async () => {
      const { executor, agentPort } = makeCoercionContext(booleanField, null, {
        userConfirmed: true,
        value: 'yes',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('operator');
      expect(result.stepOutcome.error).toBe(
        'The value entered for "Is Active" isn\'t valid for this field. Please review it and try again.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('fails the step when overriding a non-relationship field that has no type', async () => {
      const typelessField = { fieldName: 'age', displayName: 'Age', isRelationship: false };
      const { executor, agentPort } = makeCoercionContext(typelessField, null, {
        userConfirmed: true,
        value: '42',
      });

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "This field can't be updated because its type is missing from the schema. " +
          'Contact your administrator if the problem persists.',
      );
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });
  });
});

// Inside a call pinned to a record, the AI writes only to that record or to one the call loaded:
// the calling workflow's records are read candidates, never write targets.
describe('UpdateRecordStepExecutor inside a Sub-workflow call', () => {
  const ordersRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
  const accountsRef = makeRecordRef({ collectionName: 'accounts', recordId: [5], stepIndex: 2 });
  const itemsRef = makeRecordRef({ collectionName: 'items', recordId: [7], stepIndex: 4 });
  const invoicesRef = makeRecordRef({ collectionName: 'invoices', recordId: [3], stepIndex: 6 });
  const pinnedCallScope = {
    selectedRecordStepId: 'load-1',
    pinnedFrameStepIndexes: [1, 2],
    currentFrameStepIndexes: [4],
    calledWorkflowCollectionName: 'orders',
    isPinned: true as const,
    startStepIndex: 3,
  };

  function schemaOf(collectionName: string, collectionDisplayName: string): CollectionSchema {
    return makeCollectionSchema({ collectionName, collectionDisplayName });
  }

  function makeWorkflowPortForCall(): WorkflowPort {
    return makeMockWorkflowPort({
      customers: makeCollectionSchema(),
      orders: schemaOf('orders', 'Orders'),
      accounts: schemaOf('accounts', 'Accounts'),
      items: schemaOf('items', 'Items'),
      invoices: schemaOf('invoices', 'Invoices'),
    });
  }

  function loadExecution(record: RecordRef) {
    return {
      type: 'load-related-record',
      stepIndex: record.stepIndex,
      executionResult: { relation: { name: 'rel', displayName: 'Rel' }, record },
      selectedRecordRef: makeRecordRef(),
    };
  }

  function makeCallContext(
    loaded: RecordRef[],
    overrides: Parameters<typeof makeContext>[0] = {},
  ): ExecutionContext<UpdateRecordStepDefinition> {
    return makeContext({
      stepIndex: 8,
      callScope: pinnedCallScope,
      workflowPort: makeWorkflowPortForCall(),
      runStore: makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue(loaded.map(loadExecution)),
      }),
      previousSteps: loaded.map(record => makeLoadRelatedPreviousStep(record.stepIndex)),
      ...overrides,
    });
  }

  function makeSelectThenUpdateModel(recordIdentifier: string) {
    const invoke = jest
      .fn()
      .mockResolvedValueOnce({
        tool_calls: [{ name: 'select-record', args: { recordIdentifier }, id: 'call_1' }],
      })
      .mockResolvedValueOnce({
        tool_calls: [
          {
            name: 'update-record-field',
            args: { input: { fieldName: 'Status', value: 'active', reasoning: 'asked' } },
            id: 'call_2',
          },
        ],
      });
    const bindTools = jest.fn().mockReturnValue({ invoke });

    return { model: { bindTools } as unknown as ExecutionContext['model'], bindTools, invoke };
  }

  function selectOptionsOf(bindTools: jest.Mock): string[] {
    const tool = bindTools.mock.calls[0][0][0] as {
      name: string;
      schema: { shape: { recordIdentifier: { options: string[] } } };
    };
    expect(tool.name).toBe('select-record');

    return tool.schema.shape.recordIdentifier.options;
  }

  it("offers the AI only the call's record, first, and the records the call loaded", async () => {
    const { model, bindTools } = makeSelectThenUpdateModel('Step 4 - Items #7');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], { model });

    await new UpdateRecordStepExecutor(context).execute();

    expect(selectOptionsOf(bindTools)).toEqual(['Step 1 - Orders #99', 'Step 4 - Items #7']);
    expect(context.runStore.saveStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ selectedRecordRef: itemsRef }),
    );
  });

  it("tells the AI to prefer the call's record", async () => {
    const { model, invoke } = makeSelectThenUpdateModel('Step 1 - Orders #99');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], { model });

    await new UpdateRecordStepExecutor(context).execute();

    const contents = (invoke.mock.calls[0][0] as Array<{ content: unknown }>).map(m => m.content);
    expect(contents).toContainEqual(
      expect.stringContaining(
        'This step runs inside a Sub-workflow call on "Step 1 - Orders #99", listed first: ' +
          'prefer it unless the request names another record.',
      ),
    );
  });

  it("updates the call's record without an AI choice when the call loaded nothing", async () => {
    const { model, bindTools } = makeMockModel({
      input: { fieldName: 'Status', value: 'active', reasoning: 'asked' },
    });
    const context = makeCallContext([ordersRef, accountsRef], { model });

    const result = await new UpdateRecordStepExecutor(context).execute();

    expect(result.stepOutcome.status).toBe('awaiting-input');
    expect(bindTools).toHaveBeenCalledTimes(1);
    expect(bindTools.mock.calls[0][0][0].name).toBe('update-record-field');
    expect(context.runStore.saveStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ selectedRecordRef: ordersRef }),
    );
  });

  it('keeps records loaded inside a call nested in this one as write targets', async () => {
    const { model, bindTools } = makeSelectThenUpdateModel('Step 6 - Invoices #3');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef, invoicesRef], { model });

    await new UpdateRecordStepExecutor(context).execute();

    expect(selectOptionsOf(bindTools)).toEqual([
      'Step 1 - Orders #99',
      'Step 4 - Items #7',
      'Step 6 - Invoices #3',
    ]);
  });

  it('keeps a record loaded inside the call as a write target after a revision cloned its step', async () => {
    // The revision re-ran the call from step 6: its load at 4 is cloned at 7, and the record
    // still carries the original's index, before the call's new start.
    const { model, bindTools } = makeSelectThenUpdateModel('Step 4 - Items #7');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], {
      model,
      callScope: { ...pinnedCallScope, currentFrameStepIndexes: [7], startStepIndex: 6 },
      previousSteps: [
        makeLoadRelatedPreviousStep(1),
        makeLoadRelatedPreviousStep(2),
        makeLoadRelatedPreviousStep(7, 4),
      ],
    });

    await new UpdateRecordStepExecutor(context).execute();

    expect(selectOptionsOf(bindTools)).toEqual(['Step 1 - Orders #99', 'Step 4 - Items #7']);
    expect(context.runStore.saveStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ selectedRecordRef: itemsRef }),
    );
  });

  it("still updates a calling workflow's record pinned by step index", async () => {
    const { model } = makeMockModel({
      input: { fieldName: 'Status', value: 'active', reasoning: 'asked' },
    });
    const context = makeCallContext([ordersRef, accountsRef], {
      model,
      stepDefinition: makeStep({ preRecordedArgs: { selectedRecordStepIndex: 2 } }),
    });

    await new UpdateRecordStepExecutor(context).execute();

    expect(context.runStore.saveStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ selectedRecordRef: accountsRef }),
    );
  });

  it('keeps every record as a candidate, in run order, in a call pinned to no record', async () => {
    const { model, bindTools, invoke } = makeSelectThenUpdateModel('Step 2 - Accounts #5');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], {
      model,
      callScope: { currentFrameStepIndexes: [4], startStepIndex: 3 },
    });

    await new UpdateRecordStepExecutor(context).execute();

    expect(selectOptionsOf(bindTools)).toEqual([
      'Step 0 - Customers #42',
      'Step 1 - Orders #99',
      'Step 2 - Accounts #5',
      'Step 4 - Items #7',
    ]);
    const contents = (invoke.mock.calls[0][0] as Array<{ content: unknown }>).map(m => m.content);
    expect(contents).not.toContainEqual(expect.stringContaining('Sub-workflow call on'));
  });

  it("keeps the calling workflow's loads out of the write targets in a call pinned to workflow start", async () => {
    const { model, bindTools } = makeSelectThenUpdateModel('Step 4 - Items #7');
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], {
      model,
      callScope: {
        currentFrameStepIndexes: [4],
        calledWorkflowCollectionName: 'customers',
        isPinned: true,
        startStepIndex: 3,
      },
    });

    await new UpdateRecordStepExecutor(context).execute();

    expect(selectOptionsOf(bindTools)).toEqual(['Step 0 - Customers #42', 'Step 4 - Items #7']);
  });

  it("fails without writing when the call's record cannot be resolved", async () => {
    const agentPort = makeMockAgentPort();
    const context = makeCallContext([accountsRef, itemsRef], {
      agentPort,
      stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
    });

    const result = await new UpdateRecordStepExecutor(context).execute();

    expect(result.stepOutcome.status).toBe('error');
    expect(result.stepOutcome.error).toBe(
      'The Sub-workflow step that called this workflow takes its record from a step that did not run before it. Change the record on that Sub-workflow step.',
    );
    expect(agentPort.updateRecord).not.toHaveBeenCalled();
  });
});
