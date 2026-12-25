import type { StepExecutionResult } from '../types/execution-context';
import type { CodeStepExecutionData } from '../types/step-execution-data';
import type { CollectionSchema, RecordData, RecordRef } from '../types/validated/collection';
import type { CodeRead, CodeStepDefinition } from '../types/validated/step-definition';

import { toComparableNumber } from './checklist-check';
import runCode from './code-sandbox';
import { runCodeTest } from './code-tests';
import NamedOutcomeStepExecutor from './named-outcome-step-executor';
import {
  CodeFailedError,
  CodeReadTooLargeError,
  CodeTestFailedError,
  InvalidPreRecordedArgsError,
  PinnedArgNotFoundError,
} from '../errors';

const MAX_READ_RECORDS = 100;

type ReadValue = Record<string, unknown> | Record<string, unknown>[] | null;

function countOf(value: ReadValue): number {
  if (Array.isArray(value)) return value.length;

  return value ? 1 : 0;
}

// A decimal column arrives as a string, which code comparing amounts would silently get wrong.
function pickFields(
  { values }: RecordData,
  { fields }: CollectionSchema,
  fieldNames: string[],
): Record<string, unknown> {
  return Object.fromEntries(
    fieldNames.map(name => {
      const value = values[name] ?? null;
      const isNumber = fields.find(field => field.fieldName === name)?.type === 'Number';

      return [name, isNumber ? toComparableNumber(value) : value];
    }),
  );
}

function assertFieldsExist(schema: CollectionSchema, fieldNames: string[]): void {
  const missing = fieldNames.find(
    name => !schema.fields.some(field => field.fieldName === name && !field.isRelationship),
  );

  if (missing !== undefined) {
    throw new PinnedArgNotFoundError('field', missing, schema.collectionName);
  }
}

export default class CodeStepExecutor extends NamedOutcomeStepExecutor<
  CodeStepDefinition,
  CodeStepExecutionData
> {
  protected async doExecute(): Promise<StepExecutionResult> {
    const existing = await this.findOwnExecution();

    if (existing?.executionResult) return this.succeed(existing.executionResult.outcome);

    const { stepConfig, outcomes } = this.context.stepDefinition;
    const { code, rules } = stepConfig;
    const now = new Date().toISOString();

    await this.runTests(now);

    const input: Record<string, ReadValue> = {};

    for (const read of stepConfig.reads) {
      // eslint-disable-next-line no-await-in-loop
      input[read.name] = await this.read(read);
    }

    const executionParams = {
      rules,
      reads: stepConfig.reads.map(({ name }) => ({ name, count: countOf(input[name]) })),
      evaluatedAt: now,
    };
    const result = await runCode({ code, input, now });

    if ('error' in result) return this.fail(executionParams, result.error);

    const outcome = outcomes.find(name => name === result.outcome);

    if (outcome === undefined) {
      return this.fail(
        executionParams,
        `The code returned "${result.outcome}", which is not an outcome of this step.`,
      );
    }

    await this.save({
      type: 'code',
      stepIndex: this.context.stepIndex,
      executionParams,
      executionResult: { outcome, reason: result.reason },
    });

    return this.succeed(outcome);
  }

  private succeed(selectedOption: string): StepExecutionResult {
    return this.buildOutcomeResult({ status: 'success', selectedOption });
  }

  private async fail(
    executionParams: CodeStepExecutionData['executionParams'],
    error: string,
    reported: Error = new CodeFailedError(),
  ): Promise<never> {
    await this.save({
      type: 'code',
      stepIndex: this.context.stepIndex,
      executionParams,
      error,
    });

    throw reported;
  }

  private async runTests(now: string): Promise<void> {
    const { code, rules, tests } = this.context.stepDefinition.stepConfig;

    for (const test of tests) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runCodeTest(code, test, now);

      if (!result.isPassed) {
        const got = 'error' in result ? result.error : `it returned "${result.outcome}".`;

        // eslint-disable-next-line no-await-in-loop
        await this.fail(
          { rules, reads: [], evaluatedAt: now },
          `The "${test.name}" test expected "${test.expected}": ${got}`,
          new CodeTestFailedError(test.name),
        );
      }
    }
  }

  private async read(read: CodeRead): Promise<ReadValue> {
    const source = await this.followSourceRecordPath(read.selectedRecordStepId, read.relationPath);
    if (source.status !== 'found') return null;

    if (read.relationName !== undefined) return this.readRelation(source.record, read);

    const { collectionName, recordId } = source.record;
    const schema = await this.getCollectionSchema(collectionName);
    assertFieldsExist(schema, read.fieldNames);

    return pickFields(
      await this.context.agent.getRecord({
        collection: collectionName,
        id: recordId,
        fields: read.fieldNames,
      }),
      schema,
      read.fieldNames,
    );
  }

  private async readRelation(
    { collectionName, recordId }: RecordRef,
    { name, relationName, fieldNames }: CodeRead,
  ): Promise<Record<string, unknown>[]> {
    const schema = await this.getCollectionSchema(collectionName);
    const relation = this.findFieldByTechnicalName(schema, relationName);
    const isToMany =
      relation?.relationType === 'HasMany' || relation?.relationType === 'BelongsToMany';

    if (!isToMany || !relation.relatedCollectionName) {
      throw new InvalidPreRecordedArgsError(
        `"${relationName}" is not a to-many relation of "${collectionName}"`,
      );
    }

    const relatedSchema = await this.getCollectionSchema(relation.relatedCollectionName);
    assertFieldsExist(relatedSchema, fieldNames);

    const records = await this.context.agent.getRelatedData({
      collection: collectionName,
      id: recordId,
      relation: relationName,
      relatedSchema,
      fields: fieldNames,
      limit: MAX_READ_RECORDS + 1,
    });

    if (records.length > MAX_READ_RECORDS) throw new CodeReadTooLargeError(name, MAX_READ_RECORDS);

    return records.map(record => pickFields(record, relatedSchema, fieldNames));
  }
}
