import type { ForestSchema } from './schema-fetcher';

import { schemaHelpers } from '@forestadmin/agent-client';

const RELATION_SEPARATOR = '@@@';

export interface SplitFields {
  known: string[];
  unknown: string[];
}

export type LiveFieldNames = (collectionName: string) => Promise<string[]>;

type DeclaredFields = { field: string }[];

function memoized(liveFieldNames: LiveFieldNames): LiveFieldNames {
  const cache = new Map<string, Promise<string[]>>();

  return collectionName => {
    let names = cache.get(collectionName);

    if (!names) {
      names = liveFieldNames(collectionName);
      cache.set(collectionName, names);
    }

    return names;
  };
}

export async function splitKnownFields(
  schema: ForestSchema | undefined,
  collectionName: string,
  fields: string[],
  liveFieldNames: LiveFieldNames,
): Promise<SplitFields> {
  const named = fields.filter(path => path.trim() !== '');
  const fieldsOf = (name: string): DeclaredFields | undefined =>
    schema?.collections?.find(collection => collection.name === name)?.fields;
  const own = fieldsOf(collectionName);

  if (!own) return { known: named, unknown: [] };

  const liveNamesOf = memoized(liveFieldNames);
  const hasField = async (name: string, field: string, declared: DeclaredFields) =>
    declared.some(candidate => candidate.field === field) ||
    (await liveNamesOf(name)).includes(field);
  const relations = schemaHelpers.agentSchemaOf(schema.collections).collection(collectionName);

  const isKnown = async (path: string): Promise<boolean> => {
    if (own.some(candidate => candidate.field === path.trim())) return true;

    const [head, sub, ...deeper] = path.split(RELATION_SEPARATOR).map(part => part.trim());

    if (!(await hasField(collectionName, head, own))) return false;
    if (sub === undefined || deeper.length > 0) return true;

    const relation = relations.relation(head);

    if (!relation) return false;
    if (!('target' in relation)) return true;

    const targetFields = fieldsOf(relation.target);

    return !targetFields || hasField(relation.target, sub, targetFields);
  };

  const verdicts = await Promise.all(named.map(isKnown));

  return {
    known: named.filter((_, index) => verdicts[index]),
    unknown: named.filter((_, index) => !verdicts[index]),
  };
}

function describeCollectionHint(collectionName: string): string {
  return (
    `Call describeCollection on ${collectionName} (and on the related collection for ` +
    `"relationName${RELATION_SEPARATOR}fieldName") to get the exact field names.`
  );
}

export function ignoredFieldsNote(collectionName: string, ignored: string[]): string {
  return `Ignored fields that are not in the schema: ${ignored.join(
    ', ',
  )}. ${describeCollectionHint(collectionName)}`;
}

export function noKnownFieldError(collectionName: string, ignored: string[]): Error {
  return new Error(
    `None of the requested fields is in the schema: ${ignored.join(', ')}. ${describeCollectionHint(
      collectionName,
    )}`,
  );
}
