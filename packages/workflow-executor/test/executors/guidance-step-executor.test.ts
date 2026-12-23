import type { AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext } from '../../src/types/execution-context';
import type { RecordRef } from '../../src/types/validated/collection';
import type { GuidanceStepDefinition } from '../../src/types/validated/step-definition';
import type { GuidanceStepOutcome } from '../../src/types/validated/step-outcome';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import activityLogContext from './activity-log-context';
import AgentWithLog from '../../src/executors/agent-with-log';
import GuidanceStepExecutor from '../../src/executors/guidance-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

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

function makeMockModel(
  toolCallArgs?: Record<string, unknown>,
  toolName = 'submit_guidance_response',
) {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: toolCallArgs ? [{ name: toolName, args: toolCallArgs, id: 'call_1' }] : undefined,
  });
  const bindTools = jest.fn().mockReturnValue({ invoke });
  const model = { bindTools } as unknown as ExecutionContext['model'];

  return { model, bindTools, invoke };
}

function makeStep(overrides: Partial<GuidanceStepDefinition> = {}): GuidanceStepDefinition {
  return { type: StepType.Guidance, executionType: StepExecutionMode.Manual, ...overrides };
}

function makeRecordPorts() {
  const workflowPort = {
    getCollectionSchema: jest.fn().mockResolvedValue({
      collectionName: 'customers',
      collectionId: 'col-customers',
      collectionDisplayName: 'Customers',
      primaryKeyFields: ['id'],
      fields: [{ fieldName: 'firstName', displayName: 'First name', isRelationship: false }],
      actions: [],
    }),
  } as unknown as WorkflowPort;
  const agentPort = {
    getRecord: jest.fn().mockResolvedValue({ values: { firstName: 'Godfried' } }),
  } as unknown as AgentPort;

  return { workflowPort, agentPort };
}

function makeContext(
  overrides: Partial<ExecutionContext<GuidanceStepDefinition>> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext<GuidanceStepDefinition> {
  const runId = overrides.runId ?? 'run-1';
  const recordPorts = makeRecordPorts();
  const workflowPort = overrides.workflowPort ?? recordPorts.workflowPort;
  const schemaCache = new SchemaCache();

  const base: Omit<ExecutionContext<GuidanceStepDefinition>, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'guidance-1',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: {
      collectionName: 'customers',
      recordId: [1],
      stepIndex: 0,
    } as RecordRef,
    stepDefinition: makeStep(),
    model: {} as ExecutionContext['model'],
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
        agentPort: overrides.agentPort ?? recordPorts.agentPort,
        user: base.user,
        activityLogger,
      }),
  };
}

