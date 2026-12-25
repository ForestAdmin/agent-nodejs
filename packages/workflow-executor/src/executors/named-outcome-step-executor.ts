import type { StepExecutionResult } from '../types/execution-context';
import type { StepExecutionData } from '../types/step-execution-data';
import type { StepDefinition } from '../types/validated/step-definition';
import type { ErrorKind, NamedOutcomeStepOutcome } from '../types/validated/step-outcome';

import RecordStepExecutor from './record-step-executor';

export default abstract class NamedOutcomeStepExecutor<
  TStep extends StepDefinition,
  TExecution extends StepExecutionData,
> extends RecordStepExecutor<TStep> {
  protected override buildOutcomeResult(outcome: {
    status: NamedOutcomeStepOutcome['status'];
    error?: string;
    errorKind?: ErrorKind;
    errorSourceStepIndex?: number;
    selectedOption?: string;
    awaitingInputReason?: NamedOutcomeStepOutcome['awaitingInputReason'];
    wakeAt?: string;
  }): StepExecutionResult {
    return {
      stepOutcome: {
        type: 'named-outcome',
        stepId: this.context.stepId,
        stepIndex: this.context.stepIndex,
        ...outcome,
      },
    };
  }

  protected async findOwnExecution(): Promise<TExecution | undefined> {
    const executions = await this.context.runStore.getStepExecutions(this.context.runId);

    return executions.find(
      (e): e is TExecution =>
        e.type === this.context.stepDefinition.type && e.stepIndex === this.context.stepIndex,
    );
  }

  protected save(execution: TExecution): Promise<void> {
    return this.context.runStore.saveStepExecution(this.context.runId, execution);
  }

  // The error's name only: a provider or backend message can quote client data.
  protected logFailure(message: string, error: unknown): void {
    this.context.logger('Warn', `${this.context.stepDefinition.type}: ${message}`, {
      ...this.logCtx,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}
