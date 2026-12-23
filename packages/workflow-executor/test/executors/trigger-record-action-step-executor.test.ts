import type { AgentAudit, AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext, StepExecutionResult } from '../../src/types/execution-context';
import type {
  LoadRelatedRecordStepExecutionData,
  TriggerRecordActionStepExecutionData,
} from '../../src/types/step-execution-data';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { TriggerActionStepDefinition } from '../../src/types/validated/step-definition';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import activityLogContext from './activity-log-context';
import {
  ActionFormValidationError,
  ActionMayHaveRunError,
  ActionRequiresApprovalError,
  AgentPortError,
  RunStorePortError,
  StepStateError,
} from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import TriggerRecordActionStepExecutor from '../../src/executors/trigger-record-action-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import InMemoryStore from '../../src/stores/in-memory-store';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

function makeStep(
  overrides: Partial<TriggerActionStepDefinition> = {},
): TriggerActionStepDefinition {
  return {
    type: StepType.TriggerAction,
    executionType: StepExecutionMode.AutomatedWithConfirmation,
    prompt: 'Send a welcome email to the customer',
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

function rejectingAfterTheHook(error: unknown) {
  return async (_query: unknown, _caller: unknown, audit?: AgentAudit) => {
    await audit?.beforeCall?.();
    throw error;
  };
}

function makeMockAgentPort(): AgentPort {
  return {
    getRecord: jest.fn(),
    updateRecord: jest.fn(),
    getRelatedData: jest.fn(),
    executeAction: jest.fn(async (_query, _caller, audit?: AgentAudit) => {
      await audit?.beforeCall?.();

      return { result: undefined };
    }),
    getActionFormInfo: jest.fn().mockResolvedValue({ hasForm: false }),
    // Default: a formless action (no fields) — matches the prior behavior of most tests.
    getActionForm: jest.fn().mockResolvedValue({
      fields: [],
      canExecute: true,
      requiredFields: [],
      invalidValues: [],
      skippedFields: [],
    }),
  } as unknown as AgentPort;
}

// Like agent-client: files the approval request unless the query asks to skip it.
function mockAgentFilingUnlessSkipped(agentPort: AgentPort): void {
  (agentPort.executeAction as jest.Mock).mockImplementation(async (query, _caller, audit) => {
    await audit?.beforeCall?.();

    if (query.skipApprovalRequest) {
      throw new ActionRequiresApprovalError('send-welcome-email', [7]);
    }

    return { approvalRequested: true, approvalRequest: { id: '12' } };
  });
}

function makeCollectionSchema(overrides: Partial<CollectionSchema> = {}): CollectionSchema {
  return {
    collectionName: 'customers',
    collectionId: 'col-customers',
    collectionDisplayName: 'Customers',
    primaryKeyFields: ['id'],
    fields: [
      { fieldName: 'email', displayName: 'Email', isRelationship: false },
      { fieldName: 'status', displayName: 'Status', isRelationship: false },
    ],
    actions: [
      {
        name: 'send-welcome-email',
        displayName: 'Send Welcome Email',
        endpoint: '/forest/actions/send-welcome-email',
      },
      { name: 'archive', displayName: 'Archive Customer', endpoint: '/forest/actions/archive' },
    ],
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

function makeMockModel(toolCallArgs?: Record<string, unknown>, toolName = 'select-action') {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: toolCallArgs ? [{ name: toolName, args: toolCallArgs, id: 'call_1' }] : undefined,
  });
  const bindTools = jest.fn().mockReturnValue({ invoke });
  const model = { bindTools } as unknown as ExecutionContext['model'];

  return { model, bindTools, invoke };
}

function makeContext(
  overrides: Partial<ExecutionContext<TriggerActionStepDefinition>> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext<TriggerActionStepDefinition> {
  const runId = overrides.runId ?? 'run-1';
  const workflowPort = overrides.workflowPort ?? makeMockWorkflowPort();
  const schemaCache = new SchemaCache();

  const base: Omit<ExecutionContext<TriggerActionStepDefinition>, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'trigger-1',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: makeRecordRef(),
    stepDefinition: makeStep(),
    model: makeMockModel({
      actionName: 'Send Welcome Email',
      reasoning: 'User requested welcome email',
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

describe('TriggerRecordActionStepExecutor', () => {
  describe('executionType=FullyAutomated: trigger direct (Branch B)', () => {
    it('triggers the action and returns success', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({
        result: { message: 'Email sent' },
      });
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'User requested welcome email',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        {
          collection: 'customers',
          action: 'send-welcome-email',
          id: [42],
          approvalMessage: 'User requested welcome email',
        },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'trigger-action',
          stepIndex: 0,
          executionParams: {
            displayName: 'Send Welcome Email',
            name: 'send-welcome-email',
          },
          executionResult: { success: true, actionResult: { message: 'Email sent' } },
          selectedRecordRef: expect.objectContaining({
            collectionName: 'customers',
            recordId: [42],
          }),
        }),
      );
    });

    it('falls back to the step prompt as approvalMessage when the AI returns no reasoning', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const mockModel = makeMockModel({ actionName: 'Send Welcome Email' });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          prompt: 'Send a welcome email to the customer',
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ approvalMessage: 'Send a welcome email to the customer' }),
        expect.anything(),
        expect.anything(),
      );
    });

    it('omits approvalMessage when the AI returns no reasoning and there is no prompt', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const mockModel = makeMockModel({ actionName: 'Send Welcome Email' });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          prompt: undefined,
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      const query = (agentPort.executeAction as jest.Mock).mock.calls[0][0];
      expect('approvalMessage' in query).toBe(false);
    });

    it('does NOT attach a record when the action is global', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const context = makeContext({
        agentPort,
        // The selected action is global → it runs on no record.
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            actions: [
              {
                name: 'send-welcome-email',
                displayName: 'Send Welcome Email',
                endpoint: '/forest/actions/send-welcome-email',
                type: 'global',
              },
            ],
          }),
        }),
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      // The query carries no `id` for a global action.
      const query = (agentPort.executeAction as jest.Mock).mock.calls[0][0];
      expect(query).toEqual({
        collection: 'customers',
        action: 'send-welcome-email',
        approvalMessage: 'User requested welcome email',
      });
      expect('id' in query).toBe(false);
    });

    it('builds the form without a record id for a global action', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'amount', type: 'Number', isRequired: true }],
          canExecute: false,
          requiredFields: ['amount'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValueOnce({
          fields: [{ name: 'amount', type: 'Number', isRequired: true, value: 50 }],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const context = makeContext({
        model: makeMockModel({ values: { amount: 50 } }, 'fill_action_form').model,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema({
            actions: [
              {
                name: 'send-welcome-email',
                displayName: 'Send Welcome Email',
                endpoint: '/forest/actions/send-welcome-email',
                type: 'global',
              },
            ],
          }),
        }),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      // Both the detection call and the AI-fill re-fetch must build the form against no record.
      const { calls } = (agentPort.getActionForm as jest.Mock).mock;
      expect(calls.length).toBeGreaterThanOrEqual(2);
      calls.forEach(([formQuery]) => expect('id' in formQuery).toBe(false));
    });

    it('files an approval request (non-blocking success) when the action is approval-gated', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({
        approvalRequested: true,
        approvalRequest: { id: 'req_42' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.not.objectContaining({ skipApprovalRequest: expect.anything() }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      // Non-blocking: the run continues (success), not awaiting-input.
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'success', approvalRequest: { id: 'req_42' } }),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            success: true,
            submissionOutcome: 'pending-approval',
            submittedBy: 'ai',
            approvalRequest: { id: 'req_42' },
          },
        }),
      );
      // No action result was produced — the action did not execute.
      const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)![1];
      expect('actionResult' in saved.executionResult).toBe(false);
    });

    it('records pending-approval without an id when the server returned none', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ approvalRequested: true });
      const runStore = makeMockRunStore();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect('approvalRequest' in result.stepOutcome).toBe(false);
      const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)![1];
      expect(saved.executionResult.submissionOutcome).toBe('pending-approval');
      expect('approvalRequest' in saved.executionResult).toBe(false);
    });

    it('rebuilds the approval outcome on idempotent replay (phase=done)', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            idempotencyPhase: 'done',
            executionResult: {
              success: true,
              submissionOutcome: 'pending-approval',
              submittedBy: 'ai',
              approvalRequest: { id: 'req_42' },
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'success', approvalRequest: { id: 'req_42' } }),
      );
      // Replay must NOT re-trigger the action.
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('rebuilds an executed outcome on replay (phase=done) without an approvalRequest', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            idempotencyPhase: 'done',
            executionResult: {
              success: true,
              submissionOutcome: 'executed',
              submittedBy: 'ai',
              actionResult: { ok: true },
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({ agentPort, runStore });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(result.stepOutcome).not.toHaveProperty('approvalRequest');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('warns and rebuilds success on replay of a pending-approval step with no approval id', async () => {
      const logger = jest.fn();
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            idempotencyPhase: 'done',
            executionResult: {
              success: true,
              submissionOutcome: 'pending-approval',
              submittedBy: 'ai',
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({ agentPort, runStore, logger });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(result.stepOutcome).not.toHaveProperty('approvalRequest');
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining('no approval id'),
        expect.anything(),
      );
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('rebuilds a success outcome on replay (phase=done) when the step was skipped', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            idempotencyPhase: 'done',
            executionResult: { skipped: true },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({ agentPort, runStore });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(result.stepOutcome).not.toHaveProperty('approvalRequest');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });
  });

  describe('operation activity log', () => {
    it('logs the action against the acted record and its collection, not the trigger', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const context = makeContext({
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({
          collection: 'customers',
          action: 'send-welcome-email',
          id: [42],
        }),
        expect.anything(),
        { activityLogger: context.activityLogger, beforeCall: expect.any(Function) },
      );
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
        actions: [
          {
            name: 'cancel-order',
            displayName: 'Cancel Order',
            endpoint: '/forest/actions/cancel-order',
          },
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
              name: 'select-action',
              args: { actionName: 'Cancel Order', reasoning: 'r' },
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
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        agentPort,
        workflowPort: makeMockWorkflowPort({
          customers: makeCollectionSchema(),
          orders: ordersSchema,
        }),
        previousSteps: [makeLoadRelatedPreviousStep(2)],
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ collection: 'orders', action: 'cancel-order', id: [99] }),
        expect.anything(),
        { activityLogger: context.activityLogger, beforeCall: expect.any(Function) },
      );
    });
  });

  describe('without executionType=FullyAutomated: awaiting-input (Branch C)', () => {
    it('saves pendingAction and returns awaiting-input', async () => {
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'User requested welcome email',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'trigger-action',
          stepIndex: 0,
          pendingData: {
            displayName: 'Send Welcome Email',
            name: 'send-welcome-email',
          },
          selectedRecordRef: expect.objectContaining({
            collectionName: 'customers',
            recordId: [42],
          }),
        }),
      );
    });

    it('does not execute the action while awaiting confirmation, the frontend runs it', async () => {
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'User requested welcome email',
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });
  });

  describe('confirmation accepted (Branch A)', () => {
    it('refuses a confirmation naming records on a step run once per record', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: { displayName: 'Send Welcome Email', name: 'send-welcome-email' },
        userConfirmation: { userConfirmed: true, actionResult: { ok: true }, recordIds: ['42'] },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'error', errorKind: 'operator' }),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'done' }),
      );
    });

    it('saves the frontend-provided actionResult without re-executing the action', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: {
          userConfirmed: true,
          actionResult: { success: 'ok', html: '<p>Email queued</p>' },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(agentPort.getActionFormInfo).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          type: 'trigger-action',
          executionParams: {
            displayName: 'Send Welcome Email',
            name: 'send-welcome-email',
          },
          executionResult: {
            success: true,
            actionResult: { success: 'ok', html: '<p>Email queued</p>' },
            submissionOutcome: 'executed',
            submittedBy: 'user',
          },
          pendingData: {
            displayName: 'Send Welcome Email',
            name: 'send-welcome-email',
          },
        }),
      );
    });

    it('persists actionResult:null as a legitimate void-action result', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: {
          userConfirmed: true,
          actionResult: null,
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            success: true,
            actionResult: null,
            submissionOutcome: 'executed',
            submittedBy: 'user',
          },
        }),
      );
    });

    it('returns error when the frontend confirmed without providing actionResult', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: { userConfirmed: true },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('confirmation rejected (Branch A)', () => {
    it('skips the action when user rejects', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: { userConfirmed: false },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: { skipped: true },
          pendingData: {
            displayName: 'Send Welcome Email',
            name: 'send-welcome-email',
          },
        }),
      );
    });
  });

  describe('no pending action in confirmation flow (Branch A)', () => {
    it('falls through to first-call path when no pending action is found', async () => {
      const runStore = makeMockRunStore({
        init: jest.fn().mockResolvedValue(undefined),
        close: jest.fn().mockResolvedValue(undefined),
        getStepExecutions: jest.fn().mockResolvedValue([]),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
    });

    it('falls through to first-call path when execution exists but stepIndex does not match', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 5,
            pendingData: { displayName: 'Send Welcome Email' },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
    });

    it('returns error outcome when execution exists but pendingData is absent', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      await expect(executor.execute()).resolves.toMatchObject({
        stepOutcome: {
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'error',
          error: 'An unexpected error occurred while processing this step.',
        },
      });
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('NoActionsError', () => {
    it('returns error when collection has no actions', async () => {
      const schema = makeCollectionSchema({ actions: [] });
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
      });
      const runStore = makeMockRunStore();
      const workflowPort = makeMockWorkflowPort({ customers: schema });
      const context = makeContext({ model: mockModel.model, runStore, workflowPort });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('No actions are available on this record.');
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('Full AI on a form', () => {
    // initial form (required field empty) then the re-fetch after the AI fills it (canExecute).
    function mockFillThenComplete(agentPort: AgentPort) {
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'amount', type: 'Number', isRequired: true }],
          canExecute: false,
          requiredFields: ['amount'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValueOnce({
          fields: [{ name: 'amount', type: 'Number', isRequired: true, value: 50 }],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
    }

    function fullAiContext(
      agentPort: AgentPort,
      runStore: ReturnType<typeof makeMockRunStore>,
      logger: jest.Mock = jest.fn(),
      approvalOutcomes?: boolean,
    ) {
      return makeContext({
        model: makeMockModel({ values: { amount: 50 } }, 'fill_action_form').model,
        agentPort,
        runStore,
        logger,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
          ...(approvalOutcomes !== undefined && { approvalOutcomes }),
        }),
      });
    }

    it('fills every required field then submits the action with the AI values', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore),
      ).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'send-welcome-email', values: { amount: 50 } }),
        expect.anything(),
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: expect.objectContaining({
            success: true,
            submissionOutcome: 'executed',
            submittedValues: { amount: 50 },
          }),
        }),
      );
    });

    describe('field labels', () => {
      function mockLabelledForm(agentPort: AgentPort) {
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [{ name: 'amount', label: 'Refund amount', type: 'Number', isRequired: true }],
            canExecute: false,
            requiredFields: ['amount'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [
              {
                name: 'amount',
                label: 'Refund amount',
                type: 'Number',
                isRequired: true,
                value: 50,
              },
              { name: 'note', label: 'Internal note', type: 'String', isRequired: false },
            ],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
      }

      it('stores the label of each submitted field beside the result of the action', async () => {
        const agentPort = makeMockAgentPort();
        mockLabelledForm(agentPort);
        (agentPort.executeAction as jest.Mock).mockResolvedValue({
          result: { success: 'Refunded', html: '<p>ok</p>' },
        });
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(fullAiContext(agentPort, runStore)).execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({
              actionResult: {
                success: 'Refunded',
                html: '<p>ok</p>',
                fieldLabels: { amount: 'Refund amount' },
              },
            }),
          }),
        );
      });

      it('stores the label of each submitted field when the action only filed an approval request', async () => {
        const agentPort = makeMockAgentPort();
        mockLabelledForm(agentPort);
        (agentPort.executeAction as jest.Mock).mockResolvedValue({
          approvalRequested: true,
          approvalRequest: { id: 'apr-1' },
        });
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(fullAiContext(agentPort, runStore)).execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({
              submissionOutcome: 'pending-approval',
              actionResult: { fieldLabels: { amount: 'Refund amount' } },
            }),
          }),
        );
      });

      it('stores the label of a submitted field the form only revealed during the fill', async () => {
        const agentPort = makeMockAgentPort();
        mockLabelledForm(agentPort);
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const runStore = makeMockRunStore();
        const values = { amount: 50, note: 'Damaged item' };

        await new TriggerRecordActionStepExecutor({
          ...fullAiContext(agentPort, runStore),
          model: makeMockModel({ values }, 'fill_action_form').model,
        }).execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({
              submittedValues: values,
              actionResult: {
                success: 'ok',
                fieldLabels: { amount: 'Refund amount', note: 'Internal note' },
              },
            }),
          }),
        );
      });

      it('stores the field labels beside a file result without spreading its bytes', async () => {
        const agentPort = makeMockAgentPort();
        mockLabelledForm(agentPort);
        const file = Buffer.from('%PDF-1.4');
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: file });
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(fullAiContext(agentPort, runStore)).execute();

        const [, saved] = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1);
        expect(saved.executionResult.actionResult).toEqual({
          type: 'Buffer',
          data: [...file],
          fieldLabels: { amount: 'Refund amount' },
        });
      });

      it('keeps the result of the action as is when the agent gave no label', async () => {
        const agentPort = makeMockAgentPort();
        mockFillThenComplete(agentPort);
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(fullAiContext(agentPort, runStore)).execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({ actionResult: { success: 'ok' } }),
          }),
        );
      });
    });

    it('renders field descriptions and choice options in the AI fill prompt', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [
            {
              name: 'plan',
              type: 'String',
              isRequired: true,
              description: 'Subscription plan',
              allowedValues: [
                { value: 'basic', label: 'Basic' },
                { value: 'premium', label: 'Premium' },
              ],
            },
            {
              name: 'priority',
              type: 'String',
              isRequired: false,
              allowedValues: [
                { value: 'low', label: 'low' },
                { value: 'high', label: 'high' },
              ],
            },
          ],
          canExecute: false,
          requiredFields: ['plan'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValueOnce({
          fields: [{ name: 'plan', type: 'String', isRequired: true, value: 'basic' }],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      const mockModel = makeMockModel({ values: { plan: 'basic' } }, 'fill_action_form');
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore: makeMockRunStore(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      const prompt = (mockModel.invoke.mock.calls[0][0] as { content: unknown }[])
        .map(m => m.content)
        .filter((c): c is string => typeof c === 'string')
        .join('\n');
      // object option → "value (label)"; primitive option (value === label) → bare value.
      expect(prompt).toContain('hint: Subscription plan');
      expect(prompt).toContain('allowed: basic (Basic), premium (Premium)');
      expect(prompt).toContain('allowed: low, high');
    });

    it('tells the AI which fields take HTML in the fill prompt', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [
            { name: 'body', type: 'String', isRequired: true, isRichText: true },
            { name: 'subject', type: 'String', isRequired: false },
          ],
          canExecute: false,
          requiredFields: ['body'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValueOnce({
          fields: [
            {
              name: 'body',
              type: 'String',
              isRequired: true,
              isRichText: true,
              value: '<p>Hi</p>',
            },
            { name: 'subject', type: 'String', isRequired: false },
          ],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      const mockModel = makeMockModel({ values: { body: '<p>Hi</p>' } }, 'fill_action_form');
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore: makeMockRunStore(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      const prompt = (mockModel.invoke.mock.calls[0][0] as { content: unknown }[])
        .map(m => m.content)
        .filter((c): c is string => typeof c === 'string')
        .join('\n');
      expect(prompt).toContain('- body (String, rich text, required)');
      expect(prompt).toContain('- subject (String)');
      expect(prompt).toContain('A field marked "rich text" takes HTML');
      expect(prompt).toContain('Any other text field takes plain text');
    });

    it('turns HTML into text for a plain field and keeps it for a rich text field', async () => {
      const agentPort = makeMockAgentPort();
      const fields = [
        { name: 'body', type: 'String', isRequired: true, isRichText: true },
        { name: 'note', type: 'String', isRequired: true },
      ];
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields,
          canExecute: false,
          requiredFields: ['body', 'note'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValueOnce({
          fields,
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      const html = '<p>Refund <strong>approved</strong></p>';
      const mockModel = makeMockModel({ values: { body: html, note: html } }, 'fill_action_form');
      const logger = jest.fn();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore: makeMockRunStore(),
        logger,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        {
          collection: 'customers',
          action: 'send-welcome-email',
          id: [42],
          approvalMessage: 'Send a welcome email to the customer',
          values: { body: html, note: 'Refund approved' },
        },
        {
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
        {
          beforeCall: expect.any(Function),
          activityLogger: expect.objectContaining({
            forestServer: {
              renderingId: 1,
              serverToken: 'forest-token',
              serverUrl: 'https://api.forestadmin.com',
              source: 'WorkflowExecutor',
            },
          }),
        },
      );
      const conversionLogs = logger.mock.calls.filter(
        ([, message]) => message === 'AI form-fill: HTML turned into text for a plain field',
      );
      expect(conversionLogs).toEqual([
        ['Debug', expect.any(String), expect.objectContaining({ field: 'note' })],
      ]);
    });

    it('lets the AI fill the optional fields a change hook reveals once the required ones are set', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'closing_notice_type', type: 'Enum', isRequired: true }],
          canExecute: false,
          requiredFields: ['closing_notice_type'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValue({
          fields: [
            {
              name: 'closing_notice_type',
              type: 'Enum',
              isRequired: true,
              value: 'immediate',
            },
            { name: 'block_fx', type: 'Boolean', isRequired: false },
          ],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
      const mockModel = makeMockModel(undefined, 'fill_action_form');
      mockModel.invoke
        .mockResolvedValueOnce({
          tool_calls: [
            {
              name: 'fill_action_form',
              args: { values: { closing_notice_type: 'immediate' } },
              id: 'call_1',
            },
          ],
        })
        .mockResolvedValue({
          tool_calls: [
            {
              name: 'fill_action_form',
              args: { values: { closing_notice_type: 'immediate', block_fx: true } },
              id: 'call_2',
            },
          ],
        });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore: makeMockRunStore(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          prompt: 'Close the account immediately and block FX',
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({
          values: { closing_notice_type: 'immediate', block_fx: true },
        }),
        expect.anything(),
        expect.anything(),
      );
    });

    it('submits without the revealed optional fields when the AI has nothing to put in them', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'closing_notice_type', type: 'Enum', isRequired: true }],
          canExecute: false,
          requiredFields: ['closing_notice_type'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValue({
          fields: [
            {
              name: 'closing_notice_type',
              type: 'Enum',
              isRequired: true,
              value: 'immediate',
            },
            { name: 'block_fx', type: 'Boolean', isRequired: false },
          ],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
      const mockModel = makeMockModel(
        { values: { closing_notice_type: 'immediate' } },
        'fill_action_form',
      );
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore: makeMockRunStore(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          prompt: 'Close the account immediately',
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      const secondPrompt = (mockModel.invoke.mock.calls[1][0] as { content: unknown }[])
        .map(m => m.content)
        .join('\n');
      expect(secondPrompt).toContain('- block_fx (Boolean)');
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ values: { closing_notice_type: 'immediate' } }),
        expect.anything(),
        expect.anything(),
      );
    });

    describe('a placeholder the AI sends instead of leaving a field empty', () => {
      const transferFields = [
        {
          name: 'operation_type',
          type: 'Enum',
          isRequired: true,
          enumValues: ['Deposit', 'Transfer'],
        },
        { name: 'destination_account', type: 'String', isRequired: true },
        { name: 'memo', type: 'String', isRequired: false },
      ];

      function mockAgentApplyingValues(agentPort: AgentPort) {
        (agentPort.getActionForm as jest.Mock).mockImplementation(
          ({ values = {} }: { values?: Record<string, unknown> }) => {
            const fields = transferFields.map(field =>
              field.name in values ? { ...field, value: values[field.name] } : field,
            );
            const requiredFields = fields
              .filter(field => field.isRequired && !('value' in field))
              .map(field => field.name);

            return Promise.resolve({
              fields,
              canExecute: requiredFields.length === 0,
              requiredFields,
              invalidValues: [],
              skippedFields: [],
            });
          },
        );
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
      }

      function transferContext(
        aiValues: Record<string, unknown>,
        agentPort: AgentPort,
        runStore: ReturnType<typeof makeMockRunStore>,
      ) {
        const mockModel = makeMockModel({ values: aiValues }, 'fill_action_form');

        return {
          mockModel,
          context: makeContext({
            model: mockModel.model,
            agentPort,
            runStore,
            stepDefinition: makeStep({
              executionType: StepExecutionMode.FullyAutomated,
              prompt: 'Operation type: Transfer. Do not fill the destination account',
              preRecordedArgs: {
                selectedRecordStepId: 'workflow-start',
                actionName: 'send-welcome-email',
              },
            }),
          }),
        };
      }

      it.each(['<UNKNOWN>', '<unknown>', ' <destination account> '])(
        'pauses as AI-assisted with the required field empty when the AI sends %j',
        async placeholder => {
          const agentPort = makeMockAgentPort();
          mockAgentApplyingValues(agentPort);
          const runStore = makeMockRunStore();
          const { context } = transferContext(
            { operation_type: 'Transfer', destination_account: placeholder },
            agentPort,
            runStore,
          );

          const result = await new TriggerRecordActionStepExecutor(context).execute();

          expect(result.stepOutcome.status).toBe('awaiting-input');
          expect(agentPort.executeAction).not.toHaveBeenCalled();
          expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
            'run-1',
            expect.objectContaining({
              pendingData: expect.objectContaining({
                form: {
                  fields: [
                    { ...transferFields[0], value: 'Transfer' },
                    transferFields[1],
                    transferFields[2],
                  ],
                  aiFilledValues: [{ field: 'operation_type', value: 'Transfer' }],
                },
                fullAiFallback: { reason: 'required-fields-missing' },
              }),
            }),
          );
        },
      );

      it.each(['FR7630006000011234567890189', 'Jane <jane@acme.com>', '<b>ACC-42</b>'])(
        'submits when the AI fills the required field with the real value %j',
        async realValue => {
          const agentPort = makeMockAgentPort();
          mockAgentApplyingValues(agentPort);
          const runStore = makeMockRunStore();
          const { context } = transferContext(
            { operation_type: 'Transfer', destination_account: realValue },
            agentPort,
            runStore,
          );

          const result = await new TriggerRecordActionStepExecutor(context).execute();

          expect(result.stepOutcome.status).toBe('success');
          expect(agentPort.executeAction).toHaveBeenCalledWith(
            expect.objectContaining({
              values: { operation_type: 'Transfer', destination_account: realValue },
            }),
            expect.anything(),
            expect.anything(),
          );
        },
      );

      it('submits with an optional field left empty when the AI sends a placeholder for it', async () => {
        const agentPort = makeMockAgentPort();
        mockAgentApplyingValues(agentPort);
        const runStore = makeMockRunStore();
        const { context } = transferContext(
          { operation_type: 'Transfer', destination_account: 'ACC-42', memo: '<UNKNOWN>' },
          agentPort,
          runStore,
        );

        const result = await new TriggerRecordActionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            values: { operation_type: 'Transfer', destination_account: 'ACC-42' },
          }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('tells the AI that leaving a required field out is expected and placeholders are not', async () => {
        const agentPort = makeMockAgentPort();
        mockAgentApplyingValues(agentPort);
        const { context, mockModel } = transferContext(
          { operation_type: 'Transfer' },
          agentPort,
          makeMockRunStore(),
        );

        await new TriggerRecordActionStepExecutor(context).execute();

        const prompt = (mockModel.invoke.mock.calls[0][0] as { content: unknown }[])
          .map(m => m.content)
          .join('\n');
        expect(prompt).toContain('This applies to required fields too');
        expect(prompt).toContain('Never send a placeholder such as "<UNKNOWN>"');
      });
    });

    describe('values applied in the form order', () => {
      const closingFields = [
        { name: 'closing_reason_initiative', type: 'Enum', isRequired: true },
        { name: 'closing_reason_category', type: 'Enum', isRequired: true },
        { name: 'closing_reason_details', type: 'Enum', isRequired: true },
      ];
      const filledClosingFields = closingFields.map(f => ({ ...f, value: 'set' }));
      const aiValuesOutOfFormOrder = {
        closing_reason_details: 'Financial - Suspicious Operations',
        closing_reason_category: 'Fraud',
        closing_reason_initiative: 'qonto',
      };

      function contextFor(
        agentPort: AgentPort,
        runStore: ReturnType<typeof makeMockRunStore>,
        executionType: StepExecutionMode,
      ) {
        return makeContext({
          model: makeMockModel({ values: aiValuesOutOfFormOrder }, 'fill_action_form').model,
          agentPort,
          runStore,
          stepDefinition: makeStep({
            executionType,
            preRecordedArgs: {
              selectedRecordStepId: 'workflow-start',
              actionName: 'send-welcome-email',
            },
          }),
        });
      }

      function mockClosingForm(agentPort: AgentPort) {
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: closingFields,
            canExecute: false,
            requiredFields: closingFields.map(f => f.name),
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: filledClosingFields,
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
      }

      it('re-applies and submits the values in the form order whatever order the AI returned', async () => {
        const agentPort = makeMockAgentPort();
        mockClosingForm(agentPort);
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });

        await new TriggerRecordActionStepExecutor(
          contextFor(agentPort, makeMockRunStore(), StepExecutionMode.FullyAutomated),
        ).execute();

        const formOrder = closingFields.map(f => f.name);
        expect(agentPort.getActionForm).toHaveBeenNthCalledWith(
          2,
          {
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: aiValuesOutOfFormOrder,
          },
          expect.objectContaining({ id: 1, email: 'test@example.com' }),
        );
        const reApplied = (agentPort.getActionForm as jest.Mock).mock.calls[1][0].values;
        expect(Object.keys(reApplied)).toEqual(formOrder);
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: aiValuesOutOfFormOrder,
          }),
          expect.anything(),
          expect.anything(),
        );
        const submitted = (agentPort.executeAction as jest.Mock).mock.calls[0][0].values;
        expect(Object.keys(submitted)).toEqual(formOrder);
      });

      it('records the AI prefill in the form order so the front replays it that way', async () => {
        const agentPort = makeMockAgentPort();
        mockClosingForm(agentPort);
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(
          contextFor(agentPort, runStore, StepExecutionMode.AutomatedWithConfirmation),
        ).execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            pendingData: expect.objectContaining({
              form: expect.objectContaining({
                aiFilledValues: [
                  { field: 'closing_reason_initiative', value: 'qonto' },
                  { field: 'closing_reason_category', value: 'Fraud' },
                  { field: 'closing_reason_details', value: 'Financial - Suspicious Operations' },
                ],
              }),
            }),
          }),
        );
      });

      it('keeps a field filled in a later pass after the field a hook revealed before it', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [
              { name: 'a', type: 'Enum', isRequired: true },
              { name: 'b', type: 'Enum', isRequired: true },
            ],
            canExecute: false,
            requiredFields: ['a', 'b'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValueOnce({
            fields: [
              { name: 'a', type: 'Enum', isRequired: true, value: '1' },
              { name: 'b', type: 'Enum', isRequired: true },
              { name: 'x', type: 'Enum', isRequired: true },
            ],
            canExecute: false,
            requiredFields: ['b', 'x'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValueOnce({
            fields: [
              { name: 'a', type: 'Enum', isRequired: true, value: '1' },
              { name: 'b', type: 'Enum', isRequired: true },
              { name: 'x', type: 'Enum', isRequired: true, value: '2' },
            ],
            canExecute: false,
            requiredFields: ['b'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [
              { name: 'a', type: 'Enum', isRequired: true, value: '1' },
              { name: 'b', type: 'Enum', isRequired: true, value: '3' },
              { name: 'x', type: 'Enum', isRequired: true, value: '2' },
            ],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        [{ a: '1' }, { x: '2' }, { b: '3' }].forEach((values, index) => {
          mockModel.invoke.mockResolvedValueOnce({
            tool_calls: [{ name: 'fill_action_form', args: { values }, id: `call_${index}` }],
          });
        });
        const context = makeContext({
          model: mockModel.model,
          agentPort,
          runStore: makeMockRunStore(),
          stepDefinition: makeStep({
            executionType: StepExecutionMode.FullyAutomated,
            preRecordedArgs: {
              selectedRecordStepId: 'workflow-start',
              actionName: 'send-welcome-email',
            },
          }),
        });

        await new TriggerRecordActionStepExecutor(context).execute();

        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: { a: '1', x: '2', b: '3' },
          }),
          expect.anything(),
          expect.anything(),
        );
        const submitted = (agentPort.executeAction as jest.Mock).mock.calls[0][0].values;
        expect(Object.keys(submitted)).toEqual(['a', 'x', 'b']);
      });
    });

    describe('change hooks chained over several passes', () => {
      const logCtx = {
        runId: 'run-1',
        stepId: 'trigger-1',
        stepIndex: 0,
        stepType: StepType.TriggerAction,
        collection: 'customers',
      };

      function contextFor(
        model: ExecutionContext['model'],
        agentPort: AgentPort,
        runStore: ReturnType<typeof makeMockRunStore>,
        logger: jest.Mock = jest.fn(),
      ) {
        return makeContext({
          model,
          agentPort,
          runStore,
          logger,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.FullyAutomated,
            preRecordedArgs: {
              selectedRecordStepId: 'workflow-start',
              actionName: 'send-welcome-email',
            },
          }),
        });
      }

      function aiFillsInTurn(invoke: jest.Mock, valuesPerPass: Record<string, unknown>[]) {
        valuesPerPass.forEach((values, index) => {
          invoke.mockResolvedValueOnce({
            tool_calls: [{ name: 'fill_action_form', args: { values }, id: `call_${index}` }],
          });
        });
      }

      function firstValues(chain: { name: string; value: string }[], count: number) {
        return Object.fromEntries(chain.slice(0, count).map(({ name, value }) => [name, value]));
      }

      it('submits once every dependent Enum got its options from the field set before it', async () => {
        const closingChain = [
          { name: 'closing_reason_initiative', value: 'qonto' },
          { name: 'closing_reason_category', value: 'fraud' },
          { name: 'closing_reason_details', value: 'suspicious_operations' },
          { name: 'closing_reason_origin', value: 'internal_alert' },
        ];
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock).mockImplementation(
          ({ values }: { values?: Record<string, unknown> }) => {
            const filled = Object.keys(values ?? {}).length;

            return Promise.resolve({
              fields: closingChain.map(({ name, value }, index) => ({
                name,
                type: 'Enum',
                isRequired: true,
                enumValues: index <= filled ? [value, 'other'] : [],
                ...(index < filled && { value }),
              })),
              canExecute: filled === closingChain.length,
              requiredFields: closingChain.slice(filled).map(({ name }) => name),
              invalidValues: [],
              skippedFields: [],
            });
          },
        );
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(
          mockModel.invoke,
          closingChain.map((_, index) => firstValues(closingChain, index + 1)),
        );
        const logger = jest.fn();

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore(), logger),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(4);
        expect(logger).not.toHaveBeenCalledWith(
          'Warn',
          'AI form-fill stopped at the pass limit',
          expect.anything(),
        );
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: {
              closing_reason_initiative: 'qonto',
              closing_reason_category: 'fraud',
              closing_reason_details: 'suspicious_operations',
              closing_reason_origin: 'internal_alert',
            },
          }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('submits the option the AI picks once shown instead of the label it guessed before the options loaded', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock).mockImplementation(
          ({ values }: { values?: Record<string, unknown> }) => {
            const category = values?.closing_reason_category;
            const details = values?.closing_reason_details;

            return Promise.resolve({
              fields: [
                {
                  name: 'closing_reason_category',
                  type: 'Enum',
                  isRequired: true,
                  enumValues: ['fraud', 'other'],
                  ...(category !== undefined && { value: category }),
                },
                {
                  name: 'closing_reason_details',
                  type: 'Enum',
                  isRequired: true,
                  enumValues: category ? ['suspicious_operations', 'other'] : [],
                  ...(details !== undefined && { value: details }),
                },
              ],
              canExecute: category !== undefined && details !== undefined,
              requiredFields: [
                ...(category === undefined ? ['closing_reason_category'] : []),
                ...(details === undefined ? ['closing_reason_details'] : []),
              ],
              invalidValues: [],
              skippedFields: [],
            });
          },
        );
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [
          { closing_reason_category: 'fraud', closing_reason_details: 'Suspicious operations' },
          { closing_reason_category: 'fraud', closing_reason_details: 'suspicious_operations' },
        ]);

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(2);
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: {
              closing_reason_category: 'fraud',
              closing_reason_details: 'suspicious_operations',
            },
          }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('submits a chain of five required fields each revealed by the one before it', async () => {
        const chain = [
          { name: 'country', value: 'FR' },
          { name: 'region', value: 'IDF' },
          { name: 'city', value: 'Paris' },
          { name: 'branch', value: 'Paris 8' },
          { name: 'advisor', value: 'jdoe' },
        ];
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock).mockImplementation(
          ({ values }: { values?: Record<string, unknown> }) => {
            const filled = Object.keys(values ?? {}).length;

            return Promise.resolve({
              fields: chain.slice(0, filled + 1).map(({ name, value }, index) => ({
                name,
                type: 'String',
                isRequired: true,
                ...(index < filled && { value }),
              })),
              canExecute: filled === chain.length,
              requiredFields: chain.slice(filled, filled + 1).map(({ name }) => name),
              invalidValues: [],
              skippedFields: [],
            });
          },
        );
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(
          mockModel.invoke,
          chain.map((_, index) => firstValues(chain, index + 1)),
        );

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(5);
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: {
              country: 'FR',
              region: 'IDF',
              city: 'Paris',
              branch: 'Paris 8',
              advisor: 'jdoe',
            },
          }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('keeps the first value of a field the AI rewords on every later pass', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [
              { name: 'reason', type: 'String', isRequired: true },
              { name: 'iban', type: 'String', isRequired: true },
            ],
            canExecute: false,
            requiredFields: ['reason', 'iban'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [
              { name: 'reason', type: 'String', isRequired: true, value: 'Closing request #1' },
              { name: 'iban', type: 'String', isRequired: true },
            ],
            canExecute: false,
            requiredFields: ['iban'],
            invalidValues: [],
            skippedFields: [],
          });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        let wording = 0;
        mockModel.invoke.mockImplementation(() => {
          wording += 1;

          return Promise.resolve({
            tool_calls: [
              {
                name: 'fill_action_form',
                args: { values: { reason: `Closing request #${wording}` } },
                id: `call_${wording}`,
              },
            ],
          });
        });
        const runStore = makeMockRunStore();

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, runStore),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(2);
        expect(agentPort.executeAction).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
          'run-1',
          expect.objectContaining({
            pendingData: expect.objectContaining({
              form: expect.objectContaining({
                aiFilledValues: [{ field: 'reason', value: 'Closing request #1' }],
              }),
              fullAiFallback: { reason: 'required-fields-missing' },
            }),
          }),
        );
      });

      it('lets the AI replace a valid Enum value the agent emptied only once', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock).mockResolvedValue({
          fields: [
            {
              name: 'plan',
              type: 'Enum',
              isRequired: true,
              enumValues: ['basic', 'premium', 'enterprise'],
            },
          ],
          canExecute: false,
          requiredFields: ['plan'],
          invalidValues: [],
          skippedFields: [],
        });
        const mockModel = makeMockModel({ values: { plan: 'enterprise' } }, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [{ plan: 'basic' }, { plan: 'premium' }]);
        const runStore = makeMockRunStore();

        const result = await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, runStore),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(3);
        expect(agentPort.getActionForm).toHaveBeenCalledTimes(3);
        expect(agentPort.getActionForm).toHaveBeenLastCalledWith(
          {
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: { plan: 'premium' },
          },
          expect.objectContaining({ id: 1, email: 'test@example.com' }),
        );
        expect(result.stepOutcome.status).toBe('awaiting-input');
        expect(agentPort.executeAction).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
          'run-1',
          expect.objectContaining({
            pendingData: expect.objectContaining({
              form: expect.objectContaining({
                aiFilledValues: [
                  { field: 'plan', value: 'basic' },
                  { field: 'plan', value: 'premium' },
                ],
              }),
              fullAiFallback: { reason: 'required-fields-missing' },
            }),
          }),
        );
      });

      it('warns with the fields left out when the form still reveals one at the pass limit', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock).mockImplementation(
          ({ values }: { values?: Record<string, unknown> }) => {
            const filled = Object.keys(values ?? {}).length;
            const steps = Array.from({ length: filled + 1 }, (_, index) => ({
              name: `step_${index + 1}`,
              type: 'String',
              isRequired: true,
              ...(index < filled && { value: `value_${index + 1}` }),
            }));

            return Promise.resolve({
              fields: [{ name: 'iban', type: 'String', isRequired: true }, ...steps],
              canExecute: false,
              requiredFields: ['iban', `step_${filled + 1}`],
              invalidValues: [],
              skippedFields: [],
            });
          },
        );
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        let pass = 0;
        mockModel.invoke.mockImplementation(() => {
          pass += 1;
          const values = Object.fromEntries(
            Array.from({ length: pass }, (_, index) => [`step_${index + 1}`, `value_${index + 1}`]),
          );

          return Promise.resolve({
            tool_calls: [{ name: 'fill_action_form', args: { values }, id: `call_${pass}` }],
          });
        });
        const logger = jest.fn();

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore(), logger),
        ).execute();

        expect(mockModel.invoke).toHaveBeenCalledTimes(10);
        expect(logger).toHaveBeenCalledWith('Warn', 'AI form-fill stopped at the pass limit', {
          ...logCtx,
          passes: 10,
          requiredFields: ['iban', 'step_11'],
          fieldsNeverShownToAi: ['step_11'],
        });
      });

      it('submits an emptied checkbox group when the AI clears its current selection', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [
              { name: 'title', type: 'String', isRequired: true },
              { name: 'tags', type: ['Enum'], enumValues: ['a', 'b', 'c'], value: ['a', 'b'] },
            ],
            canExecute: false,
            requiredFields: ['title'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValueOnce({
            fields: [
              { name: 'title', type: 'String', isRequired: true, value: 'x' },
              { name: 'tags', type: ['Enum'], enumValues: ['a', 'b', 'c'], value: [] },
            ],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [{ title: 'x', tags: [] }]);

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({ values: { title: 'x', tags: [] } }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('submits the value the AI corrects once the form names it invalid', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [{ name: 'amount', type: 'Number', isRequired: true }],
            canExecute: false,
            requiredFields: ['amount'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValueOnce({
            fields: [{ name: 'amount', type: 'Number', isRequired: true, value: '12' }],
            canExecute: false,
            requiredFields: [],
            invalidValues: [{ field: 'amount', expected: 'a number' }],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [{ name: 'amount', type: 'Number', isRequired: true, value: 12 }],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [{ amount: '12' }, { amount: 12 }]);

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(JSON.stringify(mockModel.invoke.mock.calls[1])).toContain(
          'invalid: expected a number',
        );
        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({ values: { amount: 12 } }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('submits the option the AI picks again once a parent hook swapped the options of a value it still holds', async () => {
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [
              { name: 'region', type: 'Enum', isRequired: true, enumValues: ['eu', 'us'] },
              {
                name: 'plan',
                type: 'Enum',
                isRequired: true,
                enumValues: ['eu_basic', 'eu_pro'],
              },
            ],
            canExecute: false,
            requiredFields: ['region', 'plan'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValueOnce({
            fields: [
              {
                name: 'region',
                type: 'Enum',
                isRequired: true,
                enumValues: ['eu', 'us'],
                value: 'us',
              },
              {
                name: 'plan',
                type: 'Enum',
                isRequired: true,
                enumValues: ['us_basic', 'us_pro'],
                value: 'eu_basic',
              },
              { name: 'tax_id', type: 'String', isRequired: true },
            ],
            canExecute: false,
            requiredFields: ['tax_id'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [
              {
                name: 'region',
                type: 'Enum',
                isRequired: true,
                enumValues: ['eu', 'us'],
                value: 'us',
              },
              {
                name: 'plan',
                type: 'Enum',
                isRequired: true,
                enumValues: ['us_basic', 'us_pro'],
                value: 'us_basic',
              },
              { name: 'tax_id', type: 'String', isRequired: true, value: 'US-123' },
            ],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [
          { region: 'us', plan: 'eu_basic' },
          { region: 'us', plan: 'us_basic', tax_id: 'US-123' },
        ]);

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: { region: 'us', plan: 'us_basic', tax_id: 'US-123' },
          }),
          expect.anything(),
          expect.anything(),
        );
      });

      it('submits a choice widget value found through a dynamic search even if absent from its listed suggestions', async () => {
        const allowedValues = [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ];
        const agentPort = makeMockAgentPort();
        (agentPort.getActionForm as jest.Mock)
          .mockResolvedValueOnce({
            fields: [{ name: 'tags', type: ['String'], isRequired: true, allowedValues }],
            canExecute: false,
            requiredFields: ['tags'],
            invalidValues: [],
            skippedFields: [],
          })
          .mockResolvedValue({
            fields: [
              {
                name: 'tags',
                type: ['String'],
                isRequired: true,
                allowedValues,
                value: ['a', 'z'],
              },
            ],
            canExecute: true,
            requiredFields: [],
            invalidValues: [],
            skippedFields: [],
          });
        (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { success: 'ok' } });
        const mockModel = makeMockModel(undefined, 'fill_action_form');
        aiFillsInTurn(mockModel.invoke, [{ tags: ['a', 'z'] }]);

        await new TriggerRecordActionStepExecutor(
          contextFor(mockModel.model, agentPort, makeMockRunStore()),
        ).execute();

        expect(agentPort.executeAction).toHaveBeenCalledWith(
          expect.objectContaining({
            collection: 'customers',
            action: 'send-welcome-email',
            id: [42],
            values: { tags: ['a', 'z'] },
          }),
          expect.anything(),
          expect.anything(),
        );
      });
    });

    it('falls back to the AI-assisted review state when a required field stays empty', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock).mockResolvedValue({
        fields: [{ name: 'amount', type: 'Number', isRequired: true }],
        canExecute: false,
        requiredFields: ['amount'],
        invalidValues: [],
        skippedFields: [],
      });
      // AI returns no values → loop makes no progress → required field unfilled.
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: makeMockModel({ values: {} }, 'fill_action_form').model,
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            fullAiFallback: { reason: 'required-fields-missing' },
          }),
        }),
      );
    });

    it('logs the required fields still empty when Full AI falls back to the review state', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock).mockResolvedValue({
        fields: [
          { name: 'amount', type: 'Number', isRequired: true },
          { name: 'iban', type: 'String', isRequired: true },
        ],
        canExecute: false,
        requiredFields: ['amount', 'iban'],
        invalidValues: [],
        skippedFields: [],
      });
      const logger = jest.fn();
      const context = makeContext({
        model: makeMockModel({ values: {} }, 'fill_action_form').model,
        agentPort,
        runStore: makeMockRunStore(),
        logger,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(logger).toHaveBeenCalledWith('Info', 'Full AI left required fields empty', {
        runId: 'run-1',
        stepId: 'trigger-1',
        stepIndex: 0,
        stepType: StepType.TriggerAction,
        collection: 'customers',
        requiredFields: ['amount', 'iban'],
      });
    });

    it('falls back to AI-assisted when the action requires an approval', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new ActionRequiresApprovalError('send-welcome-email', [7])),
      );
      const runStore = makeMockRunStore();
      const logger = jest.fn();
      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore, logger),
      ).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      // The execute attempt wrote an `executing` write-ahead marker; the fallback pause must
      // overwrite it with a clean awaiting-input record — otherwise a re-dispatch would think the
      // step is stuck (StepStateError) instead of resumable.
      const [runId, lastSave] = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1);
      expect(runId).toBe('run-1');
      expect(lastSave).toHaveProperty('pendingData');
      expect(lastSave).not.toHaveProperty('idempotencyPhase');
      expect(lastSave.pendingData.fullAiFallback).toEqual({ reason: 'approval-required' });
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Action "send-welcome-email" requires an approval and cannot be submitted programmatically',
        expect.objectContaining({ runId: 'run-1', stepIndex: 0 }),
      );
    });

    it('errors instead of handing the form to a human on a step saved without branches', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      mockAgentFilingUnlessSkipped(agentPort);
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore, jest.fn(), false),
      ).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'configuration',
          error:
            'This action now requires an approval. Re-save the workflow in the editor to add ' +
            'the Approved and Rejected branches.',
        }),
      );
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ skipApprovalRequest: true }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'done' }),
      );
      const lastSave = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1];
      expect(lastSave).not.toHaveProperty('pendingData');
    });

    it('still hands the form back on a validation rejection when the step was saved without branches', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockRejectedValue(
        new ActionFormValidationError('send-welcome-email'),
      );
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore, jest.fn(), false),
      ).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      const lastSave = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)?.[1];
      expect(lastSave.pendingData.fullAiFallback).toEqual({ reason: 'backend-refused' });
    });

    it('pauses on the request it filed from the form on a step with branches', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      mockAgentFilingUnlessSkipped(agentPort);
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore, jest.fn(), true),
      ).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.not.objectContaining({ skipApprovalRequest: expect.anything() }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'awaiting-input',
          awaitingInputReason: 'pending-approval',
          approvalRequests: [{ id: '12' }],
        }),
      );
    });

    it('falls back to AI-assisted when the submission is rejected by validation', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new ActionFormValidationError('send-welcome-email')),
      );
      const runStore = makeMockRunStore();
      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore),
      ).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({ fullAiFallback: { reason: 'backend-refused' } }),
        }),
      );
    });

    it('submits a value still invalid once every required field is filled, and pauses on its refusal', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'amount', type: 'Number', isRequired: true }],
          canExecute: false,
          requiredFields: ['amount'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValue({
          fields: [{ name: 'amount', type: 'Number', isRequired: true, value: '12' }],
          canExecute: false,
          requiredFields: [],
          invalidValues: [{ field: 'amount', expected: 'a number' }],
          skippedFields: [],
        });
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new ActionFormValidationError('send-welcome-email')),
      );
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        makeContext({
          model: makeMockModel({ values: { amount: '12' } }, 'fill_action_form').model,
          agentPort,
          runStore,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.FullyAutomated,
            preRecordedArgs: {
              selectedRecordStepId: 'workflow-start',
              actionName: 'send-welcome-email',
            },
          }),
        }),
      ).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ values: { amount: '12' } }),
        expect.anything(),
        expect.anything(),
      );
      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({ fullAiFallback: { reason: 'backend-refused' } }),
        }),
      );
    });

    it('keeps the backend refusal message in pendingData and logs it', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(
          new ActionFormValidationError(
            'send-welcome-email',
            undefined,
            'Account cannot be closed: 2 cards still active',
          ),
        ),
      );
      const runStore = makeMockRunStore();
      const logger = jest.fn();
      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore, logger),
      ).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            fullAiFallback: {
              reason: 'backend-refused',
              backendMessage: 'Account cannot be closed: 2 cards still active',
            },
          }),
        }),
      );
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Action "send-welcome-email" was refused by the backend: Account cannot be closed: 2 cards still active',
        expect.objectContaining({ runId: 'run-1', stepIndex: 0 }),
      );
    });

    it('keeps the backend refusal message off the error outcome of a formless action', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(
          new ActionFormValidationError(
            'send-welcome-email',
            undefined,
            'Account cannot be closed: 2 cards still active',
          ),
        ),
      );
      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, makeMockRunStore()),
      ).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          error: 'The backend refused this action.',
          errorKind: 'operator',
        }),
      );
      expect(JSON.stringify(result.stepOutcome)).not.toContain('cards still active');
    });

    it('surfaces a plain permission/infra error as a step error (no fallback)', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new AgentPortError('executeAction', new Error('403 Forbidden'))),
      );
      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, makeMockRunStore()),
      ).execute();

      expect(result.stepOutcome.status).toBe('error');
    });

    it('ends in error without pausing when the execute got no answer and may have run', async () => {
      const agentPort = makeMockAgentPort();
      mockFillThenComplete(agentPort);
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(
          new ActionMayHaveRunError('send-welcome-email', { message: 'It may have run.' }),
        ),
      );
      const runStore = makeMockRunStore();

      const result = await new TriggerRecordActionStepExecutor(
        fullAiContext(agentPort, runStore),
      ).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'error', error: 'It may have run.' }),
      );
      const [, lastSave] = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1);
      expect(lastSave).not.toHaveProperty('pendingData');
    });
  });

  describe('resolveActionName failure', () => {
    it('returns error when AI returns an action name not found in the schema', async () => {
      const agentPort = makeMockAgentPort();
      const mockModel = makeMockModel({
        actionName: 'NonExistentAction',
        reasoning: 'hallucinated',
      });
      const schema = makeCollectionSchema({
        actions: [
          { name: 'archive', displayName: 'Archive Customer', endpoint: '/forest/actions/archive' },
        ],
      });
      const runStore = makeMockRunStore();
      const workflowPort = makeMockWorkflowPort({ customers: schema });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI selected an action that doesn't exist on this record. Try rephrasing the step's prompt.",
      );
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('agentPort.executeAction WorkflowExecutorError (Branch B)', () => {
    it('returns error when executeAction throws WorkflowExecutorError', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new StepStateError('Action not permitted')),
      );
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('trigger-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledTimes(1);
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'executing' }),
      );
    });
  });

  describe('agentPort.executeAction infra error', () => {
    it('returns error outcome for infrastructure errors (Branch B)', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new Error('Connection refused')),
      );
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns user message and logs cause when agentPort.executeAction throws an infra error', async () => {
      const logger = jest.fn();
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockImplementation(
        rejectingAfterTheHook(new AgentPortError('executeAction', new Error('DB connection lost'))),
      );
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'User requested welcome email',
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        logger,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An error occurred while accessing your data. Please try again.',
      );
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Agent port "executeAction" failed: DB connection lost',
        expect.objectContaining({ cause: 'DB connection lost' }),
      );
    });
  });

  describe('displayName → name resolution', () => {
    it('calls executeAction with the technical name when AI returns a displayName', async () => {
      const agentPort = makeMockAgentPort();
      // AI returns displayName 'Archive Customer', technical name is 'archive'
      const mockModel = makeMockModel({
        actionName: 'Archive Customer',
        reasoning: 'User wants to archive',
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        {
          collection: 'customers',
          action: 'archive',
          id: [42],
          approvalMessage: 'User wants to archive',
        },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });

    it('resolves action when AI returns technical name instead of displayName', async () => {
      const agentPort = makeMockAgentPort();
      // AI returns technical name 'archive' instead of display name 'Archive Customer'
      const mockModel = makeMockModel({
        actionName: 'archive',
        reasoning: 'fallback to technical name',
      });
      const schema = makeCollectionSchema({
        actions: [
          { name: 'archive', displayName: 'Archive Customer', endpoint: '/forest/actions/archive' },
        ],
      });
      const workflowPort = makeMockWorkflowPort({ customers: schema });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        {
          collection: 'customers',
          action: 'archive',
          id: [42],
          approvalMessage: 'fallback to technical name',
        },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
    });
  });

  describe('multi-record AI selection', () => {
    it('uses AI to select among multiple records then selects action', async () => {
      const baseRecordRef = makeRecordRef({ stepIndex: 1 });
      const relatedRecord = makeRecordRef({
        stepIndex: 2,
        recordId: [99],
        collectionName: 'orders',
      });

      const ordersSchema = makeCollectionSchema({
        collectionName: 'orders',
        collectionDisplayName: 'Orders',
        actions: [
          {
            name: 'cancel-order',
            displayName: 'Cancel Order',
            endpoint: '/forest/actions/cancel-order',
          },
        ],
      });

      // First call: select-record, second call: select-action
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
              name: 'select-action',
              args: { actionName: 'Cancel Order', reasoning: 'Cancel the order' },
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
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        baseRecordRef,
        model,
        runStore,
        workflowPort,
        agentPort,
        previousSteps: [makeLoadRelatedPreviousStep(2)],
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(bindTools).toHaveBeenCalledTimes(2);

      const selectTool = bindTools.mock.calls[0][0][0];
      expect(selectTool.name).toBe('select-record');

      const actionTool = bindTools.mock.calls[1][0][0];
      expect(actionTool.name).toBe('select-action');

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: { displayName: 'Cancel Order', name: 'cancel-order' },
          selectedRecordRef: expect.objectContaining({
            recordId: [99],
            collectionName: 'orders',
          }),
        }),
      );
    });
  });

  describe('stepOutcome shape', () => {
    it('emits correct type, stepId and stepIndex in the outcome', async () => {
      const context = makeContext({
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome).toMatchObject({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'success',
      });
    });
  });

  describe('schema caching', () => {
    it('fetches getCollectionSchema once per collection even when called twice (Branch B)', async () => {
      const workflowPort = makeMockWorkflowPort();
      const context = makeContext({
        workflowPort,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      expect(workflowPort.getCollectionSchema).toHaveBeenCalledTimes(1);
    });
  });

  describe('AI malformed/missing tool call', () => {
    it('returns error on malformed tool call', async () => {
      const invoke = jest.fn().mockResolvedValue({
        tool_calls: [],
        invalid_tool_calls: [
          { name: 'select-action', args: '{bad json', error: 'JSON parse error' },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('trigger-1');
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
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('record');
      expect(result.stepOutcome.stepId).toBe('trigger-1');
      expect(result.stepOutcome.stepIndex).toBe(0);
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI couldn't decide what to do. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('RunStore error propagation', () => {
    it('returns error outcome when getStepExecutions fails (Branch A)', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockRejectedValue(new Error('DB timeout')),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome when saveStepExecution fails on user reject (Branch A)', async () => {
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: { userConfirmed: false },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
        saveStepExecution: jest.fn().mockRejectedValue(new Error('Disk full')),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome when saveStepExecution fails saving awaiting-input (Branch C)', async () => {
      const runStore = makeMockRunStore({
        saveStepExecution: jest.fn().mockRejectedValue(new Error('Disk full')),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
    });

    it('returns error outcome after successful executeAction when saveStepExecution fails (Branch B)', async () => {
      const runStore = makeMockRunStore({
        saveStepExecution: jest
          .fn()
          .mockRejectedValue(new RunStorePortError('saveStepExecution', new Error('Disk full'))),
      });
      const context = makeContext({
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The step state could not be accessed. Please retry.');
    });

    it('returns error outcome when saveStepExecution fails saving the frontend result (Branch A confirmed)', async () => {
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Send Welcome Email',
          name: 'send-welcome-email',
        },
        userConfirmation: {
          userConfirmed: true,
          actionResult: { success: 'ok' },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
        saveStepExecution: jest
          .fn()
          .mockRejectedValue(new RunStorePortError('saveStepExecution', new Error('Disk full'))),
      });
      const context = makeContext({ runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The step state could not be accessed. Please retry.');
    });
  });

  describe('default prompt', () => {
    it('uses default prompt when step.prompt is undefined', async () => {
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ prompt: undefined }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[mockModel.invoke.mock.calls.length - 1][0];
      const humanMessage = messages[messages.length - 1];
      expect(humanMessage.content).toBe('**Request**: Trigger the relevant action.');
    });
  });

  describe('previous steps context', () => {
    it('includes previous steps summary in select-action messages', async () => {
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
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
              executionType: StepExecutionMode.FullyAutomated,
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
      const executor = new TriggerRecordActionStepExecutor({
        ...context,
        stepId: 'trigger-2',
        stepIndex: 1,
      });

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toContain('Step executed by');
      expect(messages[0].content).toContain('Should we proceed?');
      expect(messages[0].content).toContain('"answer":"Yes"');
      expect(messages[0].content).toContain('triggering an action');
    });
  });

  describe('pre-recorded args', () => {
    it('skips AI action selection when actionName is pre-recorded', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { actionName: 'send-welcome-email' },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'send-welcome-email' }),
        context.user,
        expect.anything(),
      );
      // Pre-recorded reference is the technical name; the persisted displayName is resolved
      // from the schema, not received on the wire.
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { displayName: 'Send Welcome Email', name: 'send-welcome-email' },
        }),
      );
    });

    // An empty id is a pin that lost its target, not an absent pin: falling back to AI selection
    // would silently run the action on a different record than the workflow was configured to run it on.
    // The reachable case: the editor pinned a real action and an admin later renamed or removed it.
    // Telling the operator to rephrase the prompt sends them after a name no prompt ever chose.
    it('names the step, not the prompt, when a pinned actionName no longer resolves', async () => {
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        agentPort: makeMockAgentPort(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { actionName: 'renamed_away' },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(result.stepOutcome.error).toBe(
        'The action pinned on this step no longer exists on this record. Edit the step to pick another one.',
      );
      // The pin was never the AI's to make, so it must not fall back to choosing an action.
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('rejects an empty actionName instead of letting the AI choose an action to execute', async () => {
      const mockModel = makeMockModel();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { actionName: '' },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('rejects an empty selectedRecordStepId instead of selecting a record with AI', async () => {
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        agentPort: makeMockAgentPort(),
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { selectedRecordStepId: '', actionName: 'send-welcome-email' },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The pre-configured step parameters are invalid');
      expect(result.stepOutcome.errorKind).toBe('configuration');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
    });

    it('falls back to the step prompt as approvalMessage when the action is pre-recorded', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ result: { ok: true } });
      const mockModel = makeMockModel();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { actionName: 'send-welcome-email' },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({
          approvalMessage: 'Send a welcome email to the customer',
        }),
        expect.anything(),
        expect.anything(),
      );
    });

    it('still goes through awaiting-input when executionType is not FullyAutomated', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepDefinition: makeStep({
          preRecordedArgs: { actionName: 'send-welcome-email' },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      // displayName is resolved from the schema even though only the technical name was sent.
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: { displayName: 'Send Welcome Email', name: 'send-welcome-email' },
        }),
      );
    });

    it('returns error when a pre-recorded actionName does not resolve', async () => {
      const context = makeContext({
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: { actionName: 'does-not-exist' },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
    });

    it('resolves a pre-recorded technical actionName to its own action, not another whose displayName collides', async () => {
      const runStore = makeMockRunStore();
      // Action B's displayName ('archive') equals action A's technical name ('archive').
      const workflowPort = makeMockWorkflowPort({
        customers: makeCollectionSchema({
          actions: [
            {
              name: 'archive',
              displayName: 'Send Welcome Email',
              endpoint: '/forest/actions/archive',
            },
            { name: 'send', displayName: 'archive', endpoint: '/forest/actions/send' },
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
          preRecordedArgs: { actionName: 'archive' },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Triggers action A ('archive'), not action B ('send' / displayName 'archive').
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'archive' }),
        context.user,
        expect.anything(),
      );
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: { displayName: 'Send Welcome Email', name: 'archive' },
        }),
      );
    });

    it('Manual mode on a form action pauses WITHOUT any AI pre-fill', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock).mockResolvedValue({
        fields: [{ name: 'reason', type: 'String', isRequired: true }],
        canExecute: false,
        requiredFields: ['reason'],
        invalidValues: [],
        skippedFields: [],
      });
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.Manual,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      // Manual = no AI involvement at all.
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            form: {
              fields: [{ name: 'reason', type: 'String', isRequired: true }],
              aiFilledValues: [],
            },
          }),
        }),
      );
    });

    it('AI-assisted mode pre-fills the form (ordered) and pauses for review', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock).mockResolvedValue({
        fields: [
          { name: 'amount', type: 'Number', isRequired: true },
          { name: 'reason', type: 'String', isRequired: false },
        ],
        canExecute: true,
        requiredFields: [],
        invalidValues: [],
        skippedFields: [],
      });
      // AI fills amount but leaves `reason` out (no context) — must stay empty.
      const mockModel = makeMockModel({ values: { amount: 50 } }, 'fill_action_form');
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(mockModel.bindTools).toHaveBeenCalled();
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            form: expect.objectContaining({ aiFilledValues: [{ field: 'amount', value: 50 }] }),
          }),
        }),
      );
    });

    it('records a re-returned multi-select once so replaying the prefill keeps the revealed field', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock)
        .mockResolvedValueOnce({
          fields: [{ name: 'tags', type: ['String'], isRequired: true }],
          canExecute: false,
          requiredFields: ['tags'],
          invalidValues: [],
          skippedFields: [],
        })
        .mockResolvedValue({
          fields: [
            { name: 'tags', type: ['String'], isRequired: true, value: ['a'] },
            { name: 'block_fx', type: 'Boolean', isRequired: false },
          ],
          canExecute: true,
          requiredFields: [],
          invalidValues: [],
          skippedFields: [],
        });
      const mockModel = makeMockModel(undefined, 'fill_action_form');
      mockModel.invoke
        .mockResolvedValueOnce({
          tool_calls: [
            { name: 'fill_action_form', args: { values: { tags: ['a'] } }, id: 'call_1' },
          ],
        })
        .mockResolvedValue({
          tool_calls: [
            {
              name: 'fill_action_form',
              args: { values: { tags: ['a'], block_fx: true } },
              id: 'call_2',
            },
          ],
        });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });

      await new TriggerRecordActionStepExecutor(context).execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            form: expect.objectContaining({
              aiFilledValues: [
                { field: 'tags', value: ['a'] },
                { field: 'block_fx', value: true },
              ],
            }),
          }),
        }),
      );
    });

    it('persists a pending-approval submission without an actionResult', async () => {
      const agentPort = makeMockAgentPort();
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: {
          displayName: 'Process Refund',
          name: 'process-refund',
          form: { fields: [], aiFilledValues: [{ field: 'amount', value: 50 }] },
        },
        userConfirmation: {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          submittedValues: { amount: 50 },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });
      const context = makeContext({ agentPort, runStore });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: {
            success: true,
            submissionOutcome: 'pending-approval',
            submittedBy: 'user',
            submittedValues: { amount: 50 },
            aiFilledValues: [{ field: 'amount', value: 50 }],
          },
        }),
      );
    });

    it('keeps the field labels the front reported with a pending-approval submission', async () => {
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: { displayName: 'Process Refund', name: 'process-refund' },
        userConfirmation: {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          submittedValues: { amount: 50 },
          actionResult: { fieldLabels: { amount: 'Refund amount' } },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });

      await new TriggerRecordActionStepExecutor(makeContext({ runStore })).execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: expect.objectContaining({
            submissionOutcome: 'pending-approval',
            actionResult: { fieldLabels: { amount: 'Refund amount' } },
          }),
        }),
      );
    });

    it('keeps only the field labels of an action result reported with a pending-approval submission', async () => {
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: { displayName: 'Process Refund', name: 'process-refund' },
        userConfirmation: {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          submittedValues: { amount: 50 },
          actionResult: {
            success: 'Refunded',
            html: '<p>done</p>',
            fieldLabels: { amount: 'Refund amount' },
          },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });

      await new TriggerRecordActionStepExecutor(makeContext({ runStore })).execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionResult: expect.objectContaining({
            actionResult: { fieldLabels: { amount: 'Refund amount' } },
          }),
        }),
      );
    });

    it('stores no action result for a pending-approval submission reported without field labels', async () => {
      const execution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: { displayName: 'Process Refund', name: 'process-refund' },
        userConfirmation: {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          submittedValues: { amount: 50 },
          actionResult: { success: 'Refunded' },
        },
        selectedRecordRef: makeRecordRef(),
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([execution]),
      });

      await new TriggerRecordActionStepExecutor(makeContext({ runStore })).execute();

      const saved = (runStore.saveStepExecution as jest.Mock).mock.calls[0][1];
      expect(saved.executionResult).not.toHaveProperty('actionResult');
    });

    it('falls back to AI when no preRecordedArgs', async () => {
      const mockModel = makeMockModel({ actionName: 'Send Welcome Email', reasoning: 'r' });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      expect(mockModel.bindTools).toHaveBeenCalledTimes(1);
    });

    it('pins the source record from selectedRecordStepId=workflow-start without AI', async () => {
      const mockModel = makeMockModel();
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          preRecordedArgs: {
            selectedRecordStepId: 'workflow-start',
            actionName: 'send-welcome-email',
          },
        }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      // Neither record nor action selection invoked the AI.
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      // Action runs on the workflow-start (base) record, recordId [42].
      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.objectContaining({
          collection: 'customers',
          action: 'send-welcome-email',
          id: [42],
        }),
        context.user,
        expect.anything(),
      );
    });

    describe('a source step that loaded no record', () => {
      const relation = { name: 'orders', displayName: 'Orders' };
      const oneCandidate = [{ recordId: [99], referenceFieldValue: 'Order #99' }];

      // Every case here pins the action to the same Load Related Record source (step id 'load-2' at
      // index 2) and varies only what that step left behind in the run store.
      async function runPinnedToSource({
        executions = [],
        executionType = StepExecutionMode.FullyAutomated,
        selectedRecordStepId = 'load-2',
      }: {
        executions?: LoadRelatedRecordStepExecutionData[];
        executionType?: StepExecutionMode;
        selectedRecordStepId?: string;
      } = {}) {
        const agentPort = makeMockAgentPort();
        const runStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue(executions),
        });
        const context = makeContext({
          agentPort,
          runStore,
          previousSteps: [makeLoadRelatedPreviousStep(2)],
          stepDefinition: makeStep({
            executionType,
            preRecordedArgs: { selectedRecordStepId, actionName: 'send-welcome-email' },
          }),
        });

        const { stepOutcome } = await new TriggerRecordActionStepExecutor(context).execute();

        return { stepOutcome, agentPort };
      }

      it('errors without triggering the action when no execution record was stored', async () => {
        const { stepOutcome, agentPort } = await runPinnedToSource();

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.error).toContain("didn't load any record");
        expect(agentPort.executeAction).not.toHaveBeenCalled();
        // As likely our own missing run-store entry as anything the operator did, so it names nobody
        // — but which step is implicated is known regardless.
        expect(stepOutcome).not.toHaveProperty('errorKind');
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
      });

      it('classifies a manually completed source as an operator error', async () => {
        // Paused (pendingData saved, no executionResult), then completed out of band, which never
        // comes back through the executor. A candidate was on the table and they passed on it.
        const { stepOutcome, agentPort } = await runPinnedToSource({
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              pendingData: {
                availableFields: [relation],
                suggestedField: relation,
                availableRecordIds: oneCandidate,
                suggestNoRecord: true,
              },
            },
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.errorKind).toBe('operator');
        // A LinkTo loop repeats step ids, so the index is the only thing that identifies which
        // iteration lost its record.
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
        expect(agentPort.executeAction).not.toHaveBeenCalled();
      });

      it('classifies a source that offered candidates with no AI suggestion as operator', async () => {
        // A Manual source pause populates the candidate list and never sets suggestNoRecord, so the
        // list is what says the operator had a choice — reading the flag would miss this.
        const { stepOutcome } = await runPinnedToSource({
          executionType: StepExecutionMode.Manual,
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              pendingData: {
                availableFields: [relation],
                suggestedField: relation,
                availableRecordIds: oneCandidate,
              },
            },
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.errorKind).toBe('operator');
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
      });

      it('classifies a declined confirmation with candidates as an operator error', async () => {
        // The confirmation flow records a decline as a skipped result while keeping the candidate
        // list, so the result shape alone would read this as nobody's choice.
        const { stepOutcome } = await runPinnedToSource({
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              pendingData: {
                availableFields: [relation],
                suggestedField: relation,
                availableRecordIds: oneCandidate,
              },
              userConfirmation: { userConfirmed: false },
              executionResult: { skipped: true },
            },
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.errorKind).toBe('operator');
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
      });

      it('classifies a source step id that matches no step as a configuration error', async () => {
        const { stepOutcome, agentPort } = await runPinnedToSource({
          selectedRecordStepId: 'load-9',
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.errorKind).toBe('configuration');
        // Nothing resolved, so there is no history entry to name.
        expect(stepOutcome).not.toHaveProperty('errorSourceStepIndex');
        expect(agentPort.executeAction).not.toHaveBeenCalled();
      });

      // The next two are the same empty relation seen from the two execution modes that reach it.
      // They must agree: who has to act does not depend on which mode ran the source step.
      it('classifies a relation the executor skipped with no candidates as an empty source', async () => {
        // Full AI found nothing to offer and continued on its own judgment (persistSkip). Nobody was
        // there to decide, and the workflow routes a record-consuming step off an emptiable relation.
        const { stepOutcome } = await runPinnedToSource({
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              executionParams: relation,
              executionResult: { skipped: true },
            },
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.error).toContain("didn't load any record");
        expect(stepOutcome.errorKind).toBe('empty-source');
      });

      it('classifies an acknowledged empty relation as an empty source', async () => {
        // Same empty relation, AI-assisted: the step paused with nothing to offer and the operator
        // acknowledged it. They decided, but never had an alternative to decide between.
        const { stepOutcome } = await runPinnedToSource({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              pendingData: {
                availableFields: [relation],
                suggestedField: relation,
                availableRecordIds: [],
                suggestNoRecord: true,
              },
            },
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome.errorKind).toBe('empty-source');
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
      });

      it('leaves a source with neither a result nor a candidate list unclassified', async () => {
        // Nothing to read the situation from: it neither finished nor recorded what it offered.
        const { stepOutcome } = await runPinnedToSource({
          executions: [{ type: 'load-related-record', stepIndex: 2 }],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome).not.toHaveProperty('errorKind');
        expect(stepOutcome.errorSourceStepIndex).toBe(2);
      });

      it('leaves a source with an unreadable result shape unclassified', async () => {
        // A result the guard cannot read is as likely our own shape mismatch as anything that
        // happened in the run, so it must not name a culprit.
        const { stepOutcome } = await runPinnedToSource({
          executions: [
            {
              type: 'load-related-record',
              stepIndex: 2,
              executionResult: { relation },
            } as unknown as LoadRelatedRecordStepExecutionData,
          ],
        });

        expect(stepOutcome.status).toBe('error');
        expect(stepOutcome).not.toHaveProperty('errorKind');
      });
    });
  });

  describe('idempotency', () => {
    it('returns success without executing the action again when idempotencyPhase is done', async () => {
      const agentPort = makeMockAgentPort();
      const doneExecution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        executionParams: { displayName: 'Send Welcome Email', name: 'send-welcome-email' },
        executionResult: { success: true, actionResult: undefined },
        selectedRecordRef: makeRecordRef(),
        idempotencyPhase: 'done',
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([doneExecution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error without executing the action when idempotencyPhase is executing', async () => {
      const agentPort = makeMockAgentPort();
      const executingExecution: TriggerRecordActionStepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        selectedRecordRef: makeRecordRef(),
        idempotencyPhase: 'executing',
      };
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([executingExecution]),
      });
      const context = makeContext({ agentPort, runStore });
      const executor = new TriggerRecordActionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'An unexpected error occurred while processing this step.',
      );
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('saves executing marker before side effect and done marker with executionResult after', async () => {
      const agentPort = makeMockAgentPort();
      const runStore = makeMockRunStore();
      const mockModel = makeMockModel({
        actionName: 'Send Welcome Email',
        reasoning: 'test',
      });
      const context = makeContext({
        model: mockModel.model,
        agentPort,
        runStore,
        stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
      });
      const executor = new TriggerRecordActionStepExecutor(context);

      await executor.execute();

      const { calls } = (runStore.saveStepExecution as jest.Mock).mock;
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toMatchObject({
        type: 'trigger-action',
        stepIndex: 0,
        executionParams: { displayName: 'Send Welcome Email', name: 'send-welcome-email' },
        idempotencyPhase: 'executing',
      });
      expect(calls[0][1]).not.toHaveProperty('executionResult');
      expect(calls[1][1]).toMatchObject({
        type: 'trigger-action',
        stepIndex: 0,
        idempotencyPhase: 'done',
        executionResult: { success: true },
      });
    });
  });

  describe('on a step saved with approval outcomes (Full AI)', () => {
    const approvalStep = () =>
      makeStep({ executionType: StepExecutionMode.FullyAutomated, approvalOutcomes: true });

    const filedRecord = (approvalRequest?: { id: string }) => ({
      type: 'trigger-action' as const,
      stepIndex: 0,
      idempotencyPhase: 'done' as const,
      executionParams: { displayName: 'Block card', name: 'block_card' },
      executionResult: {
        success: true as const,
        submissionOutcome: 'pending-approval' as const,
        submittedBy: 'ai' as const,
        ...(approvalRequest && { approvalRequest }),
      },
      selectedRecordRef: makeRecordRef(),
    });

    const replay = async (
      approvalRequests: ExecutionContext['approvalRequests'],
      record = filedRecord({ id: '12' }),
    ) => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([record]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: approvalStep(),
        ...(approvalRequests && { approvalRequests }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      return { result, runStore, agentPort };
    };

    it('pauses on the approval request it filed instead of succeeding', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({
        approvalRequested: true,
        approvalRequest: { id: '12' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({ agentPort, runStore, stepDefinition: approvalStep() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        expect.not.objectContaining({ skipApprovalRequest: expect.anything() }),
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'awaiting-input',
        awaitingInputReason: 'pending-approval',
        approvalRequests: [{ id: '12' }],
        actionTarget: {
          collectionName: 'customers',
          actionName: 'send-welcome-email',
          recordId: '42',
        },
      });
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          idempotencyPhase: 'done',
          executionResult: expect.objectContaining({
            submissionOutcome: 'pending-approval',
            approvalRequest: { id: '12' },
          }),
        }),
      );
    });

    it('falls back to the native form when the AI leaves a required field empty', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.getActionForm as jest.Mock).mockResolvedValue({
        fields: [{ name: 'reason', type: 'String', isRequired: true }],
        canExecute: false,
        requiredFields: ['reason'],
        invalidValues: [],
        skippedFields: [],
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: approvalStep(),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'awaiting-input',
      });
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          pendingData: expect.objectContaining({
            fullAiFallback: { reason: 'required-fields-missing' },
          }),
        }),
      );
    });

    it('pauses on the approval request filed from the native form of the fallback', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            pendingData: {
              displayName: 'Block card',
              name: 'block_card',
              fullAiFallback: { reason: 'required-fields-missing' },
            },
            userConfirmation: {
              userConfirmed: true,
              submissionOutcome: 'pending-approval',
              approvalRequest: { id: '12' },
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore, stepDefinition: approvalStep() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'awaiting-input',
          awaitingInputReason: 'pending-approval',
          approvalRequests: [{ id: '12' }],
        }),
      );
    });

    it('errors the step when the filed request comes back without an id', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({ approvalRequested: true });
      const context = makeContext({ agentPort, stepDefinition: approvalStep() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          error:
            'This action was submitted for approval, but the workflow cannot follow its review. Check the approval requests, then revise the step.',
        }),
      );
    });

    it('goes down the approved branch when the action ran without needing an approval', async () => {
      const context = makeContext({ stepDefinition: approvalStep() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'approved',
      });
    });

    it.each([
      ['approved', 3],
      ['rejected', 4],
    ] as const)(
      'takes the %s branch on replay once the reviewer decided, naming the reviewer',
      async (status, approverId) => {
        const { result, runStore, agentPort } = await replay([{ id: '12', status, approverId }]);

        expect(result.stepOutcome).toEqual({
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'success',
          selectedOption: status,
          approverId,
        });
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({
              submissionOutcome: 'pending-approval',
              approvalOutcome: status,
            }),
          }),
        );
        expect(agentPort.executeAction).not.toHaveBeenCalled();
      },
    );

    it.each(['pending', 'in-progress', 'warning'] as const)(
      'pauses again on replay while the request is %s',
      async status => {
        const { result, runStore } = await replay([{ id: '12', status }]);

        expect(result.stepOutcome).toEqual(
          expect.objectContaining({
            status: 'awaiting-input',
            awaitingInputReason: 'pending-approval',
            approvalRequests: [{ id: '12' }],
            actionTarget: { collectionName: 'customers', actionName: 'block_card', recordId: '42' },
          }),
        );
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      },
    );

    it('pauses again on replay when the server sends no review of the request', async () => {
      const { result } = await replay(undefined);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'awaiting-input', approvalRequests: [{ id: '12' }] }),
      );
    });

    it('errors the step on replay when the approved action failed when it ran', async () => {
      const { result } = await replay([{ id: '12', status: 'failed' }]);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'operator',
          error:
            'The action was approved, but it failed when it ran. Check the approval request, then revise the step.',
        }),
      );
    });

    it('errors the step on replay when its requester canceled the request', async () => {
      const { result } = await replay([{ id: '12', status: 'canceled' }]);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'operator',
          error:
            'The approval request of this step was canceled by its requester. Abort the run, or revise the step to submit the action again.',
        }),
      );
    });

    it('errors the step on replay when the request no longer exists', async () => {
      const { result } = await replay([{ id: '12' }]);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          error:
            'The approval request of this step no longer exists. Revise the step to submit the action again.',
        }),
      );
    });

    it('errors the step on replay when the filed request has no id', async () => {
      const { result } = await replay([{ id: '12', status: 'approved' }], filedRecord());

      expect(result.stepOutcome.status).toBe('error');
    });

    it('goes down the approved branch on replay of an action that already ran', async () => {
      const { result } = await replay(undefined, {
        ...filedRecord(),
        executionResult: { success: true, actionResult: { ok: true } },
      } as never);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'success', selectedOption: 'approved' }),
      );
    });
  });

  describe('on a step saved with approval outcomes (native form)', () => {
    const confirmedRecord = (
      userConfirmation: TriggerRecordActionStepExecutionData['userConfirmation'],
    ): TriggerRecordActionStepExecutionData => ({
      type: 'trigger-action',
      stepIndex: 0,
      pendingData: {
        displayName: 'Block card',
        name: 'block_card',
        form: { fields: [], aiFilledValues: [{ field: 'reason', value: 'fraud' }] },
      },
      userConfirmation,
      selectedRecordRef: makeRecordRef(),
    });

    const submit = async (
      userConfirmation: TriggerRecordActionStepExecutionData['userConfirmation'],
      {
        executionType = StepExecutionMode.Manual,
        approvalOutcomes = true,
      }: { executionType?: StepExecutionMode; approvalOutcomes?: boolean | 'absent' } = {},
    ) => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([confirmedRecord(userConfirmation)]),
      });
      const agentPort = makeMockAgentPort();
      const context = makeContext({
        agentPort,
        runStore,
        stepDefinition: makeStep({
          executionType,
          ...(approvalOutcomes !== 'absent' && { approvalOutcomes }),
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      return { result, runStore, agentPort };
    };

    it.each([StepExecutionMode.Manual, StepExecutionMode.AutomatedWithConfirmation])(
      'pauses on the approval request the user filed from the form (%s)',
      async executionType => {
        const { result, runStore, agentPort } = await submit(
          {
            userConfirmed: true,
            submissionOutcome: 'pending-approval',
            approvalRequest: { id: '12' },
            submittedValues: { reason: 'fraud' },
          },
          { executionType },
        );

        expect(result.stepOutcome).toEqual({
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'awaiting-input',
          awaitingInputReason: 'pending-approval',
          approvalRequests: [{ id: '12' }],
          actionTarget: { collectionName: 'customers', actionName: 'block_card', recordId: '42' },
        });
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            idempotencyPhase: 'done',
            executionResult: {
              success: true,
              submissionOutcome: 'pending-approval',
              submittedBy: 'user',
              approvalRequest: { id: '12' },
              submittedValues: { reason: 'fraud' },
              aiFilledValues: [{ field: 'reason', value: 'fraud' }],
            },
          }),
        );
        expect(agentPort.executeAction).not.toHaveBeenCalled();
      },
    );

    it('errors the step when the form filed a request without its id', async () => {
      const { result, runStore } = await submit({
        userConfirmed: true,
        submissionOutcome: 'pending-approval',
      });

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          error:
            'This action was submitted for approval, but the workflow cannot follow its review. Check the approval requests, then revise the step.',
        }),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('goes down the approved branch when the form ran the action without an approval', async () => {
      const { result } = await submit({
        userConfirmed: true,
        submissionOutcome: 'executed',
        actionResult: { ok: true },
      });

      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'approved',
      });
    });

    it.each([
      ['approved', 3],
      ['rejected', 4],
    ] as const)(
      'takes the %s branch on replay of the request the form filed',
      async (status, approverId) => {
        const { runStore: submitStore } = await submit({
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          approvalRequest: { id: '12' },
        });
        const savedRecord = (submitStore.saveStepExecution as jest.Mock).mock.calls[0][1];
        const runStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([savedRecord]),
        });
        const context = makeContext({
          runStore,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.Manual,
            approvalOutcomes: true,
          }),
          approvalRequests: [{ id: '12', status, approverId }],
        });

        const result = await new TriggerRecordActionStepExecutor(context).execute();

        expect(result.stepOutcome).toEqual({
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'success',
          selectedOption: status,
          approverId,
        });
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionResult: expect.objectContaining({
              submittedBy: 'user',
              approvalOutcome: status,
            }),
          }),
        );
      },
    );

    it.each(['approved', 'rejected'] as const)(
      'takes the %s branch the user picked when declining the form',
      async selectedOption => {
        const { result, runStore, agentPort } = await submit(
          { userConfirmed: false, selectedOption },
          { executionType: StepExecutionMode.AutomatedWithConfirmation },
        );

        expect(result.stepOutcome).toEqual({
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'success',
          selectedOption,
        });
        expect(agentPort.executeAction).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ executionResult: { skipped: true, selectedOption } }),
        );
      },
    );

    it('names a composite record id the way the agents write it in a request', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            ...confirmedRecord({
              userConfirmed: true,
              submissionOutcome: 'pending-approval',
              approvalRequest: { id: '12' },
            }),
            selectedRecordRef: makeRecordRef({ collectionName: 'cards', recordId: [1, 'a'] }),
          },
        ]),
      });
      const context = makeContext({
        runStore,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.Manual,
          approvalOutcomes: true,
        }),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          actionTarget: { collectionName: 'cards', actionName: 'block_card', recordId: '1|a' },
        }),
      );
    });

    it('errors the step when the form is declined without a branch', async () => {
      const { result, runStore } = await submit(
        { userConfirmed: false },
        { executionType: StepExecutionMode.AutomatedWithConfirmation },
      );

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'error', error: expect.any(String) }),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('skips without a branch when declining the form of a step without approval outcomes', async () => {
      const { result, runStore } = await submit(
        { userConfirmed: false, selectedOption: 'rejected' },
        { executionType: StepExecutionMode.AutomatedWithConfirmation, approvalOutcomes: false },
      );

      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'success',
      });
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ executionResult: { skipped: true } }),
      );
    });

    it('succeeds with the request id on a step without approval outcomes', async () => {
      const { result, runStore } = await submit(
        {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          approvalRequest: { id: '12' },
        },
        { approvalOutcomes: 'absent' },
      );

      expect(result.stepOutcome).toEqual({
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'success',
        approvalRequest: { id: '12' },
      });
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          idempotencyPhase: 'done',
          executionResult: expect.objectContaining({ approvalRequest: { id: '12' } }),
        }),
      );
    });
  });

  describe('on a step saved without approval outcomes whose action now requires one', () => {
    const savedWithoutBranches = (executionType = StepExecutionMode.FullyAutomated) =>
      makeStep({ executionType, approvalOutcomes: false });

    const expectBranchesMissing = (result: StepExecutionResult) =>
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'configuration',
          error:
            'This action now requires an approval. Re-save the workflow in the editor to add the ' +
            'Approved and Rejected branches. Approval request 12 stays open: reject it in ' +
            'Approvals if the action must not run.',
        }),
      );

    it('errors the step once the request it filed is recorded', async () => {
      const agentPort = makeMockAgentPort();
      (agentPort.executeAction as jest.Mock).mockResolvedValue({
        approvalRequested: true,
        approvalRequest: { id: '12' },
      });
      const runStore = makeMockRunStore();
      const context = makeContext({ agentPort, runStore, stepDefinition: savedWithoutBranches() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expectBranchesMissing(result);
      expect(runStore.saveStepExecution).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          idempotencyPhase: 'done',
          executionResult: expect.objectContaining({ approvalRequest: { id: '12' } }),
        }),
      );
    });

    it('errors the step when the form files a request', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            pendingData: { displayName: 'Block card', name: 'block_card' },
            userConfirmation: {
              userConfirmed: true,
              submissionOutcome: 'pending-approval',
              approvalRequest: { id: '12' },
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({
        runStore,
        stepDefinition: savedWithoutBranches(StepExecutionMode.Manual),
      });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expectBranchesMissing(result);
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'done' }),
      );
    });

    it('errors the step again when it is replayed', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'trigger-action',
            stepIndex: 0,
            idempotencyPhase: 'done',
            executionParams: { displayName: 'Block card', name: 'block_card' },
            executionResult: {
              success: true,
              submissionOutcome: 'pending-approval',
              approvalRequest: { id: '12' },
            },
            selectedRecordRef: makeRecordRef(),
          },
        ]),
      });
      const context = makeContext({ runStore, stepDefinition: savedWithoutBranches() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expectBranchesMissing(result);
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('errors without filing a request when the agent asks for an approval', async () => {
      const agentPort = makeMockAgentPort();
      mockAgentFilingUnlessSkipped(agentPort);
      const runStore = makeMockRunStore();
      const context = makeContext({ agentPort, runStore, stepDefinition: savedWithoutBranches() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(agentPort.executeAction).toHaveBeenCalledWith(
        {
          collection: 'customers',
          action: 'send-welcome-email',
          id: [42],
          approvalMessage: 'User requested welcome email',
          skipApprovalRequest: true,
        },
        expect.objectContaining({ id: 1 }),
        expect.anything(),
      );
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'configuration',
          error:
            'This action now requires an approval. Re-save the workflow in the editor to add ' +
            'the Approved and Rejected branches.',
        }),
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ idempotencyPhase: 'done' }),
      );
    });

    it('errors the same way when the step is dispatched again after the refusal', async () => {
      const agentPort = makeMockAgentPort();
      mockAgentFilingUnlessSkipped(agentPort);
      const runStore = new InMemoryStore();
      const context = makeContext({ agentPort, runStore, stepDefinition: savedWithoutBranches() });

      await new TriggerRecordActionStepExecutor(context).execute();
      const redispatched = await new TriggerRecordActionStepExecutor(context).execute();

      expect(redispatched.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'configuration',
          error:
            'This action now requires an approval. Re-save the workflow in the editor to add ' +
            'the Approved and Rejected branches.',
        }),
      );
    });

    it('still errors on the missing branches when clearing the refused record fails', async () => {
      const agentPort = makeMockAgentPort();
      mockAgentFilingUnlessSkipped(agentPort);
      const runStore = makeMockRunStore({
        deleteStepExecution: jest.fn().mockRejectedValue(new Error('run store down')),
      });
      const context = makeContext({ agentPort, runStore, stepDefinition: savedWithoutBranches() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(runStore.deleteStepExecution).toHaveBeenCalledWith('run-1', 0);
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'configuration',
          error:
            'This action now requires an approval. Re-save the workflow in the editor to add ' +
            'the Approved and Rejected branches.',
        }),
      );
    });

    it('succeeds when the action ran without an approval', async () => {
      const runStore = makeMockRunStore();
      const context = makeContext({ runStore, stepDefinition: savedWithoutBranches() });

      const result = await new TriggerRecordActionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(expect.objectContaining({ status: 'success' }));
      expect(result.stepOutcome).not.toHaveProperty('selectedOption');
    });
  });
});