describe('GuidanceStepExecutor', () => {
  describe('submit path (front POST)', () => {
    it('saves executionResult and returns success when incomingPendingData has valid userInput', async () => {
      const runStore = makeMockRunStore();

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          incomingPendingData: { userInput: 'Please proceed with option A' },
        }),
      );
      const result = await executor.execute();

      const outcome = result.stepOutcome as GuidanceStepOutcome;
      expect(outcome.type).toBe('guidance');
      expect(outcome.status).toBe('success');
      expect(outcome.stepId).toBe('guidance-1');
      expect(outcome.stepIndex).toBe(0);

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: 'Please proceed with option A' },
      });
    });

    it('saves empty string and returns success when userInput is empty', async () => {
      const runStore = makeMockRunStore();

      const executor = new GuidanceStepExecutor(
        makeContext({ runStore, incomingPendingData: { userInput: '' } }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: '' },
      });
    });

    it('saves empty string and returns success when userInput is absent', async () => {
      const runStore = makeMockRunStore();

      const executor = new GuidanceStepExecutor(makeContext({ runStore, incomingPendingData: {} }));
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: '' },
      });
    });

    it('processes the submission without calling the AI even in an AI mode', async () => {
      const runStore = makeMockRunStore();
      const { model, bindTools } = makeMockModel({ response: 'unused' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
          incomingPendingData: { userInput: 'human answer' },
        }),
      );
      await executor.execute();

      expect(bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: 'human answer' },
      });
    });
  });

  describe('executionType=Manual', () => {
    it('returns awaiting-input and never calls the AI', async () => {
      const runStore = makeMockRunStore();
      const { model, bindTools } = makeMockModel({ response: 'unused' });

      const executor = new GuidanceStepExecutor(makeContext({ runStore, model }));
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('executionType=AutomatedWithConfirmation (AI-assisted)', () => {
    it('saves the AI draft as pendingData with aiGenerated and returns awaiting-input', async () => {
      const runStore = makeMockRunStore();
      const { model } = makeMockModel({ response: 'Drafted answer from the AI' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            prompt: 'Summarize the situation',
          }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { userInput: 'Drafted answer from the AI', aiGenerated: true },
      });
    });

    it('saves an HTML draft unchanged, so the run view shows it formatted', async () => {
      const runStore = makeMockRunStore();
      const draft = '<p>Dear <strong>Ms Smith</strong>,</p><ul><li>Refund sent</li></ul>';
      const { model } = makeMockModel({ response: draft });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            prompt: 'Write the email to the customer',
          }),
        }),
      );
      await executor.execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { userInput: draft, aiGenerated: true },
      });
    });

    it('asks the AI for HTML limited to the run view tags, and plain text when formatting is forbidden', async () => {
      const { model, invoke } = makeMockModel({ response: 'answer' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      await executor.execute();

      const messages = invoke.mock.calls[0][0] as { content: string }[];
      const allContent = messages.map(m => m.content).join('\n');
      expect(allContent).toContain('Wrap every paragraph in <p>');
      expect(allContent).toContain(
        '<a href="...">, <h1>, <h2>, <h3>, <ul>, <ol>, <li> and <blockquote>.',
      );
      expect(allContent).toContain('plain text with no HTML tag at all');
      expect(allContent).not.toContain('Plain text only');
    });

    it('sends the step prompt and workflow context to the AI', async () => {
      const { model, bindTools, invoke } = makeMockModel({ response: 'answer' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          model,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            prompt: 'Summarize the customer situation',
          }),
        }),
      );
      await executor.execute();

      expect(bindTools).toHaveBeenCalledWith(
        [expect.objectContaining({ name: 'submit_guidance_response' })],
        { tool_choice: 'any' },
      );
      const messages = invoke.mock.calls[0][0] as { content: string }[];
      const allContent = messages.map(m => m.content).join('\n');
      expect(allContent).toContain('Summarize the customer situation');
    });

    it('grounds the AI in the trigger record field values', async () => {
      const { model, invoke } = makeMockModel({ response: 'answer' });
      const schema = {
        collectionName: 'customers',
        collectionId: 'col-customers',
        collectionDisplayName: 'Customers',
        primaryKeyFields: ['id'],
        fields: [
          { fieldName: 'firstName', displayName: 'First name', isRelationship: false },
          { fieldName: 'lastName', displayName: 'Last name', isRelationship: false },
          { fieldName: 'orders', displayName: 'Orders', isRelationship: true },
        ],
        actions: [],
      };
      const workflowPort = {
        getCollectionSchema: jest.fn().mockResolvedValue(schema),
      } as unknown as WorkflowPort;
      const agentPort = {
        getRecord: jest.fn().mockResolvedValue({
          values: { firstName: 'Godfried', lastName: 'Kunstmann', orders: null },
        }),
      } as unknown as AgentPort;

      const executor = new GuidanceStepExecutor(
        makeContext({
          model,
          workflowPort,
          agentPort,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            prompt: 'Summarize the account holder',
          }),
        }),
      );
      await executor.execute();

      // Only non-relation fields are fetched for the trigger record.
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          collection: 'customers',
          id: [1],
          fields: ['firstName', 'lastName'],
        }),
        expect.anything(),
        expect.anything(),
      );
      const allContent = (invoke.mock.calls[0][0] as { content: string }[])
        .map(m => m.content)
        .join('\n');
      // The record values reach the model (regression guard for the "uses operator name" bug).
      expect(allContent).toContain('Godfried');
      expect(allContent).toContain('Kunstmann');
    });

    it('keeps the trigger record grounding when one field value is not JSON-serializable', async () => {
      const { model, invoke } = makeMockModel({ response: 'answer' });
      const schema = {
        collectionName: 'customers',
        collectionId: 'col-customers',
        collectionDisplayName: 'Customers',
        primaryKeyFields: ['id'],
        fields: [
          { fieldName: 'firstName', displayName: 'First name', isRelationship: false },
          { fieldName: 'balance', displayName: 'Balance', isRelationship: false },
        ],
        actions: [],
      };
      const workflowPort = {
        getCollectionSchema: jest.fn().mockResolvedValue(schema),
      } as unknown as WorkflowPort;
      const agentPort = {
        getRecord: jest.fn().mockResolvedValue({
          values: { firstName: 'Godfried', balance: BigInt(9007199254740993n) },
        }),
      } as unknown as AgentPort;

      const executor = new GuidanceStepExecutor(
        makeContext({
          model,
          workflowPort,
          agentPort,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.AutomatedWithConfirmation,
            prompt: 'Summarize the account holder',
          }),
        }),
      );
      await executor.execute();

      const allContent = (invoke.mock.calls[0][0] as { content: string }[])
        .map(m => m.content)
        .join('\n');
      expect(allContent).toContain('Godfried');
      expect(allContent).toContain('9007199254740993');
    });

    it('does not regenerate the draft when a pending execution already exists (re-dispatch)', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'guidance',
            stepIndex: 0,
            pendingData: { userInput: 'earlier draft', aiGenerated: true },
          },
        ]),
      });
      const { model, bindTools } = makeMockModel({ response: 'new draft' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('degrades to manual with the ai-unavailable reason when the AI call fails', async () => {
      const runStore = makeMockRunStore();
      const invoke = jest.fn().mockRejectedValue(new Error('AI provider down'));
      const model = {
        bindTools: jest.fn().mockReturnValue({ invoke }),
      } as unknown as ExecutionContext['model'];

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { aiFallback: { reason: 'ai-unavailable' } },
      });
    });

    it('opens an empty field (degrade, no badge) when the AI returns a whitespace-only draft', async () => {
      const runStore = makeMockRunStore();
      const { model } = makeMockModel({ response: '   ' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { aiFallback: { reason: 'no-usable-answer' } },
      });
    });

    it('degrades to manual when the AI returns a non-string response (no TypeError)', async () => {
      const runStore = makeMockRunStore();
      // A malformed tool arg (not a string) — the tool arg is not runtime-validated against its schema.
      const { model } = makeMockModel({ response: 123 });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { aiFallback: { reason: 'no-usable-answer' } },
      });
    });

    it('does not retry the AI on re-dispatch after a degrade', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'guidance',
            stepIndex: 0,
            pendingData: { aiFallback: { reason: 'ai-unavailable' } },
          },
        ]),
      });
      const { model, bindTools } = makeMockModel({ response: 'new draft' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.AutomatedWithConfirmation }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('executionType=FullyAutomated (Full AI)', () => {
    it('saves the AI response as executionResult with generatedByAi and returns success without pausing', async () => {
      const runStore = makeMockRunStore();
      const { model } = makeMockModel({ response: 'Auto-written summary' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.FullyAutomated,
            prompt: 'Write a summary',
          }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: 'Auto-written summary', generatedByAi: true },
      });
    });

    it('uses the step title as instructions when the prompt is empty', async () => {
      const { model, invoke } = makeMockModel({ response: 'Auto-written summary' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          model,
          stepDefinition: makeStep({
            executionType: StepExecutionMode.FullyAutomated,
            prompt: '',
            title: 'Summarise the request',
          }),
        }),
      );
      await executor.execute();

      const messages = invoke.mock.calls[0][0] as { content: string }[];
      expect(messages[messages.length - 1].content).toBe(
        '**Step instructions**: Summarise the request',
      );
    });

    it('replays success without re-calling the AI when executionResult already exists', async () => {
      const runStore = makeMockRunStore({
        getStepExecutions: jest.fn().mockResolvedValue([
          {
            type: 'guidance',
            stepIndex: 0,
            executionResult: { userInput: 'done', generatedByAi: true },
          },
        ]),
      });
      const { model, bindTools } = makeMockModel({ response: 'new' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
      expect(bindTools).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });

    it('still answers in free text when the trigger record fails to load', async () => {
      const runStore = makeMockRunStore();
      const agentPort = {
        getRecord: jest.fn().mockRejectedValue(new Error('agent down')),
      } as unknown as AgentPort;
      const { model } = makeMockModel({ response: 'answer' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          agentPort,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
        }),
      );
      await executor.execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        executionResult: { userInput: 'answer', generatedByAi: true },
      });
    });

    it('degrades to manual awaiting-input on AI failure (run does not fail, step not skipped)', async () => {
      const runStore = makeMockRunStore();
      const invoke = jest.fn().mockRejectedValue(new Error('AI provider down'));
      const model = {
        bindTools: jest.fn().mockReturnValue({ invoke }),
      } as unknown as ExecutionContext['model'];

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { aiFallback: { reason: 'ai-unavailable' } },
      });
    });

    it('degrades to manual awaiting-input on an empty AI response', async () => {
      const runStore = makeMockRunStore();
      const { model } = makeMockModel({ response: '' });

      const executor = new GuidanceStepExecutor(
        makeContext({
          runStore,
          model,
          stepDefinition: makeStep({ executionType: StepExecutionMode.FullyAutomated }),
        }),
      );
      const result = await executor.execute();

      expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'guidance',
        stepIndex: 0,
        pendingData: { aiFallback: { reason: 'no-usable-answer' } },
      });
    });
  });

  describe('choice input', () => {
    const options = [
      { id: 'opt-passport', label: 'Passport' },
      { id: 'opt-rib', label: 'RIB' },
      { id: 'opt-none', label: 'None' },
    ];

    function makeChoiceStep(
      inputType: 'single-choice' | 'multiple-choice',
      overrides: Partial<GuidanceStepDefinition> = {},
    ): GuidanceStepDefinition {
      return makeStep({ inputType, options, prompt: 'Which documents are missing?', ...overrides });
    }

    function makeChoiceModel(args: Record<string, unknown>) {
      return makeMockModel(args, 'submit_guidance_choice');
    }

    describe('submit path (front POST)', () => {
      it('saves the selected options with their labels and returns success', async () => {
        const runStore = makeMockRunStore();

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            stepDefinition: makeChoiceStep('single-choice'),
            incomingPendingData: { selectedOptions: ['opt-rib'] },
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: { selectedOptions: [{ id: 'opt-rib', label: 'RIB' }] },
        });
      });

      it('saves several options of a multiple choice in the order the builder set', async () => {
        const runStore = makeMockRunStore();

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            stepDefinition: makeChoiceStep('multiple-choice'),
            incomingPendingData: { selectedOptions: ['opt-rib', 'opt-passport'] },
          }),
        );
        await executor.execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [
              { id: 'opt-passport', label: 'Passport' },
              { id: 'opt-rib', label: 'RIB' },
            ],
          },
        });
      });

      it('saves an operator submission on a Full AI step without the AI marks or an AI call', async () => {
        const runStore = makeMockRunStore();
        const { model, bindTools } = makeChoiceModel({
          reasoning: 'unused',
          optionIds: ['opt-rib'],
        });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
            incomingPendingData: { selectedOptions: ['opt-none'] },
          }),
        );
        await executor.execute();

        expect(bindTools).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: { selectedOptions: [{ id: 'opt-none', label: 'None' }] },
        });
      });

      it.each([
        [
          'an id that is not among the options',
          'single-choice',
          { selectedOptions: ['opt-unknown'] },
          "Invalid guidance input: 1 selected id(s) not among the step's options",
        ],
        [
          'more than one option on a single choice',
          'single-choice',
          { selectedOptions: ['opt-rib', 'opt-passport'] },
          'Invalid guidance input: a single-choice step takes one option',
        ],
        [
          'a text input on a choice step',
          'multiple-choice',
          { userInput: 'Passport' },
          'Invalid guidance input: a multiple-choice step takes selectedOptions',
        ],
        [
          'an empty selection',
          'multiple-choice',
          { selectedOptions: [] },
          'Invalid guidance input: Too small: expected array to have >=1 items',
        ],
      ] as const)('refuses %s', async (_, inputType, incomingPendingData, message) => {
        const runStore = makeMockRunStore();
        const logger = jest.fn();

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            logger,
            stepDefinition: makeChoiceStep(inputType),
            incomingPendingData,
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('error');
        expect(logger).toHaveBeenCalledWith('Error', message, expect.anything());
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });

      it('refuses selectedOptions on a free-text step', async () => {
        const runStore = makeMockRunStore();
        const logger = jest.fn();

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            logger,
            stepDefinition: makeStep({ inputType: 'free-text' }),
            incomingPendingData: { selectedOptions: ['opt-rib'] },
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('error');
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Invalid guidance input: this step takes no selectedOptions',
          expect.anything(),
        );
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });
    });

    describe('executionType=Manual', () => {
      it('waits for the submission without calling the AI', async () => {
        const runStore = makeMockRunStore();
        const { model, bindTools } = makeChoiceModel({ reasoning: 'r', optionIds: ['opt-rib'] });

        const executor = new GuidanceStepExecutor(
          makeContext({ runStore, model, stepDefinition: makeChoiceStep('single-choice') }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(bindTools).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });
    });

    describe('executionType=AutomatedWithConfirmation (AI-assisted)', () => {
      it('stores the AI suggestion and its reasoning as pendingData and waits for the operator', async () => {
        const runStore = makeMockRunStore();
        const { model } = makeChoiceModel({
          reasoning: ' Only the passport was uploaded. ',
          optionIds: ['opt-rib'],
        });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.AutomatedWithConfirmation,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          pendingData: {
            suggestedOptions: [{ id: 'opt-rib', label: 'RIB' }],
            aiGenerated: true,
            reasoning: 'Only the passport was uploaded.',
          },
        });
      });

      it('still suggests an option when the trigger record fails to load', async () => {
        const runStore = makeMockRunStore();
        const agentPort = {
          getRecord: jest.fn().mockRejectedValue(new Error('agent down')),
        } as unknown as AgentPort;
        const { model } = makeChoiceModel({ optionIds: ['opt-rib'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            agentPort,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.AutomatedWithConfirmation,
            }),
          }),
        );
        await executor.execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          pendingData: {
            suggestedOptions: [{ id: 'opt-rib', label: 'RIB' }],
            aiGenerated: true,
          },
        });
      });

      it('constrains the AI to the option ids and gives it their labels', async () => {
        const { model, bindTools, invoke } = makeChoiceModel({
          reasoning: 'r',
          optionIds: ['opt-rib'],
        });

        const executor = new GuidanceStepExecutor(
          makeContext({
            model,
            stepDefinition: makeChoiceStep('multiple-choice', {
              executionType: StepExecutionMode.AutomatedWithConfirmation,
            }),
          }),
        );
        await executor.execute();

        const tools = bindTools.mock.calls[0][0] as { name: string; schema: unknown }[];
        expect(tools).toHaveLength(1);
        expect(tools[0].name).toBe('submit_guidance_choice');
        const schema = tools[0].schema as {
          safeParse: (value: unknown) => { success: boolean };
        };
        expect(
          schema.safeParse({ reasoning: 'r', optionIds: ['opt-rib', 'opt-none'] }).success,
        ).toBe(true);
        expect(schema.safeParse({ reasoning: 'r', optionIds: ['Passport'] }).success).toBe(false);

        const allContent = (invoke.mock.calls[0][0] as { content: string }[])
          .map(m => m.content)
          .join('\n');
        expect(allContent).toContain('Which documents are missing?');
        expect(allContent).toContain('Choose every option that applies');
        expect(allContent).toContain('- id: "opt-passport", label: "Passport"');
        expect(allContent).toContain('- id: "opt-none", label: "None"');
      });

      it('allows the AI a single option on a single choice', async () => {
        const { model, bindTools, invoke } = makeChoiceModel({
          reasoning: 'r',
          optionIds: ['opt-rib'],
        });

        const executor = new GuidanceStepExecutor(
          makeContext({
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.AutomatedWithConfirmation,
            }),
          }),
        );
        await executor.execute();

        const schema = (bindTools.mock.calls[0][0] as { schema: unknown }[])[0].schema as {
          safeParse: (value: unknown) => { success: boolean };
        };
        expect(
          schema.safeParse({ reasoning: 'r', optionIds: ['opt-rib', 'opt-none'] }).success,
        ).toBe(false);
        const allContent = (invoke.mock.calls[0][0] as { content: string }[])
          .map(m => m.content)
          .join('\n');
        expect(allContent).toContain('Choose exactly one option');
      });

      it('does not re-run the AI on re-dispatch when a suggestion is stored', async () => {
        const runStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([
            {
              type: 'guidance',
              stepIndex: 0,
              pendingData: {
                suggestedOptions: [{ id: 'opt-rib', label: 'RIB' }],
                aiGenerated: true,
              },
            },
          ]),
        });
        const { model, bindTools } = makeChoiceModel({ reasoning: 'r', optionIds: ['opt-none'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.AutomatedWithConfirmation,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(bindTools).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });
    });

    describe('executionType=FullyAutomated (Full AI)', () => {
      it('stores the AI choice as executionResult with generatedByAi and its reasoning', async () => {
        const runStore = makeMockRunStore();
        const { model } = makeChoiceModel({
          reasoning: 'Neither document was uploaded.',
          optionIds: ['opt-rib', 'opt-passport'],
        });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('multiple-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [
              { id: 'opt-passport', label: 'Passport' },
              { id: 'opt-rib', label: 'RIB' },
            ],
            generatedByAi: true,
            reasoning: 'Neither document was uploaded.',
          },
        });
      });

      it.each([
        ['a bare id instead of a list', 'opt-rib', options],
        ['a number for a numeric option id', [2], [{ id: '2', label: 'RIB' }]],
      ])('saves the choice when the AI returns %s', async (_, optionIds, stepOptions) => {
        const runStore = makeMockRunStore();
        const { model } = makeChoiceModel({ optionIds });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
              options: stepOptions,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [stepOptions.find(option => option.label === 'RIB')],
            generatedByAi: true,
          },
        });
      });

      it('stores no reasoning when the AI gave none', async () => {
        const runStore = makeMockRunStore();
        const { model } = makeChoiceModel({ optionIds: ['opt-none'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        await executor.execute();

        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [{ id: 'opt-none', label: 'None' }],
            generatedByAi: true,
          },
        });
      });

      it.each([
        ['an option outside the step options', 'single-choice', { optionIds: ['Passport'] }],
        ['no option', 'multiple-choice', { optionIds: [] }],
        ['no optionIds at all', 'multiple-choice', { reasoning: 'unsure' }],
        ['two options on a single choice', 'single-choice', { optionIds: ['opt-rib', 'opt-none'] }],
      ] as const)('degrades to manual when the AI returns %s', async (_, inputType, args) => {
        const runStore = makeMockRunStore();
        const logger = jest.fn();
        const { model } = makeChoiceModel(args);

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            logger,
            model,
            stepDefinition: makeChoiceStep(inputType, {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          pendingData: { aiFallback: { reason: 'no-usable-answer' } },
        });
        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'guidance: AI choice not usable, degrading to manual',
          expect.objectContaining({
            error: expect.stringContaining('AI choice not usable:'),
          }),
        );
      });

      it('keeps the values the AI returned out of the degrade log', async () => {
        const logger = jest.fn();
        const { model } = makeChoiceModel({ optionIds: ['Jane Doe <jane@example.com>'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            logger,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        await executor.execute();

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'guidance: AI choice not usable, degrading to manual',
          expect.objectContaining({
            error: expect.stringContaining("1 selected id(s) not among the step's options"),
          }),
        );
        expect(JSON.stringify(logger.mock.calls)).not.toContain('jane@example.com');
      });

      it('logs a tool call the provider could not parse as an unavailable AI', async () => {
        const logger = jest.fn();
        const invoke = jest.fn().mockResolvedValue({
          tool_calls: [],
          invalid_tool_calls: [{ name: 'submit_guidance_choice', error: 'bad JSON', id: 'c1' }],
        });
        const model = {
          bindTools: jest.fn().mockReturnValue({ invoke }),
        } as unknown as ExecutionContext['model'];

        const executor = new GuidanceStepExecutor(
          makeContext({
            logger,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        await executor.execute();

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'guidance: AI unavailable, degrading to manual',
          expect.objectContaining({ error: expect.stringContaining('bad JSON') }),
        );
      });

      it('degrades to manual when the AI is unavailable', async () => {
        const runStore = makeMockRunStore();
        const logger = jest.fn();
        const invoke = jest.fn().mockRejectedValue(new Error('AI provider down'));
        const model = {
          bindTools: jest.fn().mockReturnValue({ invoke }),
        } as unknown as ExecutionContext['model'];

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            logger,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          pendingData: { aiFallback: { reason: 'ai-unavailable' } },
        });
        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'guidance: AI unavailable, degrading to manual',
          expect.objectContaining({ error: 'AI provider down' }),
        );
      });

      it('degrades to manual without calling the AI when the trigger record fails to load', async () => {
        const runStore = makeMockRunStore();
        const logger = jest.fn();
        const agentPort = {
          getRecord: jest.fn().mockRejectedValue(new Error('agent down')),
        } as unknown as AgentPort;
        const { model, bindTools } = makeChoiceModel({ optionIds: ['opt-rib'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            logger,
            agentPort,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('awaiting-input');
        expect(bindTools).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'guidance',
          stepIndex: 0,
          pendingData: { aiFallback: { reason: 'record-not-loaded' } },
        });
        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'guidance: trigger record not loaded, degrading to manual',
          expect.objectContaining({ runId: 'run-1', stepIndex: 0 }),
        );
      });

      it('fails the step instead of degrading when the provider refuses the model', async () => {
        const runStore = makeMockRunStore();
        const providerError = Object.assign(
          new Error('The provided model identifier is invalid.'),
          {
            name: 'ResourceNotFoundException',
          },
        );
        const invoke = jest.fn().mockRejectedValue(providerError);
        const model = {
          bindTools: jest.fn().mockReturnValue({ invoke }),
          model: 'unknown-model',
        } as unknown as ExecutionContext['model'];

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect(result.stepOutcome).toEqual(
          expect.objectContaining({
            status: 'error',
            errorKind: 'configuration',
            error: expect.stringContaining('"unknown-model" was refused by the provider'),
          }),
        );
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });

      it('uses the step title as instructions when the prompt is empty', async () => {
        const { model, invoke } = makeChoiceModel({ reasoning: 'r', optionIds: ['opt-rib'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
              prompt: '',
              title: 'Missing documents',
            }),
          }),
        );
        await executor.execute();

        const messages = invoke.mock.calls[0][0] as { content: string }[];
        expect(messages[messages.length - 1].content).toMatch(
          /^\*\*Step instructions\*\*: Missing documents\n/,
        );
      });

      it('does not re-run the AI on re-dispatch after a choice was stored', async () => {
        const runStore = makeMockRunStore({
          getStepExecutions: jest.fn().mockResolvedValue([
            {
              type: 'guidance',
              stepIndex: 0,
              executionResult: {
                selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
                generatedByAi: true,
              },
            },
          ]),
        });
        const { model, bindTools } = makeChoiceModel({ reasoning: 'r', optionIds: ['opt-none'] });

        const executor = new GuidanceStepExecutor(
          makeContext({
            runStore,
            model,
            stepDefinition: makeChoiceStep('single-choice', {
              executionType: StepExecutionMode.FullyAutomated,
            }),
          }),
        );
        const result = await executor.execute();

        expect((result.stepOutcome as GuidanceStepOutcome).status).toBe('success');
        expect(bindTools).not.toHaveBeenCalled();
        expect(runStore.saveStepExecution).not.toHaveBeenCalled();
      });
    });
  });
});

