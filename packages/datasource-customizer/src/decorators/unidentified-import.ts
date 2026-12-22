import type {
  Collection,
  ColumnImport,
  ColumnReference,
  FieldSchema,
} from '@forestadmin/datasource-toolkit';

type Imported = { importedFrom?: ColumnImport; references?: ColumnReference[] };

const RELATION_KEYS = [
  'type',
  'foreignCollection',
  'foreignKey',
  'foreignKeyTarget',
  'originKey',
  'originKeyTarget',
];

const isSameRelation = (relation: FieldSchema, other?: FieldSchema) =>
  RELATION_KEYS.every(key => relation[key] === other?.[key]);

/** Whether the names a field was imported through lead, from the collection, to the same records. */
export function isImportedThrough(collection: Collection, { relations }: ColumnImport): boolean {
  let holder = collection;

  return relations.every(relation => {
    const current = holder.schema.fields[relation.name];
    holder = holder.dataSource.getCollection(relation.foreignCollection);

    return isSameRelation(relation, current);
  });
}

/**
 * An imported field whose source can no longer be reached by the names it was imported through.
 * Each collection on the way is then declared as referred to by a key of no name, which hides the
 * value from whoever has a scope there: nothing tells which of its records the value comes from.
 */
export default function withUnidentifiedImport<Field extends Imported>(
  { importedFrom, ...field }: Field,
  isPublished: (collection: string) => boolean = () => true,
): Omit<Field, 'importedFrom'> & { references: ColumnReference[] } {
  return {
    ...field,
    references: [
      ...(field.references ?? []),
      ...importedFrom.relations
        .filter(({ foreignCollection }) => isPublished(foreignCollection))
        .map(({ foreignCollection }) => ({ path: [], foreignCollection, foreignKeyTarget: '' })),
    ],
  };
}
