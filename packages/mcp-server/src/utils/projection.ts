import type { ForestSchema } from './schema-fetcher';

const RELATION_SEPARATOR = '@@@';

export interface SplitFields {
  known: string[];
  unknown: string[];
}

/** Names the agent exposes beyond the Forest schema (e.g. non-primary foreign keys). */
export type ExtraFieldNames = (collectionName: string) => Promise<string[]>;

export async function splitKnownFields(
  schema: ForestSchema | undefined,
  collectionName: string,
  fields: string[],
  extraFieldNames: ExtraFieldNames = async () => [],
): Promise<SplitFields> {
  const fieldsOf = (name: string) =>
    schema?.collections?.find(collection => collection.name === name)?.fields;
  const own = fieldsOf(collectionName);

  if (!own) return { known: fields, unknown: [] };

  const extraCache = new Map<string, Promise<string[]>>();

  const extraOf = (name: string) => {
    if (!extraCache.has(name)) {
      extraCache.set(
        name,
        extraFieldNames(name).catch(() => []),
      );
    }

    return extraCache.get(name) as Promise<string[]>;
  };

  const hasField = async (name: string, field: string, declared: { field: string }[]) =>
    declared.some(candidate => candidate.field === field) || (await extraOf(name)).includes(field);

  const isKnown = async (path: string): Promise<boolean> => {
    const [head, sub, ...deeper] = path.split(RELATION_SEPARATOR).map(part => part.trim());

    if (!(await hasField(collectionName, head, own))) return false;

    const field = own.find(candidate => candidate.field === head);

    if (sub === undefined || deeper.length > 0) return true;

    // reference is `${collection}.${key}` and the collection name may itself contain dots
    const keyStart = field?.reference?.lastIndexOf('.') ?? -1;
    const target = keyStart > 0 ? field?.reference?.slice(0, keyStart) : field?.reference;

    if (!target) return false;

    const targetFields = fieldsOf(target);

    return !targetFields || hasField(target, sub, targetFields);
  };

  const verdicts = await Promise.all(fields.map(isKnown));

  return {
    known: fields.filter((_, index) => verdicts[index]),
    unknown: fields.filter((_, index) => !verdicts[index]),
  };
}

export function ignoredFieldsNote(collectionName: string, ignored: string[]): string {
  return (
    `Ignored fields that are not in the schema: ${ignored.join(', ')}. ` +
    `Call describeCollection on ${collectionName} (and on the related collection for ` +
    `"relationName${RELATION_SEPARATOR}fieldName") to get the exact field names.`
  );
}