// Inside a call pinned to a record, the AI triggers an action only on that record or on one the
// call loaded: the calling workflow's records are never its target.
describe('TriggerRecordActionStepExecutor inside a Sub-workflow call', () => {
  const ordersRef = makeRecordRef({ collectionName: 'orders', recordId: [99], stepIndex: 1 });
  const accountsRef = makeRecordRef({ collectionName: 'accounts', recordId: [5], stepIndex: 2 });
  const itemsRef = makeRecordRef({ collectionName: 'items', recordId: [7], stepIndex: 4 });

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

  function makeCallContext(loaded: RecordRef[], overrides: Parameters<typeof makeContext>[0]) {
    return makeContext({
      stepIndex: 5,
      callScope: {
        selectedRecordStepId: 'load-1',
        pinnedFrameStepIndexes: [1, 2],
        currentFrameStepIndexes: [4],
        calledWorkflowCollectionName: 'orders',
        isPinned: true,
        startStepIndex: 3,
      },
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
      ...overrides,
    });
  }

  it("triggers the action on the call's record, not the calling workflow's", async () => {
    const agentPort = makeMockAgentPort();
    const context = makeCallContext([ordersRef, accountsRef], {
      agentPort,
      stepDefinition: makeStep({
        executionType: StepExecutionMode.FullyAutomated,
        preRecordedArgs: { actionName: 'send-welcome-email' },
      }),
    });

    const result = await new TriggerRecordActionStepExecutor(context).execute();

    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.executeAction).toHaveBeenCalledWith(
      {
        collection: 'orders',
        action: 'send-welcome-email',
        id: [99],
        approvalMessage: 'Send a welcome email to the customer',
      },
      expect.objectContaining({ id: 1 }),
      expect.anything(),
    );
  });

  it("offers the AI only the call's record, first, and the records the call loaded", async () => {
    const invoke = jest.fn().mockResolvedValue({
      tool_calls: [
        { name: 'select-record', args: { recordIdentifier: 'Step 4 - Items #7' }, id: 'c1' },
      ],
    });
    const bindTools = jest.fn().mockReturnValue({ invoke });
    const context = makeCallContext([ordersRef, accountsRef, itemsRef], {
      model: { bindTools } as unknown as ExecutionContext['model'],
      stepDefinition: makeStep({ preRecordedArgs: { actionName: 'send-welcome-email' } }),
    });

    await new TriggerRecordActionStepExecutor(context).execute();

    const tool = bindTools.mock.calls[0][0][0] as {
      name: string;
      schema: { shape: { recordIdentifier: { options: string[] } } };
    };
    expect(tool.name).toBe('select-record');
    expect(tool.schema.shape.recordIdentifier.options).toEqual([
      'Step 1 - Orders #99',
      'Step 4 - Items #7',
    ]);
  });
});

