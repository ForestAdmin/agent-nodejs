import type { AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext, Step } from '../../src/types/execution-context';
import type { FieldReadResult, StepExecutionData } from '../../src/types/step-execution-data';
import type { RecordRef } from '../../src/types/validated/collection';
import type {
  ConditionOperator,
  ConditionStepDefinition,
} from '../../src/types/validated/step-definition';
import type { ConditionStepOutcome } from '../../src/types/validated/step-outcome';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';
import type { z } from 'zod';

import activityLogContext from './activity-log-context';
import { RunStorePortError } from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import ConditionStepExecutor from '../../src/executors/condition-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import {
  ConditionStepDefinitionSchema,
  StepExecutionMode,
  StepType,
} from '../../src/types/validated/step-definition';

function makeStep(overrides: Partial<ConditionStepDefinition> = {}): ConditionStepDefinition {
  return {
    type: StepType.Condition,
    executionType: StepExecutionMode.FullyAutomated,
    options: ['Approve', 'Reject'],
    prompt: 'Should we approve this?',
    ...overrides,
  };
}

type ConditionPreRecordedArgs = NonNullable<
  z.input<typeof ConditionStepDefinitionSchema>['preRecordedArgs']
>;

// Published with aiDecision stripped, so a deterministic gateway arrives as manual: the args make it deterministic, not the mode.
function makeDeterministicStep(
  preRecordedArgs: ConditionPreRecordedArgs,
  executionType: ConditionStepDefinition['executionType'] = StepExecutionMode.Manual,
): ConditionStepDefinition {
  return ConditionStepDefinitionSchema.parse({
    ...makeStep({ executionType }),
    options: [
      ...preRecordedArgs.optionConditions.map(o => o.option),
      preRecordedArgs.fallbackOption,
    ],
    preRecordedArgs,
  });
}

function makeGetDataStep(stepId: string, stepIndex: number): Step {
  return {
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
    },
    stepOutcome: { type: 'record', stepId, stepIndex, status: 'success' },
  };
}

function makeReadRecordExecution(stepIndex: number, fields: FieldReadResult[]): StepExecutionData {
  return {
    type: 'read-record',
    stepIndex,
    executionParams: { fields: fields.map(({ name, displayName }) => ({ name, displayName })) },
    executionResult: { fields },
    selectedRecordRef: { collectionName: 'orders', recordId: [1], stepIndex: 0 },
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

function makeMockModel(toolCallArgs?: Record<string, unknown>) {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: toolCallArgs
      ? [{ name: 'choose-gateway-option', args: toolCallArgs, id: 'call_1' }]
      : undefined,
  });
  const bindTools = jest.fn().mockReturnValue({ invoke });
  const model = { bindTools } as unknown as ExecutionContext['model'];

  return { model, bindTools, invoke };
}

function makeContext(
  overrides: Partial<ExecutionContext<ConditionStepDefinition>> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext<ConditionStepDefinition> {
  const runId = overrides.runId ?? 'run-1';
  const workflowPort = overrides.workflowPort ?? ({} as WorkflowPort);
  const schemaCache = new SchemaCache();

  const base: Omit<ExecutionContext<ConditionStepDefinition>, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'cond-1',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: {
      collectionName: 'customers',
      recordId: [1],
      stepIndex: 0,
    } as RecordRef,
    stepDefinition: makeStep(),
    model: makeMockModel().model,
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
    timezone: 'UTC',
    schemaResolver: new SchemaResolver(schemaCache, workflowPort, runId, 1),
    previousSteps: [],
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
        agentPort: overrides.agentPort ?? ({} as AgentPort),
        user: base.user,
        activityLogger,
      }),
  };
}

