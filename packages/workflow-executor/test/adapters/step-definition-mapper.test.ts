import type {
  ServerCloseSubWorkflow,
  ServerStartSubWorkflow,
  ServerWorkflowCondition,
  ServerWorkflowEnd,
  ServerWorkflowEscalation,
  ServerWorkflowStep,
  ServerWorkflowTask,
  ServerWorkflowTransition,
} from '../../src/adapters/server-types';

import {
  ServerStepExecutionTypeEnum,
  ServerStepTypeEnum,
  ServerTaskTypeEnum,
} from '../../src/adapters/server-types';
import toStepDefinition from '../../src/adapters/step-definition-mapper';
import { InvalidStepDefinitionError, UnsupportedStepTypeError } from '../../src/errors';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

const defaultTransition: ServerWorkflowTransition = { stepId: 'next', buttonText: null };

function makeTask(
  overrides: Partial<ServerWorkflowTask> & {
    taskType?: ServerTaskTypeEnum | string;
  } = {},
): ServerWorkflowTask {
  return {
    type: ServerStepTypeEnum.Task,
    taskType: ServerTaskTypeEnum.GetData,
    title: 'Test task',
    prompt: 'Do something',
    executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
    automaticCompletion: false,
    outgoing: [defaultTransition],
    ...overrides,
  } as ServerWorkflowTask;
}

function makeCondition(
  outgoing: ServerWorkflowCondition['outgoing'],
  overrides: Partial<ServerWorkflowCondition> = {},
): ServerWorkflowCondition {
  return {
    type: ServerStepTypeEnum.Condition,
    title: 'Test condition',
    prompt: 'Choose one',
    executionType: ServerStepExecutionTypeEnum.FullyAutomated,
    automaticCompletion: false,
    outgoing,
    ...overrides,
  };
}