describe('TriggerRecordActionStepExecutor on every record of a Multiple step', () => {
  const stores = [1, 2, 3].map(id => makeRecordRef({ collectionName: 'stores', recordId: [id] }));
  const loadStores: Step = {
    stepDefinition: {
      type: StepType.LoadRelatedRecord,
      executionType: StepExecutionMode.Manual,
      title: 'Load stores',
      preRecordedArgs: {
        selectedRecordStepId: '__workflow_start__',
        relationName: 'stores',
        multiple: true,
      },
    },
    stepOutcome: { type: 'record', stepId: 'load-stores', stepIndex: 0, status: 'success' },
  } as unknown as Step;
  const storesSchema = makeCollectionSchema({
    collectionName: 'stores',
    collectionDisplayName: 'Stores',
    actions: [
      {
        name: 'close-stores',
        displayName: 'Close stores',
        endpoint: '/forest/actions/close-stores',
        type: 'bulk',
      },
    ],
  });

  async function setUp(
    stepOverrides: Partial<TriggerActionStepDefinition> = {},
    loadOverrides: Partial<LoadRelatedRecordStepExecutionData> = {},
    contextOverrides: Partial<ExecutionContext<TriggerActionStepDefinition>> = {},
    records = stores,
  ) {
    const runStore = new InMemoryStore();
    await runStore.saveStepExecution('run-1', {
      type: 'load-related-record',
      stepIndex: 0,
      executionResult: { relation: { name: 'stores', displayName: 'Stores' }, records },
      selectedRecordRef: makeRecordRef(),
      ...loadOverrides,
    });
    const agentPort = makeMockAgentPort();
    const context = makeContext({
      agentPort,
      runStore,
      stepIndex: 1,
      previousSteps: [loadStores],
      workflowPort: makeMockWorkflowPort({
        customers: makeCollectionSchema(),
        stores: storesSchema,
      }),
      stepDefinition: makeStep({
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Close the stores',
        preRecordedArgs: { selectedRecordStepId: 'load-stores', actionName: 'close-stores' },
        ...stepOverrides,
      }),
      ...contextOverrides,
    });

    const allRecords = { records };
    const executor = new TriggerRecordActionStepExecutor(context, allRecords);
    const savedRow = async () =>
      (await runStore.getStepExecutions('run-1')).find(
        e => e.stepIndex === 1,
      ) as TriggerRecordActionStepExecutionData;

    return { executor, agentPort, runStore, savedRow, allRecords };
  }

  it('runs the action once with the ids of every record the Multiple step loaded', async () => {
    const { executor, agentPort, savedRow } = await setUp();
    let writeAheadRow: TriggerRecordActionStepExecutionData | undefined;
    (agentPort.executeAction as jest.Mock).mockImplementation(
      async (_query, _user, audit: { beforeCall: () => Promise<void> }) => {
        await audit.beforeCall();
        writeAheadRow = await savedRow();

        return { result: { success: 'ok' } };
      },
    );

    const result = await executor.execute();

    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.executeAction).toHaveBeenCalledTimes(1);
    expect(agentPort.executeAction).toHaveBeenCalledWith(
      {
        collection: 'stores',
        action: 'close-stores',
        ids: [[1], [2], [3]],
        approvalMessage: 'Close the stores',
      },
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({ beforeCall: expect.any(Function) }),
    );
    expect(writeAheadRow).toEqual(
      expect.objectContaining({ idempotencyPhase: 'executing', selectedRecordRefs: stores }),
    );
    expect(await savedRow()).toEqual(
      expect.objectContaining({
        idempotencyPhase: 'done',
        selectedRecordRef: stores[0],
        selectedRecordRefs: stores,
      }),
    );
  });

  it('refreshes the form against every record when a filled value reveals more fields', async () => {
    const reasonField = { name: 'reason', type: 'String', isRequired: true };
    const { executor, agentPort } = await setUp(
      {},
      {},
      { model: makeMockModel({ values: { reason: 'Closing' } }, 'fill_action_form').model },
    );
    (agentPort.getActionForm as jest.Mock)
      .mockResolvedValueOnce({
        fields: [reasonField],
        canExecute: false,
        requiredFields: ['reason'],
        invalidValues: [],
        skippedFields: [],
      })
      .mockResolvedValue({
        fields: [{ ...reasonField, value: 'Closing' }],
        canExecute: true,
        requiredFields: [],
        invalidValues: [],
        skippedFields: [],
      });

    await executor.execute();

    expect(agentPort.getActionForm).toHaveBeenNthCalledWith(
      2,
      {
        collection: 'stores',
        action: 'close-stores',
        ids: [[1], [2], [3]],
        values: { reason: 'Closing' },
      },
      expect.objectContaining({ id: 1 }),
    );
  });

  it('tells the AI filling the form that one submission covers every record', async () => {
    const mockModel = makeMockModel({ values: { reason: 'Closing' } }, 'fill_action_form');
    const { executor, agentPort } = await setUp({}, {}, { model: mockModel.model });
    (agentPort.getActionForm as jest.Mock).mockResolvedValue({
      fields: [{ name: 'reason', type: 'String', isRequired: true }],
      canExecute: false,
      requiredFields: ['reason'],
      invalidValues: [],
      skippedFields: [],
    });

    await executor.execute();

    const prompt = (mockModel.invoke.mock.calls[0][0] as { content: unknown }[])
      .map(m => m.content)
      .filter((c): c is string => typeof c === 'string')
      .join('\n');
    expect(prompt).toContain(
      'This action runs once on 3 records of stores together. Fill only values that hold for all of them, never one specific to a single record.',
    );
  });

  it('builds the action form against every record', async () => {
    const { executor, agentPort } = await setUp();

    await executor.execute();

    expect(agentPort.getActionForm).toHaveBeenCalledWith(
      { collection: 'stores', action: 'close-stores', ids: [[1], [2], [3]] },
      expect.objectContaining({ id: 1 }),
    );
  });

  it('pauses once for the user with every record when the step asks for confirmation', async () => {
    const { executor, agentPort, savedRow } = await setUp({
      executionType: StepExecutionMode.AutomatedWithConfirmation,
    });

    const result = await executor.execute();

    expect(result.stepOutcome.status).toBe('awaiting-input');
    expect(agentPort.executeAction).not.toHaveBeenCalled();
    expect(await savedRow()).toEqual(
      expect.objectContaining({
        pendingData: { displayName: 'Close stores', name: 'close-stores' },
        selectedRecordRef: stores[0],
        selectedRecordRefs: stores,
      }),
    );
  });

  it('pauses on one approval request naming every record when the step has approval branches', async () => {
    const { executor, agentPort } = await setUp({ approvalOutcomes: true });
    (agentPort.executeAction as jest.Mock).mockResolvedValue({
      approvalRequested: true,
      approvalRequest: { id: '12' },
    });

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expect.objectContaining({
        status: 'awaiting-input',
        awaitingInputReason: 'pending-approval',
        approvalRequests: [{ id: '12' }],
        actionTarget: {
          collectionName: 'stores',
          actionName: 'close-stores',
          recordId: '1',
          recordIds: ['1', '2', '3'],
        },
      }),
    );
  });

  it('pauses again on the approval request naming every record when it is replayed', async () => {
    const { executor, runStore } = await setUp({ approvalOutcomes: true });
    await runStore.saveStepExecution('run-1', {
      type: 'trigger-action',
      stepIndex: 1,
      executionParams: { displayName: 'Close stores', name: 'close-stores' },
      executionResult: {
        success: true,
        submissionOutcome: 'pending-approval',
        submittedBy: 'ai',
        approvalRequest: { id: '12' },
      },
      selectedRecordRef: stores[0],
      selectedRecordRefs: stores,
      idempotencyPhase: 'done',
    });

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expect.objectContaining({
        status: 'awaiting-input',
        actionTarget: expect.objectContaining({ recordIds: ['1', '2', '3'] }),
      }),
    );
  });

  describe('on a collection with a composite primary key', () => {
    const compositeStores = [
      makeRecordRef({ collectionName: 'stores', recordId: ['fr', 1] }),
      makeRecordRef({ collectionName: 'stores', recordId: ['us', 2] }),
    ];

    it('names every record by its pipe-joined id on the approval pause', async () => {
      const { executor, agentPort } = await setUp(
        { approvalOutcomes: true },
        {},
        {},
        compositeStores,
      );
      (agentPort.executeAction as jest.Mock).mockResolvedValue({
        approvalRequested: true,
        approvalRequest: { id: '12' },
      });

      const result = await executor.execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          actionTarget: expect.objectContaining({ recordId: 'fr|1', recordIds: ['fr|1', 'us|2'] }),
        }),
      );
    });

    it('accepts a run view confirmation naming the records by their pipe-joined ids', async () => {
      const setup = await setUp(
        { executionType: StepExecutionMode.AutomatedWithConfirmation },
        {},
        {},
        compositeStores,
      );
      await setup.executor.execute();
      const next = new TriggerRecordActionStepExecutor(
        makeContext({
          agentPort: setup.agentPort,
          runStore: setup.runStore,
          stepIndex: 1,
          previousSteps: [loadStores],
          workflowPort: makeMockWorkflowPort({ stores: storesSchema }),
          incomingPendingData: {
            userConfirmed: true,
            actionResult: { ok: true },
            recordIds: ['us|2', 'fr|1'],
          },
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            preRecordedArgs: { selectedRecordStepId: 'load-stores', actionName: 'close-stores' },
          }),
        }),
        setup.allRecords,
      );

      const result = await next.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(await setup.savedRow()).toEqual(
        expect.objectContaining({ idempotencyPhase: 'done', selectedRecordRefs: compositeStores }),
      );
    });
  });

  it('runs once on the records kept when the Multiple step listed only the first records', async () => {
    const kept = [stores[0], stores[2]];
    const { executor, agentPort } = await setUp(
      {},
      {
        pendingData: {
          availableFields: [],
          suggestedField: { name: 'stores', displayName: 'Stores' },
          availableRecordIds: [],
          hasMoreRecords: true,
        },
      },
      {},
      kept,
    );

    const result = await executor.execute();

    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.executeAction).toHaveBeenCalledTimes(1);
    expect(agentPort.executeAction).toHaveBeenCalledWith(
      {
        collection: 'stores',
        action: 'close-stores',
        ids: [[1], [3]],
        approvalMessage: 'Close the stores',
      },
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({ beforeCall: expect.any(Function) }),
    );
  });

  describe('when the run view ran the action', () => {
    async function confirmWith(
      recordIds?: string[],
      submission: Record<string, unknown> = { actionResult: { ok: true } },
      stepOverrides: Partial<TriggerActionStepDefinition> = {},
    ) {
      const setup = await setUp({
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        ...stepOverrides,
      });
      await setup.executor.execute();
      const confirmation = { userConfirmed: true, ...submission, ...(recordIds && { recordIds }) };
      const next = new TriggerRecordActionStepExecutor(
        makeContext({
          agentPort: setup.agentPort,
          runStore: setup.runStore,
          stepIndex: 1,
          previousSteps: [loadStores],
          workflowPort: makeMockWorkflowPort({ stores: storesSchema }),
          incomingPendingData: confirmation,
          stepDefinition: makeStep({
            preRecordedArgs: { selectedRecordStepId: 'load-stores', actionName: 'close-stores' },
            ...stepOverrides,
          }),
        }),
        setup.allRecords,
      );

      return { ...setup, result: await next.execute() };
    }

    it('saves the result against every record it ran on', async () => {
      const { result, savedRow, agentPort } = await confirmWith(['1', '2', '3']);

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.executeAction).not.toHaveBeenCalled();
      expect(await savedRow()).toEqual(
        expect.objectContaining({
          idempotencyPhase: 'done',
          executionResult: expect.objectContaining({ actionResult: { ok: true } }),
          selectedRecordRefs: stores,
        }),
      );
    });

    it.each([
      ['other records than the ones the step listed', ['1', '2']],
      ['one record twice in place of another', ['1', '1', '2']],
      ['no records, as a run view running it on one record does', undefined],
    ])('refuses a confirmation naming %s', async (_, recordIds) => {
      const { result, savedRow } = await confirmWith(recordIds);

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'operator',
          error:
            'The form was not submitted on exactly the records this step listed, so the step did not record it. The action may already have run: check the records it was submitted on.',
        }),
      );
      expect((await savedRow()).idempotencyPhase).not.toBe('done');
    });

    it('refuses an approval request filed on other records, naming the request left open', async () => {
      const { result } = await confirmWith(
        ['1', '2'],
        { submissionOutcome: 'pending-approval', approvalRequest: { id: '12' } },
        { approvalOutcomes: true },
      );

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'error',
          errorKind: 'operator',
          error:
            'The form was not submitted on exactly the records this step listed, so the step did not record it. Nothing ran yet: approval request 12 stays open, reject it in Approvals if the action must not run.',
        }),
      );
    });

    it('pauses on the approval request the run view filed, naming every record', async () => {
      const { result } = await confirmWith(
        ['1', '2', '3'],
        { submissionOutcome: 'pending-approval', approvalRequest: { id: '12' } },
        { approvalOutcomes: true },
      );

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({
          status: 'awaiting-input',
          awaitingInputReason: 'pending-approval',
          approvalRequests: [{ id: '12' }],
          actionTarget: expect.objectContaining({ recordIds: ['1', '2', '3'] }),
        }),
      );
    });
  });
});
