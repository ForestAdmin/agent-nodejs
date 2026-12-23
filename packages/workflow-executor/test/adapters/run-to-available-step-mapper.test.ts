import type {
  ServerHydratedWorkflowRun,
  ServerStepHistory,
  ServerUserProfile,
  ServerWorkflowCondition,
  ServerWorkflowTask,
} from '../../src/adapters/server-types';
import type { CallScope } from '../../src/types/validated/execution';
import type { StepOutcome } from '../../src/types/validated/step-outcome';

import { z } from 'zod';

import toAvailableStepExecution from '../../src/adapters/run-to-available-step-mapper';
import {
  ServerStepExecutionTypeEnum,
  ServerStepTypeEnum,
  ServerTaskTypeEnum,
  ServerWorkflowTriggerType,
} from '../../src/adapters/server-types';
import toUpdateStepRequest from '../../src/adapters/step-outcome-to-update-step-mapper';
import { DomainValidationError, InvalidStepDefinitionError } from '../../src/errors';
import { TriggerType } from '../../src/types/validated/execution';
import { StepType } from '../../src/types/validated/step-definition';

const logger = jest.fn();

beforeEach(() => {
  logger.mockClear();
});

function makeTaskStepDef(
  overrides: Partial<ServerWorkflowTask> & {
    taskType?: ServerTaskTypeEnum | string;
  } = {},
): ServerWorkflowTask {
  return {
    type: ServerStepTypeEnum.Task,
    taskType: ServerTaskTypeEnum.GetData,
    title: 'Task',
    prompt: 'prompt',
    executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
    automaticCompletion: false,
    outgoing: [{ stepId: 'next', buttonText: null }],
    ...overrides,
  } as ServerWorkflowTask;
}

function makeConditionStepDef(
  overrides: Partial<ServerWorkflowCondition> = {},
): ServerWorkflowCondition {
  return {
    type: ServerStepTypeEnum.Condition,
    title: 'Decide',
    prompt: 'p',
    executionType: ServerStepExecutionTypeEnum.FullyAutomated,
    automaticCompletion: false,
    outgoing: [
      { stepId: 'a', buttonText: null, answer: 'Yes' },
      { stepId: 'b', buttonText: null, answer: 'No' },
    ],
    ...overrides,
  };
}

function makeStepHistory(overrides: Partial<ServerStepHistory> = {}): ServerStepHistory {
  return {
    stepName: 'step-a',
    stepIndex: 0,
    done: false,
    stepDefinition: makeTaskStepDef(),
    ...overrides,
  };
}

function makeRun(overrides: Partial<ServerHydratedWorkflowRun> = {}): ServerHydratedWorkflowRun {
  return {
    id: 42,
    workflowId: 'wf-1',
    collectionId: '11',
    collectionName: 'customers',
    selectedRecordId: '123',
    bpmnVersion: '1.0',
    userId: 7,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    renderingId: 3,
    runState: 'started',
    workflowHistory: [makeStepHistory()],
    userProfile: {
      id: 7,
      email: 'alban@forestadmin.com',
      firstName: 'Alban',
      lastName: 'Bertolini',
      team: 'team-a',
      renderingId: 3,
      role: 'admin',
      permissionLevel: 'admin',
      tags: { env: 'prod' },
      serverToken: 'test-forest-token',
    },
    ...overrides,
  };
}

