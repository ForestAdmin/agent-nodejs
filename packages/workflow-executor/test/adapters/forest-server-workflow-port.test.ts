import type {
  ServerHydratedWorkflowRun,
  ServerUserProfile,
  ServerWorkflowCondition,
  ServerWorkflowEscalation,
} from '../../src/adapters/server-types';
import type { CollectionSchema } from '../../src/types/validated/collection';
import type { StepOutcome } from '../../src/types/validated/step-outcome';

import { ServerUtils } from '@forestadmin/forestadmin-client';

import ForestServerWorkflowPort from '../../src/adapters/forest-server-workflow-port';
import { ServerStepExecutionTypeEnum, ServerStepTypeEnum } from '../../src/adapters/server-types';
import { MalformedRunError } from '../../src/errors';

function makeConditionStepDef(
  overrides: Partial<ServerWorkflowCondition> = {},
): ServerWorkflowCondition {
  return {
    type: ServerStepTypeEnum.Condition,
    title: 'Decide',
    prompt: 'pick one',
    executionType: ServerStepExecutionTypeEnum.FullyAutomated,
    automaticCompletion: false,
    outgoing: [
      { stepId: 'next-a', buttonText: 'A', answer: 'Yes' },
      { stepId: 'next-b', buttonText: 'B', answer: 'No' },
    ],
    ...overrides,
  };
}

function makeEscalationStepDef(
  overrides: Partial<ServerWorkflowEscalation> = {},
): ServerWorkflowEscalation {
  return {
    type: ServerStepTypeEnum.Escalation,
    title: 'Escalate',
    prompt: 'pick one',
    executionType: ServerStepExecutionTypeEnum.AutomatedWithConfirmation,
    automaticCompletion: false,
    outgoing: [{ stepId: 'n', buttonText: null }],
    inboxId: null,
    ...overrides,
  };
}

jest.mock('@forestadmin/forestadmin-client', () => ({
  ServerUtils: { query: jest.fn() },
}));

const mockQuery = ServerUtils.query as jest.Mock;

const options = { envSecret: 'env-secret-123', forestServerUrl: 'https://api.forestadmin.com' };

const makeHttpError = (status: number) => {
  const err = new Error(`HTTP ${status}`);
  (err as Error & { status: number }).status = status;

  return err;
};

function makeRun(overrides: Partial<ServerHydratedWorkflowRun> = {}): ServerHydratedWorkflowRun {
  return {
    id: 42,
    workflowId: 'wf-1',
    collectionId: 'col-1',
    collectionName: 'users',
    selectedRecordId: '7',
    bpmnVersion: '1.0',
    runState: 'started',
    workflowHistory: [
      {
        stepName: 'step-1',
        stepIndex: 0,
        done: false,
        stepDefinition: makeConditionStepDef(),
      },
    ],
    createdAt: '2026-04-20T00:00:00.000Z',
    updatedAt: '2026-04-20T00:00:00.000Z',
    userId: 1,
    renderingId: 1,
    userProfile: {
      id: 1,
      email: 'test@example.com',
      firstName: 'Test',
      lastName: 'User',
      team: 'admin',
      renderingId: 1,
      role: 'admin',
      permissionLevel: 'admin',
      tags: {},
      serverToken: 'test-forest-token',
    },
    ...overrides,
  };
}