describe('ConditionStepExecutor', () => {
  describe('AI decision', () => {
    it('calls AI and returns selected option on success', async () => {
      const mockModel = makeMockModel({
        option: 'Reject',
        reasoning: 'The request is incomplete',
        question: 'Should we approve?',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
      });
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Reject');

      expect(mockModel.bindTools).toHaveBeenCalledWith(
        [expect.objectContaining({ name: 'choose-gateway-option' })],
        { tool_choice: 'any' },
      );

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: 'Reject', reasoning: 'The request is incomplete' },
        executionResult: { answer: 'Reject' },
      });
    });

    it('binds a tool with all step options and nullable for no-match', async () => {
      const mockModel = makeMockModel({
        option: 'Approve',
        reasoning: 'Looks good',
        question: 'Should we?',
      });
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          stepDefinition: makeStep({ options: ['Approve', 'Reject', 'Defer'] }),
        }),
      );

      await executor.execute();

      const tool = mockModel.bindTools.mock.calls[0][0][0];
      expect(tool.name).toBe('choose-gateway-option');
      expect(tool.schema.parse({ option: 'Approve', reasoning: 'r', question: 'q' })).toBeTruthy();
      expect(tool.schema.parse({ option: 'Defer', reasoning: 'r', question: 'q' })).toBeTruthy();
      expect(tool.schema.parse({ option: null, reasoning: 'r', question: 'q' })).toBeTruthy();
      expect(() =>
        tool.schema.parse({ option: 'InvalidOption', reasoning: 'r', question: 'q' }),
      ).toThrow();
    });

    it('sends system prompt + user question as separate messages', async () => {
      const mockModel = makeMockModel({
        option: 'Approve',
        reasoning: 'Looks good',
        question: 'Should we approve?',
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ prompt: 'Custom prompt for this step' }),
      });
      const executor = new ConditionStepExecutor(context);

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toContain('Step executed by');
      expect(messages[0].content).toContain('workflow gateway decision');
      expect(messages[0].content).toContain('80% confident');
      expect(messages[1].content).toBe('**Question**: Custom prompt for this step');
    });

    it('uses default question when step.prompt is undefined', async () => {
      const mockModel = makeMockModel({
        option: 'Approve',
        reasoning: 'Default',
        question: 'Approve?',
      });
      const context = makeContext({
        model: mockModel.model,
        stepDefinition: makeStep({ prompt: undefined }),
      });
      const executor = new ConditionStepExecutor(context);

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      const humanMessage = messages[messages.length - 1];
      expect(humanMessage.content).toBe('**Question**: Choose the most appropriate option.');
    });

    it('prepends previous steps summary as separate SystemMessage', async () => {
      const mockModel = makeMockModel({
        option: 'Approve',
        reasoning: 'Based on previous decision',
        question: 'Final approval?',
      });
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'condition',
            stepIndex: 0,
            executionParams: { answer: 'Yes', reasoning: 'Validated by manager' },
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
              prompt: 'Previous question',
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
      const executor = new ConditionStepExecutor({
        ...context,
        stepId: 'cond-2',
        stepIndex: 1,
      });

      await executor.execute();

      const messages = mockModel.invoke.mock.calls[0][0];
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toContain('Step executed by');
      expect(messages[0].content).toContain('Previous question');
      expect(messages[0].content).toContain('"answer":"Yes"');
      expect(messages[0].content).toContain('workflow gateway decision');
      expect(messages[1].content).toContain('**Question**');
    });
  });

  describe('no-match fallback', () => {
    it('returns error when AI selects null', async () => {
      const mockModel = makeMockModel({
        option: null,
        reasoning: 'None apply',
        question: 'N/A',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: mockModel.model,
        runStore,
      });
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI couldn't decide. Try rephrasing the step's prompt.",
      );
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBeUndefined();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: null, reasoning: 'None apply' },
        executionResult: undefined,
      });
    });

    it('returns error when AI returns an invalid (malformed) tool call', async () => {
      const invoke = jest.fn().mockResolvedValue({
        tool_calls: [],
        invalid_tool_calls: [
          { name: 'choose-gateway-option', args: '{bad json', error: 'JSON parse error' },
        ],
      });
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.type).toBe('condition');
      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        "The AI returned an unexpected response. Try rephrasing the step's prompt.",
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('AI option outside step.options', () => {
    it('returns error outcome without sending the off-list option to the orchestrator', async () => {
      const mockModel = makeMockModel({
        option: 'Approv\u0000ed',
        reasoning: 'Looks fine',
        question: 'Approve?',
      });
      const runStore = makeMockRunStore();
      const context = makeContext({ model: mockModel.model, runStore });
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome).toEqual({
        type: 'condition',
        stepId: 'cond-1',
        stepIndex: 0,
        status: 'error',
        error: "The AI returned an unexpected response. Try rephrasing the step's prompt.",
      });
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('error propagation', () => {
    it('returns error outcome for infrastructure errors', async () => {
      const invoke = jest.fn().mockRejectedValue(new Error('API timeout'));
      const bindTools = jest.fn().mockReturnValue({ invoke });
      const runStore = makeMockRunStore();
      const context = makeContext({
        model: { bindTools } as unknown as ExecutionContext['model'],
        runStore,
      });
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();
      expect(result.stepOutcome.status).toBe('error');
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error outcome when run store save fails with context', async () => {
      const mockModel = makeMockModel({
        option: 'Approve',
        reasoning: 'OK',
        question: 'Approve?',
      });
      const runStore = makeMockRunStore({
        saveStepExecution: jest
          .fn()
          .mockRejectedValue(new RunStorePortError('saveStepExecution', new Error('Storage full'))),
      });
      const executor = new ConditionStepExecutor(makeContext({ model: mockModel.model, runStore }));

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('The step state could not be accessed. Please retry.');
    });
  });

  describe('user override via incomingPendingData', () => {
    it('bypasses AI and persists the user-selected option', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          runStore,
          incomingPendingData: { selectedOption: 'Approve' },
        }),
      );

      const result = await executor.execute();

      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(mockModel.invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: 'Approve', reasoning: 'Selected by user' },
        executionResult: { answer: 'Approve' },
      });
      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Approve');
    });

    it('returns error outcome when the selected option is not in step.options', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          runStore,
          incomingPendingData: { selectedOption: 'Maybe' },
        }),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('returns error outcome when incomingPendingData has unexpected fields', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          runStore,
          incomingPendingData: { selectedOption: 'Approve', extraField: 'x' },
        }),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('deterministic evaluation driven by preRecordedArgs', () => {
    const amountArgs: ConditionPreRecordedArgs = {
      optionConditions: [
        {
          option: 'High',
          aggregator: 'and',
          conditions: [
            { sourceStepId: 'get-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
          ],
        },
        {
          option: 'Low',
          aggregator: 'and',
          conditions: [
            {
              sourceStepId: 'get-1',
              fieldName: 'amount',
              operator: 'less_than',
              value: 101,
            },
          ],
        },
      ],
      fallbackOption: 'Other',
    };

    function makeDeterministicContext(
      preRecordedArgs: ConditionPreRecordedArgs,
      fields: FieldReadResult[],
      overrides: Partial<ExecutionContext<ConditionStepDefinition>> = {},
    ) {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([makeReadRecordExecution(1, fields)]),
      });
      const context = makeContext({
        model: mockModel.model,
        runStore,
        stepDefinition: makeDeterministicStep(preRecordedArgs),
        previousSteps: [makeGetDataStep('get-1', 1)],
        ...overrides,
      });

      // The override wins in the context, so returning the local store would hand back one the
      // executor never received — every assertion on it would pass vacuously.
      return { context, mockModel, runStore: (overrides.runStore ?? runStore) as typeof runStore };
    }

    it('evaluates a manual condition instead of awaiting input, with no incomingPendingData', async () => {
      const { context, mockModel, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      expect(context.stepDefinition.executionType).toBe(StepExecutionMode.Manual);
      expect(context.incomingPendingData).toBeUndefined();

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({ selectedOption: 'High', usedFallback: false }),
        }),
      );
    });

    it('evaluates a fully-automated condition carrying preRecordedArgs without calling the AI', async () => {
      const { context, mockModel, runStore } = makeDeterministicContext(
        amountArgs,
        [{ name: 'amount', displayName: 'Amount', value: 150 }],
        { stepDefinition: makeDeterministicStep(amountArgs, StepExecutionMode.FullyAutomated) },
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(mockModel.invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              { option: 'High', outcome: 'matched', conditions: [{ index: 0, met: true }] },
              { option: 'Low', outcome: 'not-evaluated' },
            ],
          }),
        }),
      );
    });

    it('selects the first matching option without calling the AI or awaiting input', async () => {
      const { context, mockModel, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);
      const executor = new ConditionStepExecutor(context);

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(mockModel.invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [
            { option: 'High', outcome: 'matched', conditions: [{ index: 0, met: true }] },
            { option: 'Low', outcome: 'not-evaluated' },
          ],
          selectedOption: 'High',
          usedFallback: false,
          evaluatedAt: expect.any(String),
          timezone: 'UTC',
        },
        executionResult: { answer: 'High' },
      });
    });

    it('reads a Get Data step when the condition names get-data as its sourceType', async () => {
      const explicitArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'High',
            aggregator: 'and',
            conditions: [
              {
                sourceType: 'get-data',
                sourceStepId: 'get-1',
                fieldName: 'amount',
                operator: 'greater_than',
                value: 100,
              },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(explicitArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              { option: 'High', outcome: 'matched', conditions: [{ index: 0, met: true }] },
            ],
            usedFallback: false,
          }),
        }),
      );
    });

    it('does not evaluate options after the first match, even if they would also match', async () => {
      const bothMatch: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'First',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'amount', operator: 'present' }],
          },
          {
            option: 'Second',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'amount', operator: 'present' }],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(bothMatch, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('First');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              { option: 'First', outcome: 'matched', conditions: [{ index: 0, met: true }] },
              { option: 'Second', outcome: 'not-evaluated' },
            ],
          }),
        }),
      );
    });

    it('requires all conditions with the and aggregator', async () => {
      const andArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'High paid',
            aggregator: 'and',
            conditions: [
              { sourceStepId: 'get-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
              { sourceStepId: 'get-1', fieldName: 'status', operator: 'equal', value: 'paid' },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(andArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
        { name: 'status', displayName: 'Status', value: 'pending' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [
            {
              option: 'High paid',
              outcome: 'not-matched',
              conditions: [
                { index: 0, met: true },
                { index: 1, met: false },
              ],
            },
          ],
          selectedOption: 'Other',
          usedFallback: true,
          evaluatedAt: expect.any(String),
          timezone: 'UTC',
        },
        executionResult: { answer: 'Other' },
      });
    });

    it('matches with the or aggregator when any condition is met', async () => {
      const orArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'High or paid',
            aggregator: 'or',
            conditions: [
              { sourceStepId: 'get-1', fieldName: 'status', operator: 'equal', value: 'paid' },
              { sourceStepId: 'get-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(orArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
        { name: 'status', displayName: 'Status', value: 'pending' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High or paid');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'High or paid',
                outcome: 'matched',
                conditions: [
                  { index: 0, met: false },
                  { index: 1, met: true },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('treats a null field value as not evaluable and falls back — never an error', async () => {
      const { context, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: null },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      // Strict, because toHaveBeenCalledWith compares like toEqual: a stray `reason: undefined`
      // would read as equal to no reason at all, and this test is what pins its absence.
      expect(jest.mocked(runStore.saveStepExecution).mock.calls[0]).toStrictEqual([
        'run-1',
        {
          type: 'condition',
          stepIndex: 0,
          executionParams: {
            evaluations: [
              { option: 'High', outcome: 'not-matched', conditions: [{ index: 0, met: null }] },
              { option: 'Low', outcome: 'not-matched', conditions: [{ index: 0, met: null }] },
            ],
            selectedOption: 'Other',
            usedFallback: true,
            evaluatedAt: expect.any(String),
            timezone: 'UTC',
          },
          executionResult: { answer: 'Other' },
        },
      ]);
      expect(context.logger).not.toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.anything(),
      );
    });

    it('counts a condition whose source step never ran as not met, and says so', async () => {
      const unknownSource: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'High',
            aggregator: 'and',
            conditions: [
              {
                sourceStepId: 'never-ran',
                fieldName: 'amount',
                operator: 'greater_than',
                value: 100,
              },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(unknownSource, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [
            {
              option: 'High',
              outcome: 'not-matched',
              conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
            },
          ],
          selectedOption: 'Other',
          usedFallback: true,
          evaluatedAt: expect.any(String),
          timezone: 'UTC',
        },
        executionResult: { answer: 'Other' },
      });
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({
          sourceStepId: 'never-ran',
          fieldName: 'amount',
          reason: 'source-step-not-reached',
        }),
      );
    });

    // A Sub-workflow run once per record calls the same workflow again, repeating its step ids.
    describe('inside a Sub-workflow call', () => {
      const fallbackOf = async (currentFrameStepIndexes: number[]) => {
        const { context } = makeDeterministicContext(
          amountArgs,
          [{ name: 'amount', displayName: 'Amount', value: 150 }],
          { callScope: { currentFrameStepIndexes } },
        );
        const result = await new ConditionStepExecutor(context).execute();

        return (result.stepOutcome as ConditionStepOutcome).selectedOption;
      };

      it("reads the Get Data step of the call's own run", async () => {
        expect(await fallbackOf([1])).toBe('High');
      });

      it("counts a Get Data step of another call's run as not reached", async () => {
        expect(await fallbackOf([])).toBe(amountArgs.fallbackOption);
      });
    });

    // Build-time validation cannot catch this one: the Get Data step may let the AI pick its
    // fields, so nobody knows which ones it returns until the run.
    it('counts a condition the Get Data step failed to read as not met, and says so', async () => {
      const { context, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', error: 'Field not found: amount' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'High',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
              },
              {
                option: 'Low',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
              },
            ],
            usedFallback: true,
          }),
        }),
      );
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({ fieldName: 'amount', reason: 'field-not-loaded' }),
      );
    });

    it('counts a condition as not met when the Get Data step stored no execution at all', async () => {
      const { context } = makeDeterministicContext(amountArgs, [], {
        runStore: makeMockRunStore({ getStepExecutions: jest.fn().mockResolvedValue([]) }),
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({ reason: 'field-not-loaded' }),
      );
    });

    // PRD-2399: a Get Data skipped because its load was empty takes the Decision to its default.
    it('takes the default option when the Get Data step was skipped for an empty load', async () => {
      const { context } = makeDeterministicContext(amountArgs, [], {
        runStore: makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([
            {
              type: 'read-record',
              stepIndex: 1,
              executionResult: { skipped: true, emptySourceStepIndex: 0 },
            },
          ]),
        }),
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'success', selectedOption: 'Other' }),
      );
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({ reason: 'field-not-loaded' }),
      );
    });

    it('counts a condition as not met when the source step stored another kind of execution', async () => {
      const { context } = makeDeterministicContext(amountArgs, [], {
        runStore: makeMockRunStore({
          getStepExecutions: jest
            .fn()
            .mockResolvedValue([
              { type: 'guidance', stepIndex: 1, executionParams: {}, executionResult: {} },
            ]),
        }),
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({ reason: 'field-not-loaded' }),
      );
    });

    // The whole point of not failing: an option that could not be read must not stop the ones
    // after it from being tried.
    it('goes on to evaluate the next option after one it could not read', async () => {
      const twoOptions: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'High',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'missing', operator: 'present' }],
          },
          {
            option: 'Low',
            aggregator: 'and',
            conditions: [
              { sourceStepId: 'get-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(twoOptions, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Low');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'High',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
              },
              { option: 'Low', outcome: 'matched', conditions: [{ index: 0, met: true }] },
            ],
            usedFallback: false,
          }),
        }),
      );
    });

    it('lets blank match a resolved null value (unlike an unresolvable one)', async () => {
      const blankArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'No amount',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'amount', operator: 'blank' }],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context } = makeDeterministicContext(blankArgs, [
        { name: 'amount', displayName: 'Amount', value: null },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('No amount');
    });

    it('selects the fallback when no option matches', async () => {
      const { context, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: 'not a number' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [
            { option: 'High', outcome: 'not-matched', conditions: [{ index: 0, met: false }] },
            { option: 'Low', outcome: 'not-matched', conditions: [{ index: 0, met: false }] },
          ],
          selectedOption: 'Other',
          usedFallback: true,
          evaluatedAt: expect.any(String),
          timezone: 'UTC',
        },
        executionResult: { answer: 'Other' },
      });
    });

    it('ignores incomingPendingData: no user override, no awaiting-input', async () => {
      const { context, mockModel, runStore } = makeDeterministicContext(
        amountArgs,
        [{ name: 'amount', displayName: 'Amount', value: 150 }],
        { incomingPendingData: { selectedOption: 'Low' } },
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({ selectedOption: 'High' }),
        }),
      );
    });

    it('matches an or option when one condition is not evaluable and another is met', async () => {
      const orArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'Unknown or high',
            aggregator: 'or',
            conditions: [
              { sourceStepId: 'get-1', fieldName: 'status', operator: 'equal', value: 'paid' },
              { sourceStepId: 'get-1', fieldName: 'amount', operator: 'greater_than', value: 100 },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(orArgs, [
        { name: 'status', displayName: 'Status', value: null },
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Unknown or high');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'Unknown or high',
                outcome: 'matched',
                conditions: [
                  { index: 0, met: null },
                  { index: 1, met: true },
                ],
              },
            ],
          }),
        }),
      );
    });

    // Not even present/blank get an answer out of a reference that was never loaded: "no value was
    // read" is not the same claim as "the value is empty".
    it.each(['blank', 'present'] as const)(
      'answers %s not met, never true, when the reference cannot be resolved at all',
      async operator => {
        const unresolvable: ConditionPreRecordedArgs = {
          optionConditions: [
            {
              option: 'Matched',
              aggregator: 'and',
              conditions: [{ sourceStepId: 'never-ran', fieldName: 'amount', operator }],
            },
          ],
          fallbackOption: 'Other',
        };
        const { context, runStore } = makeDeterministicContext(unresolvable, [
          { name: 'amount', displayName: 'Amount', value: 150 },
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                {
                  option: 'Matched',
                  outcome: 'not-matched',
                  conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
                },
              ],
            }),
          }),
        );
      },
    );

    describe('with a group of conditions', () => {
      // risk = high AND (country in [FR, BE] OR amount > 10000)
      const escalationArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'Escalate',
            aggregator: 'and',
            conditions: [
              { sourceStepId: 'get-1', fieldName: 'risk', operator: 'equal', value: 'high' },
              {
                aggregator: 'or',
                conditions: [
                  {
                    sourceStepId: 'get-1',
                    fieldName: 'country',
                    operator: 'in',
                    value: ['FR', 'BE'],
                  },
                  {
                    sourceStepId: 'get-1',
                    fieldName: 'amount',
                    operator: 'greater_than',
                    value: 10000,
                  },
                ],
              },
            ],
          },
        ],
        fallbackOption: 'Other',
      };

      it('matches when the group is met through one of its conditions', async () => {
        const { context, runStore } = makeDeterministicContext(escalationArgs, [
          { name: 'risk', displayName: 'Risk', value: 'high' },
          { name: 'country', displayName: 'Country', value: 'DE' },
          { name: 'amount', displayName: 'Amount', value: 25000 },
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Escalate');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                {
                  option: 'Escalate',
                  outcome: 'matched',
                  conditions: [
                    { index: 0, met: true },
                    {
                      index: 1,
                      met: true,
                      conditions: [
                        { index: 0, met: false },
                        { index: 1, met: true },
                      ],
                    },
                  ],
                },
              ],
            }),
          }),
        );
      });

      it('records the group as not met, with the reason on the condition it could not read', async () => {
        const { context, runStore } = makeDeterministicContext(escalationArgs, [
          { name: 'risk', displayName: 'Risk', value: 'high' },
          { name: 'country', displayName: 'Country', value: 'DE' },
          { name: 'amount', displayName: 'Amount', error: 'Field not found: amount' },
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                {
                  option: 'Escalate',
                  outcome: 'not-matched',
                  conditions: [
                    { index: 0, met: true },
                    {
                      index: 1,
                      met: false,
                      conditions: [
                        { index: 0, met: false },
                        { index: 1, met: null, reason: 'field-not-loaded' },
                      ],
                    },
                  ],
                },
              ],
              usedFallback: true,
            }),
          }),
        );
      });

      it('records the group as not met without a reason when none of its conditions could be read', async () => {
        const { context, runStore } = makeDeterministicContext(escalationArgs, [
          { name: 'risk', displayName: 'Risk', value: 'high' },
          { name: 'country', displayName: 'Country', error: 'Field not found: country' },
          { name: 'amount', displayName: 'Amount', error: 'Field not found: amount' },
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                {
                  option: 'Escalate',
                  outcome: 'not-matched',
                  conditions: [
                    { index: 0, met: true },
                    {
                      index: 1,
                      met: false,
                      conditions: [
                        { index: 0, met: null, reason: 'field-not-loaded' },
                        { index: 1, met: null, reason: 'field-not-loaded' },
                      ],
                    },
                  ],
                },
              ],
              usedFallback: true,
            }),
          }),
        );
      });

      it('evaluates a group nested inside a group and traces every level', async () => {
        // risk = high AND (country = FR OR (amount > 10000 AND vip = true))
        const nestedArgs: ConditionPreRecordedArgs = {
          optionConditions: [
            {
              option: 'Escalate',
              aggregator: 'and',
              conditions: [
                { sourceStepId: 'get-1', fieldName: 'risk', operator: 'equal', value: 'high' },
                {
                  aggregator: 'or',
                  conditions: [
                    { sourceStepId: 'get-1', fieldName: 'country', operator: 'equal', value: 'FR' },
                    {
                      aggregator: 'and',
                      conditions: [
                        {
                          sourceStepId: 'get-1',
                          fieldName: 'amount',
                          operator: 'greater_than',
                          value: 10000,
                        },
                        { sourceStepId: 'get-1', fieldName: 'vip', operator: 'equal', value: true },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
          fallbackOption: 'Other',
        };
        const { context, runStore } = makeDeterministicContext(nestedArgs, [
          { name: 'risk', displayName: 'Risk', value: 'high' },
          { name: 'country', displayName: 'Country', value: 'DE' },
          { name: 'amount', displayName: 'Amount', value: 25000 },
          { name: 'vip', displayName: 'VIP', value: true },
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Escalate');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                {
                  option: 'Escalate',
                  outcome: 'matched',
                  conditions: [
                    { index: 0, met: true },
                    {
                      index: 1,
                      met: true,
                      conditions: [
                        { index: 0, met: false },
                        {
                          index: 1,
                          met: true,
                          conditions: [
                            { index: 0, met: true },
                            { index: 1, met: true },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
              usedFallback: false,
            }),
          }),
        );
      });
    });

    it('compares a decimal column returned as a string against the builder number', async () => {
      const { context } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: '150.00' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
    });

    it('fails loud when the matched option is not one of the step options', async () => {
      const { context, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: 150 },
      ]);
      const result = await new ConditionStepExecutor({
        ...context,
        stepDefinition: { ...context.stepDefinition, options: ['Low', 'Other'] },
      }).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe(
        'The workflow step configuration is invalid. Please check the workflow designer.',
      );
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('fails loud when the fallback option is not one of the step options', async () => {
      const { context, runStore } = makeDeterministicContext(amountArgs, [
        { name: 'amount', displayName: 'Amount', value: 'not a number' },
      ]);
      const result = await new ConditionStepExecutor({
        ...context,
        stepDefinition: { ...context.stepDefinition, options: ['High', 'Low'] },
      }).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('reads nothing from a repeated source step id whose latest occurrence did not load', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([
            makeReadRecordExecution(1, [{ name: 'amount', displayName: 'Amount', value: 150 }]),
            makeReadRecordExecution(2, [{ name: 'other', displayName: 'Other', value: 1 }]),
          ]),
      });
      const context = makeContext({
        model: makeMockModel().model,
        runStore,
        stepDefinition: makeDeterministicStep(amountArgs),
        previousSteps: [makeGetDataStep('get-1', 1), makeGetDataStep('get-1', 2)],
      });

      const result = await new ConditionStepExecutor(context).execute();

      // The value the earlier occurrence did load must not be borrowed: this iteration read nothing.
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: expect.arrayContaining([
              {
                option: 'High',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
              },
            ]),
          }),
        }),
      );
    });

    // 2026-09-04T23:00Z is still 4 September in UTC but already 5 September in Paris. A record
    // stamped 2026-09-05T00:30Z is "today" in Paris and tomorrow in UTC, so the option is taken
    // only if the project zone is what the evaluator was handed.
    it('reads relative dates in the context timezone and records the instant it used', async () => {
      const todayInParis: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'Today',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'signedAt', operator: 'today' }],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context, runStore } = makeDeterministicContext(
        todayInParis,
        [{ name: 'signedAt', displayName: 'Signed at', value: '2026-09-05T00:30:00Z' }],
        { timezone: 'Europe/Paris' },
      );

      try {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-04T23:00:00Z'));
        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Today');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluatedAt: '2026-09-04T23:00:00.000Z',
              timezone: 'Europe/Paris',
            }),
          }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not read a record from the next UTC day as today when the project zone is UTC', async () => {
      const todayArgs: ConditionPreRecordedArgs = {
        optionConditions: [
          {
            option: 'Today',
            aggregator: 'and',
            conditions: [{ sourceStepId: 'get-1', fieldName: 'signedAt', operator: 'today' }],
          },
        ],
        fallbackOption: 'Other',
      };
      const { context } = makeDeterministicContext(todayArgs, [
        { name: 'signedAt', displayName: 'Signed at', value: '2026-09-05T00:30:00Z' },
      ]);

      try {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-04T23:00:00Z'));
        const result = await new ConditionStepExecutor(context).execute();

        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      } finally {
        jest.useRealTimers();
      }
    });

    it('uses the most recent occurrence of a repeated source step id (loop)', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([
            makeReadRecordExecution(1, [{ name: 'amount', displayName: 'Amount', value: 50 }]),
            makeReadRecordExecution(2, [{ name: 'amount', displayName: 'Amount', value: 150 }]),
          ]),
      });
      const context = makeContext({
        model: makeMockModel().model,
        runStore,
        stepDefinition: makeDeterministicStep(amountArgs),
        previousSteps: [makeGetDataStep('get-1', 1), makeGetDataStep('get-1', 2)],
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('High');
    });
  });

  describe('deterministic evaluation of the option an earlier Decision selected', () => {
    function selectedOptionArgs(
      operator: 'equal' | 'not_equal' | 'in' | 'not_in',
      value: string | string[],
    ): ConditionPreRecordedArgs {
      return {
        optionConditions: [
          {
            option: 'Approved path',
            aggregator: 'and',
            conditions: [
              {
                sourceType: 'decision',
                sourceStepId: 'decision-1',
                fieldName: 'selectedOption',
                operator,
                value,
              },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
    }

    function makeDecisionStep(
      stepId: string,
      stepIndex: number,
      selectedOption?: string,
      executionType: ConditionStepDefinition['executionType'] = StepExecutionMode.Manual,
    ): Step {
      return {
        stepDefinition: makeStep({ options: ['Approved', 'Rejected', 'Escalated'], executionType }),
        stepOutcome: {
          type: 'condition',
          stepId,
          stepIndex,
          status: 'success',
          ...(selectedOption !== undefined && { selectedOption }),
        },
      };
    }

    function makeDecisionContext(
      preRecordedArgs: ConditionPreRecordedArgs,
      overrides: Partial<ExecutionContext<ConditionStepDefinition>>,
    ) {
      const runStore = makeMockRunStore();
      const context = makeContext({
        runStore,
        stepDefinition: makeDeterministicStep(preRecordedArgs),
        ...overrides,
      });

      return { context, runStore };
    }

    it.each([
      ['equal', 'Approved', 'Approved path'],
      ['equal', 'Rejected', 'Other'],
      ['not_equal', 'Rejected', 'Approved path'],
      ['not_equal', 'Approved', 'Other'],
      ['in', ['Rejected', 'Approved'], 'Approved path'],
      ['in', ['Rejected', 'Escalated'], 'Other'],
      ['not_in', ['Rejected', 'Escalated'], 'Approved path'],
      ['not_in', ['Rejected', 'Approved'], 'Other'],
    ] as const)(
      'with %s %j on a Decision that selected Approved, selects %s',
      async (operator, value, expectedOption) => {
        const { context } = makeDecisionContext(
          selectedOptionArgs(operator, value as string | string[]),
          { previousSteps: [makeDecisionStep('decision-1', 0, 'Approved')] },
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'success',
          selectedOption: expectedOption,
        });
      },
    );

    it.each([StepExecutionMode.Manual, StepExecutionMode.FullyAutomated] as const)(
      'reads the option of a %s Decision',
      async executionType => {
        const { context } = makeDecisionContext(selectedOptionArgs('equal', 'Approved'), {
          previousSteps: [makeDecisionStep('decision-1', 0, 'Approved', executionType)],
        });

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({ selectedOption: 'Approved path' });
      },
    );

    it('uses the most recent occurrence of a Decision repeated by a loop', async () => {
      const { context } = makeDecisionContext(selectedOptionArgs('equal', 'Approved'), {
        previousSteps: [
          makeDecisionStep('decision-1', 0, 'Rejected'),
          makeDecisionStep('decision-1', 1, 'Approved'),
          makeDecisionStep('decision-2', 2, 'Rejected'),
        ],
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ selectedOption: 'Approved path' });
    });

    it('ignores the same Decision run by another call of the workflow', async () => {
      const { context } = makeDecisionContext(selectedOptionArgs('equal', 'Approved'), {
        previousSteps: [
          makeDecisionStep('decision-1', 1, 'Approved'),
          makeDecisionStep('decision-1', 5, 'Rejected'),
        ],
        callScope: { currentFrameStepIndexes: [0, 1, 2] },
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ selectedOption: 'Approved path' });
    });

    it.each([
      ['no Decision ran', []],
      ['only another Decision ran', [makeDecisionStep('decision-2', 0, 'Approved')]],
      ['the Decision reports no option', [makeDecisionStep('decision-1', 0)]],
    ])('counts even "is not" as not met, and says so, when %s', async (_label, previousSteps) => {
      const { context, runStore } = makeDecisionContext(
        selectedOptionArgs('not_equal', 'Rejected'),
        { previousSteps },
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ selectedOption: 'Other' });
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'Approved path',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
              },
            ],
            usedFallback: true,
          }),
        }),
      );
    });
  });

  describe('deterministic evaluation of a Sub-workflow End', () => {
    function endArgs(
      operator: 'equal' | 'not_equal' | 'in' | 'not_in',
      value: string | string[],
    ): ConditionPreRecordedArgs {
      return {
        optionConditions: [
          {
            option: 'Approved path',
            aggregator: 'and',
            conditions: [
              {
                sourceType: 'sub-workflow',
                sourceStepId: 'call-1',
                fieldName: 'end',
                operator,
                value,
              },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
    }

    function makeEndContext(
      preRecordedArgs: ConditionPreRecordedArgs,
      subWorkflowEnds: ExecutionContext['subWorkflowEnds'],
    ) {
      const runStore = makeMockRunStore({ getStepExecutions: jest.fn().mockResolvedValue([]) });
      const context = makeContext({
        runStore,
        stepDefinition: makeDeterministicStep(preRecordedArgs),
        subWorkflowEnds,
      });

      return { context, runStore };
    }

    const approvedCall = [{ stepId: 'call-1', endStepId: 'end-approved' }];

    it.each([
      ['equal', 'end-approved', 'Approved path'],
      ['equal', 'end-rejected', 'Other'],
      ['not_equal', 'end-rejected', 'Approved path'],
      ['not_equal', 'end-approved', 'Other'],
      ['in', ['end-rejected', 'end-approved'], 'Approved path'],
      ['in', ['end-rejected', 'end-cancelled'], 'Other'],
      ['not_in', ['end-rejected', 'end-cancelled'], 'Approved path'],
      ['not_in', ['end-rejected', 'end-approved'], 'Other'],
    ] as const)(
      'with %s %j on a call that reached end-approved, selects %s',
      async (operator, value, expectedOption) => {
        const { context } = makeEndContext(
          endArgs(operator, value as string | string[]),
          approvedCall,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('success');
        expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe(expectedOption);
      },
    );

    it('reads only the End of the Sub-workflow step the condition names', async () => {
      const { context } = makeEndContext(endArgs('equal', 'end-approved'), [
        { stepId: 'call-2', endStepId: 'end-approved' },
        { stepId: 'call-1', endStepId: 'end-rejected' },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
    });

    it('fails as a configuration error when the Sub-workflow step ran once per record', async () => {
      const { context, runStore } = makeEndContext(endArgs('equal', 'end-approved'), [
        { stepId: 'call-1', perRecord: true },
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        errorKind: 'configuration',
        error:
          'The option "Approved path" reads the End of a Sub-workflow step that runs once for each record, so it reached several Ends. A decision cannot read them yet. Reconfigure this decision step.',
      });
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it.each([
      ['no call returned at all', undefined],
      [
        'only another Sub-workflow step returned',
        [{ stepId: 'call-2', endStepId: 'end-approved' }],
      ],
    ])('counts the condition as not met, and says so, when %s', async (_label, subWorkflowEnds) => {
      const { context, runStore } = makeEndContext(
        endArgs('not_equal', 'end-rejected'),
        subWorkflowEnds,
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Other');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'Approved path',
                outcome: 'not-matched',
                conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
              },
            ],
            usedFallback: true,
          }),
        }),
      );
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Condition value could not be resolved, counting it as not met',
        expect.objectContaining({
          sourceType: 'sub-workflow',
          sourceStepId: 'call-1',
          reason: 'source-step-not-reached',
        }),
      );
    });

    it('evaluates an End condition nested in a group next to a Get Data one, tracing each', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest
          .fn()
          .mockResolvedValue([
            makeReadRecordExecution(1, [{ name: 'amount', displayName: 'Amount', value: 50 }]),
          ]),
      });
      const context = makeContext({
        runStore,
        previousSteps: [makeGetDataStep('get-1', 1)],
        subWorkflowEnds: approvedCall,
        stepDefinition: makeDeterministicStep({
          optionConditions: [
            {
              option: 'Approved path',
              aggregator: 'and',
              conditions: [
                {
                  aggregator: 'or',
                  conditions: [
                    {
                      sourceStepId: 'get-1',
                      fieldName: 'amount',
                      operator: 'greater_than',
                      value: 100,
                    },
                    {
                      sourceType: 'sub-workflow',
                      sourceStepId: 'call-1',
                      fieldName: 'end',
                      operator: 'equal',
                      value: 'end-approved',
                    },
                  ],
                },
              ],
            },
          ],
          fallbackOption: 'Other',
        }),
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Approved path');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          executionParams: expect.objectContaining({
            evaluations: [
              {
                option: 'Approved path',
                outcome: 'matched',
                conditions: [
                  {
                    index: 0,
                    met: true,
                    conditions: [
                      { index: 0, met: false },
                      { index: 1, met: true },
                    ],
                  },
                ],
              },
            ],
            usedFallback: false,
          }),
        }),
      );
    });
  });

  describe('deterministic evaluation of the options selected on a Task', () => {
    type TaskOutcome = Extract<Step['stepOutcome'], { type: 'guidance' }>;

    const toOptions = (ids: string[]) => ids.map(id => ({ id, label: `Label of ${id}` }));

    function taskArgs(
      fieldName: 'selectedOption' | 'selectedOptions',
      operator: ConditionOperator,
      value: unknown,
    ): ConditionPreRecordedArgs {
      return {
        optionConditions: [
          {
            option: 'Matched',
            aggregator: 'and',
            conditions: [
              { sourceType: 'task', sourceStepId: 'task-1', fieldName, operator, value },
            ],
          },
        ],
        fallbackOption: 'Other',
      };
    }

    function makeTaskStep(
      stepIndex: number,
      { outcome, ...overrides }: Partial<Step> & { outcome?: Partial<TaskOutcome> } = {},
    ): Step {
      return {
        stepDefinition: { type: StepType.Guidance, executionType: StepExecutionMode.Manual },
        stepOutcome: {
          type: 'guidance',
          stepId: 'task-1',
          stepIndex,
          status: 'success',
          ...outcome,
        },
        ...overrides,
      };
    }

    const makeAnsweredTask = (
      stepIndex: number,
      ids: string[],
      { generatedByAi = false, ...overrides }: Partial<Step> & { generatedByAi?: boolean } = {},
    ) =>
      makeTaskStep(stepIndex, {
        ...overrides,
        outcome: { selectedOptions: toOptions(ids), generatedByAi },
      });

    function makeTaskExecution(
      stepIndex: number,
      ids: string[],
      result: { generatedByAi?: boolean; reasoning?: string } = {},
    ): StepExecutionData {
      return {
        type: 'guidance',
        stepIndex,
        executionResult: { selectedOptions: toOptions(ids), ...result },
      };
    }

    async function decide(
      preRecordedArgs: ConditionPreRecordedArgs,
      executions: StepExecutionData[],
      overrides: Partial<ExecutionContext<ConditionStepDefinition>> = {},
    ) {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue(executions),
      });
      const context = makeContext({
        stepIndex: 9,
        runStore,
        stepDefinition: makeDeterministicStep(preRecordedArgs),
        previousSteps: [makeTaskStep(1)],
        ...overrides,
      });

      const { stepOutcome } = await new ConditionStepExecutor(context).execute();
      const saved = (runStore.saveStepExecution as jest.Mock).mock.calls[0]?.[1];

      return {
        status: stepOutcome.status,
        selectedOption: (stepOutcome as ConditionStepOutcome).selectedOption,
        conditions: saved?.executionParams.evaluations[0].conditions,
      };
    }

    const EVERY_OPERATOR = [
      ['selectedOption', 'equal', 'a'],
      ['selectedOption', 'not_equal', 'a'],
      ['selectedOption', 'in', ['a']],
      ['selectedOption', 'not_in', ['a']],
      ['selectedOptions', 'includes', 'a'],
      ['selectedOptions', 'not_includes', 'a'],
      ['selectedOptions', 'includes_any', ['a']],
      ['selectedOptions', 'includes_all', ['a']],
    ] as const;

    it.each([
      ['equal', 'a', 'Matched'],
      ['equal', 'b', 'Other'],
      ['not_equal', 'b', 'Matched'],
      ['not_equal', 'a', 'Other'],
      ['in', ['b', 'a'], 'Matched'],
      ['in', ['b', 'c'], 'Other'],
      ['not_in', ['b', 'c'], 'Matched'],
      ['not_in', ['b', 'a'], 'Other'],
    ] as const)(
      'with %s %j on a single choice answered "a", selects %s',
      async (operator, value, expected) => {
        const { status, selectedOption } = await decide(
          taskArgs('selectedOption', operator, value),
          [],
          { previousSteps: [makeAnsweredTask(1, ['a'])] },
        );

        expect({ status, selectedOption }).toEqual({ status: 'success', selectedOption: expected });
      },
    );

    it.each([
      ['includes', 'a', 'Matched'],
      ['includes', 'c', 'Other'],
      ['not_includes', 'c', 'Matched'],
      ['not_includes', 'a', 'Other'],
      ['includes_any', ['c', 'b'], 'Matched'],
      ['includes_any', ['c', 'd'], 'Other'],
      ['includes_all', ['a'], 'Matched'],
      ['includes_all', ['a', 'c'], 'Other'],
    ] as const)(
      'with %s %j on a multiple choice answered "a" and "b", selects %s',
      async (operator, value, expected) => {
        const { status, selectedOption } = await decide(
          taskArgs('selectedOptions', operator, value),
          [],
          { previousSteps: [makeAnsweredTask(1, ['a', 'b'])] },
        );

        expect({ status, selectedOption }).toEqual({ status: 'success', selectedOption: expected });
      },
    );

    it('reads an answer the AI gave as one a person gave', async () => {
      const { selectedOption } = await decide(taskArgs('selectedOption', 'equal', 'a'), [], {
        previousSteps: [makeAnsweredTask(1, ['a'], { generatedByAi: true })],
      });

      expect(selectedOption).toBe('Matched');
    });

    it('ignores an answer saved late by a Task that ended in error', async () => {
      const { selectedOption, conditions } = await decide(
        taskArgs('selectedOption', 'equal', 'a'),
        [makeTaskExecution(1, ['a'], { generatedByAi: true })],
        {
          previousSteps: [
            makeTaskStep(1, {
              outcome: { status: 'error', error: 'Timed out' },
              manuallyCompleted: true,
            }),
          ],
        },
      );

      expect(selectedOption).toBe('Other');
      expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
    });

    it('reads the reported answer of a Task a person then marked as done', async () => {
      const { selectedOption } = await decide(taskArgs('selectedOption', 'equal', 'a'), [], {
        previousSteps: [makeAnsweredTask(1, ['a'], { manuallyCompleted: true })],
      });

      expect(selectedOption).toBe('Matched');
    });

    it.each([
      ['a Task completed by hand', { manuallyCompleted: true as const }],
      ['a Task errored without a status', { outcome: { error: 'Failed to hydrate run' } }],
    ])('ignores the stored answer that %s never reported', async (_, step) => {
      const { selectedOption, conditions } = await decide(
        taskArgs('selectedOption', 'equal', 'a'),
        [makeTaskExecution(1, ['a'], { generatedByAi: true })],
        { previousSteps: [makeTaskStep(1, step)] },
      );

      expect(selectedOption).toBe('Other');
      expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
    });

    it('compares the id, never the label', async () => {
      const { selectedOption } = await decide(
        taskArgs('selectedOption', 'equal', 'Label of a'),
        [],
        { previousSteps: [makeAnsweredTask(1, ['a'])] },
      );

      expect(selectedOption).toBe('Other');
    });

    it.each(EVERY_OPERATOR)(
      'counts %s %s as not met when the Task was not reached',
      async (fieldName, operator, value) => {
        const { selectedOption, conditions } = await decide(
          taskArgs(fieldName, operator, value),
          [],
          { previousSteps: [] },
        );

        expect(selectedOption).toBe('Other');
        expect(conditions).toEqual([{ index: 0, met: null, reason: 'source-step-not-reached' }]);
      },
    );

    it.each(EVERY_OPERATOR)(
      'counts %s %s as not met when the Task ended without a selected option',
      async (fieldName, operator, value) => {
        const { selectedOption, conditions } = await decide(taskArgs(fieldName, operator, value), [
          {
            type: 'guidance',
            stepIndex: 1,
            pendingData: { suggestedOptions: toOptions(['a']), aiGenerated: true },
          },
        ]);

        expect(selectedOption).toBe('Other');
        expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
      },
    );

    it('does not read several selected options as one', async () => {
      const { selectedOption, conditions } = await decide(
        taskArgs('selectedOption', 'not_equal', 'c'),
        [],
        { previousSteps: [makeAnsweredTask(1, ['a', 'b'])] },
      );

      expect(selectedOption).toBe('Other');
      expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
    });

    it('reads the most recent answer in a loop', async () => {
      const { selectedOption } = await decide(taskArgs('selectedOption', 'equal', 'b'), [], {
        previousSteps: [makeAnsweredTask(1, ['a']), makeAnsweredTask(2, ['b'])],
      });

      expect(selectedOption).toBe('Matched');
    });

    it('does not borrow the answer of an earlier loop when the latest one has none', async () => {
      const { conditions } = await decide(
        taskArgs('selectedOption', 'equal', 'a'),
        [makeTaskExecution(1, ['a'])],
        { previousSteps: [makeAnsweredTask(1, ['a']), makeTaskStep(2)] },
      );

      expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
    });

    it('reads the revised answer, not the one it replaced', async () => {
      const { selectedOption } = await decide(
        taskArgs('selectedOption', 'equal', 'b'),
        [makeTaskExecution(1, ['a']), makeTaskExecution(4, ['b'])],
        {
          previousSteps: [
            makeTaskStep(4, {
              originalStepIndex: 1,
              outcome: { selectedOptions: toOptions(['b']), generatedByAi: false },
            }),
          ],
        },
      );

      expect(selectedOption).toBe('Matched');
    });

    it('reads the reported revised answer when only the replaced one has a row', async () => {
      const { selectedOption } = await decide(
        taskArgs('selectedOption', 'equal', 'b'),
        [makeTaskExecution(1, ['a'])],
        {
          previousSteps: [
            makeTaskStep(4, {
              originalStepIndex: 1,
              outcome: { selectedOptions: toOptions(['b']), generatedByAi: false },
            }),
          ],
        },
      );

      expect(selectedOption).toBe('Matched');
    });

    it.each(EVERY_OPERATOR)(
      'counts %s %s as not met when the revised Task was skipped without an answer',
      async (fieldName, operator, value) => {
        const { selectedOption, conditions } = await decide(
          taskArgs(fieldName, operator, value),
          [makeTaskExecution(1, ['a'])],
          {
            previousSteps: [
              makeTaskStep(4, {
                originalStepIndex: 1,
                manuallyCompleted: true,
                outcome: { error: 'Failed to hydrate run' },
              }),
            ],
          },
        );

        expect(selectedOption).toBe('Other');
        expect(conditions).toEqual([{ index: 0, met: null, reason: 'field-not-loaded' }]);
      },
    );

    it('reads the answer of a Task kept by the revision of another step', async () => {
      const { selectedOption } = await decide(
        taskArgs('selectedOption', 'equal', 'a'),
        [makeTaskExecution(1, ['a'])],
        {
          previousSteps: [
            makeTaskStep(4, {
              originalStepIndex: 1,
              outcome: { selectedOptions: toOptions(['a']), generatedByAi: false },
            }),
          ],
        },
      );

      expect(selectedOption).toBe('Matched');
    });

    it('reads the reported answer when the run store has no row for the Task', async () => {
      const { selectedOption } = await decide(taskArgs('selectedOption', 'equal', 'a'), [], {
        previousSteps: [
          makeTaskStep(1, { outcome: { selectedOptions: toOptions(['a']), generatedByAi: false } }),
        ],
      });

      expect(selectedOption).toBe('Matched');
    });

    it("reads the current call's own Task inside a Sub-workflow", async () => {
      const { selectedOption } = await decide(taskArgs('selectedOption', 'equal', 'a'), [], {
        previousSteps: [makeAnsweredTask(1, ['a']), makeAnsweredTask(2, ['b'])],
        callScope: { currentFrameStepIndexes: [1] },
      });

      expect(selectedOption).toBe('Matched');
    });

    it("counts another call's Task as not reached", async () => {
      const { conditions } = await decide(taskArgs('selectedOption', 'equal', 'a'), [], {
        previousSteps: [makeAnsweredTask(1, ['a'])],
        callScope: { currentFrameStepIndexes: [] },
      });

      expect(conditions).toEqual([{ index: 0, met: null, reason: 'source-step-not-reached' }]);
    });

    it('evaluates a Task condition inside a group', async () => {
      const [single] = taskArgs('selectedOption', 'equal', 'b').optionConditions[0].conditions;
      const [other] = taskArgs('selectedOption', 'equal', 'a').optionConditions[0].conditions;

      const { selectedOption, conditions } = await decide(
        {
          optionConditions: [
            {
              option: 'Matched',
              aggregator: 'and',
              conditions: [{ aggregator: 'or', conditions: [single, other] }],
            },
          ],
          fallbackOption: 'Other',
        },
        [],
        { previousSteps: [makeAnsweredTask(1, ['a'])] },
      );

      expect(selectedOption).toBe('Matched');
      expect(conditions).toEqual([
        {
          index: 0,
          met: true,
          conditions: [
            { index: 0, met: false },
            { index: 1, met: true },
          ],
        },
      ]);
    });
  });

  describe('executionType=Manual', () => {
    it('returns awaiting-input without preRecordedArgs, no AI and no save, when no incomingPendingData', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const stepDefinition = makeStep({ executionType: StepExecutionMode.Manual });
      const executor = new ConditionStepExecutor(
        makeContext({ model: mockModel.model, runStore, stepDefinition }),
      );

      expect(stepDefinition.preRecordedArgs).toBeUndefined();

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(mockModel.invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('persists the user-selected option without calling AI when incomingPendingData is provided', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          runStore,
          stepDefinition: makeStep({ executionType: StepExecutionMode.Manual }),
          incomingPendingData: { selectedOption: 'Approve' },
        }),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
      expect((result.stepOutcome as ConditionStepOutcome).selectedOption).toBe('Approve');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(mockModel.invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: 'Approve', reasoning: 'Selected by user' },
        executionResult: { answer: 'Approve' },
      });
    });

    it('rejects an option not in step.options even in Manual mode', async () => {
      const mockModel = makeMockModel();
      const runStore = makeMockRunStore();
      const executor = new ConditionStepExecutor(
        makeContext({
          model: mockModel.model,
          runStore,
          stepDefinition: makeStep({ executionType: StepExecutionMode.Manual }),
          incomingPendingData: { selectedOption: 'Maybe' },
        }),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(mockModel.bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('quantified conditions over records', () => {
    const ubo = (id: number) => ({ collectionName: 'ubos', recordId: [id], stepIndex: 1 });
    type Read =
      | { id: number; pep?: boolean }
      | { id: number; skipped: true }
      | { id: number; failed: true };

    function perRecordRead(stepIndex: number, reads: Read[]): StepExecutionData {
      return {
        type: 'read-record',
        stepIndex,
        iterations: reads.map(read => {
          const base = { sourceRecordRef: ubo(read.id), attempt: 1, finishedAt: 't' };
          if ('skipped' in read) return { ...base, executionResult: { skipped: true } };
          if ('failed' in read) return { ...base, error: 'boom' };

          return {
            ...base,
            selectedRecordRef: ubo(read.id),
            executionParams: { fields: [{ name: 'pep', displayName: 'PEP' }] },
            executionResult: {
              fields:
                read.pep === undefined
                  ? [{ name: 'pep', displayName: 'PEP', error: 'Field not found: pep' }]
                  : [{ name: 'pep', displayName: 'PEP', value: read.pep }],
            },
          };
        }),
      } as unknown as StepExecutionData;
    }

    const quantified = (quantifier?: 'any' | 'every' | 'none'): ConditionPreRecordedArgs => ({
      optionConditions: [
        {
          option: 'Escalate',
          aggregator: 'and',
          conditions: [
            {
              sourceStepId: 'get-ubos',
              fieldName: 'pep',
              operator: 'equal',
              value: true,
              ...(quantifier && { quantifier }),
            },
          ],
        },
      ],
      fallbackOption: 'Approve',
    });

    function contextFor(
      preRecordedArgs: ConditionPreRecordedArgs,
      executions: StepExecutionData[],
      overrides: Partial<ExecutionContext<ConditionStepDefinition>> = {},
    ) {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue(executions),
      });
      const context = makeContext({
        runStore,
        stepDefinition: makeDeterministicStep(preRecordedArgs),
        previousSteps: [makeGetDataStep('get-ubos', 2)],
        ...overrides,
      });

      return { context, runStore };
    }

    it.each([
      [
        'any',
        [
          { id: 1, pep: false },
          { id: 2, pep: true },
          { id: 3, pep: false },
        ],
        'Escalate',
        1,
      ],
      [
        'any',
        [
          { id: 1, pep: false },
          { id: 2, pep: false },
        ],
        'Approve',
        0,
      ],
      [
        'every',
        [
          { id: 1, pep: true },
          { id: 2, pep: true },
        ],
        'Escalate',
        2,
      ],
      [
        'every',
        [
          { id: 1, pep: true },
          { id: 2, pep: false },
        ],
        'Approve',
        1,
      ],
      [
        'none',
        [
          { id: 1, pep: false },
          { id: 2, pep: false },
        ],
        'Escalate',
        0,
      ],
      [
        'none',
        [
          { id: 1, pep: false },
          { id: 2, pep: true },
        ],
        'Approve',
        1,
      ],
    ] as const)(
      'matches "%s" over the records read: %j → %s',
      async (quantifier, reads, expectedOption, matched) => {
        const { context, runStore } = contextFor(quantified(quantifier), [
          perRecordRead(2, [...reads]),
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'success',
          selectedOption: expectedOption,
        });
        expect(runStore.saveStepExecution).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            executionParams: expect.objectContaining({
              evaluations: [
                expect.objectContaining({
                  conditions: [
                    expect.objectContaining({ records: { matched, evaluated: reads.length } }),
                  ],
                }),
              ],
            }),
          }),
        );
      },
    );

    it.each([
      ['skipped', { id: 2, skipped: true } as Read],
      ['failed', { id: 2, failed: true } as Read],
      ['read without that field', { id: 2 } as Read],
    ])(
      'decides nothing and pauses, naming the record, when a record was %s',
      async (_label, unchecked) => {
        const { context, runStore } = contextFor(quantified('any'), [
          perRecordRead(2, [{ id: 1, pep: false }, unchecked, { id: 3, pep: false }]),
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('awaiting-input');
        expect(result.stepOutcome).not.toHaveProperty('selectedOption');
        const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)[1];
        expect(saved.executionParams.unchecked).toStrictEqual(['2']);
        expect(saved.executionParams.evaluations[0].conditions[0]).toMatchObject({ met: null });
        expect(saved).not.toHaveProperty('executionResult');
      },
    );

    it.each([
      ['any', { id: 1, pep: true }, 'Escalate', 1],
      ['every', { id: 1, pep: false }, 'Approve', 0],
      ['none', { id: 1, pep: true }, 'Approve', 1],
    ] as const)(
      'decides "%s" past a record without a value when the records read already settle it: %j → %s',
      async (quantifier, read, expectedOption, matched) => {
        const { context, runStore } = contextFor(quantified(quantifier), [
          perRecordRead(2, [read, { id: 2, skipped: true }]),
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'success',
          selectedOption: expectedOption,
        });
        const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)[1];
        expect(saved.executionParams).not.toHaveProperty('unchecked');
        expect(saved.executionParams.evaluations[0].conditions[0].records).toStrictEqual({
          matched,
          evaluated: 1,
          unchecked: ['2'],
        });
      },
    );

    it.each([
      ['every', { id: 1, pep: true }],
      ['none', { id: 1, pep: false }],
    ] as const)(
      'pauses on "%s" when the record without a value could still change it: %j',
      async (quantifier, read) => {
        const { context, runStore } = contextFor(quantified(quantifier), [
          perRecordRead(2, [read, { id: 2, skipped: true }]),
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('awaiting-input');
        const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)[1];
        expect(saved.executionParams.unchecked).toStrictEqual(['2']);
      },
    );

    describe('when one condition of an option cannot be decided', () => {
      const pep = (quantifier: 'any' | 'every', value: boolean) => ({
        sourceStepId: 'get-ubos',
        fieldName: 'pep',
        operator: 'equal' as const,
        value,
        quantifier,
      });
      // One UBO is not a PEP and the other was skipped: "any UBO is a PEP" cannot be decided.
      const reads = [
        perRecordRead(2, [
          { id: 1, pep: false },
          { id: 2, skipped: true },
        ]),
      ];

      it('decides an "and" option another of its conditions already fails', async () => {
        const { context } = contextFor(
          {
            optionConditions: [
              {
                option: 'Escalate',
                aggregator: 'and',
                conditions: [pep('any', true), pep('every', true)],
              },
            ],
            fallbackOption: 'Approve',
          },
          reads,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Approve' });
      });

      it('decides an "or" option another of its conditions already meets', async () => {
        const { context } = contextFor(
          {
            optionConditions: [
              {
                option: 'Escalate',
                aggregator: 'or',
                conditions: [pep('any', true), pep('any', false)],
              },
            ],
            fallbackOption: 'Approve',
          },
          reads,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
      });

      it('pauses rather than take a later option the undecided one comes before', async () => {
        const { context, runStore } = contextFor(
          {
            optionConditions: [
              { option: 'Escalate', aggregator: 'and', conditions: [pep('any', true)] },
              { option: 'Review', aggregator: 'and', conditions: [pep('any', false)] },
            ],
            fallbackOption: 'Approve',
          },
          reads,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('awaiting-input');
        const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)[1];
        expect(saved.executionParams.unchecked).toStrictEqual(['2']);
        expect(
          saved.executionParams.evaluations.map((e: { outcome: string }) => e.outcome),
        ).toStrictEqual(['not-matched', 'not-evaluated']);
      });

      it('pauses when the undecided condition sits in a group its option still depends on', async () => {
        const { context, runStore } = contextFor(
          {
            optionConditions: [
              {
                option: 'Escalate',
                aggregator: 'and',
                conditions: [
                  pep('any', false),
                  { aggregator: 'or', conditions: [pep('any', true), pep('every', true)] },
                ],
              },
            ],
            fallbackOption: 'Approve',
          },
          reads,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('awaiting-input');
        const saved = (runStore.saveStepExecution as jest.Mock).mock.calls.at(-1)[1];
        expect(saved.executionParams.unchecked).toStrictEqual(['2']);
        expect(saved.executionParams.evaluations[0].conditions[1]).toMatchObject({
          met: false,
          conditions: [
            { index: 0, met: null },
            { index: 1, met: false },
          ],
        });
      });

      it('decides an option whose group another of its conditions already meets', async () => {
        const { context } = contextFor(
          {
            optionConditions: [
              {
                option: 'Escalate',
                aggregator: 'and',
                conditions: [
                  { aggregator: 'or', conditions: [pep('any', true), pep('any', false)] },
                ],
              },
            ],
            fallbackOption: 'Approve',
          },
          reads,
        );

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
      });
    });

    it.each([
      ['an option the step does not offer', { selectedOption: 'Nope' }],
      ['a malformed answer', { option: 'Escalate' }],
    ])('refuses %s to a paused decision, saving nothing', async (_label, incomingPendingData) => {
      const paused = {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [],
          unchecked: ['2'],
          evaluatedAt: '2026-10-20T10:00:00.000Z',
          timezone: 'UTC',
        },
      } as unknown as StepExecutionData;
      const { context, runStore } = contextFor(quantified('any'), [paused], {
        incomingPendingData,
      });

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('warns that an option submitted to a decision nobody paused is ignored', async () => {
      const { context } = contextFor(
        quantified('any'),
        [perRecordRead(2, [{ id: 1, pep: true }])],
        { incomingPendingData: { selectedOption: 'Review' } },
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
      expect(context.logger).toHaveBeenCalledWith(
        'Warn',
        'Ignoring a submitted option: this decision is evaluated from its conditions',
        expect.objectContaining({ stepIndex: 0 }),
      );
    });

    it("completes a paused decision with the operator's choice of branch", async () => {
      const paused = {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [],
          unchecked: ['2'],
          evaluatedAt: '2026-10-20T10:00:00.000Z',
          timezone: 'UTC',
        },
      } as unknown as StepExecutionData;
      const { context, runStore } = contextFor(
        quantified('any'),
        [
          paused,
          perRecordRead(2, [
            { id: 1, pep: false },
            { id: 2, skipped: true },
          ]),
        ],
        { incomingPendingData: { selectedOption: 'Escalate' } },
      );

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [],
          unchecked: ['2'],
          evaluatedAt: '2026-10-20T10:00:00.000Z',
          timezone: 'UTC',
          selectedOption: 'Escalate',
          usedFallback: false,
          selectedBy: 'operator',
        },
        executionResult: { answer: 'Escalate' },
      });
    });

    it("keeps the operator's choice when a completed decision is dispatched again", async () => {
      const completed = {
        type: 'condition',
        stepIndex: 0,
        executionParams: {
          evaluations: [],
          unchecked: ['2'],
          evaluatedAt: 't',
          timezone: 'UTC',
          selectedOption: 'Escalate',
          usedFallback: false,
          selectedBy: 'operator',
        },
        executionResult: { answer: 'Escalate' },
      } as unknown as StepExecutionData;
      const { context, runStore } = contextFor(quantified('any'), [
        completed,
        perRecordRead(2, [
          { id: 1, pep: false },
          { id: 2, skipped: true },
        ]),
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('stays paused when a paused decision is dispatched again without a choice', async () => {
      const paused = {
        type: 'condition',
        stepIndex: 0,
        executionParams: { evaluations: [], unchecked: ['2'], evaluatedAt: 't', timezone: 'UTC' },
      } as unknown as StepExecutionData;
      const { context, runStore } = contextFor(quantified('any'), [
        paused,
        perRecordRead(2, [
          { id: 1, pep: true },
          { id: 2, pep: true },
        ]),
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('fails as a configuration error when a condition reads per-record data without a quantifier', async () => {
      const { context } = contextFor(quantified(), [perRecordRead(2, [{ id: 1, pep: true }])]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ status: 'error', errorKind: 'configuration' });
    });

    it.each([
      [true, 'Approve'],
      [false, 'Escalate'],
    ])(
      'matches "none" over the one value of a single-record source read as %s → %s',
      async (pep, expectedOption) => {
        const { context } = contextFor(quantified('none'), [
          makeReadRecordExecution(2, [{ name: 'pep', displayName: 'PEP', value: pep }]),
        ]);

        const result = await new ConditionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'success',
          selectedOption: expectedOption,
        });
      },
    );

    it('evaluates a quantifier over the one value of a single-record source', async () => {
      const { context } = contextFor(quantified('every'), [
        makeReadRecordExecution(2, [{ name: 'pep', displayName: 'PEP', value: true }]),
      ]);

      const result = await new ConditionStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Escalate' });
    });
  });
});
