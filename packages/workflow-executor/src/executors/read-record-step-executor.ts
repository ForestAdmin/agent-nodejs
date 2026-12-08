import type { StepExecutionResult } from '../types/execution-context';
import type { FieldReadResult } from '../types/step-execution-data';
import type { CollectionSchema, FieldSchema } from '../types/validated/collection';
import type { ReadRecordStepDefinition } from '../types/validated/step-definition';

import { DynamicStructuredTool, HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';
import { z } from 'zod';

import { NoReadableFieldsError, NoResolvedFieldsError, PinnedArgNotFoundError } from '../errors';
import RecordStepExecutor from './record-step-executor';
import { relationPathTargetSchema } from './relation-path';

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
    const selectedRecordRef = source.status === 'found' ? source.record : source.root;
    const schema =
      source.status === 'found'
        ? await this.getCollectionSchema(source.record.collectionName)
        : await relationPathTargetSchema(
            this.context.schemaResolver,
            source.root,
            preRecordedArgs?.relationPath ?? [],
          );
    const pinnedFieldNames = preRecordedArgs?.fieldNames?.length
      ? preRecordedArgs.fieldNames
      : undefined;
    const fieldNames = pinnedFieldNames ?? (await this.selectFields(schema, step.prompt));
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

    // null, not undefined: the run store drops an undefined value, which reads as a field never read.
    const values =
      source.status === 'found'
        ? (
            await this.context.agent.getRecord({
              collection: source.record.collectionName,
              id: source.record.recordId,
              fields: resolvedFieldNames,
            })
          ).values
        : Object.fromEntries(resolvedFieldNames.map(name => [name, null]));
    const fieldResults = this.formatFieldResults(values, selectedFields);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'read-record',
      stepIndex: this.context.stepIndex,
      executionParams: {
        fields: fieldResults.map(({ name, displayName }) => ({ name, displayName })),
      },
      executionResult: { fields: fieldResults },
      selectedRecordRef,
    });

    return this.buildOutcomeResult({ status: 'success' });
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