describe('ForestServerWorkflowPort', () => {
  let port: ForestServerWorkflowPort;

  beforeEach(() => {
    jest.clearAllMocks();
    port = new ForestServerWorkflowPort(options);
  });

  describe('getAvailableRuns', () => {
    it('asks the orchestrator for the number of runs it was given', async () => {
      mockQuery.mockResolvedValue([]);

      await port.getAvailableRuns(3);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/pending-run?count=3',
      );
    });

    it('calls the pending-run route and returns pending + malformed buckets', async () => {
      mockQuery.mockResolvedValue([makeRun()]);

      const result = await port.getAvailableRuns(10);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/pending-run?count=10',
      );
      expect(result.pending).toHaveLength(1);
      expect(result.pending[0].step.runId).toBe('42');
      expect(result.pending[0].step.stepId).toBe('step-1');
      expect(result.pending[0].auth.forestServerToken).toBe('test-forest-token');
      expect(result.malformed).toEqual([]);
    });

    it('warns through its logger about a pending guidance step with an unknown input type', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      mockQuery.mockResolvedValue([
        makeRun({
          workflowHistory: [
            {
              stepName: 'step-1',
              stepIndex: 0,
              done: false,
              stepDefinition: {
                type: 'task',
                taskType: 'guideline',
                title: 'Task',
                completionType: 'user-input',
                inputType: 'date',
              },
            },
          ],
        } as unknown as Partial<ServerHydratedWorkflowRun>),
      ]);

      const result = await portWithLogger.getAvailableRuns(1);

      expect(result.pending).toHaveLength(1);
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'guidance: unknown input type, running the step as free text',
        { runId: '42', stepId: 'step-1', stepIndex: 0, inputType: 'date' },
      );
    });

    it('carries the lock each run was claimed under, null when the orchestrator sends none', async () => {
      mockQuery.mockResolvedValue([
        makeRun({ id: 1, lockedAt: '2026-09-30T10:00:00.123Z' }),
        makeRun({ id: 2 }),
      ]);

      const { pending } = await port.getAvailableRuns(2);

      expect(pending.map(dispatch => [dispatch.step.runId, dispatch.lockedAt])).toEqual([
        ['1', '2026-09-30T10:00:00.123Z'],
        ['2', null],
      ]);
    });

    it('filters out runs with no available step', async () => {
      const terminalRun = makeRun({
        workflowHistory: [
          {
            stepName: 'step-1',
            stepIndex: 0,
            done: true,
            stepDefinition: makeConditionStepDef({
              title: 'Done',
              prompt: '',
              outgoing: [{ stepId: 'next', buttonText: 'ok', answer: 'ok' }],
            }),
          },
        ],
      });
      mockQuery.mockResolvedValue([terminalRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed).toEqual([]);
    });

    it('bucketizes malformed runs and keeps valid ones in the pending bucket', async () => {
      const validRun = makeRun({ id: 42 });
      const malformedRun = makeRun({ id: 99, collectionName: null });
      mockQuery.mockResolvedValue([malformedRun, validRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toHaveLength(1);
      expect(result.pending[0].step.runId).toBe('42');
      expect(result.malformed).toEqual([
        {
          runId: '99',
          stepId: 'step-1',
          stepIndex: 0,
          userMessage:
            'The workflow step configuration is invalid. Please check the workflow designer.',
          technicalMessage: expect.stringContaining('collectionName'),
        },
      ]);

      // Port must not POST — that's the Runner's job now.
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('extracts stepId/stepIndex from workflowHistory (first non-done step)', async () => {
      const malformedRun = makeRun({
        id: 77,
        collectionName: null,
        workflowHistory: [
          {
            stepName: 'done-step',
            stepIndex: 0,
            done: true,
            stepDefinition: makeConditionStepDef({
              title: 'x',
              prompt: 'x',
              outgoing: [{ stepId: 'n', buttonText: 'ok', answer: 'ok' }],
            }),
          },
          {
            stepName: 'pending-step',
            stepIndex: 1,
            done: false,
            stepDefinition: makeConditionStepDef({
              title: 'y',
              prompt: 'y',
              outgoing: [{ stepId: 'm', buttonText: 'ok', answer: 'ok' }],
            }),
          },
        ],
      });
      mockQuery.mockResolvedValue([malformedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.malformed[0]).toEqual(
        expect.objectContaining({ stepId: 'pending-step', stepIndex: 1 }),
      );
    });

    it('returns null stepId/stepIndex when workflowHistory has no available step', async () => {
      const malformedRun = makeRun({ id: 88, collectionName: null, workflowHistory: [] });
      mockQuery.mockResolvedValue([malformedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.malformed[0]).toEqual(
        expect.objectContaining({ runId: '88', stepId: null, stepIndex: null }),
      );
    });

    it('bucketizes UnsupportedStepTypeError the same way as InvalidStepDefinitionError', async () => {
      const unsupportedRun = makeRun({
        id: 33,
        workflowHistory: [
          {
            stepName: 'esc-step',
            stepIndex: 0,
            done: false,
            stepDefinition: makeEscalationStepDef({ title: 'x', prompt: 'x' }),
          },
        ],
      });
      mockQuery.mockResolvedValue([unsupportedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed).toHaveLength(1);
      expect(result.malformed[0]).toEqual(
        expect.objectContaining({ runId: '33', stepId: 'esc-step', stepIndex: 0 }),
      );
    });

    it('bucketizes runs missing serverToken as malformed (token validated at the adapter)', async () => {
      const malformedRun = makeRun({
        id: 44,
        userProfile: {
          id: 1,
          email: 'test@example.com',
          firstName: 'Test',
          lastName: 'User',
          team: 'admin',
          renderingId: 1,
          role: 'admin',
          permissionLevel: 'admin',
          tags: {},
          serverToken: '',
        },
      });
      mockQuery.mockResolvedValue([malformedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed[0]).toEqual(
        expect.objectContaining({
          runId: '44',
          technicalMessage: expect.stringContaining('userProfile is missing serverToken'),
        }),
      );
    });

    it('bucketizes runs missing userProfile as malformed with a distinct error', async () => {
      const malformedRun = makeRun({
        id: 45,
        userProfile: undefined as unknown as ServerUserProfile,
      });
      mockQuery.mockResolvedValue([malformedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed[0]).toEqual(
        expect.objectContaining({
          runId: '45',
          technicalMessage: expect.stringContaining('missing required field userProfile'),
        }),
      );
    });

    it('bucketizes DomainValidationError (zod parse failure in mapper) as malformed', async () => {
      // Wire guards pass but the available step has an empty stepName → zod parse rejects via
      // AvailableStepExecutionSchema.stepId.min(1). Proves DomainValidationError flows through the
      // malformed pathway just like InvalidStepDefinitionError.
      const malformedRun = makeRun({
        id: 46,
        workflowHistory: [
          {
            stepName: '',
            stepIndex: 0,
            done: false,
            stepDefinition: makeConditionStepDef({
              outgoing: [
                { stepId: 'a', buttonText: 'A', answer: 'Yes' },
                { stepId: 'b', buttonText: 'B', answer: 'No' },
              ],
            }),
          },
        ],
      });
      mockQuery.mockResolvedValue([malformedRun]);

      const result = await port.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed[0]).toEqual(
        expect.objectContaining({
          runId: '46',
          technicalMessage: expect.stringContaining('invalid AvailableStepExecution'),
        }),
      );
    });

    it('reports a non-WorkflowExecutorError as malformed instead of skipping the run', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      // A numeric selectedRecordId passes the mapper's truthiness guard, then blows up on .split
      // — a TypeError, not a domain error, on a run whose history is otherwise intact.
      const brokenRun = { ...makeRun({ id: 111 }), selectedRecordId: 42 as never };
      mockQuery.mockResolvedValue([brokenRun]);

      const result = await portWithLogger.getAvailableRuns(10);

      expect(result.pending).toEqual([]);
      expect(result.malformed).toEqual([
        expect.objectContaining({
          runId: '111',
          stepId: expect.any(String),
          stepIndex: expect.any(Number),
          userMessage:
            'This workflow run could not be prepared for execution. Please contact support.',
        }),
      ]);
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Failed to hydrate pending run',
        expect.objectContaining({ runId: 111 }),
      );
    });
  });

  describe('getAvailableRun', () => {
    it('calls the available-run route with the encoded runId', async () => {
      mockQuery.mockResolvedValue(makeRun({ id: 42 }));

      const result = await port.getAvailableRun('run-42');

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/available-run/run-42',
      );
      expect(result?.step.runId).toBe('42');
      expect(result?.auth.forestServerToken).toBe('test-forest-token');
    });

    it('encodes special characters in the runId', async () => {
      mockQuery.mockResolvedValue(makeRun());

      await port.getAvailableRun('run/42 special');

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/available-run/run%2F42%20special',
      );
    });

    it.each([
      [
        'the lock it was claimed under',
        { lockedAt: '2026-09-30T10:00:00.123Z' },
        '2026-09-30T10:00:00.123Z',
      ],
      ['a null lock when the orchestrator sends none', {}, null],
    ])('carries %s', async (_label, overrides, expected) => {
      mockQuery.mockResolvedValue(makeRun(overrides));

      const result = await port.getAvailableRun('42');

      expect(result?.lockedAt).toBe(expected);
    });

    it('returns null when the server returns null (no pending run)', async () => {
      mockQuery.mockResolvedValue(null);

      const result = await port.getAvailableRun('run-42');

      expect(result).toBeNull();
    });

    it('throws MalformedRunError carrying MalformedRunInfo when mapping fails', async () => {
      const malformedRun = makeRun({ id: 66, collectionName: null });
      mockQuery.mockResolvedValue(malformedRun);

      await expect(port.getAvailableRun('66')).rejects.toMatchObject({
        name: 'MalformedRunError',
        info: {
          runId: '66',
          stepId: 'step-1',
          stepIndex: 0,
          userMessage:
            'The workflow step configuration is invalid. Please check the workflow designer.',
          technicalMessage: expect.stringContaining('collectionName'),
        },
      });
      // Port must not POST — the Runner catches this error and reports.
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('MalformedRunError is a WorkflowExecutorError (HTTP layer can catch polymorphically)', async () => {
      const malformedRun = makeRun({ id: 66, collectionName: null });
      mockQuery.mockResolvedValue(malformedRun);

      await expect(port.getAvailableRun('66')).rejects.toBeInstanceOf(MalformedRunError);
    });
  });

  describe('updateStepExecution', () => {
    it('posts the mapped body for a condition success outcome', async () => {
      mockQuery.mockResolvedValue(undefined);
      const stepOutcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'optionA',
      };

      await port.updateStepExecution('42', stepOutcome);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/update-step',
        {},
        {
          runId: 42,
          stepUpdate: {
            stepIndex: 0,
            attributes: {
              done: true,
              context: { status: 'success', selectedOption: 'optionA' },
            },
          },
          executionStatus: { type: 'success' },
        },
      );
    });

    it('posts the mapped body for an error outcome', async () => {
      mockQuery.mockResolvedValue(undefined);
      const stepOutcome: StepOutcome = {
        type: 'record',
        stepId: 'step-1',
        stepIndex: 1,
        status: 'error',
        error: 'boom',
      };

      await port.updateStepExecution('42', stepOutcome);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/update-step',
        {},
        {
          runId: 42,
          stepUpdate: {
            stepIndex: 1,
            attributes: {
              done: true,
              context: { status: 'error', error: 'boom' },
            },
          },
          executionStatus: { type: 'error', message: 'boom' },
        },
      );
    });

    it('posts the classification and the source step alongside the error', async () => {
      mockQuery.mockResolvedValue(undefined);
      const stepOutcome: StepOutcome = {
        type: 'record',
        stepId: 'step-1',
        stepIndex: 1,
        status: 'error',
        error: 'boom',
        errorKind: 'operator',
        errorSourceStepIndex: 0,
      };

      await port.updateStepExecution('42', stepOutcome);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/update-step',
        {},
        {
          runId: 42,
          stepUpdate: {
            stepIndex: 1,
            attributes: {
              done: true,
              context: {
                status: 'error',
                error: 'boom',
                errorKind: 'operator',
                errorSourceStepIndex: 0,
              },
            },
          },
          executionStatus: { type: 'error', message: 'boom' },
        },
      );
    });

    it('posts the mapped body for an awaiting-input outcome', async () => {
      mockQuery.mockResolvedValue(undefined);
      const stepOutcome: StepOutcome = {
        type: 'record',
        stepId: 'step-1',
        stepIndex: 2,
        status: 'awaiting-input',
      };

      await port.updateStepExecution('42', stepOutcome);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/update-step',
        {},
        {
          runId: 42,
          stepUpdate: {
            stepIndex: 2,
            attributes: {
              done: false,
              context: { status: 'awaiting-input' },
            },
          },
          executionStatus: { type: 'awaiting-input' },
        },
      );
    });

    it('returns null when the server returns null (no chain)', async () => {
      mockQuery.mockResolvedValue(null);
      const stepOutcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'optionA',
      };

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
    });

    it('returns null when the server returns undefined (legacy contract)', async () => {
      mockQuery.mockResolvedValue(undefined);
      const stepOutcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'optionA',
      };

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
    });

    it('returns the next dispatch parsed from the /update-step response', async () => {
      mockQuery.mockResolvedValue(
        makeRun({
          id: 42,
          workflowHistory: [
            {
              stepName: 'step-1',
              stepIndex: 0,
              done: true,
              stepDefinition: makeConditionStepDef({
                title: 'Decide',
                outgoing: [
                  { stepId: 'step-2', buttonText: 'Yes', answer: 'Yes' },
                  { stepId: 'step-end', buttonText: 'No', answer: 'No' },
                ],
              }),
            },
            {
              stepName: 'step-2',
              stepIndex: 1,
              done: false,
              stepDefinition: makeConditionStepDef({
                title: 'Next',
                prompt: 'choose',
                outgoing: [
                  { stepId: 'end-a', buttonText: 'A', answer: 'Yes' },
                  { stepId: 'end-b', buttonText: 'B', answer: 'No' },
                ],
              }),
            },
          ],
        }),
      );
      const stepOutcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'Yes',
      };

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).not.toBeNull();
      expect(result?.step.runId).toBe('42');
      expect(result?.step.stepId).toBe('step-2');
      expect(result?.step.stepIndex).toBe(1);
      expect(result?.auth.forestServerToken).toBe('test-forest-token');
    });

    it('returns null (and does not throw) when the chain response is malformed', async () => {
      // Run returned by /update-step is missing its userProfile — toDispatch throws
      // InvalidStepDefinitionError. The outcome was already recorded server-side, so we
      // gracefully yield to the next poll rather than propagate the parse failure.
      mockQuery.mockResolvedValue(
        makeRun({ userProfile: undefined as unknown as ServerUserProfile }),
      );
      const stepOutcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
        selectedOption: 'optionA',
      };

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
    });
  });

  describe('updateStepExecution hand back', () => {
    const stepOutcome: StepOutcome = {
      type: 'condition',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'success',
      selectedOption: 'Yes',
    };

    function chainedRun(overrides: Partial<ServerHydratedWorkflowRun> = {}) {
      return makeRun({
        id: 42,
        workflowHistory: [
          { stepName: 'step-1', stepIndex: 0, done: true, stepDefinition: makeConditionStepDef() },
          { stepName: 'step-2', stepIndex: 1, done: false, stepDefinition: makeConditionStepDef() },
        ],
        ...overrides,
      });
    }

    it('carries the lock of the chained next step and hands nothing back', async () => {
      mockQuery.mockResolvedValue(chainedRun({ lockedAt: 'lock-chained' }));

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result?.step.stepId).toBe('step-2');
      expect(result?.lockedAt).toBe('lock-chained');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('hands back, under its lock, a chained run it cannot parse, and still logs why', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      mockQuery
        .mockResolvedValueOnce(
          chainedRun({
            lockedAt: 'lock-chained',
            userProfile: undefined as unknown as ServerUserProfile,
          }),
        )
        .mockResolvedValueOnce(undefined);

      const result = await portWithLogger.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        options,
        'post',
        '/api/workflow-orchestrator/release-run',
        {},
        { runId: 42, lockedAt: 'lock-chained' },
      );
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Failed to parse chained next step from /update-step response',
        { runId: '42', error: expect.stringContaining('missing required field userProfile') },
      );
    });

    it('hands back a chained run that has no step left to run', async () => {
      mockQuery
        .mockResolvedValueOnce(
          makeRun({
            id: 42,
            lockedAt: 'lock-done',
            workflowHistory: [
              {
                stepName: 'step-1',
                stepIndex: 0,
                done: true,
                stepDefinition: makeConditionStepDef(),
              },
            ],
          }),
        )
        .mockResolvedValueOnce(undefined);

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        options,
        'post',
        '/api/workflow-orchestrator/release-run',
        {},
        { runId: 42, lockedAt: 'lock-done' },
      );
    });

    it('hands nothing back when the orchestrator returns no run', async () => {
      mockQuery.mockResolvedValue(null);

      const result = await port.updateStepExecution('42', stepOutcome);

      expect(result).toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe('releaseRun', () => {
    const RELEASE_ROUTE_MISSING =
      'The orchestrator cannot take back the runs this executor lets go; they resume once their ' +
      'lock expires. Expected while the executor runs ahead of the server.';

    it('posts the run id as a number and the lock it holds to the release-run route', async () => {
      mockQuery.mockResolvedValue(undefined);

      await port.releaseRun('42', '2026-09-30T10:00:00.123Z');

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/release-run',
        {},
        { runId: 42, lockedAt: '2026-09-30T10:00:00.123Z' },
      );
    });

    it('calls nothing for a run held under no lock', async () => {
      await port.releaseRun('42', null);

      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('warns once, then only debugs, when the orchestrator has no release-run route', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      mockQuery.mockRejectedValue(makeHttpError(404));

      await expect(portWithLogger.releaseRun('42', 'lock-1')).resolves.toBeUndefined();
      await expect(portWithLogger.releaseRun('43', 'lock-2')).resolves.toBeUndefined();

      expect(logger.mock.calls).toEqual([
        ['Warn', RELEASE_ROUTE_MISSING, { runId: '42', forestServerUrl: options.forestServerUrl }],
        ['Debug', RELEASE_ROUTE_MISSING, { runId: '43', forestServerUrl: options.forestServerUrl }],
      ]);
    });

    it('warns without throwing when the orchestrator fails to take the run back', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      mockQuery.mockRejectedValue(makeHttpError(500));

      await expect(portWithLogger.releaseRun('42', 'lock-1')).resolves.toBeUndefined();

      expect(logger.mock.calls).toEqual([
        [
          'Warn',
          'Failed to hand a run back to the orchestrator',
          { runId: '42', error: 'HTTP 500' },
        ],
      ]);
    });
  });

  describe('renewRunLock', () => {
    it('posts the run id as a number and the lock it holds, and answers with the renewed lock', async () => {
      mockQuery.mockResolvedValue({ lockedAt: '2026-10-20T10:01:00.000Z' });

      const renewal = await port.renewRunLock('42', '2026-10-20T10:00:00.000Z');

      expect(renewal).toStrictEqual({ status: 'renewed', lockedAt: '2026-10-20T10:01:00.000Z' });
      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/renew-run-lock',
        {},
        { runId: 42, lockedAt: '2026-10-20T10:00:00.000Z' },
      );
    });

    it('says the renewal was refused when the orchestrator answers 409', async () => {
      mockQuery.mockRejectedValue(makeHttpError(409));

      await expect(port.renewRunLock('42', 'lock-1')).resolves.toStrictEqual({
        status: 'refused',
      });
    });

    it.each([401, 403, 500])(
      'says the renewal was unavailable, and warns with the HTTP code, when the orchestrator answers %i',
      async status => {
        const logger = jest.fn();
        const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
        mockQuery.mockRejectedValue(makeHttpError(status));

        await expect(portWithLogger.renewRunLock('42', 'lock-1')).resolves.toStrictEqual({
          status: 'unavailable',
        });
        expect(logger).toHaveBeenCalledWith('Warn', 'Failed to renew the lock of a run', {
          runId: '42',
          httpStatus: status,
          errorName: 'Error',
          error: `HTTP ${status}`,
        });
      },
    );

    it('says a missing renewal route once as a warning, then at debug level', async () => {
      const logger = jest.fn();
      const portWithLogger = new ForestServerWorkflowPort({ ...options, logger });
      mockQuery.mockRejectedValue(makeHttpError(404));

      await expect(portWithLogger.renewRunLock('42', 'lock-1')).resolves.toStrictEqual({
        status: 'unavailable',
      });
      await portWithLogger.renewRunLock('42', 'lock-1');

      expect(logger.mock.calls.map(([level, message]) => [level, message])).toStrictEqual([
        ['Warn', expect.stringContaining('cannot renew the lock of a run')],
        ['Debug', expect.stringContaining('cannot renew the lock of a run')],
      ]);
    });
  });

  describe('getCollectionSchema', () => {
    const collectionSchema: CollectionSchema = {
      collectionName: 'users',
      collectionId: 'col-users',
      collectionDisplayName: 'Users',
      primaryKeyFields: ['id'],
      fields: [],
      actions: [],
    };

    it('fetches the collection schema with runId as query param', async () => {
      mockQuery.mockResolvedValue(collectionSchema);

      const result = await port.getCollectionSchema('users', '42');

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/collection-schema/users?runId=42',
      );
      expect(result).toEqual(collectionSchema);
    });

    it('encodes special characters in collectionName and runId', async () => {
      mockQuery.mockResolvedValue(collectionSchema);

      await port.getCollectionSchema('users/admin', 'run/42');

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/collection-schema/users%2Fadmin?runId=run%2F42',
      );
    });

    it('throws WorkflowPortError wrapping DomainValidationError when the wire response does not match CollectionSchema', async () => {
      // Shape invalide : fields[0] manque fieldName (violation FieldSchema.fieldName.min(1)).
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [{ displayName: 'Email', isRelationship: false }],
        actions: [],
      });

      await expect(port.getCollectionSchema('users', '42')).rejects.toThrow(/invalid/i);
    });

    it('strips unknown extra fields on the wire (orchestrator drift tolerance)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        referenceField: 'name',
        futureUnknownField: 'ignored',
        fields: [
          {
            fieldName: 'store',
            displayName: 'Store',
            isRelationship: true,
            relationType: 'BelongsTo',
            relatedCollectionName: 'stores',
            futureFieldKey: 'ignored',
            type: null,
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      // Genuinely-unknown keys are stripped; declared fields (referenceField) are preserved.
      expect(result).not.toHaveProperty('futureUnknownField');
      expect(result.fields[0]).not.toHaveProperty('futureFieldKey');
      expect(result.referenceField).toBe('name');
      expect(result.fields[0]).toMatchObject({
        fieldName: 'store',
        relatedCollectionName: 'stores',
      });
    });

    it('defaults actions to [] when the orchestrator omits it', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.actions).toEqual([]);
    });

    it('accepts a field without type (omitted by the orchestrator)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [{ fieldName: 'email', displayName: 'Email', isRelationship: false }],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.fields[0].type).toBeUndefined();
    });

    it.each([null, ''])(
      'normalizes collectionDisplayName %p to collectionName',
      async displayName => {
        mockQuery.mockResolvedValue({
          collectionName: 'users',
          collectionId: 'col-users',
          collectionDisplayName: displayName,
          primaryKeyFields: ['id'],
          fields: [],
          actions: [],
        });

        const result = await port.getCollectionSchema('users', '42');

        expect(result.collectionDisplayName).toBe('users');
      },
    );

    it('accepts relationType BelongsToMany (many-to-many relation)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'tags',
            displayName: 'Tags',
            isRelationship: true,
            relationType: 'BelongsToMany',
            relatedCollectionName: 'tags',
            type: null,
          },
        ],
        actions: [],
      });

      await expect(port.getCollectionSchema('users', '42')).resolves.toMatchObject({
        collectionName: 'users',
      });
    });

    it("strips the target key from relatedCollectionName (Forest 'collection.key' reference)", async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'accounts',
        collectionId: 'col-accounts',
        collectionDisplayName: 'Accounts',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'store',
            displayName: 'Store',
            isRelationship: true,
            relationType: 'BelongsTo',
            relatedCollectionName: 'store.id',
            type: null,
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('accounts', '42');

      expect(result.fields[0].relatedCollectionName).toBe('store');
    });

    it('leaves relatedCollectionName unchanged when it carries no target key (no dot)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'accounts',
        collectionId: 'col-accounts',
        collectionDisplayName: 'Accounts',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'store',
            displayName: 'Store',
            isRelationship: true,
            relationType: 'BelongsTo',
            relatedCollectionName: 'store',
            type: null,
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('accounts', '42');

      expect(result.fields[0].relatedCollectionName).toBe('store');
    });

    it('accepts type File (Forest Admin extension)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          { fieldName: 'avatar', displayName: 'Avatar', isRelationship: false, type: 'File' },
        ],
        actions: [],
      });

      await expect(port.getCollectionSchema('users', '42')).resolves.toMatchObject({
        collectionName: 'users',
      });
    });

    it('accepts type [File] (array of files)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'attachments',
            displayName: 'Attachments',
            isRelationship: false,
            type: ['File'],
          },
        ],
        actions: [],
      });

      await expect(port.getCollectionSchema('users', '42')).resolves.toMatchObject({
        collectionName: 'users',
      });
    });

    it('accepts a composite type sent as the native record form { data: String }', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'embedded',
            displayName: 'Embedded',
            isRelationship: false,
            type: { data: 'String' },
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.fields[0].type).toEqual({ data: 'String' });
    });

    it('accepts the orchestrator wire form { fields: [{ field, type }] } and normalizes it to a record', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'embedded',
            displayName: 'Embedded',
            isRelationship: false,
            type: { fields: [{ field: 'data', type: 'String' }] },
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.fields[0].type).toEqual({ data: 'String' });
    });

    it('normalizes a multi-entry wire-form composite type to its full record form', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'profile',
            displayName: 'Profile',
            isRelationship: false,
            type: {
              fields: [
                { field: 'firstName', type: 'String' },
                { field: 'age', type: 'Number' },
              ],
            },
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.fields[0].type).toEqual({ firstName: 'String', age: 'Number' });
    });

    it('accepts a nested wire-form composite type (composite inside composite)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'meta',
            displayName: 'Meta',
            isRelationship: false,
            type: {
              fields: [
                {
                  field: 'inner',
                  type: { fields: [{ field: 'leaf', type: 'Boolean' }] },
                },
              ],
            },
          },
        ],
        actions: [],
      });

      const result = await port.getCollectionSchema('users', '42');

      expect(result.fields[0].type).toEqual({ inner: { leaf: 'Boolean' } });
    });

    it('rejects enumValues: [] (empty enum is invalid)', async () => {
      mockQuery.mockResolvedValue({
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'status',
            displayName: 'Status',
            isRelationship: false,
            type: 'Enum',
            enumValues: [],
          },
        ],
        actions: [],
      });

      await expect(port.getCollectionSchema('users', '42')).rejects.toThrow();
    });
  });

  describe('getMcpServerConfigs', () => {
    it('returns the Record<string, ToolConfig> map verbatim from the orchestrator', async () => {
      const configs = {
        'mcp-server-1': { url: 'https://mcp.example.com', type: 'http', headers: {} },
      };
      mockQuery.mockResolvedValue(configs);

      const result = await port.getMcpServerConfigs();

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/liana/mcp-server-configs-with-details',
      );
      expect(result).toEqual(configs);
    });

    it('returns an empty Record when the orchestrator has no MCP servers configured', async () => {
      mockQuery.mockResolvedValue({});

      const result = await port.getMcpServerConfigs();

      expect(result).toEqual({});
    });
  });

  describe('reportExecutorMetadata', () => {
    it('posts the version to the executor-metadata route', async () => {
      mockQuery.mockResolvedValue(undefined);

      await port.reportExecutorMetadata({ version: '1.2.3' });

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'post',
        '/api/workflow-orchestrator/executor-metadata',
        {},
        { version: '1.2.3' },
      );
    });
  });

  describe('hasRunAccess', () => {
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

    it('calls the access-check route with runId in the path and userId in the query', async () => {
      mockQuery.mockResolvedValue({ hasAccess: true });

      await port.hasRunAccess('run-42', user);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/run/run-42/access-check?userId=1',
      );
    });

    it('returns true when the server responds with hasAccess: true', async () => {
      mockQuery.mockResolvedValue({ hasAccess: true });

      const result = await port.hasRunAccess('run-42', user);

      expect(result).toBe(true);
    });

    it('returns false when the server responds with hasAccess: false', async () => {
      mockQuery.mockResolvedValue({ hasAccess: false });

      const result = await port.hasRunAccess('run-42', user);

      expect(result).toBe(false);
    });

    it('returns false (fail-secure) when the server responds with a malformed body', async () => {
      mockQuery.mockResolvedValue({});

      const result = await port.hasRunAccess('run-42', user);

      expect(result).toBe(false);
    });

    it('encodes special characters in the runId', async () => {
      mockQuery.mockResolvedValue({ hasAccess: true });

      await port.hasRunAccess('run/42 special', user);

      expect(mockQuery).toHaveBeenCalledWith(
        options,
        'get',
        '/api/workflow-orchestrator/run/run%2F42%20special/access-check?userId=1',
      );
    });
  });

  describe('error propagation', () => {
    it('propagates errors from ServerUtils.query on getAvailableRuns', async () => {
      mockQuery.mockRejectedValue(new Error('Network error'));

      await expect(port.getAvailableRuns(10)).rejects.toThrow('Network error');
    });

    it('propagates errors from getAvailableRun', async () => {
      mockQuery.mockRejectedValue(new Error('Network error'));

      await expect(port.getAvailableRun('run-1')).rejects.toThrow('Network error');
    });

    it('propagates errors from hasRunAccess', async () => {
      mockQuery.mockRejectedValue(new Error('Network error'));

      await expect(port.hasRunAccess('run-42', { id: 1 })).rejects.toThrow('Network error');
    });

    it('propagates errors from updateStepExecution', async () => {
      mockQuery.mockRejectedValue(new Error('Network error'));
      const outcome: StepOutcome = {
        type: 'guidance',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
      };

      await expect(port.updateStepExecution('42', outcome)).rejects.toThrow('Network error');
    });
  });

  describe('retry on transient failures', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('updateStepExecution retries on HTTP 503 and succeeds on the second attempt', async () => {
      mockQuery.mockRejectedValueOnce(makeHttpError(503)).mockResolvedValueOnce(null);
      const outcome: StepOutcome = {
        type: 'guidance',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
      };

      const promise = port.updateStepExecution('42', outcome);
      await jest.advanceTimersByTimeAsync(100);

      await expect(promise).resolves.toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery).toHaveBeenNthCalledWith(
        1,
        options,
        'post',
        '/api/workflow-orchestrator/update-step',
        {},
        expect.any(Object),
      );
    });

    it('updateStepExecution retries multiple times and succeeds on the third attempt', async () => {
      mockQuery
        .mockRejectedValueOnce(makeHttpError(503))
        .mockRejectedValueOnce(makeHttpError(503))
        .mockResolvedValueOnce(null);
      const outcome: StepOutcome = {
        type: 'guidance',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
      };

      const promise = port.updateStepExecution('42', outcome);
      await jest.advanceTimersByTimeAsync(100 + 500);

      await expect(promise).resolves.toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(3);
    });

    it('getCollectionSchema retries on HTTP 408 (timeout)', async () => {
      const validSchema: CollectionSchema = {
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          {
            fieldName: 'id',
            displayName: 'Id',
            isRelationship: false,
            type: 'String',
          },
        ],
        actions: [],
      };

      mockQuery.mockRejectedValueOnce(makeHttpError(408)).mockResolvedValueOnce(validSchema);

      const promise = port.getCollectionSchema('users', '42');
      await jest.advanceTimersByTimeAsync(100);

      await expect(promise).resolves.toMatchObject({ collectionName: 'users' });
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('getMcpServerConfigs retries on HTTP 502', async () => {
      mockQuery.mockRejectedValueOnce(makeHttpError(502)).mockResolvedValueOnce([]);

      const promise = port.getMcpServerConfigs();
      await jest.advanceTimersByTimeAsync(100);

      await expect(promise).resolves.toEqual([]);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });

    it('releaseRun does not retry a failure the other routes would retry', async () => {
      mockQuery.mockRejectedValue(makeHttpError(500));

      const promise = port.releaseRun('42', 'lock-1');
      await jest.advanceTimersByTimeAsync(100 + 500 + 2_000);

      await expect(promise).resolves.toBeUndefined();
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('does not retry on non-retryable HTTP errors (4xx)', async () => {
      mockQuery.mockRejectedValue(makeHttpError(400));
      const outcome: StepOutcome = {
        type: 'guidance',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
      };

      await expect(port.updateStepExecution('42', outcome)).rejects.toThrow();
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });
});
