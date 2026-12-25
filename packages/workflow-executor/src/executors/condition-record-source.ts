import type { ExecutionContext } from '../types/execution-context';
import type { StepExecutionData } from '../types/step-execution-data';
import type { RecordRef } from '../types/validated/collection';
import type {
  DeterministicCondition,
  DeterministicConditionGroup,
  DeterministicConditionStep,
} from '../types/validated/step-definition';

import {
  CollectionAccessDeniedError,
  RecordNotFoundError,
  SourceRecordMissingError,
} from '../errors';
import { findStepExecution } from './base-step-executor';
import {
  findPinnedLoadStep,
  loadedRecordsBySource,
  loadedRecordsOf,
  resolveWorkflowStartRecordRef,
} from './pinned-record';
import followRelationPath from './relation-path';
import {
  WORKFLOW_START_STEP_ID,
  isDeterministicConditionGroup,
} from '../types/validated/step-definition';

// What a record source holds: null for a record not found, keyed by the record's serialized id when
// its step loaded several.
export type RecordSourceRead =
  | { kind: 'not-reached' }
  | { kind: 'single'; values: Record<string, unknown> | null; collectionName?: string }
  | {
      kind: 'per-record';
      records: Array<{ recordId: string; values: Record<string, unknown> | null }>;
    };

export type RecordFieldSource = Pick<
  DeterministicCondition,
  'sourceStepId' | 'relationPath' | 'fieldName'
>;

export type RecordSourceReader = (source: RecordFieldSource) => Promise<RecordSourceRead>;

const recordSourceKey = ({ sourceStepId, relationPath }: RecordFieldSource): string =>
  JSON.stringify([sourceStepId, relationPath ?? []]);

function collectRecordConditions(
  nodes: DeterministicConditionGroup['conditions'],
): DeterministicCondition[] {
  return nodes.flatMap(node => {
    if (isDeterministicConditionGroup(node)) return collectRecordConditions(node.conditions);

    return node.sourceType === 'record' ? [node] : [];
  });
}

// A call pinned to a Load step that loaded nothing gives no record, as that step named directly
// does; what the Sub-workflow step got wrong still fails, since the call's pin is its to fix.
async function resolveWorkflowStartRoot(context: ExecutionContext): Promise<RecordRef | undefined> {
  try {
    return await resolveWorkflowStartRecordRef(context);
  } catch (error) {
    const isEmptySource =
      error instanceof SourceRecordMissingError &&
      (error.errorKind === 'empty-source' || error.errorKind === 'operator');

    if (isEmptySource) return undefined;

    throw error;
  }
}

// A record the path does not lead to, or that the caller cannot see, holds no value, the root
// included (a record step fails on a lost root instead); a collection the caller cannot read stops
// the step, as it does a step acting on that record.
async function readAlongPath(
  context: ExecutionContext,
  root: RecordRef,
  relationPath: readonly string[] | undefined,
  fields: string[],
): Promise<{ values: Record<string, unknown> | null; collectionName?: string }> {
  let resolution: Awaited<ReturnType<typeof followRelationPath>>;

  try {
    resolution = await followRelationPath(context, root, relationPath ?? [], fields);
  } catch (error) {
    if (error instanceof RecordNotFoundError) return { values: null };

    throw error;
  }

  if (resolution.status === 'forbidden') {
    throw new CollectionAccessDeniedError(
      context.stepDefinition.title,
      resolution.collectionDisplayName,
    );
  }

  return resolution.status === 'found'
    ? { values: resolution.values, collectionName: resolution.record.collectionName }
    : { values: null };
}

// The root is the record a step's "On record" would name: the run's (or the call's) record, or
// what a Load Related Record step loaded. Several loaded records give one value per record.
async function readRecordSource(
  context: ExecutionContext,
  { sourceStepId, relationPath }: RecordFieldSource,
  fields: string[],
  stepExecutions: StepExecutionData[],
): Promise<RecordSourceRead> {
  if (sourceStepId === WORKFLOW_START_STEP_ID) {
    const root = await resolveWorkflowStartRoot(context);

    return {
      kind: 'single',
      ...(root ? await readAlongPath(context, root, relationPath, fields) : { values: null }),
    };
  }

  // Inside a call, only this call's own steps: another call of the workflow repeats the id.
  const sourceStep = findPinnedLoadStep(
    context.previousSteps,
    sourceStepId,
    context.callScope?.currentFrameStepIndexes,
  );
  if (!sourceStep) return { kind: 'not-reached' };

  const execution = findStepExecution(sourceStep, stepExecutions);
  const roots = loadedRecordsBySource(execution);

  if (!roots) {
    const [root] = loadedRecordsOf(execution);

    return {
      kind: 'single',
      ...(root ? await readAlongPath(context, root, relationPath, fields) : { values: null }),
    };
  }

  const records: Array<{ recordId: string; values: Record<string, unknown> | null }> = [];

  for (const { recordId, root } of roots) {
    records.push({
      recordId,
      // eslint-disable-next-line no-await-in-loop
      values: root ? (await readAlongPath(context, root, relationPath, fields)).values : null,
    });
  }

  return { kind: 'per-record', records };
}

// Each record source is read once per evaluation, with every field its conditions compare, and
// only when an option evaluated needs it: an option never reached costs no agent call.
export function createRecordFieldReader(
  context: ExecutionContext,
  sources: RecordFieldSource[],
  stepExecutions: StepExecutionData[],
): RecordSourceReader {
  const fieldsBySource = new Map<string, Set<string>>();

  sources.forEach(source => {
    const key = recordSourceKey(source);
    const fields = fieldsBySource.get(key) ?? new Set<string>();
    fields.add(source.fieldName);
    fieldsBySource.set(key, fields);
  });

  const reads = new Map<string, Promise<RecordSourceRead>>();

  return source => {
    const key = recordSourceKey(source);

    if (!reads.has(key)) {
      const fields = [...(fieldsBySource.get(key) ?? [source.fieldName])];
      reads.set(key, readRecordSource(context, source, fields, stepExecutions));
    }

    return reads.get(key) as Promise<RecordSourceRead>;
  };
}

export default function createRecordSourceReader(
  context: ExecutionContext,
  step: DeterministicConditionStep,
  stepExecutions: StepExecutionData[],
): RecordSourceReader {
  return createRecordFieldReader(
    context,
    step.preRecordedArgs.optionConditions.flatMap(({ conditions }) =>
      collectRecordConditions(conditions),
    ),
    stepExecutions,
  );
}
