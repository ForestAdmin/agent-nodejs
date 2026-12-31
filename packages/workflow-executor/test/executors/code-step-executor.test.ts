import type { CodeStepDefinition } from '../../src/types/validated/step-definition';

import makeNamedOutcomeContext from './named-outcome-context';
import runCode from '../../src/executors/code-sandbox';
import CodeStepExecutor from '../../src/executors/code-step-executor';
import {
  CodeStepDefinitionSchema,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

const run = (code: string, input: Record<string, unknown> = {}) =>
  runCode({ code, input, now: '2026-01-01T00:00:00.000Z' });

describe('runCode', () => {
  it('hands the input and the date over, and reads the outcome back', async () => {
    expect(
      await run('return outcome(input.order.total > 10 ? "Big" : "Small", now)', {
        order: { total: 12 },
      }),
    ).toEqual({ outcome: 'Big', reason: '2026-01-01T00:00:00.000Z' });
  });

  it.each([
    ['the globals', '[typeof require, typeof process, typeof fetch, typeof setTimeout]'],
    [
      'a constructor',
      `['require', 'process', 'fetch', 'setTimeout'].map(name =>
        outcome.constructor('return typeof ' + name)())`,
    ],
  ])('reaches nothing of the host through %s', async (_, expression) => {
    expect(await run(`return outcome('Done', (${expression}).join())`)).toEqual({
      outcome: 'Done',
      reason: 'undefined,undefined,undefined,undefined',
    });
  });

  it('keeps nothing from one run to the next', async () => {
    await run('globalThis.kept = 1; Object.prototype.kept = 1; return outcome("Done")');

    expect(await run('return outcome("Done", typeof kept + typeof {}.kept)')).toEqual({
      outcome: 'Done',
      reason: 'undefinedundefined',
    });
  });

  it.each([
    ['a loop', 'while (true) {}'],
    ['a loop catching its errors', 'for (;;) { try { while (true) {} } catch (e) {} }'],
    ['a slow regular expression', '/^(a+)+$/.test("a".repeat(40) + "b")'],
  ])('stops %s', async (_, code) => {
    expect(await run(code)).toEqual({ error: 'The code ran for more than 1 second.' });
  });

  it('stops at the memory limit', async () => {
    expect(await run('return outcome(String(Array(5e6).fill(1).map(String).length))')).toEqual({
      error: expect.stringContaining('out of memory'),
    });
  });

  it.each([
    ['calls', 'const f = () => f(); f()'],
    [
      'nested values',
      'let a = []; for (let i = 0; i < 1e5; i++) a = [a]; return JSON.stringify(a)',
    ],
  ])('stops an endless depth of %s', async (_, code) => {
    expect(await run(code)).toEqual({ error: expect.stringContaining('stack overflow') });
  });

  it.each(['', 'return "Done"', 'return Promise.resolve(outcome("Done"))', 'return outcome()'])(
    'refuses a return that is no outcome: %s',
    async code => {
      expect(await run(code)).toEqual({ error: expect.stringContaining('must return outcome') });
    },
  );
});

describe('CodeStepExecutor', () => {
  const makeStep = (code: string): CodeStepDefinition =>
    CodeStepDefinitionSchema.parse({
      type: StepType.Code,
      outcomes: ['Paid', 'Late'],
      stepConfig: {
        rules: 'Late when the balance is negative',
        code,
        reads: [
          {
            name: 'customer',
            selectedRecordStepId: WORKFLOW_START_STEP_ID,
            fieldNames: ['balance'],
          },
        ],
        tests: [{ name: 'positive', input: { customer: { balance: 1 } }, expected: 'Paid' }],
      },
    });

  it('reports the outcome, and why the code failed only in the execution', async () => {
    const getRecord = jest.fn().mockResolvedValue({ values: { balance: -731 } });
    const code = `if (input.customer.balance < 0) throw new Error('balance ' + input.customer.balance);
      return outcome('Paid')`;
    const context = makeNamedOutcomeContext(makeStep(code), { getRecord });

    const { stepOutcome } = await new CodeStepExecutor(context).execute();

    expect(stepOutcome).toMatchObject({
      status: 'error',
      error: 'The code of this step failed. Open the step to see why.',
    });
    expect(JSON.stringify([stepOutcome, (context.logger as jest.Mock).mock.calls])).not.toContain(
      '731',
    );
    expect(await context.runStore.getStepExecutions('run-1')).toEqual([
      expect.objectContaining({ error: 'Error: balance -731' }),
    ]);
  });

  it('reads nothing when a test fails', async () => {
    const getRecord = jest.fn();
    const context = makeNamedOutcomeContext(makeStep('return outcome("Late")'), { getRecord });

    const { stepOutcome } = await new CodeStepExecutor(context).execute();

    expect(stepOutcome).toMatchObject({
      status: 'error',
      error: expect.stringContaining('positive'),
    });
    expect(getRecord).not.toHaveBeenCalled();
  });

  it('reads a decimal column as a number', async () => {
    const getRecord = jest.fn().mockResolvedValue({ values: { balance: '297309.50' } });
    const context = makeNamedOutcomeContext(
      makeStep('return outcome(typeof input.customer.balance === "number" ? "Paid" : "Late")'),
      { getRecord },
    );

    const { stepOutcome } = await new CodeStepExecutor(context).execute();

    expect(stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Paid' });
  });

  it('replays the stored outcome on a second dispatch', async () => {
    const getRecord = jest.fn().mockResolvedValue({ values: { balance: -1 } });
    const context = makeNamedOutcomeContext(
      makeStep('return outcome(input.customer.balance < 0 ? "Late" : "Paid", "balance")'),
      { getRecord },
    );

    const first = await new CodeStepExecutor(context).execute();
    const second = await new CodeStepExecutor(context).execute();

    expect(first.stepOutcome).toMatchObject({ status: 'success', selectedOption: 'Late' });
    expect(second).toEqual(first);
    expect(getRecord).toHaveBeenCalledTimes(1);
  });
});
