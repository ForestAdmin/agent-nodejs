/* eslint-disable max-classes-per-file */
import type { ErrorKind } from '../types/validated/step-outcome';

export function causeMessage(error: unknown): string | undefined {
  const { cause } = (error ?? {}) as { cause?: unknown };

  return cause instanceof Error ? cause.message : undefined;
}

// Cascades through err.message → err.parent.message (Sequelize) → err.cause.message → err.name,
// so wrapped infra errors (SequelizeConnectionRefusedError has an empty .message) don't log as empty.
export function extractErrorMessage(err?: unknown): string | undefined {
  if (err === undefined) return undefined;
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;

  const { parent } = err as { parent?: unknown };
  if (parent instanceof Error && parent.message) return parent.message;

  const { cause } = err as { cause?: unknown };
  if (cause instanceof Error && cause.message) return cause.message;

  return err.name || 'Unknown error';
}

export abstract class WorkflowExecutorError extends Error {
  readonly userMessage: string;
  cause?: unknown;

  // The kind of failure, declared once by each family below via defaultErrorKind. The throw site
  // overrides it only where the same error can be either kind depending on why it was raised.
  errorKind?: ErrorKind;
  static readonly defaultErrorKind?: ErrorKind;

  // Set when the error is about a different step than the one being executed.
  errorSourceStepIndex?: number;

  constructor(message: string, userMessage?: string) {
    super(message);
    this.name = this.constructor.name;
    this.userMessage = userMessage ?? message;
    this.errorKind = (this.constructor as typeof WorkflowExecutorError).defaultErrorKind;
  }
}

// Domain error CATEGORIES (transport-agnostic). toHttpError maps each category to one HTTP status,
// so a new request-level error gets the right status simply by extending the right category — no
// per-error binding in the HTTP layer. These are for Runner/request-level outcomes that surface
// over HTTP; step-execution failures (RecordNotFoundError, …) stay plain WorkflowExecutorError —
// they never reach toHttpError (the step executor turns them into a step error outcome).
export abstract class NotFoundError extends WorkflowExecutorError {}
export abstract class AccessDeniedError extends WorkflowExecutorError {}
export abstract class UnavailableError extends WorkflowExecutorError {}

// One abstract per classified kind: the family declares it once and a new member joins by extending
// it. An error extending neither stays unclassified, which is what preserves today's framing.
export abstract class WorkflowConfigurationError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'configuration';
}

export abstract class WorkflowOperatorError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'operator';
}

// Kept apart from configuration because its members name the calling Sub-workflow step as the
// remedy, where most configuration errors name a fix only an Admin can make.
export abstract class WorkflowCallSiteError extends WorkflowExecutorError {
  static override readonly defaultErrorKind: ErrorKind = 'call-site';
}
