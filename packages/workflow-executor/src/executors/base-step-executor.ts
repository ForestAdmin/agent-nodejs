import type {
  ExecutionContext,
  IStepExecutor,
  StepExecutionResult,
} from '../types/execution-context';
import type { ConfirmableStepExecutionData, StepExecutionData } from '../types/step-execution-data';
import type { Step } from '../types/validated/execution';
import type { StepDefinition, StepType } from '../types/validated/step-definition';
import type { ErrorKind, StepStatus } from '../types/validated/step-outcome';
import type {
  BaseMessage,
  DynamicStructuredTool,
  StructuredToolInterface,
} from '@forestadmin/ai-proxy';

import { SystemMessage } from '@forestadmin/ai-proxy';

import {
  AiAssistUnavailableError,
  AiInvokeTimeoutError,
  AiModelUnusableError,
  InvalidAiRequestError,
  MalformedToolCallError,
  MissingToolCallError,
  StepStateError,
  StepTimeoutError,
  WorkflowExecutorError,
  extractErrorMessage,
  isAiConfigurationError,
  toErrorOutcome,
  toStepFailure,
} from '../errors';
import patchBodySchemas from '../http/pending-data-validators';
import StepSummaryBuilder from './summary/step-summary-builder';
import { type TokenUsageEntry, TokenUsageEntrySchema } from '../types/validated/step-metrics';

// The latest step of that type with that id, because a loop repeats ids, and only inside the frame
// when one is given, since step ids are unique only per workflow and every call repeats them.
export function findLatestStepInFrame(
  previousSteps: readonly Step[],
  type: StepType,
  stepId: string,
  frameStepIndexes?: number[],
): Step | undefined {
  return previousSteps
    .filter(
      step =>
        step.stepDefinition.type === type &&
        step.stepOutcome.stepId === stepId &&
        (frameStepIndexes === undefined || frameStepIndexes.includes(step.stepOutcome.stepIndex)),
    )
    .at(-1);
}

// A step the executor ran has its execution at its own stepIndex. A revision clone never ran, so
// it inherits the record of the step it copied (originalStepIndex).
export function findStepExecution(
  step: Step,
  executions: StepExecutionData[],
): StepExecutionData | undefined {
  const own = executions.find(e => e.stepIndex === step.stepOutcome.stepIndex);
  if (own) return own;

  // An errored clone persists nothing, so inheriting the copied record would resurface the
  // superseded original's — only fall back when the clone didn't run-and-fail.
  if (step.originalStepIndex !== undefined && step.stepOutcome.status !== 'error') {
    return executions.find(e => e.stepIndex === step.originalStepIndex);
  }

  return undefined;
}

const TokenCountsSchema = TokenUsageEntrySchema.pick({
  inputTokens: true,
  outputTokens: true,
  cachedTokens: true,
});
type TokenCounts = Pick<TokenUsageEntry, 'inputTokens' | 'outputTokens' | 'cachedTokens'>;

type TokenUsageReply = {
  usage_metadata?: {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_token_details?: { cache_read?: unknown };
  };
  response_metadata?: { model_name?: unknown; model?: unknown };
};

