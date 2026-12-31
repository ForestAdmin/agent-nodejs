import type { AgentAudit } from '../../src/ports/agent-port';
import type { CustomerRequestWaiting } from '../../src/types/step-execution-data';
import type { Step } from '../../src/types/validated/execution';

import makeNamedOutcomeContext from './named-outcome-context';
import { ActionRequiresApprovalError } from '../../src/errors';
import CustomerRequestStepExecutor from '../../src/executors/customer-request-step-executor';
import {
  ChecklistStepDefinitionSchema,
  CustomerRequestStepDefinitionSchema,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-01-01T09:00:00.000Z');

const checklist = ChecklistStepDefinitionSchema.parse({
  type: StepType.Checklist,
  stepConfig: {
    points: [
      { id: 'document', label: 'Signed document', verifiedBy: 'person' },
      {
        id: 'email',
        label: 'Contact email',
        verifiedBy: 'code',
        check: {
          left: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldName: 'email' },
          operator: 'present',
        },
      },
    ],
  },
});

function setup({
  problemIds = ['document'],
  executeAction = jest.fn(async (_query, _user, audit?: AgentAudit) => {
    await audit?.beforeCall?.();

    return { result: {} };
  }),
}: { problemIds?: string[]; executeAction?: jest.Mock } = {}) {
  const record = { email: '' };
  const context = makeNamedOutcomeContext(
    CustomerRequestStepDefinitionSchema.parse({
      type: StepType.CustomerRequest,
      stepConfig: {
        checklistStepId: 'checklist',
        send: {
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          actionName: 'send-message',
          messageField: 'body',
        },
      },
    }),
    { executeAction, getRecord: jest.fn(async () => ({ values: { ...record } })) as jest.Mock },
    {
      previousSteps: [
        {
          stepDefinition: checklist,
          stepOutcome: {
            type: 'named-outcome',
            stepId: 'checklist',
            stepIndex: 0,
            status: 'success',
            selectedOption: 'issues',
          },
        } as Step,
      ],
    },
  );
  const run = async (incomingPendingData?: unknown) =>
    (await new CustomerRequestStepExecutor({ ...context, incomingPendingData }).execute())
      .stepOutcome;

  const pending = async () => {
    const executions = await context.runStore.getStepExecutions('run-1');

    return (executions.find(e => e.stepIndex === 1) as { pendingData: CustomerRequestWaiting })
      .pendingData;
  };

  const init = () =>
    context.runStore.saveStepExecution('run-1', {
      type: 'checklist',
      stepIndex: 0,
      executionResult: {
        points: checklist.stepConfig.points.map(({ id, label, verifiedBy }) => ({
          id,
          label,
          verifiedBy,
          status: 'failed',
          verdict: problemIds.includes(id) ? 'problem' : 'ok',
          decidedBy: 'person',
        })),
      },
    });

  return { context, executeAction, record, run, pending, init };
}

describe('CustomerRequestStepExecutor', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends the message once, and nothing on a second click or an early dispatch', async () => {
    const { executeAction, run, init, pending } = setup();
    await init();

    expect(await run()).toMatchObject({ status: 'awaiting-input' });
    const sent = await run({ kind: 'send', message: 'Please send the document.' });
    await run({ kind: 'send', message: 'Please send the document.' });
    jest.setSystemTime(START + DAY);
    const early = await run();

    expect(sent).toEqual({
      type: 'named-outcome',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'awaiting-input',
      awaitingInputReason: 'customer-reply',
      wakeAt: new Date(START + 3 * DAY).toISOString(),
    });
    expect(early).toEqual(sent);
    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(executeAction.mock.calls[0][0]).toMatchObject({
      values: { body: 'Please send the document.' },
      skipApprovalRequest: true,
    });
    expect((await pending()).reminders).toEqual([]);
  });

  it('never sends again when nobody knows whether the action ran', async () => {
    const executeAction = jest.fn(async (_query, _user, audit?: AgentAudit) => {
      await audit?.beforeCall?.();
      throw new Error('socket hang up while sending "Please send the document."');
    });
    const { context, run, init } = setup({ executeAction });
    await init();
    await run();

    const failed = await run({ kind: 'send', message: 'Please send the document.' });
    const retried = await run();
    const resent = await run({ kind: 'send', message: 'Please send the document.' });

    expect([failed, retried, resent].map(outcome => outcome.status)).toEqual([
      'error',
      'error',
      'error',
    ]);
    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([failed, (context.logger as jest.Mock).mock.calls])).not.toContain(
      'send the document',
    );
  });

  it('goes back to the draft when the action needs an approval', async () => {
    const executeAction = jest.fn(async (_query, _user, audit?: AgentAudit) => {
      await audit?.beforeCall?.();
      throw new ActionRequiresApprovalError('send-message');
    });
    const { run, init, pending } = setup({ executeAction });
    await init();
    await run();

    const refused = await run({ kind: 'send', message: 'Edited message' });

    expect(refused).toMatchObject({ status: 'error', error: expect.stringContaining('approval') });
    expect(await pending()).toMatchObject({ phase: 'draft', message: 'Edited message' });
    expect(await run()).toMatchObject({ status: 'awaiting-input' });
  });

  it('records a due reminder once even when it cannot be sent, and always wakes later', async () => {
    const { executeAction, run, init, pending } = setup();
    await init();
    await run();
    await run({ kind: 'send', message: 'Hello' });
    executeAction.mockRejectedValueOnce(new Error('unreachable'));

    jest.setSystemTime(START + 3 * DAY);
    const reminded = await run();
    await run();

    expect(executeAction).toHaveBeenCalledTimes(2);
    expect((await pending()).reminders).toEqual([
      { day: 3, dueAt: new Date(START + 3 * DAY).toISOString() },
    ]);
    expect(reminded).toMatchObject({ wakeAt: new Date(START + 7 * DAY).toISOString() });

    jest.setSystemTime(START + 14 * DAY);
    const lateReply = await run({ kind: 'reply', receivedPointIds: [] });

    expect(lateReply).toMatchObject({
      status: 'awaiting-input',
      wakeAt: new Date(START + 14 * DAY + 60_000).toISOString(),
    });
    expect(await run()).toMatchObject({ status: 'success', selectedOption: 'no-answer' });
  });

  it('is received once the data shows it and the operator confirms the rest', async () => {
    const { record, run, init, pending } = setup({ problemIds: ['document', 'email'] });
    await init();
    await run();
    const waiting = await run({ kind: 'send', message: 'Hello' });
    const { nextReminderAt } = await pending();
    const confirmed = await run({ kind: 'reply', receivedPointIds: ['document', 'email'] });
    const { items } = await pending();
    record.email = 'a@company.test';

    expect(items[1]).toMatchObject({
      verifiedBy: 'code',
      status: 'missing',
      compared: [{ label: 'Customers › Email', value: '' }],
    });
    expect(waiting).toMatchObject({ wakeAt: new Date(START + DAY / 4).toISOString() });
    expect(nextReminderAt).toBe(new Date(START + 3 * DAY).toISOString());
    expect(confirmed).toMatchObject({ status: 'awaiting-input' });
    expect(await run()).toMatchObject({ status: 'success', selectedOption: 'received' });
  });
});