describe('toStepDefinition', () => {
  describe('task mapping', () => {
    it('should map task with get-data taskType to read-record', () => {
      const task = makeTask({ taskType: ServerTaskTypeEnum.GetData, prompt: 'read it' });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.ReadRecord,
        prompt: 'read it',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.FullyAutomated,
      });
    });

    it('should forward preRecordedArgs.selectedRecordStepId on a get-data task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.GetData,
        prompt: 'read it',
        preRecordedArgs: { selectedRecordStepId: 'load-1' },
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toMatchObject({
        type: StepType.ReadRecord,
        preRecordedArgs: { selectedRecordStepId: 'load-1' },
      });
    });

    it('should map task with update-data taskType to update-record', () => {
      const task = makeTask({ taskType: ServerTaskTypeEnum.UpdateData, prompt: 'update it' });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.UpdateRecord,
        prompt: 'update it',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('should forward preRecordedArgs on an update-data task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.UpdateData,
        prompt: 'update it',
        preRecordedArgs: { selectedRecordStepId: 'load-1', fieldName: 'status', value: 'active' },
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toMatchObject({
        type: StepType.UpdateRecord,
        preRecordedArgs: { selectedRecordStepId: 'load-1', fieldName: 'status', value: 'active' },
      });
    });

    it('should forward multi-field preRecordedArgs on an update-data task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.UpdateData,
        prompt: 'update it',
        preRecordedArgs: { fieldNames: ['status', 'age'], values: { status: 'active', age: 7 } },
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toMatchObject({
        type: StepType.UpdateRecord,
        preRecordedArgs: { fieldNames: ['status', 'age'], values: { status: 'active', age: 7 } },
      });
    });

    it('should map task with trigger-action taskType to trigger-action', () => {
      const task = makeTask({ taskType: ServerTaskTypeEnum.TriggerAction, prompt: 'trigger it' });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.TriggerAction,
        prompt: 'trigger it',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('should forward runsOnAllRecords on a trigger-action task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        preRecordedArgs: {
          selectedRecordStepId: 'load-1',
          actionName: 'refund',
          runsOnAllRecords: true,
        },
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toMatchObject({
        type: StepType.TriggerAction,
        preRecordedArgs: {
          selectedRecordStepId: 'load-1',
          actionName: 'refund',
          runsOnAllRecords: true,
        },
      });
    });

    it('should throw InvalidStepDefinitionError when runsOnAllRecords is not a boolean', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        preRecordedArgs: {
          selectedRecordStepId: 'load-1',
          actionName: 'refund',
          runsOnAllRecords: 'yes',
        },
      } as unknown as Partial<ServerWorkflowTask>);

      expect(() => toStepDefinition(task)).toThrow(InvalidStepDefinitionError);
    });

    it('should carry the approval outcomes of a trigger-action task saved with both branches', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        approvalOutcomes: true,
        outgoing: [
          { stepId: 'blocked', buttonText: 'approved', answer: 'approved' },
          { stepId: 'kept', buttonText: 'rejected', answer: 'rejected' },
        ],
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toEqual(
        expect.objectContaining({ type: StepType.TriggerAction, approvalOutcomes: true }),
      );
    });

    it('should keep a trigger-action task the editor saved without branches', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        approvalOutcomes: false,
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toEqual(
        expect.objectContaining({ type: StepType.TriggerAction, approvalOutcomes: false }),
      );
    });

    it('should leave approval outcomes off a trigger-action task the server sends as null', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        approvalOutcomes: null,
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toEqual({
        type: StepType.TriggerAction,
        prompt: 'Do something',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('should map task with load-related-record taskType to load-related-record', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.LoadRelatedRecord,
        prompt: 'load it',
      });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.LoadRelatedRecord,
        prompt: 'load it',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('should map task with mcp-server taskType to mcp and include mcpServerId', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.McpServer,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
      });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.Mcp,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('forwards allowedTools on an mcp-server task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.McpServer,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
        allowedTools: ['search_pages', 'get_page'],
      });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.Mcp,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
        allowedTools: ['search_pages', 'get_page'],
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('maps a null allowedTools on an mcp-server task to an absent allow-list', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.McpServer,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
        allowedTools: null,
      });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.Mcp,
        prompt: 'run mcp',
        mcpServerId: 'mcp-abc',
        title: 'Test task',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it.each([
      ['a string', 'search_pages'],
      ['a non-string entry', ['search_pages', 42]],
      ['an object', { search_pages: true }],
    ])(
      'throws InvalidStepDefinitionError when allowedTools is %s rather than allowing every tool',
      (_label, allowedTools) => {
        const task = makeTask({
          taskType: ServerTaskTypeEnum.McpServer,
          mcpServerId: 'mcp-abc',
          allowedTools,
        } as Partial<ServerWorkflowTask>);

        expect(() => toStepDefinition(task)).toThrow(InvalidStepDefinitionError);
      },
    );

    it('rejects an mcp-server task missing mcpServerId at the zod boundary', () => {
      const task = makeTask({ taskType: ServerTaskTypeEnum.McpServer, prompt: 'run mcp' });

      expect(() => toStepDefinition(task)).toThrow(InvalidStepDefinitionError);
    });

    it('should map task with guideline taskType to guidance', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        prompt: 'guide them',
        executionType: ServerStepExecutionTypeEnum.Manual,
      });

      expect(toStepDefinition(task)).toEqual({
        type: StepType.Guidance,
        prompt: 'guide them',
        title: 'Test task',
        executionType: StepExecutionMode.Manual,
      });
    });

    it.each([
      ServerStepExecutionTypeEnum.Manual,
      ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      ServerStepExecutionTypeEnum.FullyAutomated,
    ])('maps a guideline task with executionType=%s through verbatim', executionType => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        prompt: 'guide',
        executionType,
      });

      expect(toStepDefinition(task)).toMatchObject({ type: StepType.Guidance, executionType });
    });

    it('maps a choice guideline task with its input type and options', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        prompt: 'Which documents are missing?',
        executionType: ServerStepExecutionTypeEnum.FullyAutomated,
        completionType: 'user-input',
        inputType: 'multiple-choice',
        options: [
          { id: 'opt-passport', label: 'Passport', color: '#00ff00' },
          { id: 'opt-rib', label: 'RIB', color: null },
        ],
      } as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task)).toEqual({
        type: StepType.Guidance,
        prompt: 'Which documents are missing?',
        title: 'Test task',
        executionType: StepExecutionMode.FullyAutomated,
        inputType: 'multiple-choice',
        options: [
          { id: 'opt-passport', label: 'Passport', color: '#00ff00' },
          { id: 'opt-rib', label: 'RIB', color: undefined },
        ],
      });
    });

    it('rejects a choice guideline task without options at the zod boundary', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        completionType: 'user-input',
        inputType: 'single-choice',
        options: null,
      } as Partial<ServerWorkflowTask>);

      expect(() => toStepDefinition(task)).toThrow(
        new InvalidStepDefinitionError('options: a single-choice step needs at least one option'),
      );
    });

    it('ignores the input type and options of a simple completion guideline task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        completionType: 'simple',
        inputType: 'single-choice',
        options: [{ id: 'opt-rib', label: 'RIB' }],
      } as Partial<ServerWorkflowTask>);

      const step = toStepDefinition(task);

      expect(step).toMatchObject({ type: StepType.Guidance });
      expect(step).not.toHaveProperty('inputType', expect.anything());
      expect(step).not.toHaveProperty('options', expect.anything());
    });

    it('ignores the options left on a free-text guideline task', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        completionType: 'user-input',
        inputType: 'free-text',
        options: [{ id: 'opt-1', label: '' }],
      } as Partial<ServerWorkflowTask>);

      const step = toStepDefinition(task);

      expect(step).toMatchObject({ type: StepType.Guidance, inputType: 'free-text' });
      expect(step).not.toHaveProperty('options', expect.anything());
    });

    it('runs a guidance step with an unknown input type as free text and warns', () => {
      const logger = jest.fn();
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        prompt: 'guide',
        completionType: 'user-input',
        inputType: 'date',
        options: [{ id: 'opt-1', label: 'One' }],
      } as unknown as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task, { logger })).toEqual({
        type: StepType.Guidance,
        prompt: 'guide',
        title: 'Test task',
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        inputType: undefined,
        options: undefined,
      });
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'guidance: unknown input type, running the step as free text',
        { inputType: 'date' },
      );
    });

    it('does not warn about a known guidance input type', () => {
      const logger = jest.fn();
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        completionType: 'user-input',
        inputType: 'free-text',
      } as Partial<ServerWorkflowTask>);

      toStepDefinition(task, { logger });

      expect(logger).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown input type', { inputType: 'date' }],
      ['options it refuses', { inputType: 'single-choice', options: [{ id: 'opt-1', label: '' }] }],
    ])('reads a history guidance step with %s as free text', (_, fields) => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.Guideline,
        prompt: 'guide',
        completionType: 'user-input',
        ...fields,
      } as unknown as Partial<ServerWorkflowTask>);

      expect(toStepDefinition(task, { fromHistory: true })).toEqual({
        type: StepType.Guidance,
        prompt: 'guide',
        title: 'Test task',
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        inputType: undefined,
        options: undefined,
      });
    });

    it('defaults a guideline task without executionType to manual', () => {
      const task = makeTask({ taskType: ServerTaskTypeEnum.Guideline, prompt: 'guide' });
      delete (task as { executionType?: unknown }).executionType;

      expect(toStepDefinition(task)).toMatchObject({ executionType: StepExecutionMode.Manual });
    });

    it('should preserve executionType=fully-automated', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.GetData,
        executionType: ServerStepExecutionTypeEnum.FullyAutomated,
      });

      expect(toStepDefinition(task)).toMatchObject({
        executionType: ServerStepExecutionTypeEnum.FullyAutomated,
      });
    });

    it('should preserve executionType=automated-with-confirmation', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.UpdateData,
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });

      expect(toStepDefinition(task)).toMatchObject({
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
      });
    });

    it('preserves executionType=manual on a trigger-action task — no silent coercion', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.TriggerAction,
        executionType: ServerStepExecutionTypeEnum.Manual,
      });

      // Previously the trigger schema's `.catch(AutomatedWithConfirmation)` would have coerced
      // `manual` into AI-assisted — opting the builder back into AI prefill against their choice.
      expect(toStepDefinition(task)).toMatchObject({
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.Manual,
      });
    });

    // Casts through `as` because the orchestrator types forbid this combination — the runtime
    // normalization is a defensive safety net for wire data the server should not emit.
    it('should silently fall back to default when executionType is unsupported for the step type', () => {
      const task = makeTask({
        taskType: ServerTaskTypeEnum.GetData,
        executionType:
          ServerStepExecutionTypeEnum.Manual as ServerStepExecutionTypeEnum.FullyAutomated,
      });

      expect(toStepDefinition(task)).toMatchObject({
        executionType: StepExecutionMode.FullyAutomated,
      });
    });

    it('should fallback to default executionType when undefined on the server step', () => {
      // Strip executionType so the mapper does not forward it (real-world legacy step).
      const task = makeTask({ taskType: ServerTaskTypeEnum.GetData });
      delete (task as { executionType?: unknown }).executionType;

      expect(toStepDefinition(task)).toMatchObject({
        executionType: StepExecutionMode.FullyAutomated,
      });
    });

    it('should throw InvalidStepDefinitionError for unknown taskType', () => {
      const task = makeTask({ taskType: 'unknown-task' as ServerTaskTypeEnum });

      expect(() => toStepDefinition(task)).toThrow(InvalidStepDefinitionError);
      expect(() => toStepDefinition(task)).toThrow('Unknown taskType: "unknown-task"');
    });
  });

  describe('condition mapping', () => {
    it('should map condition with answer transitions to options', () => {
      const condition = makeCondition([
        { stepId: 's1', buttonText: null, answer: 'Yes' },
        { stepId: 's2', buttonText: null, answer: 'No' },
      ]);

      expect(toStepDefinition(condition)).toEqual({
        type: StepType.Condition,
        prompt: 'Choose one',
        title: 'Test condition',
        options: ['Yes', 'No'],
        executionType: StepExecutionMode.FullyAutomated,
      });
    });

    it('should fall back to buttonText when answer is absent', () => {
      const condition = makeCondition([
        { stepId: 's1', buttonText: 'Approve' },
        { stepId: 's2', buttonText: 'Reject' },
      ]);

      expect(toStepDefinition(condition)).toEqual({
        type: StepType.Condition,
        prompt: 'Choose one',
        title: 'Test condition',
        options: ['Approve', 'Reject'],
        executionType: StepExecutionMode.FullyAutomated,
      });
    });

    it('should prefer answer over buttonText when both are present', () => {
      const condition = makeCondition([
        { stepId: 's1', buttonText: 'Btn1', answer: 'Answer1' },
        { stepId: 's2', buttonText: 'Btn2', answer: 'Answer2' },
      ]);

      expect(toStepDefinition(condition)).toMatchObject({
        options: ['Answer1', 'Answer2'],
      });
    });

    it('should preserve executionType=manual on condition steps', () => {
      const condition = makeCondition(
        [
          { stepId: 's1', buttonText: null, answer: 'Yes' },
          { stepId: 's2', buttonText: null, answer: 'No' },
        ],
        { executionType: ServerStepExecutionTypeEnum.Manual },
      );

      expect(toStepDefinition(condition)).toMatchObject({
        executionType: ServerStepExecutionTypeEnum.Manual,
      });
    });

    // 'deterministic' is now just another unknown mode: the wire contract dropped it.
    it.each(['not-a-mode', 'deterministic'])(
      'should throw InvalidStepDefinitionError for the unknown executionType "%s" instead of coercing to Full AI',
      executionType => {
        const condition = makeCondition(
          [
            { stepId: 's1', buttonText: null, answer: 'Yes' },
            { stepId: 's2', buttonText: null, answer: 'No' },
          ],
          { executionType: executionType as ServerWorkflowCondition['executionType'] },
        );

        expect(() => toStepDefinition(condition)).toThrow(InvalidStepDefinitionError);
        expect(() => toStepDefinition(condition)).toThrow(/executionType/);
      },
    );

    it('should forward preRecordedArgs on a manual condition', () => {
      const preRecordedArgs = {
        optionConditions: [
          {
            option: 'Yes',
            aggregator: 'and' as const,
            conditions: [
              { sourceStepId: 'get-data-1', fieldName: 'status', operator: 'equal', value: 'ok' },
            ],
          },
        ],
        fallbackOption: 'No',
      };
      const condition = makeCondition(
        [
          { stepId: 's1', buttonText: null, answer: 'Yes' },
          { stepId: 's2', buttonText: null, answer: 'No' },
        ],
        { executionType: ServerStepExecutionTypeEnum.Manual, preRecordedArgs },
      );

      expect(toStepDefinition(condition)).toMatchObject({
        type: StepType.Condition,
        executionType: StepExecutionMode.Manual,
        options: ['Yes', 'No'],
        preRecordedArgs,
      });
    });

    it('should throw InvalidStepDefinitionError for malformed preRecordedArgs rather than dropping them', () => {
      const condition = makeCondition(
        [
          { stepId: 's1', buttonText: null, answer: 'Yes' },
          { stepId: 's2', buttonText: null, answer: 'No' },
        ],
        {
          executionType: ServerStepExecutionTypeEnum.Manual,
          preRecordedArgs: { optionConditions: [], fallbackOption: 'No' },
        },
      );

      expect(() => toStepDefinition(condition)).toThrow(InvalidStepDefinitionError);
      expect(() => toStepDefinition(condition)).toThrow(/optionConditions/);
    });

    it('should throw InvalidStepDefinitionError for a condition source type it does not know', () => {
      const condition = makeCondition(
        [
          { stepId: 's1', buttonText: null, answer: 'Yes' },
          { stepId: 's2', buttonText: null, answer: 'No' },
        ],
        {
          executionType: ServerStepExecutionTypeEnum.Manual,
          preRecordedArgs: {
            optionConditions: [
              {
                option: 'Yes',
                aggregator: 'and',
                conditions: [
                  {
                    sourceType: 'unknown-source',
                    sourceStepId: 'sub-workflow-1',
                    fieldName: 'end',
                    operator: 'equal',
                    value: 'end-1',
                  },
                ],
              },
            ],
            fallbackOption: 'No',
          },
        },
      );

      expect(() => toStepDefinition(condition)).toThrow(InvalidStepDefinitionError);
      expect(() => toStepDefinition(condition)).toThrow(/sourceType/);
    });

    it('should throw InvalidStepDefinitionError when fewer than 2 options', () => {
      const condition = makeCondition([{ stepId: 's1', buttonText: 'Only' }]);

      expect(() => toStepDefinition(condition)).toThrow(InvalidStepDefinitionError);
      expect(() => toStepDefinition(condition)).toThrow(
        'Condition step requires at least 2 options, got 1',
      );
    });

    it('should throw InvalidStepDefinitionError when outgoing is empty', () => {
      const condition = makeCondition([]);

      expect(() => toStepDefinition(condition)).toThrow(InvalidStepDefinitionError);
    });

    it('should filter out transitions with no answer and no buttonText', () => {
      const condition = makeCondition([
        { stepId: 's1', buttonText: null },
        { stepId: 's2', buttonText: 'Valid' },
        { stepId: 's3', buttonText: null, answer: 'AlsoValid' },
      ]);

      expect(toStepDefinition(condition)).toMatchObject({
        options: ['Valid', 'AlsoValid'],
      });
    });

    it('accepts a condition whose title and prompt are null (unnamed BPMN gateway)', () => {
      const condition = makeCondition(
        [
          { stepId: 's1', buttonText: 'Option A' },
          { stepId: 's2', buttonText: 'Option B' },
        ],
        { title: null, prompt: null },
      );

      expect(toStepDefinition(condition)).toMatchObject({
        type: 'condition',
        title: undefined,
        prompt: undefined,
        options: ['Option A', 'Option B'],
      });
    });
  });

  describe('null shared fields', () => {
    it('accepts a task whose title and prompt are null (serialized missing BPMN attributes)', () => {
      const task = makeTask({
        title: null,
        prompt: null,
      });

      expect(toStepDefinition(task)).toMatchObject({
        type: 'read-record',
        title: undefined,
        prompt: undefined,
      });
    });
  });

  describe('unsupported step types', () => {
    it('should throw UnsupportedStepTypeError for end', () => {
      const step: ServerWorkflowEnd = {
        type: ServerStepTypeEnum.End,
        title: 'End',
        prompt: 'Done',
        executionType: ServerStepExecutionTypeEnum.Manual,
        automaticCompletion: false,
        outgoing: [],
      };

      expect(() => toStepDefinition(step)).toThrow(UnsupportedStepTypeError);
      expect(() => toStepDefinition(step)).toThrow(
        'Step type "end" is not supported by the executor',
      );
    });

    it('should throw UnsupportedStepTypeError for escalation', () => {
      const step: ServerWorkflowEscalation = {
        type: ServerStepTypeEnum.Escalation,
        title: 'Escalate',
        prompt: 'To whom',
        executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
        automaticCompletion: false,
        outgoing: [defaultTransition],
        inboxId: null,
      };

      expect(() => toStepDefinition(step)).toThrow(UnsupportedStepTypeError);
    });

    it('should throw UnsupportedStepTypeError for start-sub-workflow', () => {
      const step: ServerStartSubWorkflow = {
        type: ServerStepTypeEnum.StartSubWorkflow,
        title: 'Start sub',
        prompt: 'Run sub',
        executionType: ServerStepExecutionTypeEnum.Manual,
        automaticCompletion: false,
        outgoing: [defaultTransition],
        workflowId: 'sub-wf',
      };

      expect(() => toStepDefinition(step)).toThrow(UnsupportedStepTypeError);
    });

    it('should throw UnsupportedStepTypeError for close-sub-workflow', () => {
      const step: ServerCloseSubWorkflow = {
        type: ServerStepTypeEnum.CloseSubWorkflow,
        title: 'Close sub',
        executionType: ServerStepExecutionTypeEnum.Manual,
        automaticCompletion: false,
        outgoing: [defaultTransition],
        parentWorkflowId: null,
      };

      expect(() => toStepDefinition(step)).toThrow(UnsupportedStepTypeError);
    });
  });

  describe('unknown step types', () => {
    it('should throw InvalidStepDefinitionError for unknown type', () => {
      const step = { type: 'mystery', title: 'x' } as unknown as ServerWorkflowStep;

      expect(() => toStepDefinition(step)).toThrow(InvalidStepDefinitionError);
      expect(() => toStepDefinition(step)).toThrow('Unknown server step type: "mystery"');
    });
  });
});
