import type AgentWithLog from './agent-with-log';
import type { Id } from '../ports/agent-port';
import type SchemaResolver from '../schema-resolver';
import type {
  CollectionSchema,
  FieldSchema,
  RecordData,
  RecordRef,
} from '../types/validated/collection';

import { AgentPortError, InvalidPreRecordedArgsError, RecordNotFoundError } from '../errors';

export type RelationPathHop = { relationDisplayName: string; collectionDisplayName: string };

export type RelationPathResolution =
  | { status: 'found'; record: RecordRef; values: Record<string, unknown> }
  | { status: 'empty'; hops: RelationPathHop[] }
  | { status: 'forbidden'; collectionDisplayName: string };

// A 401 is the agent refusing the executor's token, not the user's role, so it stays an agent error.
function isAccessDenied(error: unknown): boolean {
  return error instanceof AgentPortError && error.httpStatus === 403;
}

function findToOneRelation(
  schema: CollectionSchema,
  relationName: string,
): FieldSchema & { relatedCollectionName: string } {
  const field = schema.fields.find(f => f.isRelationship && f.fieldName === relationName);
  const isToMany = field?.relationType === 'HasMany' || field?.relationType === 'BelongsToMany';

  // A polymorphic relation's target is read per record, so its relatedCollectionName, when the
  // schema carries one, does not tell which collection a given record links to.
  if (!field?.relatedCollectionName || isToMany || field.polymorphicTypeField) {
    throw new InvalidPreRecordedArgsError(
      `"${relationName}" is not a to-one relation of "${schema.collectionName}"`,
    );
  }

  return field as FieldSchema & { relatedCollectionName: string };
}

async function canRead(
  agent: AgentWithLog,
  record: RecordRef,
  schema: CollectionSchema,
): Promise<boolean> {
  try {
    await agent.getRecord({
      collection: record.collectionName,
      id: record.recordId,
      fields: [schema.primaryKeyFields[0]],
    });

    return true;
  } catch (error) {
    if (isAccessDenied(error)) return false;

    throw error;
  }
}

export async function relationPathTargetSchema(
  schemaResolver: SchemaResolver,
  rootCollectionName: string,
  relationPath: readonly string[],
): Promise<CollectionSchema> {
  let schema = await schemaResolver.resolve(rootCollectionName);

  for (const relationName of relationPath) {
    // eslint-disable-next-line no-await-in-loop
    schema = await schemaResolver.resolve(
      findToOneRelation(schema, relationName).relatedCollectionName,
    );
  }

  return schema;
}

// Each hop reads only the next link's id, and the target alone is read in full at the end, so a
// path of n relations costs n + 1 agent calls. Every read goes through the by-id route, which
// applies the caller's scope: a record on the path the caller cannot see answers 404.
export default async function followRelationPath(
  { agent, schemaResolver }: { agent: AgentWithLog; schemaResolver: SchemaResolver },
  root: RecordRef,
  relationPath: readonly string[],
  targetFields?: readonly string[],
): Promise<RelationPathResolution> {
  const hops: RelationPathHop[] = [];
  let current = root;
  let currentSchema = await schemaResolver.resolve(root.collectionName);

  for (const relationName of relationPath) {
    const relation = findToOneRelation(currentSchema, relationName);
    // eslint-disable-next-line no-await-in-loop
    const relatedSchema = await schemaResolver.resolve(relation.relatedCollectionName);
    hops.push({
      relationDisplayName: relation.displayName,
      collectionDisplayName: relatedSchema.collectionDisplayName,
    });

    let relatedId: Id[] | null;

    try {
      // eslint-disable-next-line no-await-in-loop
      relatedId = await agent.getRelatedRecordId({
        collection: current.collectionName,
        id: current.recordId,
        relation: relationName,
        relatedSchema,
      });
    } catch (error) {
      // The agent refuses a projection on the collection it ends on (`customer:id` needs read on
      // customers), and the hop's own collection was already read by the hop before it. Only the
      // root's collection was never read, so on the first hop the refusal can be about either.
      if (isAccessDenied(error)) {
        // eslint-disable-next-line no-await-in-loop
        const isRootRefused = current === root && !(await canRead(agent, root, currentSchema));
        const deniedSchema = isRootRefused ? currentSchema : relatedSchema;

        return { status: 'forbidden', collectionDisplayName: deniedSchema.collectionDisplayName };
      }

      // The root is the step's own source, so losing it stays an error; a record further down the
      // path that the caller cannot read is the record the previous hop found missing.
      if (error instanceof RecordNotFoundError && current !== root) {
        return { status: 'empty', hops: hops.slice(0, -1) };
      }

      throw error;
    }

    if (relatedId === null) return { status: 'empty', hops };

    current = {
      collectionName: relatedSchema.collectionName,
      recordId: relatedId,
      stepIndex: root.stepIndex,
    };
    currentSchema = relatedSchema;
  }

  // The agent refuses the whole read on a field the collection no longer has, or on a relation;
  // dropped here, each such field reads as missing instead of failing the fields beside it.
  const readableFields = (targetFields ?? []).filter(name =>
    currentSchema.fields.some(field => field.fieldName === name && !field.isRelationship),
  );
  let target: RecordData;

  try {
    target = await agent.getRecord({
      collection: current.collectionName,
      id: current.recordId,
      fields: readableFields.length ? readableFields : [currentSchema.primaryKeyFields[0]],
    });
  } catch (error) {
    if (isAccessDenied(error)) {
      return { status: 'forbidden', collectionDisplayName: currentSchema.collectionDisplayName };
    }

    if (error instanceof RecordNotFoundError) return { status: 'empty', hops };

    throw error;
  }

  return { status: 'found', record: current, values: target.values };
}