describe('toAvailableStepExecution', () => {
  it('should map a run with a available step to a AvailableStepExecution', () => {
    const run = makeRun();

    const result = toAvailableStepExecution(run);

    expect(result).toEqual({
      runId: '42',
      stepId: 'step-a',
      stepIndex: 0,
      collectionId: '11',
      triggerType: TriggerType.Manual,
      baseRecordRef: {
        collectionName: 'customers',
        recordId: ['123'],
        stepIndex: 0,
      },
      stepDefinition: {
        type: StepType.ReadRecord,
        prompt: 'prompt',
        title: 'Task',
        executionType: ServerStepExecutionTypeEnum.FullyAutomated,
      },
      previousSteps: [],
      user: expect.objectContaining({ id: 7, email: 'alban@forestadmin.com' }),
      timezone: 'UTC',
    });
  });

  it('should forward the project timezone', () => {
    const result = toAvailableStepExecution(makeRun({ timezone: 'Europe/Paris' }));

    expect(result?.timezone).toBe('Europe/Paris');
  });

  it.each([null, undefined, '', 'Mars/Olympus'])(
    'should fall back to UTC when the timezone is %p',
    timezone => {
      const result = toAvailableStepExecution(makeRun({ timezone }));

      expect(result?.timezone).toBe('UTC');
    },
  );

  it('should forward the workflow name the orchestrator sends', () => {
    const result = toAvailableStepExecution(makeRun({ workflowName: 'Alert triage' }));

    expect(result?.workflowName).toBe('Alert triage');
  });

  it.each([null, undefined, ''])(
    'should leave the workflow name out when the orchestrator sends %p',
    workflowName => {
      const result = toAvailableStepExecution(makeRun({ workflowName }));

      expect(result).not.toHaveProperty('workflowName');
    },
  );

  it('should forward the run triggerType', () => {
    const run = makeRun({ triggerType: ServerWorkflowTriggerType.webhook });

    const result = toAvailableStepExecution(run);

    expect(result?.triggerType).toBe(TriggerType.Webhook);
  });

  it('should map an mcp-triggered run without failing validation', () => {
    const run = makeRun({ triggerType: ServerWorkflowTriggerType.mcp });

    const result = toAvailableStepExecution(run);

    expect(result?.triggerType).toBe(TriggerType.Mcp);
  });

  it('should default triggerType to manual when the orchestrator omits it', () => {
    const run = makeRun();
    delete run.triggerType;

    const result = toAvailableStepExecution(run);

    expect(result?.triggerType).toBe(TriggerType.Manual);
  });

  it('should stringify the numeric run id', () => {
    const run = makeRun({ id: 999 });

    const result = toAvailableStepExecution(run);

    expect(result?.runId).toBe('999');
  });

  it('should deserialize selectedRecordId into an array for baseRecordRef', () => {
    const run = makeRun({ selectedRecordId: 'rec-abc' });

    const result = toAvailableStepExecution(run);

    expect(result?.baseRecordRef.recordId).toEqual(['rec-abc']);
  });

  it('splits a pipe-separated selectedRecordId into a multi-element recordId array', () => {
    const run = makeRun({ selectedRecordId: 'pk1|pk2' });

    const result = toAvailableStepExecution(run);

    expect(result?.baseRecordRef.recordId).toEqual(['pk1', 'pk2']);
  });

  it('should return null when workflowHistory is empty', () => {
    const run = makeRun({ workflowHistory: [] });

    expect(toAvailableStepExecution(run)).toBeNull();
  });

  it('picks the last step — orchestrator is the source of truth for which step to execute', () => {
    const run = makeRun({
      workflowHistory: [
        makeStepHistory({ stepName: 's0', stepIndex: 0, done: true }),
        makeStepHistory({ stepName: 's1', stepIndex: 1, done: true }),
        makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
      ],
    });

    const result = toAvailableStepExecution(run);

    expect(result?.stepId).toBe('s2');
    expect(result?.stepIndex).toBe(2);
  });

  it('should forward executionType from the server to the guidance step definition', () => {
    const run = makeRun({
      workflowHistory: [
        makeStepHistory({
          stepDefinition: makeTaskStepDef({
            taskType: ServerTaskTypeEnum.Guideline,
            title: 'guidance',
            prompt: 'follow the guide',
            executionType: ServerStepExecutionTypeEnum.Manual,
          }),
        }),
      ],
    });

    const result = toAvailableStepExecution(run);

    expect(result?.stepDefinition).toEqual({
      type: StepType.Guidance,
      prompt: 'follow the guide',
      title: 'guidance',
      executionType: ServerStepExecutionTypeEnum.Manual,
    });
  });

  it('names the run and the step when the pending guidance step has an unknown input type', () => {
    const run = makeRun({
      workflowHistory: [
        makeStepHistory({
          stepName: 'task-1',
          stepIndex: 3,
          stepDefinition: makeTaskStepDef({
            taskType: ServerTaskTypeEnum.Guideline,
            completionType: 'user-input',
            inputType: 'date',
          } as unknown as Partial<ServerWorkflowTask>),
        }),
      ],
    });

    const result = toAvailableStepExecution(run, logger);

    expect(result?.stepDefinition).toMatchObject({ type: StepType.Guidance, inputType: undefined });
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'guidance: unknown input type, running the step as free text',
      { runId: '42', stepId: 'task-1', stepIndex: 3, inputType: 'date' },
    );
  });

  describe('carriesError', () => {
    it('marks the step dispatched while it still carries an error from its last report', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ context: { status: 'error', error: '1 of 3 records failed.' } }),
        ],
      });

      expect(toAvailableStepExecution(run)?.carriesError).toBe(true);
    });

    it.each([
      ['no context', undefined],
      ['an empty error', { error: '' }],
      ['an error cleared as null', { error: null }],
    ])('leaves the mark off a step with %s', (_label, context) => {
      const run = makeRun({ workflowHistory: [makeStepHistory({ context } as never)] });

      expect(toAvailableStepExecution(run)).not.toHaveProperty('carriesError');
    });
  });

  describe('approval requests of the pending step', () => {
    const triggerActionStepDef = () =>
      makeTaskStepDef({
        taskType: ServerTaskTypeEnum.TriggerAction,
        title: 'Block card',
        approvalOutcomes: true,
      } as Partial<ServerWorkflowTask>);

    it('should hand the replay the review state the server sent', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepDefinition: triggerActionStepDef(),
            context: {
              awaitingInputReason: 'pending-approval',
              approvalRequests: [
                { id: 12, status: 'rejected', approverId: 3 },
                { id: 13, status: 'pending', approverId: null },
                { id: 14, status: 'canceled', approverId: null },
              ],
            },
          }),
        ],
      });

      expect(toAvailableStepExecution(run)?.approvalRequests).toEqual([
        { id: '12', status: 'rejected', approverId: 3 },
        { id: '13', status: 'pending', approverId: null },
        { id: '14', status: 'canceled', approverId: null },
      ]);
    });

    it('should read a request without a known status as unknown rather than fail the run', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepDefinition: triggerActionStepDef(),
            context: { approvalRequests: [{ id: 12 }, { id: 13, status: 'archived' }, {}] },
          }),
        ],
      });

      expect(toAvailableStepExecution(run)?.approvalRequests).toEqual([{ id: '12' }, { id: '13' }]);
    });

    it('should hand none when the pending step waits for no request', () => {
      const run = makeRun({
        workflowHistory: [makeStepHistory({ stepDefinition: triggerActionStepDef() })],
      });

      expect(toAvailableStepExecution(run)).not.toHaveProperty('approvalRequests');
    });

    it('should carry the branch a previous Trigger Action step took', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 'block-card',
            stepIndex: 0,
            done: true,
            stepDefinition: triggerActionStepDef(),
            context: { status: 'success', selectedOption: 'rejected', approverId: 3 },
          }),
          makeStepHistory({ stepName: 'next', stepIndex: 1 }),
        ],
      });

      expect(toAvailableStepExecution(run)?.previousSteps[0].stepOutcome).toEqual({
        type: 'record',
        stepId: 'block-card',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'rejected',
      });
    });
  });

  describe('previousSteps', () => {
    it('marks a step a person completed by hand, and only that one', () => {
      const task = makeTaskStepDef({ taskType: ServerTaskTypeEnum.UpdateData, title: 't' });
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { manuallyCompleted: true },
            stepDefinition: task,
          }),
          makeStepHistory({
            stepName: 's1',
            stepIndex: 1,
            done: true,
            context: { status: 'success' },
            stepDefinition: task,
          }),
          makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
        ],
      });

      const steps = toAvailableStepExecution(run)?.previousSteps;

      expect(steps?.map(step => step.manuallyCompleted)).toEqual([true, undefined]);
    });

    it.each([
      [3, undefined],
      [0, true],
    ])(
      'reads a load completed by hand after reporting %i records as manuallyCompleted: %s',
      (loadedRecordCount, expected) => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({
              stepName: 's0',
              stepIndex: 0,
              done: true,
              context: { manuallyCompleted: true, loadedRecordCount },
              stepDefinition: makeTaskStepDef({
                taskType: ServerTaskTypeEnum.LoadRelatedRecord,
                title: 't',
              }),
            }),
            makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
          ],
        });

        const [load] = toAvailableStepExecution(run)?.previousSteps ?? [];

        expect(load.stepDefinition.type).toBe(StepType.LoadRelatedRecord);
        expect(load.manuallyCompleted).toBe(expected);
      },
    );

    it('should include done steps preceding the available step', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { status: 'success' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.UpdateData,
              title: 't',
            }),
          }),
          makeStepHistory({
            stepName: 's1',
            stepIndex: 1,
            done: true,
            context: { status: 'success', selectedOption: 'Yes' },
            stepDefinition: makeConditionStepDef({ title: 'c' }),
          }),
          makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps).toHaveLength(2);
      expect(result?.previousSteps[1].stepOutcome).toEqual({
        type: 'condition',
        status: 'success',
        selectedOption: 'Yes',
        stepId: 's1',
        stepIndex: 1,
      });
    });

    it('should default to success status when context is empty (legacy frontend data)', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { legacyData: 'from-frontend' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.UpdateData,
              title: 't',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'record',
        stepId: 's0',
        stepIndex: 0,
        status: 'success',
      });
    });

    it('should not leak arbitrary context fields into the step outcome', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: {
              status: 'success',
              aiReasoning: 'SECRET',
              clientData: { foo: 'bar' },
            },
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).not.toHaveProperty('aiReasoning');
      expect(result?.previousSteps[0].stepOutcome).not.toHaveProperty('clientData');
    });

    it('should propagate error status and message', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { status: 'error', error: 'Something failed' },
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'record',
        stepId: 's0',
        stepIndex: 0,
        status: 'error',
        error: 'Something failed',
      });
    });

    it('should map guidance step outcome with success status', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { status: 'success' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.Guideline,
              title: 'Guide',
              prompt: 'Please review',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'guidance',
        stepId: 's0',
        stepIndex: 0,
        status: 'success',
      });
    });

    it.each([
      [
        'the selected options and who picked them',
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB' }], generatedByAi: true },
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB' }], generatedByAi: true },
      ],
      [
        'the selected options without an unknown author',
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB' }], generatedByAi: 'yes' },
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB' }] },
      ],
      [
        'the selected options without their unknown keys',
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB', color: 'red' }] },
        { status: 'success', selectedOptions: [{ id: 'a', label: 'RIB' }] },
      ],
      [
        'no selection when the options are malformed',
        { status: 'success', selectedOptions: [{ id: 'a' }], generatedByAi: true },
        { status: 'success' },
      ],
      [
        'no selection when the options are empty',
        { status: 'success', selectedOptions: [], generatedByAi: true },
        { status: 'success' },
      ],
      [
        'no selection on an error',
        { status: 'error', error: 'Failed', selectedOptions: [{ id: 'a', label: 'RIB' }] },
        { status: 'error', error: 'Failed' },
      ],
    ])('reads back from a guidance step %s', (_, context, expected) => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context,
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.Guideline,
              title: 'Guide',
              prompt: 'Which documents are missing?',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'guidance',
        stepId: 's0',
        stepIndex: 0,
        ...expected,
      });
    });

    it('should map guidance step outcome with error status', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { status: 'error', error: 'Guide failed' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.Guideline,
              title: 'Guide',
              prompt: 'Please review',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'guidance',
        stepId: 's0',
        stepIndex: 0,
        status: 'error',
        error: 'Guide failed',
      });
    });

    it('should map mcp step outcome', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            context: { status: 'success' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.McpServer,
              title: 'MCP',
              prompt: 'Run tool',
              mcpServerId: 'srv-1',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps[0].stepOutcome).toEqual({
        type: 'mcp',
        stepId: 's0',
        stepIndex: 0,
        status: 'success',
      });
    });

    it('should not include the pending step itself in previousSteps', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 's0', stepIndex: 0, done: true }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.stepId).toBe('s1');
      expect(result?.previousSteps).toHaveLength(1);
      expect(result?.previousSteps[0].stepOutcome.stepId).toBe('s0');
    });

    it.each([
      [
        'start-sub-workflow',
        {
          type: ServerStepTypeEnum.StartSubWorkflow,
          title: 't',
          prompt: 'p',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'x', buttonText: null }],
          workflowId: 'wf-2',
        },
      ],
      [
        'close-sub-workflow',
        {
          type: ServerStepTypeEnum.CloseSubWorkflow,
          title: 'Close',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'x', buttonText: null }],
          parentWorkflowId: null,
        },
      ],
      [
        'end',
        {
          type: ServerStepTypeEnum.End,
          title: 'End',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [],
        },
      ],
      [
        'escalation',
        {
          type: ServerStepTypeEnum.Escalation,
          title: 'Escalation',
          prompt: 'p',
          executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
          automaticCompletion: false,
          outgoing: [{ stepId: 'x', buttonText: null }],
          inboxId: null,
        },
      ],
    ])('should silently skip %s steps in history and not throw', (_, subWorkflowStep) => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            stepDefinition: subWorkflowStep as never,
          }),
          makeStepHistory({
            stepName: 's1',
            stepIndex: 1,
            done: true,
            context: { status: 'success' },
            stepDefinition: makeTaskStepDef({
              taskType: ServerTaskTypeEnum.Guideline,
              title: 't',
            }),
          }),
          makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.stepId).toBe('s2');
      expect(result?.previousSteps).toHaveLength(1);
      expect(result?.previousSteps[0].stepDefinition.type).toBe(StepType.Guidance);
    });

    it('should propagate InvalidStepDefinitionError thrown by a done history step with unknown taskType', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            stepDefinition: makeTaskStepDef({
              taskType: 'unknown-future-type' as ServerTaskTypeEnum,
              title: 't',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      expect(() => toAvailableStepExecution(run)).toThrow(InvalidStepDefinitionError);
    });

    describe('errorKind', () => {
      it('should read errorKind back from the step context', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({
              stepName: 's0',
              stepIndex: 0,
              done: true,
              context: { status: 'error', error: 'No records available', errorKind: 'operator' },
            }),
            makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps[0].stepOutcome).toEqual({
          type: 'record',
          stepId: 's0',
          stepIndex: 0,
          status: 'error',
          error: 'No records available',
          errorKind: 'operator',
        });
      });

      // `context` is free-form on the wire and this mapper zod-parses what it builds, so an
      // off-vocabulary kind must be dropped rather than fail the whole run.
      it.each(['user', 42, null])(
        'should drop the errorKind %p instead of failing the run',
        badKind => {
          const run = makeRun({
            workflowHistory: [
              makeStepHistory({
                stepName: 's0',
                stepIndex: 0,
                done: true,
                context: { status: 'error', error: 'No records available', errorKind: badKind },
              }),
              makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
            ],
          });

          const result = toAvailableStepExecution(run);

          expect(result?.previousSteps[0].stepOutcome).not.toHaveProperty('errorKind');
          expect(result?.previousSteps[0].stepOutcome.status).toBe('error');
        },
      );

      it.each(['2', -1, 1.5, null])(
        'should drop the errorSourceStepIndex %p instead of failing the run',
        badIndex => {
          const run = makeRun({
            workflowHistory: [
              makeStepHistory({
                stepName: 's0',
                stepIndex: 0,
                done: true,
                context: {
                  status: 'error',
                  error: 'No records available',
                  errorSourceStepIndex: badIndex,
                },
              }),
              makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
            ],
          });

          const result = toAvailableStepExecution(run);

          expect(result?.previousSteps[0].stepOutcome).not.toHaveProperty('errorSourceStepIndex');
          expect(result?.previousSteps[0].stepOutcome.status).toBe('error');
        },
      );

      // The two mappers are each other's inverse over `context`, and source index 0 is the case a
      // falsy-value check on either side would silently drop.
      it('should round trip errorKind and errorSourceStepIndex written by the forward mapper', () => {
        const reported: StepOutcome = {
          type: 'record',
          stepId: 's1',
          stepIndex: 1,
          status: 'error',
          error: 'The record no longer exists. It may have been deleted.',
          errorKind: 'operator',
          errorSourceStepIndex: 0,
        };
        const { stepUpdate } = toUpdateStepRequest('42', reported);
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({
              stepName: 's0',
              stepIndex: 0,
              done: true,
              context: { status: 'success' },
            }),
            makeStepHistory({
              stepName: 's1',
              stepIndex: 1,
              done: true,
              context: stepUpdate.attributes.context,
            }),
            makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps[1].stepOutcome).toEqual(reported);
      });
    });
  });

  describe('revision handling', () => {
    // Revision model (orchestrator): the pivot card is stamped revised:true, every step after
    // it is stamped cancelled:true, and clones of the still-valid card sub-steps are appended
    // at the tail with originalStepIndex chaining to the FIRST original. The live path is
    // filter(!revised && !cancelled).

    function makeClonedStepHistory(
      overrides: Partial<ServerStepHistory>,
      originalStepIndex: number,
    ): ServerStepHistory {
      return { ...makeStepHistory(overrides), originalStepIndex };
    }

    /**
     * Canonical single-revision scenario (sub B1 of card B revised):
     *   idx 0  trunk task        done                     ← live
     *   idx 1  card B            done, revised            ← pivot anchor (dead)
     *   idx 2  sub B1            done, cancelled          ← dead branch
     *   idx 3  card C            done, cancelled          ← dead branch
     *   idx 4  card B clone      done, originalStepIndex 1 ← live
     *   idx 5  sub B1 re-exec    pending                  ← current
     */
    function makeRevisedRun(): ServerHydratedWorkflowRun {
      return makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'trunk', stepIndex: 0, done: true }),
          makeStepHistory({ stepName: 'card-b', stepIndex: 1, done: true, revised: true }),
          makeStepHistory({ stepName: 'sub-b1', stepIndex: 2, done: true, cancelled: true }),
          makeStepHistory({ stepName: 'card-c', stepIndex: 3, done: true, cancelled: true }),
          makeClonedStepHistory({ stepName: 'card-b', stepIndex: 4, done: true }, 1),
          makeClonedStepHistory({ stepName: 'sub-b1', stepIndex: 5, done: false }, 2),
        ],
      });
    }

    it('excludes cancelled steps from previousSteps', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 's0', stepIndex: 0, done: true }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: true, cancelled: true }),
          makeStepHistory({ stepName: 's2', stepIndex: 2, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps).toHaveLength(1);
      expect(result?.previousSteps[0].stepOutcome.stepId).toBe('s0');
    });

    it('excludes the revised anchor while keeping its live clone', () => {
      const result = toAvailableStepExecution(makeRevisedRun());

      const indexes = result?.previousSteps.map(s => s.stepOutcome.stepIndex);
      expect(indexes).toEqual([0, 4]);
    });

    it('returns empty previousSteps when the entry point is revised', () => {
      // Entry-point revision: the pivot IS the first step, so nothing valid precedes the
      // re-execution — context must collapse to a clean slate.
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'entry', stepIndex: 0, done: true, revised: true }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: true, cancelled: true }),
          makeClonedStepHistory({ stepName: 'entry', stepIndex: 2, done: false }, 0),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps).toEqual([]);
    });

    it('does not attempt to map dead-branch steps (filtering precedes mapping)', () => {
      // A cancelled step with an unmappable definition must not fail the run — it is dead.
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepName: 's0',
            stepIndex: 0,
            done: true,
            cancelled: true,
            stepDefinition: makeTaskStepDef({
              taskType: 'unknown-future-type' as ServerTaskTypeEnum,
              title: 't',
            }),
          }),
          makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps).toEqual([]);
    });

    describe('originalStepIndex', () => {
      it('is absent for a step the executor ran itself (no revision)', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 's0', stepIndex: 0, done: true }),
            makeStepHistory({ stepName: 's1', stepIndex: 1, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps).toHaveLength(1);
        expect(result?.previousSteps[0]).not.toHaveProperty('originalStepIndex');
      });

      it('is set on a clone, pointing at the step it copies', () => {
        const result = toAvailableStepExecution(makeRevisedRun());

        // previousSteps = [trunk (ran, no original), card-b clone (copy of idx 1)]
        expect(result?.previousSteps[0]).not.toHaveProperty('originalStepIndex');
        expect(result?.previousSteps[1]).toEqual(
          expect.objectContaining({
            stepOutcome: expect.objectContaining({ stepIndex: 4 }),
            originalStepIndex: 1,
          }),
        );
      });
    });
  });

  describe('user mapping', () => {
    it('should map server userProfile to StepUser with null → empty string', () => {
      const profile: ServerUserProfile = {
        id: 5,
        email: 'nulls@test.com',
        firstName: null,
        lastName: null,
        team: null,
        renderingId: 2,
        role: null,
        permissionLevel: null,
        tags: {},
        serverToken: 'test-forest-token',
      };
      const run = makeRun({ userProfile: profile });

      const result = toAvailableStepExecution(run);

      expect(result?.user).toEqual({
        id: 5,
        email: 'nulls@test.com',
        firstName: '',
        lastName: '',
        team: '',
        renderingId: 2,
        role: '',
        permissionLevel: '',
        tags: {},
      });
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['NaN', Number.NaN],
      ['string', '3' as unknown as number],
    ])('should throw InvalidStepDefinitionError when renderingId is %s', (_label, badValue) => {
      const run = makeRun({
        userProfile: {
          id: 7,
          email: 'alban@forestadmin.com',
          firstName: 'Alban',
          lastName: 'Bertolini',
          team: 'team-a',
          renderingId: badValue as unknown as number,
          role: 'admin',
          permissionLevel: 'admin',
          tags: {},
          serverToken: 'test-forest-token',
        },
      });

      expect(() => toAvailableStepExecution(run)).toThrow(InvalidStepDefinitionError);
      expect(() => toAvailableStepExecution(run)).toThrow(/renderingId/);
    });

    it('should accept renderingId = 0 (valid finite number)', () => {
      const run = makeRun({
        userProfile: {
          id: 7,
          email: 'alban@forestadmin.com',
          firstName: 'Alban',
          lastName: 'Bertolini',
          team: 'team-a',
          renderingId: 0,
          role: 'admin',
          permissionLevel: 'admin',
          tags: {},
          serverToken: 'test-forest-token',
        },
      });

      const result = toAvailableStepExecution(run);

      expect(result?.user.renderingId).toBe(0);
    });
  });

  describe('error cases', () => {
    it('should throw InvalidStepDefinitionError when collectionName is null', () => {
      const run = makeRun({ collectionName: null });

      expect(() => toAvailableStepExecution(run)).toThrow(InvalidStepDefinitionError);
      expect(() => toAvailableStepExecution(run)).toThrow(
        'Run 42 has no collectionName — cannot build baseRecordRef',
      );
    });

    it('should throw InvalidStepDefinitionError when collectionId is empty', () => {
      const run = makeRun({ collectionId: '' });

      expect(() => toAvailableStepExecution(run)).toThrow(InvalidStepDefinitionError);
      expect(() => toAvailableStepExecution(run)).toThrow(
        'Run 42 has no collectionId — cannot build baseRecordRef',
      );
    });

    it('should throw InvalidStepDefinitionError when selectedRecordId is empty', () => {
      const run = makeRun({ selectedRecordId: '' });

      expect(() => toAvailableStepExecution(run)).toThrow(InvalidStepDefinitionError);
      expect(() => toAvailableStepExecution(run)).toThrow(
        'Run 42 has no selectedRecordId — cannot build baseRecordRef',
      );
    });

    it('should propagate mapper errors from toStepDefinition', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({
            stepDefinition: {
              type: ServerStepTypeEnum.End,
              title: 'End',
              executionType: ServerStepExecutionTypeEnum.Manual,
              automaticCompletion: false,
              outgoing: [],
            },
          }),
        ],
      });

      expect(() => toAvailableStepExecution(run)).toThrow();
    });

    it('should throw DomainValidationError when the mapper output violates a zod invariant (empty stepId)', () => {
      // Wire guards don't validate pending.stepName, but AvailableStepExecutionSchema requires
      // stepId.min(1). This exercises the actual parse path in the mapper.
      const run = makeRun({
        workflowHistory: [makeStepHistory({ stepName: '' })],
      });

      let caught: unknown;

      try {
        toAvailableStepExecution(run);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DomainValidationError);
      const domainErr = caught as DomainValidationError;
      expect(domainErr.issues.some(i => i.path === 'stepId')).toBe(true);
      expect(domainErr.userMessage).toMatch(/Internal validation error/);
    });

    it('should throw DomainValidationError when renderingId is not an integer (zod catches what wire finite check misses)', () => {
      // profile.renderingId = 0.5 passes toStepUser's finite() guard but fails zod's int() check.
      const run = makeRun({
        userProfile: {
          id: 7,
          email: 'a@b.c',
          firstName: 'A',
          lastName: 'B',
          team: 't',
          renderingId: 0.5,
          role: 'admin',
          permissionLevel: 'admin',
          tags: {},
          serverToken: 'tok',
        },
      });

      expect(() => toAvailableStepExecution(run)).toThrow(DomainValidationError);
    });

    it('should structure DomainValidationError.issues as { path, message } objects', () => {
      const zodError = new z.ZodError([
        {
          code: 'invalid_type',
          path: ['runId'],
          message: 'Expected string, received number',
          expected: 'string',
          input: 42,
        },
        {
          code: 'custom',
          path: ['user', 'renderingId'],
          message: 'Number must be finite',
          input: Number.POSITIVE_INFINITY,
        },
      ]);
      const err = new DomainValidationError(42, zodError);

      expect(err.issues).toHaveLength(2);
      expect(err.issues[0]).toEqual({ path: 'runId', message: 'Expected string, received number' });
      expect(err.issues[1]).toEqual({
        path: 'user.renderingId',
        message: 'Number must be finite',
      });
      expect(err.message).toContain('runId: Expected string, received number');
      expect(err.userMessage).toMatch(/Internal validation error/);
    });
  });

  // The mapper is a pure function of the payload, so it carries the pin and leaves the record
  // behind it to the executor, which has the run store.
  describe('sub-workflow call scope', () => {
    function makeStartSubWorkflowHistory(
      entry: Partial<ServerStepHistory>,
      call: { selectedRecordStepId?: unknown; calledWorkflowCollectionName?: unknown } = {},
    ): ServerStepHistory {
      const { selectedRecordStepId, calledWorkflowCollectionName } = call;

      return makeStepHistory({
        done: true,
        childrenWorkflowId: 'wf-child',
        ...entry,
        stepDefinition: {
          type: ServerStepTypeEnum.StartSubWorkflow,
          title: 'Call the sub-workflow',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'next', buttonText: null }],
          workflowId: 'wf-child',
          ...('selectedRecordStepId' in call && { preRecordedArgs: { selectedRecordStepId } }),
          ...('calledWorkflowCollectionName' in call && { calledWorkflowCollectionName }),
        } as never,
      });
    }

    function makeCloseSubWorkflowHistory(entry: Partial<ServerStepHistory>): ServerStepHistory {
      return makeStepHistory({
        done: true,
        ...entry,
        stepDefinition: {
          type: ServerStepTypeEnum.CloseSubWorkflow,
          title: 'Close the sub-workflow',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'next', buttonText: null }],
          parentWorkflowId: 'wf-1',
        } as never,
      });
    }

    function makeChildStepHistory(overrides: Partial<ServerStepHistory> = {}): ServerStepHistory {
      return makeStepHistory({ childrenWorkflowId: 'wf-child', ...overrides });
    }

    function callScopeOf(run: ServerHydratedWorkflowRun): CallScope | undefined {
      return toAvailableStepExecution(run)?.callScope;
    }

    it('carries the pin and the called collection of the call the pending step runs inside', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 0,
        currentFrameStepIndexes: [],
        selectedRecordStepId: 'load-1',
        pinnedFrameStepIndexes: [],
        calledWorkflowCollectionName: 'orders',
        isPinned: true,
      });
    });

    // PRD-2790: the orchestrator skips a call whose load was empty.
    it('does not count a call skipped for an empty load as open', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 1, context: { skippedForNoRecord: true } },
            { selectedRecordStepId: 'load-2', calledWorkflowCollectionName: 'ubos' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual(
        expect.objectContaining({
          startStepIndex: 0,
          selectedRecordStepId: 'load-1',
          calledWorkflowCollectionName: 'orders',
        }),
      );
    });

    // A step the runtime skipped carries the same mark, and stays a step of the frame it ran in.
    it('keeps a step skipped for an empty load in the frame it ran in', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({
            stepName: 'child-1',
            stepIndex: 1,
            context: { skippedForNoRecord: true },
          }),
          makeChildStepHistory({ stepName: 'child-2', stepIndex: 2, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual(
        expect.objectContaining({ startStepIndex: 0, currentFrameStepIndexes: [1] }),
      );
    });

    it('leaves a run with no sub-workflow call unscoped', () => {
      expect(callScopeOf(makeRun())).toBeUndefined();
    });

    it('leaves the pending step unscoped when its history entry carries no childrenWorkflowId', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStepHistory({ stepName: 'parent-2', stepIndex: 1, done: false }),
        ],
      });

      expect(callScopeOf(run)).toBeUndefined();
    });

    it('takes the innermost open call when calls nest', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 1 },
            { selectedRecordStepId: 'load-2', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 1,
        currentFrameStepIndexes: [],
        selectedRecordStepId: 'load-2',
        pinnedFrameStepIndexes: [],
        calledWorkflowCollectionName: 'invoices',
        isPinned: true,
      });
    });

    // What the call loaded itself is every step since its start entry, nested calls included.
    it('carries the start entry index of the innermost open call', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'parent-1', stepIndex: 0 }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 1 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 2 },
            { calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 3, done: false }),
        ],
      });

      expect(callScopeOf(run)?.startStepIndex).toBe(2);
    });

    it('carries the outer call start entry once a call nested in it has closed', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'parent-1', stepIndex: 0 }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 1 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'load-x', stepIndex: 2, done: true }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 3 },
            { calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'load-y', stepIndex: 4, done: true }),
          makeCloseSubWorkflowHistory({ stepName: 'close-2', stepIndex: 5 }),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 6, done: false }),
        ],
      });

      expect(callScopeOf(run)?.startStepIndex).toBe(1);
    });

    // The inner call pins "workflow start", which in its own frame means the record the outer call
    // pinned — so the pin resolves one frame out while the guard stays on the inner collection.
    it('resolves a nested workflow-start pin against the enclosing call', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 1 },
            { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 1,
        currentFrameStepIndexes: [],
        selectedRecordStepId: 'load-1',
        pinnedFrameStepIndexes: [],
        calledWorkflowCollectionName: 'invoices',
        isPinned: true,
      });
    });

    it('leaves the pin absent when every enclosing call pins workflow-start', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 1 },
            { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: false }),
        ],
      });

      const callScope = callScopeOf(run);

      expect(callScope?.selectedRecordStepId).toBeUndefined();
      expect(callScope?.calledWorkflowCollectionName).toBe('invoices');
      expect(callScope?.isPinned).toBe(true);
    });

    // An unpinned call sends no flag, which is what keeps it on today's behaviour.
    it('flags no pin on a call that pins nothing', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 0,
        currentFrameStepIndexes: [],
        calledWorkflowCollectionName: 'orders',
      });
    });

    // The walk outwards stops at the first call that pins something, and a call pinning nothing
    // pins the run's record — so it stops there too, rather than reaching past it to its caller.
    it('stops the outward walk at an enclosing call that pins nothing', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 1 },
            { calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-3', stepIndex: 2 },
            { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 3, done: false }),
        ],
      });

      const callScope = callScopeOf(run);

      expect(callScope?.selectedRecordStepId).toBeUndefined();
      expect(callScope?.pinnedFrameStepIndexes).toBeUndefined();
      expect(callScope?.calledWorkflowCollectionName).toBe('invoices');
    });

    // The pin names a step of the workflow that wrote it, so the frame it was written in is what
    // the lookup runs over — the enclosing call here, not the inner one the pending step runs in.
    it('scopes a pin resolved outwards to the frame of the call that wrote it', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'load-1', stepIndex: 0, done: true }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 1 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'load-1', stepIndex: 2, done: true }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 3 },
            { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 4, done: false }),
        ],
      });

      expect(callScopeOf(run)?.pinnedFrameStepIndexes).toEqual([0]);
    });

    // A frame's steps are not a span: a call that opened and closed before the pin was written sits
    // between them, and its own steps can repeat the id the caller pinned.
    it('leaves the steps of a call that already closed out of the pinning frame', () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'load-1', stepIndex: 0, done: true }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 1 },
            { calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'load-1', stepIndex: 2, done: true }),
          makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 3 }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 4 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 5, done: false }),
        ],
      });

      expect(callScopeOf(run)?.pinnedFrameStepIndexes).toEqual([0]);
    });

    it('pops back to the run record once the call is closed', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: true }),
          makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 2 }),
          makeStepHistory({ stepName: 'parent-2', stepIndex: 3, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({ currentFrameStepIndexes: [] });
    });

    it("lists the root frame's own steps once a call has closed, so its steps are not a source", () => {
      const run = makeRun({
        workflowHistory: [
          makeStepHistory({ stepName: 'load-x', stepIndex: 0, done: true }),
          makeStartSubWorkflowHistory({ stepName: 'call-1', stepIndex: 1 }),
          makeChildStepHistory({ stepName: 'load-x', stepIndex: 2, done: true }),
          makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 3 }),
          makeStepHistory({ stepName: 'read-x', stepIndex: 4, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({ currentFrameStepIndexes: [0] });
    });

    it('takes the second call when an earlier one already closed', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 1 }),
          makeStartSubWorkflowHistory(
            { stepName: 'call-2', stepIndex: 2 },
            { selectedRecordStepId: 'load-2', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 3, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 2,
        currentFrameStepIndexes: [],
        selectedRecordStepId: 'load-2',
        pinnedFrameStepIndexes: [],
        calledWorkflowCollectionName: 'invoices',
        isPinned: true,
      });
    });

    // A self-call or a second call into the same workflow repeats its step ids, so the pending
    // step's own frame is what a pin to a real step id is looked for in.
    it("lists the pending step's own frame, not a closed call's steps repeating its ids", () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory({ stepName: 'call-1', stepIndex: 0 }, {}),
          makeChildStepHistory({ stepName: 'load-x', stepIndex: 1, done: true }),
          makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 2 }),
          makeStartSubWorkflowHistory({ stepName: 'call-2', stepIndex: 3 }, {}),
          makeChildStepHistory({ stepName: 'load-x', stepIndex: 4, done: true }),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 5, done: false }),
        ],
      });

      expect(callScopeOf(run)?.currentFrameStepIndexes).toEqual([4]);
    });

    it.each([
      ['revised', { revised: true }],
      ['cancelled', { cancelled: true }],
    ])(
      'ignores a %s call frame rather than scoping the pending step to it',
      (_flag, flagged: Partial<ServerStepHistory>) => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0, ...flagged },
              { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
          ],
        });

        expect(callScopeOf(run)).toBeUndefined();
      },
    );

    it('takes the replayed call frame over the revised one it replaces', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0, revised: true },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 1 },
            { selectedRecordStepId: 'load-2', calledWorkflowCollectionName: 'invoices' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({
        startStepIndex: 1,
        currentFrameStepIndexes: [],
        selectedRecordStepId: 'load-2',
        pinnedFrameStepIndexes: [],
        calledWorkflowCollectionName: 'invoices',
        isPinned: true,
      });
    });

    it.each([null, '', undefined])(
      'treats a calledWorkflowCollectionName of %p as no collection guard',
      calledWorkflowCollectionName => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0 },
              { selectedRecordStepId: 'load-1', calledWorkflowCollectionName },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
          ],
        });

        const callScope = callScopeOf(run);

        expect(callScope?.calledWorkflowCollectionName).toBeUndefined();
        expect(callScope?.selectedRecordStepId).toBe('load-1');
      },
    );

    it.each([null, '', 42, undefined])(
      'treats a selectedRecordStepId of %p as a call that pins no record',
      selectedRecordStepId => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0 },
              { selectedRecordStepId, calledWorkflowCollectionName: 'orders' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
          ],
        });

        const callScope = callScopeOf(run);

        expect(callScope?.selectedRecordStepId).toBeUndefined();
        expect(callScope?.calledWorkflowCollectionName).toBe('orders');
      },
    );

    // A call from an orchestrator that sends neither field: the pending step is scoped to it and
    // both values are absent, which resolves and guards exactly as a run outside any call.
    it('carries neither value for a call that sends neither', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory({ stepName: 'call-1', stepIndex: 0 }),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
        ],
      });

      expect(callScopeOf(run)).toEqual({ currentFrameStepIndexes: [], startStepIndex: 0 });
    });

    it('keeps baseRecordRef on the record the run was launched with inside a call', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
        ],
      });

      expect(toAvailableStepExecution(run)?.baseRecordRef).toEqual({
        collectionName: 'customers',
        recordId: ['123'],
        stepIndex: 0,
      });
    });

    describe('a call opened once per record', () => {
      it('carries the record index of the call the pending step runs inside', () => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              {
                stepName: 'call-1',
                stepIndex: 0,
                context: { callRecordIndex: 1, callRecordCount: 3 },
              },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
          ],
        });

        expect(callScopeOf(run)).toEqual({
          startStepIndex: 0,
          currentFrameStepIndexes: [],
          selectedRecordStepId: 'load-ubos',
          pinnedFrameStepIndexes: [],
          calledWorkflowCollectionName: 'ubos',
          isPinned: true,
          recordCalls: [
            {
              selectedRecordStepId: 'load-ubos',
              pinnedFrameStepIndexes: [],
              recordIndex: 1,
              startStepIndex: 0,
            },
          ],
        });
      });

      it.each([-1, 1.5, '1', null, 2 ** 53])('drops a record index of %p', callRecordIndex => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0, context: { callRecordIndex } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: false }),
          ],
        });

        expect(callScopeOf(run)).not.toHaveProperty('recordCalls');
      });

      // A nested call pins a step of the record's call, so it carries no index of its own.
      it('scopes a call nested in a per-record call to that per-record call', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 1, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'load-address', stepIndex: 2, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-2', stepIndex: 3 },
              { selectedRecordStepId: 'load-address', calledWorkflowCollectionName: 'addresses' },
            ),
            makeStepHistory({
              stepName: 'grandchild-1',
              stepIndex: 4,
              done: true,
              childrenWorkflowId: 'wf-grandchild',
            }),
            makeStepHistory({
              stepName: 'grandchild-2',
              stepIndex: 5,
              done: false,
              childrenWorkflowId: 'wf-grandchild',
            }),
          ],
        });

        const callScope = callScopeOf(run);

        expect(callScope?.recordCalls).toEqual([
          {
            selectedRecordStepId: 'load-ubos',
            pinnedFrameStepIndexes: [0],
            recordIndex: 1,
            startStepIndex: 1,
          },
        ]);
      });

      // A per-record call nested in another one: UBO #1's run must not read UBO #0's.
      it("keeps another record's run out of previousSteps when per-record calls nest", () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-a', stepIndex: 1, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'load-docs', stepIndex: 2, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-b', stepIndex: 3, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-docs', calledWorkflowCollectionName: 'documents' },
            ),
            makeStepHistory({
              stepName: 'b1',
              stepIndex: 4,
              done: true,
              childrenWorkflowId: 'wf-grandchild',
            }),
            makeCloseSubWorkflowHistory({ stepName: 'close-b', stepIndex: 5 }),
            makeCloseSubWorkflowHistory({ stepName: 'close-a', stepIndex: 6 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-a', stepIndex: 7, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'load-docs', stepIndex: 8, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-b', stepIndex: 9, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-docs', calledWorkflowCollectionName: 'documents' },
            ),
            makeStepHistory({
              stepName: 'b1',
              stepIndex: 10,
              done: false,
              childrenWorkflowId: 'wf-grandchild',
            }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([0, 8]);
        expect(result?.callScope?.recordCalls).toEqual([
          {
            selectedRecordStepId: 'load-ubos',
            pinnedFrameStepIndexes: [0],
            recordIndex: 1,
            startStepIndex: 7,
          },
          {
            selectedRecordStepId: 'load-docs',
            pinnedFrameStepIndexes: [8],
            recordIndex: 0,
            startStepIndex: 9,
          },
        ]);
      });

      // Two Sub-workflow steps over the same Multiple step: Y for UBO #0 reads X's run for UBO #0.
      it('keeps an earlier call for the same record of the same Multiple step in previousSteps', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-x', stepIndex: 1, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'x1', stepIndex: 2, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-x', stepIndex: 3 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-x', stepIndex: 4, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'x1', stepIndex: 5, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-x', stepIndex: 6 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-y', stepIndex: 7, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'y1', stepIndex: 8, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([0, 2]);
      });

      // The same index counts in another list once the Multiple step ran again.
      it('keeps out an earlier call for the same index of an earlier run of the Multiple step', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-x', stepIndex: 1, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'x1', stepIndex: 2, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-x', stepIndex: 3 }),
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 4, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-y', stepIndex: 5, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'y1', stepIndex: 6, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([0, 4]);
      });

      it("keeps the other records' calls out of previousSteps, and the calling workflow's steps in", () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 1, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 2, done: true }),
            makeCloseSubWorkflowHistory({
              stepName: 'close-1',
              stepIndex: 3,
              context: { callRecordIndex: 0 },
            }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 4, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 5, done: true }),
            makeChildStepHistory({ stepName: 'child-2', stepIndex: 6, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([0, 5]);
      });

      it('keeps a call over another Multiple step in previousSteps, whatever its index', () => {
        const run = makeRun({
          workflowHistory: [
            makeStepHistory({ stepName: 'load-ubos', stepIndex: 0, done: true }),
            makeStepHistory({ stepName: 'load-invoices', stepIndex: 1, done: true }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-x', stepIndex: 2, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-invoices', calledWorkflowCollectionName: 'invoices' },
            ),
            makeChildStepHistory({ stepName: 'x1', stepIndex: 3, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-x', stepIndex: 4 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-y', stepIndex: 5, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'y1', stepIndex: 6, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([0, 1, 3]);
      });

      // The pin alone tells the lists apart, so it holds with neither Multiple step in view.
      it('keeps a call pinned to another Multiple step in previousSteps, whatever its index', () => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-ubos', stepIndex: 0, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 2 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-directors', stepIndex: 3, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-directors', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 4, done: true }),
            makeChildStepHistory({ stepName: 'child-2', stepIndex: 5, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([1, 4]);
      });

      it("keeps a call nested in another record's call out of previousSteps", () => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeStartSubWorkflowHistory(
              { stepName: 'call-2', stepIndex: 1 },
              { selectedRecordStepId: 'workflow-start', calledWorkflowCollectionName: 'ubos' },
            ),
            makeStepHistory({
              stepName: 'grandchild-1',
              stepIndex: 2,
              done: true,
              childrenWorkflowId: 'wf-grandchild',
            }),
            makeCloseSubWorkflowHistory({ stepName: 'close-2', stepIndex: 3 }),
            makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 4 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 5, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 6, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps).toEqual([]);
      });

      // An unbalanced close is read as the orchestrator reads it, never as a reason to fail the run.
      it('passes over a close with no call open', () => {
        const run = makeRun({
          workflowHistory: [
            makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 0 }),
            makeStepHistory({ stepName: 'after', stepIndex: 1, done: false }),
          ],
        });

        expect(toAvailableStepExecution(run)?.previousSteps).toEqual([]);
      });

      it('keeps every call in previousSteps once the step runs after them, in the calling workflow', () => {
        const run = makeRun({
          workflowHistory: [
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 0, context: { callRecordIndex: 0 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 1, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 2 }),
            makeStartSubWorkflowHistory(
              { stepName: 'call-1', stepIndex: 3, context: { callRecordIndex: 1 } },
              { selectedRecordStepId: 'load-ubos', calledWorkflowCollectionName: 'ubos' },
            ),
            makeChildStepHistory({ stepName: 'child-1', stepIndex: 4, done: true }),
            makeCloseSubWorkflowHistory({ stepName: 'close-1', stepIndex: 5 }),
            makeStepHistory({ stepName: 'after', stepIndex: 6, done: false }),
          ],
        });

        const result = toAvailableStepExecution(run);

        expect(result?.previousSteps.map(step => step.stepOutcome.stepIndex)).toEqual([1, 4]);
      });
    });

    it('keeps the call navigation steps out of previousSteps', () => {
      const run = makeRun({
        workflowHistory: [
          makeStartSubWorkflowHistory(
            { stepName: 'call-1', stepIndex: 0 },
            { selectedRecordStepId: 'load-1', calledWorkflowCollectionName: 'orders' },
          ),
          makeChildStepHistory({
            stepName: 'child-1',
            stepIndex: 1,
            done: true,
            context: { status: 'success' },
          }),
          makeChildStepHistory({ stepName: 'child-2', stepIndex: 2, done: false }),
        ],
      });

      const result = toAvailableStepExecution(run);

      expect(result?.previousSteps).toHaveLength(1);
      expect(result?.previousSteps[0].stepOutcome.stepId).toBe('child-1');
    });
  });

  describe('sub-workflow ends', () => {
    function makeStart(
      stepName: string,
      stepIndex: number,
      overrides: Partial<ServerStepHistory> = {},
    ) {
      return makeStepHistory({
        stepName,
        stepIndex,
        done: true,
        childrenWorkflowId: 'wf-child',
        ...overrides,
        stepDefinition: {
          type: ServerStepTypeEnum.StartSubWorkflow,
          title: 'Call the sub-workflow',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'next', buttonText: null }],
          workflowId: 'wf-child',
        } as never,
      });
    }

    function makeClose(
      endStepId: string,
      stepIndex: number,
      overrides: Partial<ServerStepHistory> = {},
    ) {
      return makeStepHistory({
        stepName: endStepId,
        stepIndex,
        done: true,
        ...overrides,
        stepDefinition: {
          type: ServerStepTypeEnum.CloseSubWorkflow,
          title: 'Close the sub-workflow',
          executionType: ServerStepExecutionTypeEnum.Manual,
          automaticCompletion: false,
          outgoing: [{ stepId: 'next', buttonText: null }],
          parentWorkflowId: 'wf-1',
        } as never,
      });
    }

    function makeChild(stepName: string, stepIndex: number, done = true) {
      return makeStepHistory({ stepName, stepIndex, done, childrenWorkflowId: 'wf-child' });
    }

    function pendingRoot(stepIndex: number) {
      return makeStepHistory({ stepName: 'decision', stepIndex, done: false });
    }

    function endsOf(workflowHistory: ServerStepHistory[]) {
      return toAvailableStepExecution(makeRun({ workflowHistory }))?.subWorkflowEnds;
    }

    it('pairs a returned call with the End its close step reached', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeChild('child-1', 1),
          makeClose('end-approved', 2),
          pendingRoot(3),
        ]),
      ).toEqual([{ stepId: 'call-1', endStepId: 'end-approved' }]);
    });

    it('keeps the End of the most recent run of a Sub-workflow step in a loop', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeClose('end-rejected', 1),
          makeStart('call-2', 2),
          makeClose('end-other', 3),
          makeStart('call-1', 4),
          makeClose('end-approved', 5),
          pendingRoot(6),
        ]),
      ).toEqual([
        { stepId: 'call-1', endStepId: 'end-approved' },
        { stepId: 'call-2', endStepId: 'end-other' },
      ]);
    });

    // PRD-2399: a later pass skipped for an empty load reached no End, so the earlier one is stale.
    it('forgets the End of a Sub-workflow step whose latest run was skipped for no record', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeClose('end-approved', 1),
          makeStart('call-1', 2, { context: { skippedForNoRecord: true } }),
          makeStart('call-2', 3),
          makeClose('end-other', 4),
          pendingRoot(5),
        ]),
      ).toEqual([{ stepId: 'call-2', endStepId: 'end-other' }]);
    });

    it('keeps the End of a call when a nested workflow skipped a call with the same id', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeClose('end-approved', 1),
          makeStart('outer', 2),
          makeStart('call-1', 3, { context: { skippedForNoRecord: true } }),
          makeClose('end-outer', 4),
          pendingRoot(5),
        ]),
      ).toEqual([
        { stepId: 'call-1', endStepId: 'end-approved' },
        { stepId: 'outer', endStepId: 'end-outer' },
      ]);
    });

    it('reads the End of a call that ran after a skipped pass of the same step', () => {
      expect(
        endsOf([
          makeStart('call-1', 0, { context: { skippedForNoRecord: true } }),
          makeStart('call-1', 1),
          makeClose('end-approved', 2),
          pendingRoot(3),
        ]),
      ).toEqual([{ stepId: 'call-1', endStepId: 'end-approved' }]);
    });

    it('reports a Sub-workflow step run once per record as such, not by its last record End', () => {
      expect(
        endsOf([
          makeStart('call-1', 0, { context: { callRecordIndex: 0 } }),
          makeClose('end-approved', 1),
          makeStart('call-1', 2, { context: { callRecordIndex: 1 } }),
          makeClose('end-rejected', 3),
          pendingRoot(4),
        ]),
      ).toEqual([{ stepId: 'call-1', perRecord: true }]);
    });

    it('reads a Sub-workflow step run once by its End, even after a run per record', () => {
      expect(
        endsOf([
          makeStart('call-1', 0, { context: { callRecordIndex: 0 } }),
          makeClose('end-rejected', 1),
          makeStart('call-1', 2),
          makeClose('end-approved', 3),
          pendingRoot(4),
        ]),
      ).toEqual([{ stepId: 'call-1', endStepId: 'end-approved' }]);
    });

    it('reports a Sub-workflow step run per record after a run once as run per record', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeClose('end-approved', 1),
          makeStart('call-1', 2, { context: { callRecordIndex: 0 } }),
          makeClose('end-approved', 3),
          pendingRoot(4),
        ]),
      ).toEqual([{ stepId: 'call-1', perRecord: true }]);
    });

    it('drops a returned call whose close step has no name, and still maps the run', () => {
      expect(
        endsOf([
          makeStart('call-1', 0),
          makeClose('', 1),
          makeStart('call-2', 2),
          makeClose('end-approved', 3),
          pendingRoot(4),
        ]),
      ).toEqual([{ stepId: 'call-2', endStepId: 'end-approved' }]);
    });

    it('gives a root step the End of the call it made, not of the call nested in it', () => {
      expect(
        endsOf([
          makeStart('call-outer', 0),
          makeStart('call-inner', 1),
          makeClose('end-inner', 2, { childrenWorkflowId: 'wf-child' }),
          makeClose('end-outer', 3),
          pendingRoot(4),
        ]),
      ).toEqual([{ stepId: 'call-outer', endStepId: 'end-outer' }]);
    });

    it('gives a step inside a call the Ends of the calls its own workflow made', () => {
      expect(
        endsOf([
          makeStart('call-root-before', 0),
          makeClose('end-root-before', 1),
          makeStart('call-outer', 2),
          makeStart('call-inner', 3),
          makeClose('end-inner', 4, { childrenWorkflowId: 'wf-child' }),
          makeChild('decision', 5, false),
        ]),
      ).toEqual([{ stepId: 'call-inner', endStepId: 'end-inner' }]);
    });

    it('gives a step of a second call none of the Ends a first call of the same workflow made', () => {
      expect(
        endsOf([
          makeStart('call-outer', 0),
          makeStart('call-inner', 1),
          makeClose('end-inner-first', 2, { childrenWorkflowId: 'wf-child' }),
          makeClose('end-outer', 3),
          makeStart('call-outer', 4),
          makeChild('decision', 5, false),
        ]),
      ).toBeUndefined();
    });

    it('lists no End for a call that has not returned yet', () => {
      expect(endsOf([makeStart('call-1', 0), makeChild('decision', 1, false)])).toBeUndefined();
    });

    it.each([
      ['revised', { revised: true }],
      ['cancelled', { cancelled: true }],
    ])('ignores a %s close step, which is off the live path', (_label, flags) => {
      expect(
        endsOf([makeStart('call-1', 0), makeClose('end-approved', 1, flags), pendingRoot(2)]),
      ).toBeUndefined();
    });

    it('lists no End when the run made no call', () => {
      expect(endsOf([pendingRoot(0)])).toBeUndefined();
    });
  });
});
