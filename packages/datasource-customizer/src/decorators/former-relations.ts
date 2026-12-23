import type { FieldSchema } from '@forestadmin/datasource-toolkit';

const targetOf = (field: FieldSchema) =>
  field.type === 'ManyToOne' &&
  JSON.stringify([field.foreignKey, field.foreignCollection, field.foreignKeyTarget]);

/**
 * A foreign key still tells which record it leads to once its relation is hidden or defined again:
 * it then refers to it as a column holding keys does, for the scopes to apply. Changes `fields`.
 */
export default function declareFormerRelations(
  former: FieldSchema[],
  fields: Record<string, FieldSchema>,
  isPublished: (collection: string) => boolean = () => true,
): void {
  const declared = new Set(Object.values(fields).map(targetOf));

  former.forEach(relation => {
    if (relation.type !== 'ManyToOne' || declared.has(targetOf(relation))) return;

    const { foreignKey, foreignCollection, foreignKeyTarget } = relation;
    const column = fields[foreignKey];
    if (column?.type !== 'Column' || !isPublished(foreignCollection)) return;

    declared.add(targetOf(relation));
    const reference = { path: [], foreignCollection, foreignKeyTarget, isForeignKey: true };
    fields[foreignKey] = { ...column, references: [...(column.references ?? []), reference] };
  });
}