export default abstract class BaseStepExecutor<TStep extends StepDefinition = StepDefinition>
  implements IStepExecutor
{
  protected readonly context: ExecutionContext<TStep>;

  constructor(context: ExecutionContext<TStep>) {
    this.context = context;
  }

  async execute(): Promise<StepExecutionResult> {
    this.context.logger('Debug', 'Step context', {
      ...this.logCtx,
      stepInput: this.context.stepDefinition,
    });

    this.context.logger('Info', 'Step execution started', this.logCtx);

    try {
      // Idempotency guard — mutating executors override this. Runs before doExecute so a cache
      // hit or uncertain-state error short-circuits before any side effect.
      const cached = await this.checkIdempotency();

      if (cached) {
        this.context.logger('Info', 'Step execution completed (replayed from cache)', {
          ...this.logCtx,
          stepStatus: cached.stepOutcome.status,
        });

        return cached;
      }

      const result = await this.runWithTimeout();

      this.context.logger('Info', 'Step execution completed', {
        ...this.logCtx,
        stepStatus: result.stepOutcome.status,
      });

      return result;
    } catch (error) {
      if (error instanceof StepTimeoutError) {
        this.context.logger('Error', error.message, {
          ...this.logCtx,
          timeoutS: this.context.stepTimeoutS,
        });

        return this.buildErrorOutcome(error);
      }

      if (error instanceof WorkflowExecutorError) {
        this.context.logger('Error', error.message, {
          ...this.logCtx,
          cause: extractErrorMessage(error.cause),
          stack: error.cause instanceof Error ? error.cause.stack : undefined,
        });

        return this.buildErrorOutcome(error);
      }

      const { cause: errorCause } = error as { cause?: unknown };
      this.context.logger('Error', 'Unexpected error during step execution', {
        ...this.logCtx,
        error: extractErrorMessage(error),
        cause: extractErrorMessage(errorCause),
        stack: error instanceof Error ? error.stack : undefined,
      });

      return {
        ...this.buildOutcomeResult({
          status: 'error',
          error: 'Unexpected error during step execution',
        }),
        failure: toStepFailure(error),
      };
    }
  }

  // Both catch branches below route through here, so neither can drop the classification. The
  // factory's own catch (step-executor-factory.ts) builds its outcome separately and keeps the kind.
  private buildErrorOutcome(error: WorkflowExecutorError): StepExecutionResult {
    return {
      ...this.buildOutcomeResult({ status: 'error', ...toErrorOutcome(error) }),
      failure: toStepFailure(error),
    };
  }

  protected abstract doExecute(): Promise<StepExecutionResult>;

  protected checkIdempotency(): Promise<StepExecutionResult | null> {
    return Promise.resolve(null);
  }

  // Promise.race doesn't abort the losing branch — it keeps running in the background. The .catch()
  // on execPromise must be attached BEFORE the race so a late rejection doesn't trigger
  // UnhandledPromiseRejection. Late resolutions are silently discarded.
  private async runWithTimeout(): Promise<StepExecutionResult> {
    const timeoutS = this.context.stepTimeoutS;
    if (!timeoutS || timeoutS <= 0) return this.doExecute();

    let timer: NodeJS.Timeout | undefined;
    let hasTimeoutFired = false;
    const execPromise = this.doExecute();

    execPromise.catch(err => {
      if (!hasTimeoutFired) return;
      this.context.logger('Warn', 'Step work rejected after timeout — result discarded', {
        ...this.logCtx,
        error: extractErrorMessage(err),
      });
    });

    try {
      return await Promise.race([
        execPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            hasTimeoutFired = true;
            reject(new StepTimeoutError(timeoutS));
          }, timeoutS * 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  protected abstract buildOutcomeResult(outcome: {
    status: StepStatus;
    error?: string;
    errorKind?: ErrorKind;
    errorSourceStepIndex?: number;
  }): StepExecutionResult;

  protected async findPendingExecution<TExec extends ConfirmableStepExecutionData>(
    type: string,
  ): Promise<TExec | undefined> {
    const stepExecutions = await this.context.runStore.getStepExecutions(this.context.runId);

    return stepExecutions.find(
      (e): e is TExec => (e as TExec).type === type && e.stepIndex === this.context.stepIndex,
    );
  }

  protected async patchAndReloadPendingData<TExec extends ConfirmableStepExecutionData>(
    pendingData?: unknown,
  ): Promise<TExec | undefined> {
    const { type } = this.context.stepDefinition;
    const execution = await this.findPendingExecution<TExec>(type);

    if (!execution) return undefined;

    if (pendingData === undefined) return execution;

    const schema = patchBodySchemas[execution.type];

    if (!schema) {
      throw new StepStateError(
        `No pending-data validator registered for step type "${execution.type}"`,
      );
    }

    const parsed = schema.safeParse(pendingData);

    if (!parsed.success) {
      throw new StepStateError(
        `Invalid pending data: ${parsed.error.issues.map(i => i.message).join(', ')}`,
      );
    }

    const userConfirmation = parsed.data as TExec['userConfirmation'];

    const updated: TExec = {
      ...execution,
      userConfirmation,
    };

    await this.context.runStore.saveStepExecution(this.context.runId, updated);

    return updated;
  }

  // userConfirmed branches: undefined → re-emit awaiting-input (POST not yet called);
  // false → declineConfirmation; true → resolveAndExecute.
  protected async handleConfirmationFlow<TExec extends ConfirmableStepExecutionData>(
    execution: TExec,
    resolveAndExecute: (execution: TExec) => Promise<StepExecutionResult>,
  ): Promise<StepExecutionResult> {
    if (!execution.pendingData) {
      throw new StepStateError(`Step at index ${this.context.stepIndex} has no pending data`);
    }

    const { userConfirmed } = execution.userConfirmation ?? {};

    if (userConfirmed === undefined) {
      return this.buildOutcomeResult({ status: 'awaiting-input' });
    }

    if (!userConfirmed) return this.declineConfirmation(execution);

    return resolveAndExecute(execution);
  }

  protected async declineConfirmation(
    execution: ConfirmableStepExecutionData,
  ): Promise<StepExecutionResult> {
    await this.context.runStore.saveStepExecution(this.context.runId, {
      ...execution,
      executionResult: { skipped: true },
    } as StepExecutionData);

    return this.buildOutcomeResult({ status: 'success' });
  }

  protected buildContextMessage(): SystemMessage {
    const { user, stepDefinition } = this.context;
    const now = new Date();

    const lines = [
      `Step executed by: ${user.firstName} ${user.lastName} (${user.email}, id: ${user.id})`,
      `Role: ${user.role} | Team: ${user.team}`,
      `Current date and time: ${now.toISOString()} (UTC)`,
    ];

    // Fall back to the step title only when there is no prompt — the prompt, when present, is the
    // authoritative intent (surfaced by each executor), so the title would just be noise.
    if (!stepDefinition.prompt?.trim() && stepDefinition.title) {
      lines.push(`Step title: "${stepDefinition.title}"`);
    }

    if (this.context.perRecordLabel) {
      lines.push(`This step runs once per record. This run is for ${this.context.perRecordLabel}.`);
    }

    return new SystemMessage(lines.join('\n'));
  }

  protected async buildPreviousStepsMessages(): Promise<SystemMessage[]> {
    if (!this.context.previousSteps.length) return [];

    const allStepExecutions = await this.context.runStore.getStepExecutions(this.context.runId);
    const summary = this.context.previousSteps
      .map(step => {
        const execution = this.resolveStepExecution(step, allStepExecutions);

        return StepSummaryBuilder.build(step.stepDefinition, step.stepOutcome, execution);
      })
      .join('\n\n');

    return [new SystemMessage(summary)];
  }

  // A step the executor ran has its execution at its own stepIndex. A revision clone never ran,
  // so it inherits the record of the step it copied (originalStepIndex). Own-index-first is what
  // stops a re-executed step (which has its own entry) from resurfacing the superseded
  // original's record.
  protected resolveStepExecution(
    step: Step,
    executions: StepExecutionData[],
  ): StepExecutionData | undefined {
    return findStepExecution(step, executions);
  }

  private static mergeLeadingSystemMessages(messages: BaseMessage[]): BaseMessage[] {
    let i = 0;
    while (i < messages.length && messages[i] instanceof SystemMessage) i += 1;
    if (i <= 1) return messages;

    const merged = new SystemMessage(
      messages
        .slice(0, i)
        .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .filter(Boolean)
        .join('\n\n'),
    );

    return [merged, ...messages.slice(i)];
  }

  private static assertNoMidArraySystemMessages(messages: BaseMessage[]): void {
    let seenNonSystem = false;

    for (let i = 0; i < messages.length; i += 1) {
      if (!(messages[i] instanceof SystemMessage)) {
        seenNonSystem = true;
      } else if (seenNonSystem) {
        throw new InvalidAiRequestError(
          `SystemMessage at position ${i} appears after a non-system message — move all system context to the front of the messages array.`,
        );
      }
    }
  }

  protected async invokeWithTools<T = Record<string, unknown>>(
    messages: BaseMessage[],
    tools: StructuredToolInterface[],
  ): Promise<{ toolName: string; args: T }> {
    BaseStepExecutor.assertNoMidArraySystemMessages(messages);
    const modelWithTools = this.context.model.bindTools(tools, { tool_choice: 'any' });
    const preparedMessages = BaseStepExecutor.mergeLeadingSystemMessages(messages);
    const aiTimeoutS = this.context.aiInvokeTimeoutS;
    const timeoutS = aiTimeoutS && aiTimeoutS > 0 ? aiTimeoutS : undefined;
    const signal = timeoutS ? AbortSignal.timeout(timeoutS * 1000) : undefined;

    let response;

    try {
      // `signal: undefined` is equivalent to passing no options — LangChain leaves the call un-timed.
      response = await modelWithTools.invoke(preparedMessages, { signal });
    } catch (err) {
      // Detect the timeout via our own signal, not the thrown error's name: providers wrap an
      // aborted request differently (AbortError, TimeoutError, APIUserAbortError, …).
      if (timeoutS !== undefined && signal?.aborted) throw new AiInvokeTimeoutError(timeoutS);

      if (isAiConfigurationError(err)) {
        throw new AiModelUnusableError(
          BaseStepExecutor.modelName(this.context.model),
          err as Error,
        );
      }

      throw err;
    }

    this.reportTokenUsage(response);

    const toolCall = response.tool_calls?.[0];

    if (toolCall !== undefined) {
      if (toolCall.args !== undefined && toolCall.args !== null) {
        return { toolName: toolCall.name, args: toolCall.args as T };
      }

      throw new MalformedToolCallError(toolCall.name ?? 'unknown', 'args field is missing or null');
    }

    const invalidCall = response.invalid_tool_calls?.[0];

    if (invalidCall) {
      throw new MalformedToolCallError(
        invalidCall.name ?? 'unknown',
        invalidCall.error ?? 'no details available',
      );
    }

    throw new MissingToolCallError();
  }

  private reportTokenUsage(response: TokenUsageReply): void {
    const { reportTokenUsage, stepDefinition, model } = this.context;
    const usage = BaseStepExecutor.readTokenCounts(response);

    if (!reportTokenUsage || !usage) return;

    // The configured name can be a placeholder, so the model the reply names comes first.
    const replyModel = response.response_metadata?.model_name ?? response.response_metadata?.model;

    try {
      reportTokenUsage({
        stepType: stepDefinition.type,
        model: typeof replyModel === 'string' ? replyModel : BaseStepExecutor.modelName(model),
        ...usage,
      });
    } catch (error) {
      // Telemetry never affects the step: this call's tokens are left uncounted.
      this.context.logger('Warn', 'Could not record the AI call token usage', {
        ...this.logCtx,
        error: extractErrorMessage(error),
      });
    }
  }

  private static readTokenCounts(response: TokenUsageReply): TokenCounts | undefined {
    const usage = response.usage_metadata;
    const counts = TokenCountsSchema.safeParse({
      inputTokens: usage?.input_tokens,
      outputTokens: usage?.output_tokens,
      cachedTokens: usage?.input_token_details?.cache_read ?? 0,
    });

    // A count the schema refuses would get the whole telemetry window refused, so it adds nothing.
    return counts.success ? counts.data : undefined;
  }

  // LangChain exposes the id under a different field per provider; unknown is better than a wrong
  // name in a message whose whole point is naming the model to fix.
  private static modelName(model: BaseStepExecutor['context']['model']): string {
    const named = model as unknown as { model?: string; modelName?: string };

    return named.model ?? named.modelName ?? 'unknown';
  }

  protected async invokeWithTool<T = Record<string, unknown>>(
    messages: BaseMessage[],
    tool: DynamicStructuredTool,
  ): Promise<T> {
    return (await this.invokeWithTools<T>(messages, [tool])).args;
  }

  // Tags any AI-call failure as AiAssistUnavailableError so callers can degrade to Manual;
  // an already-tagged error passes through (no double-wrapping when calls nest).
  protected async withAiAssist<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof AiAssistUnavailableError) throw error;
      // A model the provider refuses is a permanent configuration fault, not the transient
      // unavailability this degrade path exists for: degrading hides it behind a manual step that
      // never recovers, and the operator sees a workflow that silently stopped using the AI.
      if (error instanceof AiModelUnusableError) throw error;

      throw new AiAssistUnavailableError(error);
    }
  }

  protected logAiDegrade(reason: unknown): void {
    this.context.logger(
      'Warn',
      `${this.context.stepDefinition.type}: AI unavailable, degrading to manual`,
      { ...this.logCtx, error: extractErrorMessage(reason) },
    );
  }

  // Overridden by executors that carry type-specific log identifiers (e.g. McpStepExecutor).
  protected getExtraLogContext(): Record<string, unknown> {
    return {};
  }

  protected get logCtx() {
    const { runId, stepId, stepIndex, stepDefinition, baseRecordRef } = this.context;

    return {
      runId,
      stepId,
      stepIndex,
      stepType: stepDefinition.type,
      collection: baseRecordRef.collectionName,
      ...this.getExtraLogContext(),
    };
  }
}
