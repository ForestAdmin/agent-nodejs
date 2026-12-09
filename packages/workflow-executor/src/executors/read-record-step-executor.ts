import type { EmptyRelationPath } from './record-step-executor';
import type { StepExecutionResult } from '../types/execution-context';
import type { FieldReadResult } from '../types/step-execution-data';
import type { CollectionSchema, FieldSchema } from '../types/validated/collection';
import type { ReadRecordStepDefinition } from '../types/validated/step-definition';

import { DynamicStructuredTool, HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';
import { z } from 'zod';

import {
  NoReadableFieldsError,
  NoResolvedFieldsError,
  PinnedArgNotFoundError,
  RelationPathSourceEmptyError,
} from '../errors';
import RecordStepExecutor from './record-step-executor';

const READ_RECORD_SYSTEM_PROMPT = `You are an AI agent reading fields from a record to answer a user request.
Select the field(s) that best answer the request. You can read one field or multiple fields at once.

Important rules:
- Be precise: only read fields that are directly relevant to the request.
- Final answer is definitive, you won't receive any other input from the user.
- Do not refer to yourself as "I" in the response, use a passive formulation instead.`;

export default class ReadRecordStepExecutor extends RecordStepExecutor<ReadRecordStepDefinition> {
  protected async doExecute(): Promise<StepExecutionResult> {
    const { stepDefinition: step } = this.context;
    const { preRecordedArgs } = step;

    const source =
      preRecordedArgs?.selectedRecordStepId !== undefined
        ? await this.followSourceRecordPath(
            preRecordedArgs.selectedRecordStepId,
            preRecordedArgs.relationPath,
          )
        : {
            status: 'found' as const,
            record: await this.resolveRecordRef(step.prompt, {
              preRecordedStepIndex: preRecordedArgs?.selectedRecordStepIndex,
            }),
          };
    const pinnedFieldNames = preRecordedArgs?.fieldNames?.length
      ? preRecordedArgs.fieldNames
      : undefined;

    if (source.status !== 'found') {
      return this.saveEmptyRead(source, pinnedFieldNames);
    }

    const schema = await this.getCollectionSchema(source.record.collectionName);
    const fieldNames = pinnedFieldNames ?? (await this.selectFields(schema, step.prompt));
    const { selectedFields, resolvedFieldNames } = this.resolveFields(
      schema,
      fieldNames,
      pinnedFieldNames,
    );

    const { values } = await this.context.agent.getRecord({
      collection: source.record.collectionName,
      id: source.record.recordId,
      fields: resolvedFieldNames,
    });
    const fieldResults = this.formatFieldResults(values, selectedFields);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'read-record',
      stepIndex: this.context.stepIndex,
      executionParams: {
        fields: fieldResults.map(({ name, displayName }) => ({ name, displayName })),
      },
      executionResult: { fields: fieldResults },
      selectedRecordRef: source.record,
    });

    return this.buildOutcomeResult({ status: 'success' });
  }

  // A path that leads to no record reads no record: every pinned field is saved empty, and with
  // no field pinned the AI is not asked to pick fields of a record that does not exist.
  private async saveEmptyRead(
    source: EmptyRelationPath,
    pinnedFieldNames: string[] | undefined,
  ): Promise<StepExecutionResult> {
    // A Load step whose relation cannot be told leaves no collection to read the fields from.
    if (source.status === 'source-empty' && !source.targetSchema) {
      throw new RelationPathSourceEmptyError(
        this.context.stepDefinition.title,
        source.sourceTitle,
        undefined,
      );
    }

    const targetSchema = source.targetSchema as CollectionSchema;
    const { selectedFields, resolvedFieldNames } = pinnedFieldNames
      ? this.resolveFields(targetSchema, pinnedFieldNames, pinnedFieldNames)
      : { selectedFields: [], resolvedFieldNames: [] };
    // null, not undefined: the run store drops an undefined value, which reads as a field never read.
    const values = Object.fromEntries(resolvedFieldNames.map(name => [name, null]));
    const fieldResults = this.formatFieldResults(values, selectedFields);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'read-record',
      stepIndex: this.context.stepIndex,
      executionParams: {
        fields: fieldResults.map(({ name, displayName }) => ({ name, displayName })),
      },
      executionResult: { fields: fieldResults },
    });

    return this.buildOutcomeResult({ status: 'success' });
  }

  private resolveFields(
    schema: CollectionSchema,
    fieldNames: string[],
    pinnedFieldNames: string[] | undefined,
  ): {
    selectedFields: Array<{ requested: string; field: FieldSchema | undefined }>;
    resolvedFieldNames: string[];
  } {
    const selectedFields = fieldNames.map(requested => ({
      requested,
      field: this.findFieldByTechnicalName(schema, requested),
    }));
    const resolvedFieldNames = selectedFields
      .map(s => s.field?.fieldName)
      .filter((name): name is string => name !== undefined);

    if (resolvedFieldNames.length === 0) {
      // A pinned name that no longer resolves is a workflow edit, as it is on Update Data; only a
      // name the AI chose is the AI's own miss.
      if (pinnedFieldNames) {
        throw new PinnedArgNotFoundError(
          'field',
          pinnedFieldNames.join('", "'),
          schema.collectionName,
        );
      }

      throw new NoResolvedFieldsError(selectedFields.map(s => s.requested));
    }

    return { selectedFields, resolvedFieldNames };
  }

  private async selectFields(
    schema: CollectionSchema,
    prompt: string | undefined,
  ): Promise<string[]> {
    const tool = this.buildReadFieldTool(schema);
    const messages = [
      this.buildContextMessage(),
      ...(await this.buildPreviousStepsMessages()),
      new SystemMessage(READ_RECORD_SYSTEM_PROMPT),
      new SystemMessage(
        `The selected record belongs to the "${schema.collectionDisplayName}" collection.`,
      ),
      new HumanMessage(`**Request**: ${prompt ?? 'Read the relevant fields.'}`),
    ];

    const { fieldNames } = await this.invokeWithTool<{ fieldNames: string[] }>(messages, tool);

    return fieldNames.map(name => this.resolveAiFieldName(schema, name));
  }

  private buildReadFieldTool(schema: CollectionSchema): DynamicStructuredTool {
    const nonRelationFields = schema.fields.filter(f => !f.isRelationship);

    if (nonRelationFields.length === 0) {
      throw new NoReadableFieldsError(schema.collectionName);
    }

    const displayNames = nonRelationFields.map(f => f.displayName) as [string, ...string[]];

    return new DynamicStructuredTool({
      name: 'read-selected-record-fields',
      description: 'Read one or more fields from the selected record.',
      schema: z.object({
        // z.string() (not z.enum) intentionally: an invalid field name in the array
        // does not fail the whole tool call — per-field errors are handled in formatFieldResults.
        // This matches the frontend implementation (ISO frontend).
        fieldNames: z
          .array(z.string())
          .describe(
            `Names of the fields to read, possible values are: ${displayNames
              .map(n => `"${n}"`)
              .join(', ')}`,
          ),
      }),
      func: undefined,
    });
  }

  private formatFieldResults(
    values: Record<string, unknown>,
    selected: Array<{ requested: string; field: FieldSchema | undefined }>,
  ): FieldReadResult[] {
    return selected.map(({ requested, field }) => {
      if (!field) {
        return { error: `Field not found: ${requested}`, name: requested, displayName: requested };
      }

      return {
        value: values[field.fieldName],
        name: field.fieldName,
        displayName: field.displayName,
      };
    });
  }
}