describe('GuidanceStepExecutor report to the orchestrator', () => {
  const options = [
    { id: 'opt-passport', label: 'Passport', color: '#00ff00' },
    { id: 'opt-rib', label: 'RIB' },
  ];

  function makeChoiceStep(overrides: Partial<GuidanceStepDefinition> = {}): GuidanceStepDefinition {
    return makeStep({
      inputType: 'multiple-choice',
      options,
      prompt: 'Which documents are missing?',
      ...overrides,
    });
  }

  const expectedOutcome = (overrides: Partial<GuidanceStepOutcome>): GuidanceStepOutcome => ({
    type: 'guidance',
    stepId: 'guidance-1',
    stepIndex: 0,
    status: 'success',
    ...overrides,
  });

  it('reports the options the operator submitted', async () => {
    const executor = new GuidanceStepExecutor(
      makeContext({
        stepDefinition: makeChoiceStep(),
        incomingPendingData: { selectedOptions: ['opt-rib', 'opt-passport'] },
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({
        selectedOptions: [
          { id: 'opt-passport', label: 'Passport' },
          { id: 'opt-rib', label: 'RIB' },
        ],
        generatedByAi: false,
      }),
    );
  });

  it('reports the options the operator confirmed after an AI suggestion', async () => {
    const runStore = makeMockRunStore({
      getStepExecutions: jest.fn().mockResolvedValue([
        {
          type: 'guidance',
          stepIndex: 0,
          pendingData: { suggestedOptions: [{ id: 'opt-rib', label: 'RIB' }], aiGenerated: true },
        },
      ]),
    });

    const executor = new GuidanceStepExecutor(
      makeContext({
        runStore,
        stepDefinition: makeChoiceStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
        }),
        incomingPendingData: { selectedOptions: ['opt-passport'] },
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({
        selectedOptions: [{ id: 'opt-passport', label: 'Passport' }],
        generatedByAi: false,
      }),
    );
  });

  it('reports the options a person chose when a Full AI step degraded to manual', async () => {
    const runStore = makeMockRunStore({
      getStepExecutions: jest.fn().mockResolvedValue([
        {
          type: 'guidance',
          stepIndex: 0,
          pendingData: { aiFallback: { reason: 'ai-unavailable' } },
        },
      ]),
    });

    const executor = new GuidanceStepExecutor(
      makeContext({
        runStore,
        stepDefinition: makeChoiceStep({ executionType: StepExecutionMode.FullyAutomated }),
        incomingPendingData: { selectedOptions: ['opt-rib'] },
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({ selectedOptions: [{ id: 'opt-rib', label: 'RIB' }], generatedByAi: false }),
    );
  });

  it('reports the options a Full AI step chose', async () => {
    const { model } = makeMockModel(
      { reasoning: 'Only the passport is missing.', optionIds: ['opt-passport'] },
      'submit_guidance_choice',
    );

    const executor = new GuidanceStepExecutor(
      makeContext({
        model,
        stepDefinition: makeChoiceStep({ executionType: StepExecutionMode.FullyAutomated }),
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({
        selectedOptions: [{ id: 'opt-passport', label: 'Passport' }],
        generatedByAi: true,
      }),
    );
  });

  it('reports the stored options again when a succeeded step is dispatched again', async () => {
    const runStore = makeMockRunStore({
      getStepExecutions: jest.fn().mockResolvedValue([
        {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
            generatedByAi: true,
            reasoning: 'Only the RIB is missing.',
          },
        },
      ]),
    });

    const executor = new GuidanceStepExecutor(
      makeContext({
        runStore,
        stepDefinition: makeChoiceStep({ executionType: StepExecutionMode.FullyAutomated }),
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({ selectedOptions: [{ id: 'opt-rib', label: 'RIB' }], generatedByAi: true }),
    );
  });

  it('reports a stored person choice again when a Manual step is dispatched again', async () => {
    const runStore = makeMockRunStore({
      getStepExecutions: jest.fn().mockResolvedValue([
        {
          type: 'guidance',
          stepIndex: 0,
          executionResult: { selectedOptions: [{ id: 'opt-rib', label: 'RIB' }] },
        },
      ]),
    });

    const executor = new GuidanceStepExecutor(
      makeContext({ runStore, stepDefinition: makeChoiceStep() }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(
      expectedOutcome({ selectedOptions: [{ id: 'opt-rib', label: 'RIB' }], generatedByAi: false }),
    );
  });

  it('reports no option while an AI suggestion waits for the operator', async () => {
    const { model } = makeMockModel(
      { reasoning: 'r', optionIds: ['opt-rib'] },
      'submit_guidance_choice',
    );

    const executor = new GuidanceStepExecutor(
      makeContext({
        model,
        stepDefinition: makeChoiceStep({
          executionType: StepExecutionMode.AutomatedWithConfirmation,
        }),
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(expectedOutcome({ status: 'awaiting-input' }));
  });

  it.each([
    ['a free-text submission', { userInput: 'Please proceed' }],
    ['a simple completion', {}],
  ])('reports nothing of %s', async (_, incomingPendingData) => {
    const executor = new GuidanceStepExecutor(makeContext({ incomingPendingData }));

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(expectedOutcome({}));
  });

  it('reports nothing of a free-text answer written by a Full AI step', async () => {
    const { model } = makeMockModel({ response: 'Auto-written summary' });

    const executor = new GuidanceStepExecutor(
      makeContext({
        model,
        stepDefinition: makeStep({
          executionType: StepExecutionMode.FullyAutomated,
          prompt: 'Write a summary',
        }),
      }),
    );

    const result = await executor.execute();

    expect(result.stepOutcome).toEqual(expectedOutcome({}));
  });
});
