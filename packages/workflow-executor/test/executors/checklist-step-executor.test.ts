import type { ChecklistStepDefinition } from '../../src/types/validated/step-definition';

import makeNamedOutcomeContext, { toolCallModel } from './named-outcome-context';
import ChecklistStepExecutor from '../../src/executors/checklist-step-executor';
import {
  ChecklistStepDefinitionSchema,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

const step: ChecklistStepDefinition = ChecklistStepDefinitionSchema.parse({
  type: StepType.Checklist,
  stepConfig: {
    points: [
      {
        id: 'balance',
        label: 'Balance is positive',
        verifiedBy: 'code',
        check: {
          left: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldName: 'balance' },
          operator: 'greater_than',
          right: { value: 0 },
        },
      },
      { id: 'email', label: 'Email looks professional', verifiedBy: 'ai' },
    ],
  },
});

const agentReturning = (values: Record<string, unknown>) => ({
  getRecord: jest.fn().mockResolvedValue({ collectionName: 'customers', recordId: [42], values }),
});

describe('ChecklistStepExecutor', () => {
  it('takes the passed flow without pausing when every point passes', async () => {
    const { model } = toolCallModel({
      verdicts: [{ pointId: 'email', verdict: 'ok', reason: 'Company domain' }],
    });
    const context = makeNamedOutcomeContext(
      step,
      agentReturning({ balance: '12.50', email: 'a@company.test' }),
      { model },
    );

    const { stepOutcome } = await new ChecklistStepExecutor(context).execute();

    expect(stepOutcome).toEqual({
      type: 'named-outcome',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'success',
      selectedOption: 'passed',
    });
    expect(await context.runStore.getStepExecutions('run-1')).toEqual([
      expect.objectContaining({
        executionResult: {
          points: [
            expect.objectContaining({
              id: 'balance',
              status: 'passed',
              verdict: 'ok',
              decidedBy: 'code',
              compared: [
                { label: 'Customers › Balance', value: 12.5 },
                { label: 'Expected value', value: 0 },
              ],
            }),
            expect.objectContaining({ id: 'email', verdict: 'ok', decidedBy: 'ai' }),
          ],
        },
      }),
    ]);
  });

  it('pauses on what did not pass, then takes the issues flow without reporting the note', async () => {
    const context = makeNamedOutcomeContext(step, agentReturning({ balance: -5, email: 'x' }));

    const paused = await new ChecklistStepExecutor(context).execute();
    const answered = await new ChecklistStepExecutor({
      ...context,
      incomingPendingData: {
        answers: [
          { pointId: 'balance', verdict: 'problem', note: 'Overdrawn since May' },
          { pointId: 'email', verdict: 'ok' },
        ],
      },
    }).execute();

    expect(paused.stepOutcome.status).toBe('awaiting-input');
    expect(answered.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'issues' });
    expect(JSON.stringify(answered)).not.toContain('Overdrawn');
    expect(await context.runStore.getStepExecutions('run-1')).toEqual([
      expect.objectContaining({
        executionResult: {
          points: [
            expect.objectContaining({ status: 'failed', verdict: 'problem', decidedBy: 'person' }),
            expect.objectContaining({ status: 'unsure', verdict: 'ok', decidedBy: 'person' }),
          ],
        },
      }),
    ]);
  });

  it('tells the operator what was expected and what to look at', async () => {
    const context = makeNamedOutcomeContext(
      ChecklistStepDefinitionSchema.parse({
        type: StepType.Checklist,
        stepConfig: {
          points: [
            {
              id: 'review',
              label: 'Review is planned',
              verifiedBy: 'code',
              check: {
                left: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldName: 'email' },
                operator: 'future',
              },
            },
            {
              id: 'call',
              label: 'Called',
              verifiedBy: 'person',
              instructions: 'Ask the birth date',
            },
          ],
        },
      }),
      agentReturning({ email: '2020-01-01T00:00:00.000Z' }),
    );

    await new ChecklistStepExecutor(context).execute();

    expect(await context.runStore.getStepExecutions('run-1')).toEqual([
      expect.objectContaining({
        pendingData: {
          points: [
            expect.objectContaining({
              status: 'failed',
              reason: 'Expected: a date in the future.',
            }),
            expect.objectContaining({ status: 'to-check', instructions: 'Ask the birth date' }),
          ],
        },
      }),
    ]);
  });
});
