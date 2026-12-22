import type { StepOutcome } from '../../types/validated/step-outcome';

// The executor proposed an action (pendingData), but the user completed the step in the front
// without going through the trigger endpoint, so no executionResult was written. The confirmation
// flow, a skip and Full AI always write one before the step is marked done.
export function isHandledManually(execution: object, stepStatus: StepOutcome['status']): boolean {
  const { pendingData, executionResult } = execution as {
    pendingData?: unknown;
    executionResult?: unknown;
  };

  return stepStatus === 'success' && pendingData !== undefined && executionResult === undefined;
}

export function describeEmptyLoad(emptyLoadIndex: number): string {
  return `Skipped: the load at index ${emptyLoadIndex} loaded no record, so this step did nothing.`;
}
