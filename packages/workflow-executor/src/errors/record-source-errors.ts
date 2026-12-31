/* eslint-disable max-classes-per-file */
import type { ErrorKind } from '../types/validated/step-outcome';

import {
  WorkflowCallSiteError,
  WorkflowConfigurationError,
  WorkflowExecutorError,
  WorkflowOperatorError,
} from './base';

// A "Related to" / "On record" source step ran but loaded no record, so the step that uses it has
// no source to act on ("no source record"). Distinct from a bad config — the
// user can continue without. Wording is step-type-neutral (shared by load-related and trigger-action).
// The kind comes from the throw site: only there is it known whether a candidate was on offer.
// A Multiple source loaded an empty list: what its records are called, and whether a Sub-workflow
// call, rather than the failing step itself, was to run once for each.
export type EmptySourceList = { recordsName?: string; forCall?: boolean };

function emptyListMessage(sourceTitle: string | undefined, list: EmptySourceList): string {
  const source = sourceTitle ? `"${sourceTitle}"` : 'Its source step';
  // "loaded no <records>" already says there was a list to run over.
  const runner = list.forCall ? 'the Sub-workflow' : 'this step';

  return `${source} loaded no ${list.recordsName ?? 'records'}, so ${runner} has none to run for.`;
}

export class SourceRecordMissingError extends WorkflowExecutorError {
  readonly emptyList?: EmptySourceList;

  constructor(
    sourceTitle?: string,
    options: {
      errorKind?: ErrorKind;
      errorSourceStepIndex?: number;
      emptyList?: EmptySourceList;
    } = {},
  ) {
    const from = sourceTitle ? `"${sourceTitle}"` : 'its source step';
    super(
      `Source step ${from} loaded no record`,
      options.emptyList
        ? emptyListMessage(sourceTitle, options.emptyList)
        : `This step uses ${from} as its source, but that step didn't load any record.`,
    );
    this.errorKind = options.errorKind ?? this.errorKind;
    this.errorSourceStepIndex = options.errorSourceStepIndex;
    this.emptyList = options.emptyList;
  }
}

// One level of fan-out only: the editor and the orchestrator refuse it too, so only a hand-edited
// or stale workflow gets here.
export class MultipleOnPerRecordSourceError extends WorkflowConfigurationError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'This step';
    super(
      `Load Related Record ${step} is set to Multiple on a source that already runs once per record`,
      `${step} loads multiple records from a source that already runs once per record. Set it to "Single record".`,
    );
  }
}

export class MissingConditionQuantifierError extends WorkflowConfigurationError {
  constructor(option: string, fieldName: string) {
    super(
      `Condition on "${fieldName}" for option "${option}" reads per-record data without a quantifier`,
      `The option "${option}" reads "${fieldName}" from a step that runs once per record without saying whether any, every or no record must match. Reconfigure this decision step.`,
    );
  }
}

export class PerRecordSubWorkflowEndConditionError extends WorkflowConfigurationError {
  constructor(option: string, sourceStepId: string) {
    super(
      `Condition for option "${option}" reads the End of Sub-workflow step "${sourceStepId}", which ran once per record`,
      `The option "${option}" reads the End of a Sub-workflow step that runs once for each record, so it reached several Ends. A decision cannot read them yet. Reconfigure this decision step.`,
    );
  }
}

export class RecordNotOfferedError extends WorkflowExecutorError {
  constructor(recordId: string) {
    super(
      `Record "${recordId}" was not among the candidates offered`,
      'A record picked is not among those this step offered. Pick the records again.',
    );
  }
}

// The write-ahead marker was still set: the change was cut off after it started, by a restart or
// the step timeout, so it may have landed and running it again could apply it twice.
export class RecordChangeInterruptedError extends WorkflowExecutorError {
  constructor() {
    super(
      'Record change was cut off after it started',
      'The change on this record was cut off after it started and may already be applied. Check the record before you retry.',
    );
  }
}

