import type { ExecutionContext } from '../types/execution-context';

import { SystemMessage } from '@forestadmin/ai-proxy';

import { extractErrorMessage } from '../errors';

// The trigger record grounds the AI; cap field count and value length to keep the prompt bounded.
const MAX_TRIGGER_RECORD_FIELDS = 40;
const MAX_TRIGGER_FIELD_VALUE_LENGTH = 200;

function clampFieldValue(value: unknown): string {
  if (value === null || value === undefined) return '';

  let serialized: string;

  if (typeof value === 'string') {
    serialized = value;
  } else {
    // JSON.stringify throws on BigInt values — one such field must not discard the whole record.
    try {
      serialized = JSON.stringify(value) ?? '';
    } catch {
      serialized = String(value);
    }
  }

  return serialized.length > MAX_TRIGGER_FIELD_VALUE_LENGTH
    ? `${serialized.slice(0, MAX_TRIGGER_FIELD_VALUE_LENGTH)}… (truncated)`
    : serialized;
}

// Grounds the AI in the record the workflow runs on (without it, a first-step guidance has only
// the operator's identity in context). A schema/record fetch failure logs and returns null rather
// than failing the whole step: only a Full AI choice, which nobody reviews, refuses to go without.
export default async function buildTriggerRecordMessages(
  context: ExecutionContext,
  logCtx: Record<string, unknown>,
): Promise<SystemMessage[] | null> {
  const { baseRecordRef } = context;

  try {
    const schema = await context.schemaResolver.resolve(baseRecordRef.collectionName);
    const fields = schema.fields
      .filter(field => !field.isRelationship)
      .slice(0, MAX_TRIGGER_RECORD_FIELDS);

    if (!fields.length) return [];

    const record = await context.agent.getRecord({
      collection: baseRecordRef.collectionName,
      id: baseRecordRef.recordId,
      fields: fields.map(field => field.fieldName),
    });

    const lines = fields
      .map(field => `- ${field.displayName}: ${clampFieldValue(record.values[field.fieldName])}`)
      .join('\n');

    return [
      new SystemMessage(
        `Trigger record — the ${schema.collectionDisplayName} this workflow is running on:\n${lines}`,
      ),
    ];
  } catch (error) {
    context.logger(
      'Warn',
      `${context.stepDefinition.type}: could not load the trigger record for AI grounding`,
      {
        ...logCtx,
        error: extractErrorMessage(error),
      },
    );

    return null;
  }
}
