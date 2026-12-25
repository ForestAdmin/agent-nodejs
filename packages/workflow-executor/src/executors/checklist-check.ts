import type { RecordFieldSource, RecordSourceReader } from './condition-record-source';
import type { Clock } from './deterministic-condition-evaluator';
import type { ExecutionContext } from '../types/execution-context';
import type { ChecklistPointState, ComparedValue } from '../types/step-execution-data';
import type { ChecklistCheck, RecordFieldRef } from '../types/validated/step-definition';

import { createRecordFieldReader } from './condition-record-source';
import evaluateOperator from './deterministic-condition-evaluator';
import { WorkflowExecutorError } from '../errors';

export type CheckVerdict = Pick<ChecklistPointState, 'reason' | 'compared'> & {
  status: 'passed' | 'failed' | 'unsure';
};

type FieldRead = { compared: ComparedValue } | { unreadable: string };

function toFieldSource({
  selectedRecordStepId,
  relationPath,
  fieldName,
}: RecordFieldRef): RecordFieldSource {
  return { sourceStepId: selectedRecordStepId, relationPath, fieldName };
}

function fieldRefsOf({ left, right }: ChecklistCheck): RecordFieldRef[] {
  return right && 'fieldName' in right ? [left, right] : [left];
}

// The evaluator only reads a numeric string as a number against a real number, and two decimal
// columns both arrive as strings. An integer a double cannot hold stays as it was written.
export function toComparableNumber(value: unknown): unknown {
  if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) return value;

  const number = Number(value);

  return Number.isInteger(number) && !Number.isSafeInteger(number) ? value : number;
}

const VALUE_LESS_EXPECTATIONS: Partial<Record<ChecklistCheck['operator'], string>> = {
  present: 'a value',
  blank: 'no value',
  past: 'a date in the past',
  future: 'a date in the future',
};

function describeExpectation({ operator }: ChecklistCheck): string {
  return VALUE_LESS_EXPECTATIONS[operator] ?? operator.replace(/_/g, ' ');
}

async function readField(
  { schemaResolver }: ExecutionContext,
  read: RecordSourceReader,
  ref: RecordFieldRef,
): Promise<FieldRead> {
  const source = await read(toFieldSource(ref));

  if (source.kind === 'not-reached') {
    return { unreadable: 'The step that loads this record has not run.' };
  }

  if (source.kind === 'per-record') {
    return {
      unreadable: 'The record comes from a step that loads several records. Pick a single record.',
    };
  }

  if (!source.values || !source.collectionName) return { unreadable: 'No record was found.' };

  if (!(ref.fieldName in source.values)) {
    return { unreadable: `The "${ref.fieldName}" field could not be read.` };
  }

  const schema = await schemaResolver.resolve(source.collectionName);
  const field = schema.fields.find(({ fieldName }) => fieldName === ref.fieldName);
  const value = source.values[ref.fieldName];

  return {
    compared: {
      label: `${schema.collectionDisplayName} › ${field?.displayName ?? ref.fieldName}`,
      value: field?.type === 'Number' ? toComparableNumber(value) : value,
    },
  };
}

// A value that cannot be read never fails the step: the point is unsure and a person decides.
export default function createCheckVerifier(
  context: ExecutionContext,
  checks: ChecklistCheck[],
  clock: Clock,
): (check: ChecklistCheck) => Promise<CheckVerdict> {
  let reader: Promise<RecordSourceReader> | undefined;

  const getReader = () => {
    reader ??= context.runStore
      .getStepExecutions(context.runId)
      .then(executions =>
        createRecordFieldReader(
          context,
          checks.flatMap(fieldRefsOf).map(toFieldSource),
          executions,
        ),
      );

    return reader;
  };

  return async check => {
    const read = await getReader();
    const compared: ComparedValue[] = [];

    try {
      for (const ref of fieldRefsOf(check)) {
        // eslint-disable-next-line no-await-in-loop
        const field = await readField(context, read, ref);
        if ('unreadable' in field) return { status: 'unsure', reason: field.unreadable, compared };

        compared.push(field.compared);
      }
    } catch (error) {
      if (!(error instanceof WorkflowExecutorError)) throw error;

      return { status: 'unsure', reason: error.userMessage, compared };
    }

    if (check.right && 'value' in check.right) {
      compared.push({ label: 'Expected value', value: check.right.value });
    }

    const [actual, expected] = compared;
    const isRightEmpty =
      check.right && 'fieldName' in check.right && (expected.value ?? null) === null;
    const met = isRightEmpty
      ? null
      : evaluateOperator(check.operator, actual.value, expected?.value, clock);

    if (met === null) return { status: 'unsure', reason: 'A compared value is empty.', compared };

    if (met) return { status: 'passed', compared };

    return {
      status: 'failed',
      ...(!check.right && { reason: `Expected: ${describeExpectation(check)}.` }),
      compared,
    };
  };
}
