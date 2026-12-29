import type { Clock } from './deterministic-condition-evaluator';
import type { ConditionNotLoadedReason, ConditionResult } from '../types/step-execution-data';
import type {
  DeterministicCondition,
  DeterministicConditionGroup,
} from '../types/validated/step-definition';

import evaluateOperator from './deterministic-condition-evaluator';
import { MissingConditionQuantifierError } from '../errors';
import { isDeterministicConditionGroup } from '../types/validated/step-definition';

export type RecordValue = {
  recordId: string;
  found: boolean;
  value?: unknown;
  recordMissing?: true;
};

export type ResolvedConditionValue =
  | { found: true; value: unknown }
  | { found: 'per-record'; values: RecordValue[] }
  | { found: false; reason: ConditionNotLoadedReason };

// What the tree needs from the step: the value of one condition's source, and a way to say a value
// could not be read. Reading the run history and the agent stays with the step executor.
export interface ConditionTreeScope {
  clock: Clock;
  resolve: (option: string, condition: DeterministicCondition) => Promise<ResolvedConditionValue>;
  onUnresolved: (condition: DeterministicCondition, reason: ConditionNotLoadedReason) => void;
}

export interface EvaluatedGroup {
  verdict: boolean | null;
  unchecked: string[];
  met: boolean;
  conditions: ConditionResult[];
}

interface EvaluatedCondition {
  met: boolean | null;
  reason?: ConditionNotLoadedReason;
  records?: { matched: number; evaluated: number; unchecked?: string[] };
  // Serialized source record ids of the records without a value, set only when one of them could
  // still change the answer: the condition is then undecided rather than not met.
  unchecked?: string[];
}

// Three-valued: null is a condition a record without a value could still turn either way.
function combine(aggregator: 'and' | 'or', verdicts: Array<boolean | null>): boolean | null {
  const settling = aggregator === 'or';
  if (verdicts.includes(settling)) return settling;

  return verdicts.includes(null) ? null : !settling;
}

// A record whose value decides nothing (not read, or read empty for a comparison) is unchecked;
// a record its path leads nowhere from fails the condition, whatever the quantifier.
function evaluateOverRecords(
  condition: DeterministicCondition,
  values: RecordValue[],
  clock: Clock,
): EvaluatedCondition {
  const unchecked: string[] = [];
  let matched = 0;
  let evaluated = 0;
  let missing = 0;

  values.forEach(({ recordId, found, value, recordMissing }) => {
    if (recordMissing) {
      missing += 1;
      evaluated += 1;

      return;
    }

    const met = found ? evaluateOperator(condition.operator, value, condition.value, clock) : null;

    if (met === null) {
      unchecked.push(recordId);
    } else {
      evaluated += 1;
      if (met) matched += 1;
    }
  });

  const records = { matched, evaluated, ...(unchecked.length > 0 && { unchecked }) };
  const quantifier = condition.quantifier as Exclude<
    DeterministicCondition['quantifier'],
    'count' | undefined
  >;
  // The records read can settle it whatever the others hold: one match answers any and none, one
  // record that does not match answers every.
  const settled = {
    any: matched > 0 ? true : undefined,
    every: matched < evaluated ? false : undefined,
    none: matched > 0 || missing > 0 ? false : undefined,
  }[quantifier];

  if (settled !== undefined) return { met: settled, records };
  if (unchecked.length > 0) return { met: null, records, unchecked };
  // Over no record at all, "every" and "none" would hold vacuously: nothing was checked.
  if (evaluated === 0) return { met: false, records };

  return { met: quantifier !== 'any', records };
}

async function evaluateCondition(
  option: string,
  condition: DeterministicCondition,
  { clock, resolve, onUnresolved }: ConditionTreeScope,
): Promise<EvaluatedCondition> {
  const resolved = await resolve(option, condition);

  if (resolved.found === 'per-record') {
    if (!condition.quantifier) {
      throw new MissingConditionQuantifierError(option, condition.fieldName ?? 'record');
    }

    return evaluateOverRecords(condition, resolved.values, clock);
  }

  // The reason is what keeps the fallback from passing for a decision the data took: the run view
  // words it instead of showing a bare cross. Returning here also means "never read" is not
  // "read and empty", so present and blank get no answer out of it either.
  if (resolved.found === false) {
    onUnresolved(condition, resolved.reason);

    return { met: null, reason: resolved.reason };
  }

  const met = evaluateOperator(condition.operator, resolved.value, condition.value, clock);
  if (!condition.quantifier || condition.quantifier === 'count') return { met };

  const records = { matched: met === true ? 1 : 0, evaluated: met === null ? 0 : 1 };

  // "none" holds when the one record does not match; an undecided value stays undecided.
  return { met: condition.quantifier === 'none' && met !== null ? !met : met, records };
}

async function evaluateNode(
  option: string,
  node: DeterministicConditionGroup['conditions'][number],
  index: number,
  scope: ConditionTreeScope,
): Promise<{ verdict: boolean | null; unchecked: string[]; result: ConditionResult }> {
  if (isDeterministicConditionGroup(node)) {
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    const { verdict, unchecked, ...result } = await evaluateConditionGroup(option, node, scope);

    return { verdict, unchecked, result: { index, ...result } as ConditionResult };
  }

  const result = await evaluateCondition(option, node, scope);

  return {
    verdict: result.unchecked ? null : result.met === true,
    unchecked: result.unchecked ?? [],
    result: {
      index,
      met: result.met,
      ...(result.reason && { reason: result.reason }),
      ...(result.records && { records: result.records }),
    } as ConditionResult,
  };
}

// A value that could not be read counts as not met, as on a single record. A group's verdict is
// three-valued like its conditions', and its trace `met` is false while undecided.
export default async function evaluateConditionGroup(
  option: string,
  { aggregator, conditions }: DeterministicConditionGroup,
  scope: ConditionTreeScope,
): Promise<EvaluatedGroup> {
  const evaluated: Array<{
    verdict: boolean | null;
    unchecked: string[];
    result: ConditionResult;
  }> = [];

  for (const [index, node] of conditions.entries()) {
    // eslint-disable-next-line no-await-in-loop
    evaluated.push(await evaluateNode(option, node, index, scope));
  }

  const verdict = combine(
    aggregator,
    evaluated.map(child => child.verdict),
  );

  return {
    verdict,
    unchecked: verdict === null ? evaluated.flatMap(child => child.unchecked) : [],
    met: verdict === true,
    conditions: evaluated.map(child => child.result),
  };
}
