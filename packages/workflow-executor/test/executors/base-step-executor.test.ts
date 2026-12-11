/* eslint-disable max-classes-per-file */
import type { AgentPort } from '../../src/ports/agent-port';
import type { Logger } from '../../src/ports/logger-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext, StepExecutionResult } from '../../src/types/execution-context';
import type { StepExecutionData } from '../../src/types/step-execution-data';
import type { RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { StepDefinition } from '../../src/types/validated/step-definition';
import type {
  BaseStepStatus,
  ErrorKind,
  StepOutcome,
} from '../../src/types/validated/step-outcome';
import type { BaseMessage, DynamicStructuredTool } from '@forestadmin/ai-proxy';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import { HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';

import activityLogContext from './activity-log-context';
import {
  AgentPortError,
  AiAssistUnavailableError,
  AiInvokeTimeoutError,
  AiModelUnusableError,
  ExecutorEncryptionKeyMissingError,
  InvalidAiRequestError,
  MalformedToolCallError,
  MissingToolCallError,
  NoReadableFieldsError,
  NoRecordsError,
  RunStorePortError,
  SourceRecordMissingError,
  StepStateError,
} from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import BaseStepExecutor from '../../src/executors/base-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

/** Concrete subclass that exposes protected methods for testing. */
class TestableExecutor extends BaseStepExecutor {
  constructor(context: ExecutionContext, private readonly errorToThrow?: unknown) {
    super(context);
  }

  protected async doExecute(): Promise<StepExecutionResult> {
    if (this.errorToThrow !== undefined) throw this.errorToThrow;

    return this.buildOutcomeResult({ status: 'success' });
  }

  protected buildOutcomeResult(outcome: {
    status: BaseStepStatus;
    error?: string;
    errorKind?: ErrorKind;
    errorSourceStepIndex?: number;
  }): StepExecutionResult {
    return {
      stepOutcome: {
        type: 'record',
        stepId: this.context.stepId,
        stepIndex: this.context.stepIndex,
        status: outcome.status,
        ...(outcome.error !== undefined && { error: outcome.error }),
        ...(outcome.errorKind !== undefined && { errorKind: outcome.errorKind }),
        ...(outcome.errorSourceStepIndex !== undefined && {
          errorSourceStepIndex: outcome.errorSourceStepIndex,
        }),
      },
    };
  }

  override buildPreviousStepsMessages(): Promise<SystemMessage[]> {
    return super.buildPreviousStepsMessages();
  }

  override buildContextMessage(): SystemMessage {
    return super.buildContextMessage();
  }

  override withAiAssist<T>(call: () => Promise<T>): Promise<T> {
    return super.withAiAssist(call);
  }

  override invokeWithTool<T = Record<string, unknown>>(
    messages: BaseMessage[],
    tool: DynamicStructuredTool,
  ): Promise<T> {
    return super.invokeWithTool<T>(messages, tool);
  }
}

function makeHistoryEntry(
  overrides: { stepId?: string; stepIndex?: number; prompt?: string } = {},
): { stepDefinition: StepDefinition; stepOutcome: StepOutcome } {
  return {
    stepDefinition: {
      type: StepType.Condition,
      executionType: StepExecutionMode.Manual,
      options: ['A', 'B'],
      prompt: overrides.prompt ?? 'Pick one',
    },
    stepOutcome: {
      type: 'condition',
      stepId: overrides.stepId ?? 'step-1',
      stepIndex: overrides.stepIndex ?? 0,
      status: 'success',
    },
  };
}

function makeMockRunStore(stepExecutions: StepExecutionData[] = []): RunStore {
  return {
    init: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getStepExecutions: jest.fn().mockResolvedValue(stepExecutions),
    saveStepExecution: jest.fn().mockResolvedValue(undefined),
    deleteStepExecution: jest.fn().mockResolvedValue(undefined),
  };
}

function makeMockLogger(): Logger {
  return jest.fn();
}

function makeContext(
  overrides: Partial<ExecutionContext> & {
    agentPort?: AgentPort;
    activityLogger?: ActivityLogger;
    workflowPort?: WorkflowPort;
  } = {},
): ExecutionContext {
  const runId = overrides.runId ?? 'run-1';
  const workflowPort = overrides.workflowPort ?? ({} as WorkflowPort);
  const schemaCache = new SchemaCache();

  const base: Omit<ExecutionContext, 'agent' | 'activityLogger'> = {
    runId,
    stepId: 'step-0',
    stepIndex: 0,
    collectionId: 'col-1',
    baseRecordRef: {
      collectionName: 'customers',
      recordId: [1],
      stepIndex: 0,
    } as RecordRef,
    stepDefinition: {
      type: StepType.Condition,
      executionType: StepExecutionMode.Manual,
      options: ['A', 'B'],
      prompt: 'Pick one',
    },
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
    logger: makeMockLogger(),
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

describe('BaseStepExecutor', () => {
  describe('buildContextMessage', () => {
    it('falls back to the step title when there is no prompt', () => {
      const context = makeContext({
        stepDefinition: {
          type: StepType.Condition,
          executionType: StepExecutionMode.Manual,
          options: ['A', 'B'],
          title: 'Load the store',
        },
      });

      const message = new TestableExecutor(context).buildContextMessage();

      expect(message.content as string).toContain('Step title: "Load the store"');
    });

    it('omits the title when a prompt is present (the prompt is authoritative)', () => {
      const context = makeContext({
        stepDefinition: {
          type: StepType.Condition,
          executionType: StepExecutionMode.Manual,
          options: ['A', 'B'],
          prompt: 'Pick one',
          title: 'Load the store',
        },
      });

      const message = new TestableExecutor(context).buildContextMessage();

      expect(message.content as string).not.toContain('Step title');
    });

    it('omits the title line when the step has neither prompt nor title', () => {
      const context = makeContext({
        stepDefinition: {
          type: StepType.Condition,
          executionType: StepExecutionMode.Manual,
          options: ['A', 'B'],
        },
      });

      const message = new TestableExecutor(context).buildContextMessage();

      expect(message.content as string).not.toContain('Step title');
    });
  });

  describe('buildPreviousStepsMessages', () => {
    it('returns empty array for empty history', async () => {
      const executor = new TestableExecutor(makeContext());

      expect(await executor.buildPreviousStepsMessages()).toEqual([]);
    });

    it('calls getStepExecutions with runId and returns a SystemMessage with step content', async () => {
      const runStore = makeMockRunStore([
        {
          type: 'condition',
          stepIndex: 0,
          executionParams: { answer: 'Yes', reasoning: 'Order is valid' },
          executionResult: { answer: 'Yes' },
        },
      ]);
      const executor = new TestableExecutor(
        makeContext({
          previousSteps: [makeHistoryEntry({ stepId: 'cond-1', stepIndex: 0, prompt: 'Approve?' })],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();

      expect(runStore.getStepExecutions).toHaveBeenCalledWith('run-1');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toBeInstanceOf(SystemMessage);
      expect(messages[0].content).toContain('Step "cond-1"');
      expect(messages[0].content).toContain('Prompt: Approve?');
    });

    it('separates multiple previous steps with a blank line', async () => {
      const runStore = makeMockRunStore([
        {
          type: 'condition',
          stepIndex: 0,
          executionParams: { answer: 'Yes', reasoning: 'Valid' },
          executionResult: { answer: 'Yes' },
        },
        {
          type: 'condition',
          stepIndex: 1,
          executionParams: { answer: 'No', reasoning: 'Wrong' },
          executionResult: { answer: 'No' },
        },
      ]);
      const executor = new TestableExecutor(
        makeContext({
          previousSteps: [
            makeHistoryEntry({ stepId: 'cond-1', stepIndex: 0, prompt: 'First?' }),
            makeHistoryEntry({ stepId: 'cond-2', stepIndex: 1, prompt: 'Second?' }),
          ],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();
      const content = messages[0].content as string;

      expect(content).toContain('Step "cond-1"');
      expect(content).toContain('Step "cond-2"');
      expect(content).toContain('\n\nStep "cond-2"');
    });
  });

  describe('previous-steps summary after revision', () => {
    // A revision clone never ran under its own (new) stepIndex — its execution lives at the
    // copied step's index (originalStepIndex). The summary resolves own-index first, then the
    // copied step; own-first is what stops a re-executed step from resurfacing the superseded
    // original's execution detail.

    function makeCloneEntry(
      overrides: { stepId?: string; stepIndex?: number; prompt?: string },
      originalStepIndex: number,
    ): Step {
      return { ...makeHistoryEntry(overrides), originalStepIndex };
    }

    it("resolves a clone summary from the copied step's execution", async () => {
      const runStore = makeMockRunStore([
        {
          type: 'condition',
          stepIndex: 3,
          executionParams: { answer: 'Yes', reasoning: 'REASONING-AT-IDX-3' },
          executionResult: { answer: 'Yes' },
        },
      ]);
      const executor = new TestableExecutor(
        makeContext({
          // clone runs under idx 7 but copies idx 3; the executor never ran idx 7
          previousSteps: [makeCloneEntry({ stepId: 'cond-1', stepIndex: 7 }, 3)],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();
      const content = messages[0].content as string;

      expect(content).toContain('Step "cond-1"');
      expect(content).toContain('REASONING-AT-IDX-3');
    });

    it("uses the step's own execution, never the copied original's, when both exist", async () => {
      const runStore = makeMockRunStore([
        {
          type: 'condition',
          stepIndex: 3,
          executionParams: { answer: 'No', reasoning: 'SUPERSEDED-ORIGINAL' },
          executionResult: { answer: 'No' },
        },
        {
          type: 'condition',
          stepIndex: 7,
          executionParams: { answer: 'Yes', reasoning: 'OWN-FRESH' },
          executionResult: { answer: 'Yes' },
        },
      ]);
      const executor = new TestableExecutor(
        makeContext({
          // a re-executed step carries originalStepIndex but has its OWN execution at idx 7
          previousSteps: [makeCloneEntry({ stepId: 'cond-1', stepIndex: 7 }, 3)],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();
      const content = messages[0].content as string;

      expect(content).toContain('OWN-FRESH');
      expect(content).not.toContain('SUPERSEDED-ORIGINAL');
    });

    it('falls back to outcome History when neither own nor copied step has an execution', async () => {
      const runStore = makeMockRunStore([]);
      const executor = new TestableExecutor(
        makeContext({
          previousSteps: [makeCloneEntry({ stepId: 'cond-1', stepIndex: 7 }, 3)],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();
      const content = messages[0].content as string;

      expect(content).toContain('Step "cond-1"');
      expect(content).toContain('History:');
    });

    it('does not surface executions of steps absent from previousSteps (dead branch)', async () => {
      const runStore = makeMockRunStore([
        {
          type: 'condition',
          stepIndex: 0,
          executionParams: { answer: 'Yes', reasoning: 'LIVE-INPUT' },
          executionResult: { answer: 'Yes' },
        },
        {
          type: 'condition',
          stepIndex: 5,
          executionParams: { answer: 'No', reasoning: 'DEAD-INPUT' },
          executionResult: { answer: 'No' },
        },
      ]);
      const executor = new TestableExecutor(
        makeContext({
          previousSteps: [makeHistoryEntry({ stepId: 'cond-1', stepIndex: 0 })],
          runStore,
        }),
      );

      const messages = await executor.buildPreviousStepsMessages();
      const content = messages[0].content as string;

      expect(content).toContain('LIVE-INPUT');
      expect(content).not.toContain('DEAD-INPUT');
    });
  });

  describe('execute error handling', () => {
    it('converts NoRecordsError to an operator-classified error outcome', async () => {
      const executor = new TestableExecutor(makeContext(), new NoRecordsError());

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome.error).toBe('No records available');
      expect(result.stepOutcome.errorKind).toBe('operator');
    });

    // Index 0 is a real source step, so the boundary cannot presence-check it by truthiness.
    it('carries a source step index of 0 onto the outcome', async () => {
      const executor = new TestableExecutor(
        makeContext(),
        new SourceRecordMissingError('Load the order', {
          errorKind: 'operator',
          errorSourceStepIndex: 0,
        }),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.errorSourceStepIndex).toBe(0);
      expect(result.stepOutcome.errorKind).toBe('operator');
    });

    it('reports an unclassified error without an errorKind', async () => {
      const executor = new TestableExecutor(
        makeContext(),
        new StepStateError('Step at index 0 has no pending data'),
      );

      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('error');
      expect(result.stepOutcome).not.toHaveProperty('errorKind');
    });

    describe('failure attribution', () => {
      it('names a configuration error by its class, as expected', async () => {
        const executor = new TestableExecutor(makeContext(), new NoReadableFieldsError('orders'));

        const result = await executor.execute();

        expect(result.failure).toEqual({ errorClass: 'NoReadableFieldsError', unexpected: false });
      });

      it('names a missing executor encryption key by its class, as expected', async () => {
        const executor = new TestableExecutor(
          makeContext(),
          new ExecutorEncryptionKeyMissingError(),
        );

        const result = await executor.execute();

        expect(result.failure).toEqual({
          errorClass: 'ExecutorEncryptionKeyMissingError',
          unexpected: false,
        });
      });

      it('names a thrown TypeError Unexpected, as unexpected', async () => {
        const executor = new TestableExecutor(
          makeContext(),
          new TypeError("Cannot read properties of undefined (reading 'id')"),
        );

        const result = await executor.execute();

        expect(result.failure).toEqual({ errorClass: 'Unexpected', unexpected: true });
      });

      it('names a TypeError wrapped by an agent call Unexpected, as unexpected', async () => {
        const executor = new TestableExecutor(
          makeContext(),
          new AgentPortError('getRecord', new TypeError('Cannot read properties of undefined')),
        );

        const result = await executor.execute();

        expect(result.failure).toEqual({ errorClass: 'Unexpected', unexpected: true });
      });

      it('names a ReferenceError wrapped by an AI call Unexpected, as unexpected', async () => {
        const executor = new TestableExecutor(
          makeContext(),
          new AiAssistUnavailableError(new ReferenceError('model is not defined')),
        );

        const result = await executor.execute();

        expect(result.failure).toEqual({ errorClass: 'Unexpected', unexpected: true });
      });

      it('names an agent call failing on the agent side by its class, as expected', async () => {
        const executor = new TestableExecutor(
          makeContext(),
          new AgentPortError('getRecord', new Error('socket hang up')),
        );

        const result = await executor.execute();

        expect(result.failure).toEqual({ errorClass: 'AgentPortError', unexpected: false });
      });

      it('keeps the failure off the outcome sent to the orchestrator', async () => {
        const executor = new TestableExecutor(makeContext(), new NoReadableFieldsError('orders'));

        const result = await executor.execute();

        expect(result.stepOutcome).toEqual({
          type: 'record',
          stepId: 'step-0',
          stepIndex: 0,
          status: 'error',
          error: 'This record type has no readable fields configured in Forest Admin.',
          errorKind: 'configuration',
        });
      });

      it('carries no failure when the step succeeds', async () => {
        const executor = new TestableExecutor(makeContext());

        const result = await executor.execute();

        expect(result).not.toHaveProperty('failure');
      });
    });

    describe('unexpected error handling', () => {
      // A thrown non-WorkflowExecutorError has no kind to carry — it keeps today's framing.
      it('returns error outcome instead of rethrowing', async () => {
        const executor = new TestableExecutor(makeContext(), new Error('db connection refused'));
        const result = await executor.execute();
        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.error).toBe('Unexpected error during step execution');
        expect(result.stepOutcome).not.toHaveProperty('errorKind');
      });

      it('logs the full error context when logger is provided', async () => {
        const logger = makeMockLogger();
        const executor = new TestableExecutor(
          makeContext({ logger }),
          new Error('db connection refused'),
        );
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Unexpected error during step execution',
          expect.objectContaining({
            runId: 'run-1',
            stepId: 'step-0',
            stepIndex: 0,
            error: 'db connection refused',
          }),
        );
      });

      it('includes stepType in info logs for started and completed steps', async () => {
        const logger = makeMockLogger();
        const executor = new TestableExecutor(makeContext({ logger }));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Info',
          'Step execution started',
          expect.objectContaining({ stepType: StepType.Condition }),
        );
        expect(logger).toHaveBeenCalledWith(
          'Info',
          'Step execution completed',
          expect.objectContaining({ stepType: StepType.Condition }),
        );
      });

      it('includes stepType in cache-replay log', async () => {
        class CachedExecutor extends TestableExecutor {
          override checkIdempotency() {
            return Promise.resolve(this.buildOutcomeResult({ status: 'success' }));
          }
        }
        const logger = makeMockLogger();
        const executor = new CachedExecutor(makeContext({ logger }));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Info',
          'Step execution completed (replayed from cache)',
          expect.objectContaining({ stepType: StepType.Condition }),
        );
      });

      it('logs the step outcome as stepStatus, not status, in the completed log', async () => {
        class AwaitingInputExecutor extends TestableExecutor {
          protected override async doExecute(): Promise<StepExecutionResult> {
            const { stepOutcome } = this.buildOutcomeResult({ status: 'success' });

            return { stepOutcome: { ...stepOutcome, status: 'awaiting-input' } };
          }
        }
        const logger = makeMockLogger();
        const executor = new AwaitingInputExecutor(makeContext({ logger }));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Info',
          'Step execution completed',
          expect.objectContaining({ stepStatus: 'awaiting-input' }),
        );
        expect(logger).not.toHaveBeenCalledWith(
          'Info',
          'Step execution completed',
          expect.objectContaining({ status: expect.anything() }),
        );
      });

      it('logs the step outcome as stepStatus, not status, in the cache-replay log', async () => {
        class CachedExecutor extends TestableExecutor {
          override checkIdempotency(): Promise<StepExecutionResult> {
            const { stepOutcome } = this.buildOutcomeResult({ status: 'success' });

            return Promise.resolve({ stepOutcome: { ...stepOutcome, status: 'awaiting-input' } });
          }
        }
        const logger = makeMockLogger();
        const executor = new CachedExecutor(makeContext({ logger }));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Info',
          'Step execution completed (replayed from cache)',
          expect.objectContaining({ stepStatus: 'awaiting-input' }),
        );
        expect(logger).not.toHaveBeenCalledWith(
          'Info',
          'Step execution completed (replayed from cache)',
          expect.objectContaining({ status: expect.anything() }),
        );
      });

      it('includes stack trace in log context', async () => {
        const logger = makeMockLogger();
        const err = new Error('db connection refused');
        const executor = new TestableExecutor(makeContext({ logger }), err);
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Unexpected error during step execution',
          expect.objectContaining({ stack: err.stack }),
        );
      });

      it('handles non-Error throwables without crashing', async () => {
        const executor = new TestableExecutor(makeContext(), 'a raw string thrown');
        const result = await executor.execute();
        expect(result.stepOutcome.status).toBe('error');
      });

      it('includes cause in log when non-WorkflowExecutorError has a cause', async () => {
        const logger = makeMockLogger();
        const cause = new Error('root cause');
        const error = Object.assign(new Error('wrapper error'), { cause });
        const executor = new TestableExecutor(makeContext({ logger }), error);
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Unexpected error during step execution',
          expect.objectContaining({ cause: 'root cause' }),
        );
      });

      it('sets cause to undefined in log when error has no cause', async () => {
        const logger = makeMockLogger();
        const executor = new TestableExecutor(makeContext({ logger }), new Error('no cause'));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Unexpected error during step execution',
          expect.objectContaining({ cause: undefined }),
        );
      });

      it('includes stepType in log context', async () => {
        const logger = makeMockLogger();
        const executor = new TestableExecutor(makeContext({ logger }), new Error('boom'));
        await executor.execute();
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Unexpected error during step execution',
          expect.objectContaining({ stepType: StepType.Condition }),
        );
      });
    });

    it('logs cause when WorkflowExecutorError has a cause', async () => {
      const logger = makeMockLogger();
      const cause = new Error('db timeout');
      const error = new RunStorePortError('saveStepExecution', cause);
      const executor = new TestableExecutor(makeContext({ logger }), error);
      await executor.execute();
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Run store "saveStepExecution" failed: db timeout',
        expect.objectContaining({
          cause: 'db timeout',
          stack: cause.stack,
          stepType: StepType.Condition,
        }),
      );
    });

    it('logs error.message even when WorkflowExecutorError has no cause', async () => {
      const logger = makeMockLogger();
      const err = new MissingToolCallError();
      const executor = new TestableExecutor(makeContext({ logger }), err);
      await executor.execute();
      expect(logger).toHaveBeenCalledWith(
        'Error',
        err.message,
        expect.not.objectContaining({ cause: expect.anything() }),
      );
    });
  });

  describe('step execution timeout', () => {
    class SlowExecutor extends BaseStepExecutor {
      constructor(context: ExecutionContext, private readonly delayMs: number) {
        super(context);
      }

      protected async doExecute(): Promise<StepExecutionResult> {
        await new Promise(resolve => {
          setTimeout(resolve, this.delayMs);
        });

        return this.buildOutcomeResult({ status: 'success' });
      }

      protected buildOutcomeResult(outcome: {
        status: BaseStepStatus;
        error?: string;
      }): StepExecutionResult {
        return {
          stepOutcome: {
            type: 'record',
            stepId: this.context.stepId,
            stepIndex: this.context.stepIndex,
            status: outcome.status,
            ...(outcome.error !== undefined && { error: outcome.error }),
          },
        };
      }
    }

    it('returns error outcome with timeout userMessage when step exceeds stepTimeoutS', async () => {
      jest.useFakeTimers();

      try {
        // 0.05s → 50ms after the executor's *1000 conversion.
        const executor = new SlowExecutor(makeContext({ stepTimeoutS: 0.05 }), 10_000);
        const resultPromise = executor.execute();
        await Promise.resolve(); // flush checkIdempotency microtask so timers are registered
        jest.advanceTimersByTime(60);
        const result = await resultPromise;

        expect(result.stepOutcome.status).toBe('error');
        expect((result.stepOutcome as { error?: string }).error).toBe(
          'The step took too long to complete. Please try again, or contact your administrator if the problem persists.',
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('names a timed-out step StepTimeoutError, as expected', async () => {
      jest.useFakeTimers();

      try {
        const executor = new SlowExecutor(makeContext({ stepTimeoutS: 0.05 }), 10_000);
        const resultPromise = executor.execute();
        await Promise.resolve();
        jest.advanceTimersByTime(60);
        const result = await resultPromise;

        expect(result.failure).toEqual({ errorClass: 'StepTimeoutError', unexpected: false });
      } finally {
        jest.useRealTimers();
      }
    });

    it('returns success when step finishes before stepTimeoutS', async () => {
      const executor = new SlowExecutor(makeContext({ stepTimeoutS: 5 }), 5);
      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
    });

    it('does not apply a timeout when stepTimeoutS is unset', async () => {
      jest.useFakeTimers();

      try {
        const executor = new SlowExecutor(makeContext({ stepTimeoutS: undefined }), 1_000);
        const resultPromise = executor.execute();
        // Advance past a hypothetical default; no timeout should fire
        jest.advanceTimersByTime(10_000);
        jest.useRealTimers();
        const result = await resultPromise;
        expect(result.stepOutcome.status).toBe('success');
      } finally {
        jest.useRealTimers();
      }
    });

    it('ignores stepTimeoutS <= 0 (treated as disabled)', async () => {
      const executor = new SlowExecutor(makeContext({ stepTimeoutS: 0 }), 5);
      const result = await executor.execute();

      expect(result.stepOutcome.status).toBe('success');
    });

    it('logs structured context (runId/stepId/timeoutS/stepType) when a step times out', async () => {
      jest.useFakeTimers();

      try {
        const logger = makeMockLogger();
        // 0.05s → 50ms after the executor's *1000 conversion.
        const executor = new SlowExecutor(makeContext({ stepTimeoutS: 0.05, logger }), 10_000);
        const resultPromise = executor.execute();
        await Promise.resolve(); // flush checkIdempotency microtask so timers are registered
        jest.advanceTimersByTime(60);
        await resultPromise;

        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Step execution exceeded timeout of 0.05s',
          expect.objectContaining({
            runId: 'run-1',
            stepId: 'step-0',
            stepIndex: 0,
            stepType: StepType.Condition,
            timeoutS: 0.05,
          }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('logs a late rejection of the losing promise as info (no UnhandledPromiseRejection)', async () => {
      class FailingAfterTimeoutExecutor extends BaseStepExecutor {
        protected async doExecute(): Promise<StepExecutionResult> {
          await new Promise(resolve => {
            setTimeout(resolve, 1_000);
          });
          throw new Error('late agent failure');
        }

        protected buildOutcomeResult(outcome: {
          status: BaseStepStatus;
          error?: string;
        }): StepExecutionResult {
          return {
            stepOutcome: {
              type: 'record',
              stepId: this.context.stepId,
              stepIndex: this.context.stepIndex,
              status: outcome.status,
              ...(outcome.error !== undefined && { error: outcome.error }),
            },
          };
        }
      }

      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);

      try {
        const logger = makeMockLogger();
        const executor = new FailingAfterTimeoutExecutor(
          // 0.01s → 10ms; fires before doExecute()'s 1s delay.
          makeContext({ stepTimeoutS: 0.01, logger }),
        );

        await executor.execute();
        // Let the underlying doExecute() reject after the timeout
        await new Promise(resolve => {
          setTimeout(resolve, 1_100);
        });

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'Step work rejected after timeout — result discarded',
          expect.objectContaining({
            runId: 'run-1',
            stepId: 'step-0',
            stepType: StepType.Condition,
            error: 'late agent failure',
          }),
        );
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    }, 5_000);

    it('does not log discard message when step rejects before timeout', async () => {
      const logger = makeMockLogger();
      const executor = new TestableExecutor(
        makeContext({ stepTimeoutS: 5, logger }),
        new Error('normal step error'),
      );

      await executor.execute();

      expect(logger).not.toHaveBeenCalledWith(
        'Warn',
        'Step work rejected after timeout — result discarded',
        expect.anything(),
      );
    });
  });

  describe('invokeWithTool', () => {
    function makeMockModel(response: unknown) {
      const invoke = jest.fn().mockResolvedValue(response);

      return {
        model: {
          bindTools: jest.fn().mockReturnValue({ invoke }),
        } as unknown as ExecutionContext['model'],
        invoke,
      };
    }

    const dummyTool = {} as DynamicStructuredTool;
    const dummyMessages = [] as BaseMessage[];

    it('returns args from the first tool call', async () => {
      const { model } = makeMockModel({
        tool_calls: [{ name: 'tool', args: { key: 'value' }, id: 'c1' }],
      });
      const executor = new TestableExecutor(makeContext({ model }));

      const result = await executor.invokeWithTool(dummyMessages, dummyTool);

      expect(result).toEqual({ key: 'value' });
    });

    it('binds tool with tool_choice "any"', async () => {
      const { model } = makeMockModel({
        tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
      });
      const executor = new TestableExecutor(makeContext({ model }));

      await executor.invokeWithTool(dummyMessages, dummyTool);

      expect(model.bindTools).toHaveBeenCalledWith([dummyTool], { tool_choice: 'any' });
    });

    describe('token usage', () => {
      const toolCall = { name: 'tool', args: { key: 'value' }, id: 'c1' };
      const usageMetadata = {
        input_tokens: 1200,
        output_tokens: 80,
        total_tokens: 1280,
        input_token_details: { cache_read: 1000 },
      };

      function modelNamed(response: unknown, names: { model?: string; modelName?: string }) {
        const { model } = makeMockModel(response);

        return Object.assign(model, names);
      }

      it("reports one call's input, output and cached tokens under the reply's model and the step type", async () => {
        const reportTokenUsage = jest.fn();
        const model = modelNamed(
          {
            tool_calls: [toolCall],
            usage_metadata: usageMetadata,
            response_metadata: { model_name: 'gpt-4.1-2025-04-14' },
          },
          { model: 'acme-deployment' },
        );
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(reportTokenUsage).toHaveBeenCalledWith({
          stepType: StepType.Condition,
          model: 'gpt-4.1-2025-04-14',
          inputTokens: 1200,
          outputTokens: 80,
          cachedTokens: 1000,
        });
      });

      it("reports under the reply's model field when it carries no model_name, as Anthropic replies do", async () => {
        const reportTokenUsage = jest.fn();
        const model = modelNamed(
          {
            tool_calls: [toolCall],
            usage_metadata: usageMetadata,
            response_metadata: { model: 'claude-sonnet-4-5-20250929' },
          },
          { model: 'acme-deployment' },
        );
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(reportTokenUsage).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'claude-sonnet-4-5-20250929' }),
        );
      });

      it('falls back to the configured model name when the reply names none', async () => {
        const reportTokenUsage = jest.fn();
        const model = modelNamed(
          { tool_calls: [toolCall], usage_metadata: usageMetadata },
          { modelName: 'claude-sonnet-4-5' },
        );
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(reportTokenUsage).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'claude-sonnet-4-5' }),
        );
      });

      it('counts no cached tokens when the reply gives no cache detail', async () => {
        const reportTokenUsage = jest.fn();
        const { input_token_details: cacheDetails, ...withoutCache } = usageMetadata;
        const { model } = makeMockModel({ tool_calls: [toolCall], usage_metadata: withoutCache });
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(cacheDetails.cache_read).toBe(1000);
        expect(reportTokenUsage).toHaveBeenCalledWith(
          expect.objectContaining({ inputTokens: 1200, outputTokens: 80, cachedTokens: 0 }),
        );
      });

      it('reports nothing and still returns the args when the reply carries no usage data', async () => {
        const reportTokenUsage = jest.fn();
        const { model } = makeMockModel({ tool_calls: [toolCall] });
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        const result = await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(result).toEqual({ key: 'value' });
        expect(reportTokenUsage).not.toHaveBeenCalled();
      });

      it.each([
        ['a missing output count', { input_tokens: 10 }],
        ['a count that is not a number', { input_tokens: '10', output_tokens: 2 }],
        ['a negative count', { input_tokens: -1, output_tokens: 2 }],
        ['a fractional count', { input_tokens: 1.5, output_tokens: 2 }],
        [
          'a cached count that is not a number',
          { ...usageMetadata, input_token_details: { cache_read: Number.NaN } },
        ],
      ])('reports nothing when the usage data has %s', async (_, usage) => {
        const reportTokenUsage = jest.fn();
        const { model } = makeMockModel({ tool_calls: [toolCall], usage_metadata: usage });
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        const result = await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(result).toEqual({ key: 'value' });
        expect(reportTokenUsage).not.toHaveBeenCalled();
      });

      it('still reports the tokens of a reply without a tool call, then fails as before', async () => {
        const reportTokenUsage = jest.fn();
        const { model } = makeMockModel({ tool_calls: [], usage_metadata: usageMetadata });
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage }));

        await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
          MissingToolCallError,
        );
        expect(reportTokenUsage).toHaveBeenCalledWith(
          expect.objectContaining({ inputTokens: 1200, outputTokens: 80, cachedTokens: 1000 }),
        );
      });

      it('returns the args and logs a warning when reporting the tokens throws', async () => {
        const logger = makeMockLogger();
        const reportTokenUsage = jest.fn(() => {
          throw new Error('aggregator broke');
        });
        const { model } = makeMockModel({ tool_calls: [toolCall], usage_metadata: usageMetadata });
        const executor = new TestableExecutor(makeContext({ model, reportTokenUsage, logger }));

        const result = await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(result).toEqual({ key: 'value' });
        expect(logger).toHaveBeenCalledWith(
          'Warn',
          'Could not record the AI call token usage',
          expect.objectContaining({ runId: 'run-1', stepId: 'step-0', error: 'aggregator broke' }),
        );
      });

      it('reads the usage without failing when the step has no token reporter', async () => {
        const { model } = makeMockModel({ tool_calls: [toolCall], usage_metadata: usageMetadata });
        const executor = new TestableExecutor(makeContext({ model }));

        await expect(executor.invokeWithTool(dummyMessages, dummyTool)).resolves.toEqual({
          key: 'value',
        });
      });
    });

    it('throws MissingToolCallError when tool_calls is undefined', async () => {
      const { model } = makeMockModel({});
      const executor = new TestableExecutor(makeContext({ model }));

      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        MissingToolCallError,
      );
    });

    it('throws MissingToolCallError when tool_calls is empty', async () => {
      const { model } = makeMockModel({ tool_calls: [] });
      const executor = new TestableExecutor(makeContext({ model }));

      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        MissingToolCallError,
      );
    });

    it('throws MalformedToolCallError when invalid_tool_calls is present', async () => {
      const { model } = makeMockModel({
        tool_calls: [],
        invalid_tool_calls: [{ name: 'my-tool', args: '{bad', error: 'Parse error' }],
      });
      const executor = new TestableExecutor(makeContext({ model }));

      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        MalformedToolCallError,
      );
      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        'AI returned a malformed tool call for "my-tool": Parse error',
      );
    });

    it('throws MalformedToolCallError with "unknown" when invalid_tool_call has no name', async () => {
      const { model } = makeMockModel({
        tool_calls: [],
        invalid_tool_calls: [{ error: 'Something broke' }],
      });
      const executor = new TestableExecutor(makeContext({ model }));

      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        MalformedToolCallError,
      );
      await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toThrow(
        'AI returned a malformed tool call for "unknown": Something broke',
      );
    });

    describe('SystemMessage handling for Anthropic compat', () => {
      it('merges multiple leading SystemMessages into a single one', async () => {
        const { model, invoke } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model }));
        const messages = [
          new SystemMessage('context'),
          new SystemMessage('previous steps'),
          new SystemMessage('step prompt'),
          new HumanMessage('request'),
        ];

        await executor.invokeWithTool(messages, dummyTool);

        const passedMessages = invoke.mock.calls[0][0] as BaseMessage[];
        expect(passedMessages).toHaveLength(2);
        expect(passedMessages[0]).toBeInstanceOf(SystemMessage);
        expect(passedMessages[0].content).toBe('context\n\nprevious steps\n\nstep prompt');
        expect(passedMessages[1]).toBeInstanceOf(HumanMessage);
      });

      it('leaves messages unchanged when only one leading SystemMessage', async () => {
        const { model, invoke } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model }));
        const messages = [new SystemMessage('only system'), new HumanMessage('request')];

        await executor.invokeWithTool(messages, dummyTool);

        expect(invoke).toHaveBeenCalledWith(messages, { signal: undefined });
      });

      it('leaves messages unchanged when there is no SystemMessage', async () => {
        const { model, invoke } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model }));
        const messages = [new HumanMessage('only human')];

        await executor.invokeWithTool(messages, dummyTool);

        expect(invoke).toHaveBeenCalledWith(messages, { signal: undefined });
      });

      it('throws when a SystemMessage appears after a non-system message', async () => {
        const { model } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model }));
        const messages = [
          new SystemMessage('leading'),
          new HumanMessage('request'),
          new SystemMessage('mid-array (invalid for Anthropic)'),
        ];

        await expect(executor.invokeWithTool(messages, dummyTool)).rejects.toThrow(
          InvalidAiRequestError,
        );
        await expect(executor.invokeWithTool(messages, dummyTool)).rejects.toThrow(
          /SystemMessage at position 2 appears after a non-system message/,
        );
      });
    });

    describe('AI model rejected by the provider', () => {
      function makeRejectingModelNamed(
        error: unknown,
        model = 'eu.anthropic.claude-opus-4-5-v1:0',
      ) {
        const invoke = jest.fn().mockRejectedValue(error);

        return {
          bindTools: jest.fn().mockReturnValue({ invoke }),
          model,
        } as unknown as ExecutionContext['model'];
      }

      it.each(['ResourceNotFoundException', 'AccessDeniedException'])(
        'turns a %s into an actionable message naming the model and the reason',
        async name => {
          const providerErr = Object.assign(
            new Error('The provided model identifier is invalid.'),
            { name },
          );
          const executor = new TestableExecutor(
            makeContext({ model: makeRejectingModelNamed(providerErr) }),
          );

          const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

          expect(err).toBeInstanceOf(AiModelUnusableError);
          expect((err as AiModelUnusableError).userMessage).toContain(
            'eu.anthropic.claude-opus-4-5-v1:0',
          );
          expect((err as AiModelUnusableError).userMessage).toContain(name);
          // The provider's own sentence belongs in the technical message, not in the UI.
          expect((err as AiModelUnusableError).message).toContain(
            'The provided model identifier is invalid.',
          );
        },
      );

      // The allowlist validates the shape of a Bedrock id, never its existence, so a typo in
      // AI_MODEL boots fine and only surfaces here. Condition and MCP steps call this directly,
      // outside the degrade path, where an unclassified error reads as "unexpected" and sends the
      // operator to the workflow rather than to AI_MODEL.
      it('classifies a ValidationException that names the model identifier', async () => {
        const providerErr = Object.assign(new Error('The provided model identifier is invalid.'), {
          name: 'ValidationException',
        });
        const executor = new TestableExecutor(
          makeContext({ model: makeRejectingModelNamed(providerErr) }),
        );

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect(err).toBeInstanceOf(AiModelUnusableError);
        expect((err as AiModelUnusableError).errorKind).toBe('configuration');
      });

      // Bedrock's catch-all: the same exception name covers a request the model configuration is
      // innocent of, so it must not be read as "this model is unusable".
      it('leaves an oversized prompt alone: ValidationException is not a model fault', async () => {
        const providerErr = Object.assign(new Error('Input is too long for requested model.'), {
          name: 'ValidationException',
        });
        const executor = new TestableExecutor(
          makeContext({ model: makeRejectingModelNamed(providerErr) }),
        );

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect(err).not.toBeInstanceOf(AiModelUnusableError);
        expect((err as Error).message).toBe('Input is too long for requested model.');
      });

      it('leaves an unrelated provider failure alone', async () => {
        const providerErr = Object.assign(new Error('socket hang up'), { name: 'NetworkError' });
        const executor = new TestableExecutor(
          makeContext({ model: makeRejectingModelNamed(providerErr) }),
        );

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect(err).not.toBeInstanceOf(AiModelUnusableError);
        expect((err as Error).message).toBe('socket hang up');
      });

      it('says unknown rather than guessing when the model exposes no id', async () => {
        const providerErr = Object.assign(new Error('nope'), {
          name: 'ResourceNotFoundException',
        });
        const model = {
          bindTools: jest
            .fn()
            .mockReturnValue({ invoke: jest.fn().mockRejectedValue(providerErr) }),
        } as unknown as ExecutionContext['model'];
        const executor = new TestableExecutor(makeContext({ model }));

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect((err as AiModelUnusableError).userMessage).toContain('"unknown"');
      });
    });

    describe('AI model rejected, through the degrade path', () => {
      it('does not degrade to manual: a refused model is permanent, not transient', async () => {
        const providerErr = Object.assign(new Error('The provided model identifier is invalid.'), {
          name: 'ResourceNotFoundException',
        });
        const model = {
          bindTools: jest
            .fn()
            .mockReturnValue({ invoke: jest.fn().mockRejectedValue(providerErr) }),
          model: 'eu.anthropic.claude-opus-4-5-v1:0',
        } as unknown as ExecutionContext['model'];
        const executor = new TestableExecutor(makeContext({ model }));

        const err = await executor
          .withAiAssist(() => executor.invokeWithTool(dummyMessages, dummyTool))
          .catch(e => e);

        expect(err).toBeInstanceOf(AiModelUnusableError);
        expect(err).not.toBeInstanceOf(AiAssistUnavailableError);
      });

      // The whole point of narrowing isAiConfigurationError: a prompt too big for the model is a
      // step the operator can still complete by hand, not a workflow that must stop.
      it('degrades to manual on an oversized prompt', async () => {
        const model = {
          bindTools: jest.fn().mockReturnValue({
            invoke: jest.fn().mockRejectedValue(
              Object.assign(new Error('Input is too long for requested model.'), {
                name: 'ValidationException',
              }),
            ),
          }),
          model: 'eu.anthropic.claude-opus-4-5-v1:0',
        } as unknown as ExecutionContext['model'];
        const executor = new TestableExecutor(makeContext({ model }));

        const err = await executor
          .withAiAssist(() => executor.invokeWithTool(dummyMessages, dummyTool))
          .catch(e => e);

        expect(err).toBeInstanceOf(AiAssistUnavailableError);
      });

      it('still degrades on an unrelated AI failure', async () => {
        const model = {
          bindTools: jest.fn().mockReturnValue({
            invoke: jest.fn().mockRejectedValue(new Error('socket hang up')),
          }),
        } as unknown as ExecutionContext['model'];
        const executor = new TestableExecutor(makeContext({ model }));

        const err = await executor
          .withAiAssist(() => executor.invokeWithTool(dummyMessages, dummyTool))
          .catch(e => e);

        expect(err).toBeInstanceOf(AiAssistUnavailableError);
      });

      it('keeps the provider sentence out of the message shown to the workflow author', () => {
        const denial = Object.assign(
          new Error(
            'User: arn:aws:iam::311698134084:user/forest-bedrock-test is not authorized to ' +
              'perform: bedrock:InvokeModel on resource: arn:aws:bedrock:eu-west-1:311698134084:...',
          ),
          { name: 'AccessDeniedException' },
        );
        const err = new AiModelUnusableError('eu.anthropic.claude-opus-4-5-v1:0', denial);

        expect(err.userMessage).not.toContain('311698134084');
        expect(err.userMessage).not.toContain('arn:aws:iam');
        expect(err.userMessage).toContain('AccessDeniedException');
        expect(err.message).toContain('arn:aws:iam');
        expect(err.errorKind).toBe('configuration');
      });
    });

    describe('AI invoke timeout', () => {
      // Model whose invoke rejects immediately with the given error (no abort involved).
      function makeRejectingModel(error: unknown) {
        const invoke = jest.fn().mockRejectedValue(error);

        return {
          model: {
            bindTools: jest.fn().mockReturnValue({ invoke }),
          } as unknown as ExecutionContext['model'],
          invoke,
        };
      }

      // Model whose invoke hangs until the call's AbortSignal fires, then rejects — like a provider
      // SDK forwarding an aborted request. `rejectWith` simulates the provider wrapping the abort
      // under its own error type; defaults to the signal's reason (our AiInvokeTimeoutError).
      function makeAbortAwareModel(rejectWith?: unknown) {
        const invoke = jest.fn().mockImplementation(
          (_messages, options?: { signal?: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              const { signal } = options ?? {};
              signal?.addEventListener('abort', () => reject(rejectWith ?? signal.reason));
            }),
        );

        return {
          model: {
            bindTools: jest.fn().mockReturnValue({ invoke }),
          } as unknown as ExecutionContext['model'],
          invoke,
        };
      }

      it('throws AiInvokeTimeoutError when the model invoke hangs past aiInvokeTimeoutS', async () => {
        const { model } = makeAbortAwareModel();
        // 0.02s → 20ms after the executor's *1000 conversion.
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: 0.02 }));

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect(err).toBeInstanceOf(AiInvokeTimeoutError);
        expect((err as Error).message).toContain('0.02s');
      });

      it('maps to AiInvokeTimeoutError even when the provider wraps the abort under its own error name', async () => {
        // e.g. Anthropic surfaces an aborted request as APIUserAbortError, not AbortError/TimeoutError —
        // detection is by signal.aborted, not by the thrown error's name.
        const providerErr = Object.assign(new Error('Request was aborted.'), {
          name: 'APIUserAbortError',
        });
        const { model } = makeAbortAwareModel(providerErr);
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: 0.02 }));

        const err = await executor.invokeWithTool(dummyMessages, dummyTool).catch(e => e);

        expect(err).toBeInstanceOf(AiInvokeTimeoutError);
      });

      it('passes an AbortSignal as the second arg to model.invoke', async () => {
        const { model, invoke } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: 5 }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(invoke).toHaveBeenCalledWith(expect.any(Array), {
          signal: expect.any(AbortSignal),
        });
      });

      it('passes an undefined signal (un-timed) when aiInvokeTimeoutS is unset', async () => {
        const { model, invoke } = makeMockModel({
          tool_calls: [{ name: 'tool', args: {}, id: 'c1' }],
        });
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: undefined }));

        await executor.invokeWithTool(dummyMessages, dummyTool);

        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith(expect.any(Array), { signal: undefined });
      });

      it('treats aiInvokeTimeoutS <= 0 as disabled (signal undefined, abort not mapped)', async () => {
        const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
        const invoke = jest
          .fn()
          .mockResolvedValueOnce({ tool_calls: [{ name: 'tool', args: {}, id: 'c1' }] })
          .mockRejectedValueOnce(abortErr);
        const model = {
          bindTools: jest.fn().mockReturnValue({ invoke }),
        } as unknown as ExecutionContext['model'];
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: 0 }));

        await executor.invokeWithTool(dummyMessages, dummyTool);
        expect(invoke.mock.calls[0]).toEqual([expect.any(Array), { signal: undefined }]);

        // With the timeout disabled, an abort is not ours to translate — it bubbles up untouched.
        await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toBe(abortErr);
      });

      it('rethrows non-abort errors without wrapping them', async () => {
        const apiError = Object.assign(new Error('OpenAI 503'), { status: 503, name: 'APIError' });
        const { model } = makeRejectingModel(apiError);
        const executor = new TestableExecutor(makeContext({ model, aiInvokeTimeoutS: 5 }));

        await expect(executor.invokeWithTool(dummyMessages, dummyTool)).rejects.toBe(apiError);
      });

      // End-to-end: a timed-out AI invoke must surface through execute() as an error outcome
      // carrying the AI-specific userMessage (distinct from the step-timeout message).
      it('surfaces a timed-out AI invoke as an error outcome with the AI-specific userMessage', async () => {
        class InvokingExecutor extends TestableExecutor {
          protected override async doExecute(): Promise<StepExecutionResult> {
            await this.invokeWithTool(dummyMessages, dummyTool);

            return this.buildOutcomeResult({ status: 'success' });
          }
        }
        const { model } = makeAbortAwareModel();
        const executor = new InvokingExecutor(makeContext({ model, aiInvokeTimeoutS: 0.02 }));

        const result = await executor.execute();

        expect(result.stepOutcome.status).toBe('error');
        expect(result.stepOutcome.error).toBe(
          'The AI provider did not respond in time. Please try again, or contact your administrator if the problem persists.',
        );
      });
    });
  });

  describe('patchAndReloadPendingData', () => {
    class PatchingExecutor extends BaseStepExecutor {
      async callPatchAndReload(pendingData?: unknown) {
        return (
          this as unknown as { patchAndReloadPendingData(d?: unknown): Promise<unknown> }
        ).patchAndReloadPendingData(pendingData);
      }

      protected async doExecute(): Promise<StepExecutionResult> {
        return this.buildOutcomeResult({ status: 'success' });
      }

      protected buildOutcomeResult(outcome: {
        status: BaseStepStatus;
        error?: string;
      }): StepExecutionResult {
        return {
          stepOutcome: {
            type: 'record',
            stepId: this.context.stepId,
            stepIndex: this.context.stepIndex,
            status: outcome.status,
          },
        };
      }
    }

    it('throws StepStateError when no schema is registered for the step type', async () => {
      const runStore = makeMockRunStore([
        { type: 'read-record', stepIndex: 0 } as unknown as StepExecutionData,
      ]);
      const executor = new PatchingExecutor(
        makeContext({
          runStore,
          stepDefinition: {
            type: StepType.ReadRecord,
            executionType: StepExecutionMode.FullyAutomated,
          },
        }),
      );

      await expect(executor.callPatchAndReload({ someField: 'x' })).rejects.toThrow(StepStateError);
      await expect(executor.callPatchAndReload({ someField: 'x' })).rejects.toThrow(
        'No pending-data validator registered for step type "read-record"',
      );
    });
  });
});
