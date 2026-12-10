import * as agentClient from '@forestadmin/agent-client';
import * as forestadminClient from '@forestadmin/forestadmin-client';

import { ERROR_CLASS_PATTERN, UNEXPECTED_ERROR_CLASS } from '../telemetry/tool-call-metrics';

export class ToolRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRefusalError';
  }
}

function errorClassNamesOf(module: Record<string, unknown>): string[] {
  return Object.values(module)
    .filter(
      (value): value is typeof Error =>
        typeof value === 'function' && value.prototype instanceof Error,
    )
    .map(errorClass => errorClass.name)
    .filter(name => ERROR_CLASS_PATTERN.test(name));
}

const FOREST_ERROR_CLASS_NAMES: ReadonlySet<string> = new Set([
  ...errorClassNamesOf(agentClient),
  ...errorClassNamesOf(forestadminClient),
  ToolRefusalError.name,
]);

// Tools hand the model a plain Error, stripped of transport detail; the error it started from is
// kept here rather than as `cause`, which parseAgentError would read back into the model's text.
const originalErrors = new WeakMap<Error, unknown>();

export function withOriginalError(modelSafeError: Error, original: unknown): Error {
  originalErrors.set(modelSafeError, original);

  return modelSafeError;
}

export default function toolErrorClassOf(error: unknown): string {
  const original =
    error instanceof Error && originalErrors.has(error) ? originalErrors.get(error) : error;
  const name = original instanceof Error ? original.constructor.name : undefined;

  return name && FOREST_ERROR_CLASS_NAMES.has(name) ? name : UNEXPECTED_ERROR_CLASS;
}
