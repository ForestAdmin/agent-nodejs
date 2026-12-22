import type { ColumnSchema } from '@forestadmin/datasource-toolkit';

/**
 * An imported field whose source can no longer be reached by the names it was imported through.
 * Each collection on the way is then declared as referred to by a key of no name, which hides the
 * value from whoever has a scope there: nothing tells which of its records the value comes from.
 */
export default function withUnidentifiedImport(
  { importedFrom, ...column }: ColumnSchema,
  isPublished: (collection: string) => boolean = () => true,
): ColumnSchema {
  return {
    ...column,
    references: [
      ...(column.references ?? []),
      ...importedFrom.relations
        .filter(({ foreignCollection }) => isPublished(foreignCollection))
        .map(({ foreignCollection }) => ({ path: [], foreignCollection, foreignKeyTarget: '' })),
    ],
  };
}
