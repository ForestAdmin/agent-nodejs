import type { ForestSchema } from './schema-fetcher';

const RELATION_SEPARATOR = '@@@';

export interface SplitFields {
  known: string[];
  unknown: string[];
}

export function splitKnownFields(
  schema: ForestSchema | undefined,
  collectionName: string,
  fields: string[],
): SplitFields {
  const fieldsOf = (name: string) =>
    schema?.collections?.find(collection => collection.name === name)?.fields;
  const own = fieldsOf(collectionName);

  if (!own) return { known: fields, unknown: [] };

  const isKnown = (path: string): boolean => {
    const [head, sub, ...deeper] = path.split(RELATION_SEPARATOR);
    const field = own.find(candidate => candidate.field === head);

    if (!field) return false;
    if (sub === undefined || deeper.length > 0) return true;

    const target = field.reference?.split('.')[0];

    if (!target) return false;

    const targetFields = fieldsOf(target);

    return !targetFields || targetFields.some(candidate => candidate.field === sub);
  };

  return {
    known: fields.filter(isKnown),
    unknown: fields.filter(path => !isKnown(path)),
  };
}

export function ignoredFieldsNote(collectionName: string, ignored: string[]): string {
  return (
    `Ignored fields that are not in the schema: ${ignored.join(', ')}. ` +
    `Call describeCollection on ${collectionName} (and on the related collection for ` +
    `"relationName${RELATION_SEPARATOR}fieldName") to get the exact field names.`
  );
}