// Not SourceRecordMissingError: the source loaded several records and the call carries no record
// index, as from an orchestrator that opens one call only, so the remedy is the Sub-workflow step.
export class SourceLoadsSeveralRecordsError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call pins ${step}, which loads several records`,
      `The Sub-workflow step that called this workflow takes its record from ${step}, which loads several records. Set its record to a step that loads one.`,
    );
  }
}

export class SeveralSourceRecordsError extends WorkflowConfigurationError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'This step';
    super(
      `${step} takes one record from a step that loads several`,
      `${step} needs a single record, but takes it from a step that loads several. Edit the step to pick another record.`,
    );
  }
}

// A call opened once per record names its record by position, so a position past the records the
// Multiple step loaded means the call no longer matches that step.
export class CallRecordNotLoadedError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call's record index is past the records ${step} loaded`,
      `The Sub-workflow step that called this workflow runs once for each record of ${step}, but this run's record is not among the records it loaded. Revise ${step} to load them again.`,
    );
  }
}

// A Sub-workflow runs once per record only on the Multiple step itself: a step loading one record
// per record of it may have found none for some, leaving those calls without a record.
export class SourceRunsOncePerRecordError extends WorkflowCallSiteError {
  constructor(stepTitle?: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'a step';
    super(
      `Sub-workflow call pins ${step}, which runs once per record`,
      `The Sub-workflow step that called this workflow takes its record from ${step}, which runs once for each record of a Multiple step. Set its record to a step that loads one record.`,
    );
  }
}

// Not SourceRecordMissingError: a record was found and it is the wrong one, so the remedy is the
// calling Sub-workflow step rather than anything in this workflow.
export class SourceRecordCollectionMismatchError extends WorkflowCallSiteError {
  constructor(recordCollectionName: string, calledWorkflowCollectionName: string) {
    super(
      `Source record is from ${recordCollectionName}, but the called workflow runs on ${calledWorkflowCollectionName}`,
      `This workflow runs on ${calledWorkflowCollectionName}, but the step that called it sent a record from ${recordCollectionName}. Set the record on the Sub-workflow step in the calling workflow.`,
    );
  }
}

// Raised on the called workflow's step, whose configuration is correct, so the message points at
// the Sub-workflow step that set the pin instead.
export class SourceRecordStepNotReachedError extends WorkflowCallSiteError {
  constructor(pinnedStepId: string) {
    super(
      `Sub-workflow call pins step "${pinnedStepId}", which did not run before the call`,
      'The Sub-workflow step that called this workflow takes its record from a step that did not run before it. Change the record on that Sub-workflow step.',
    );
  }
}

export class RelationPathEmptyError extends WorkflowOperatorError {
  constructor(
    stepTitle: string | undefined,
    recordName: string,
    pathLabel: string,
    readonly targetCollectionName?: string,
  ) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    super(
      `No record at relation path ${pathLabel}`,
      `Couldn't run ${step}: no ${recordName} was found at ${pathLabel}.`,
    );
  }
}

export class RelationPathSourceEmptyError extends WorkflowOperatorError {
  constructor(
    stepTitle: string | undefined,
    sourceTitle: string,
    collectionDisplayName: string | undefined,
    readonly targetCollectionName?: string,
  ) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    const loaded = collectionDisplayName ?? 'record';
    super(
      `Source step "${sourceTitle}" of a relation path loaded no record`,
      `Couldn't run ${step}: "${sourceTitle}" didn't load a ${loaded}.`,
    );
  }
}

export class CollectionAccessDeniedError extends WorkflowConfigurationError {
  constructor(stepTitle: string | undefined, collectionDisplayName: string) {
    const step = stepTitle ? `"${stepTitle}"` : 'this step';
    super(
      `Access denied to collection ${collectionDisplayName} on a relation path`,
      `Couldn't run ${step}: the user running this workflow can't access ${collectionDisplayName}.`,
    );
  }
}
