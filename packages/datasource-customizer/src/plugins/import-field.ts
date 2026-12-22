import type CollectionCustomizer from '../collection-customizer';
import type DataSourceCustomizer from '../datasource-customizer';
import type { OperatorDefinition } from '../decorators/operators-emulate/types';
import type { TCollectionName, TColumnName, TFieldName, TSchema } from '../templates';
import type { ColumnImport, ColumnReference, ColumnSchema } from '@forestadmin/datasource-toolkit';

import { RecordUtils, SchemaUtils } from '@forestadmin/datasource-toolkit';

export default async function importField<
  S extends TSchema = TSchema,
  N extends TCollectionName<S> = TCollectionName<S>,
>(
  dataSourceCustomizer: DataSourceCustomizer<S>,
  collectionCustomizer: CollectionCustomizer<S, N>,
  options: { name: string; path: TFieldName<S, N>; readonly?: boolean },
): Promise<void> {
  const name = options.name as TColumnName<S, N>;
  const { schema, references, importedFrom } = options.path.split(':').reduce<{
    collection?: string;
    schema?: ColumnSchema;
    references?: ColumnReference[];
    importedFrom?: ColumnImport;
    relations: ColumnImport['relations'];
  }>(
    (memo, field) => {
      const collection = dataSourceCustomizer.getCollection(memo.collection as TCollectionName<S>);
      const fieldSchema = SchemaUtils.getField(collection.schema, field, memo.collection);

      if (fieldSchema.type === 'Column') {
        const held = SchemaUtils.getReferences(collection.schema, field);

        // The key of a related record is, once copied, a key of its collection.
        if (fieldSchema.isPrimaryKey && options.path.includes(':')) {
          held.push({ path: [], foreignCollection: memo.collection, foreignKeyTarget: field });
        }

        // A field imported from an imported one comes from where that one does.
        const { relations = [], column = field } = fieldSchema.importedFrom ?? {};

        return {
          schema: fieldSchema,
          references: held,
          importedFrom: { relations: [...memo.relations, ...relations], column },
          relations: [],
        };
      }

      if (fieldSchema.type === 'ManyToOne' || fieldSchema.type === 'OneToOne') {
        return {
          collection: fieldSchema.foreignCollection,
          relations: [...memo.relations, { ...fieldSchema, name: field }],
        };
      }

      throw new Error('Invalid options.path');
    },
    { collection: collectionCustomizer.name, relations: [] },
  );

  collectionCustomizer.addField(name, {
    columnType: schema.columnType,
    defaultValue: schema.defaultValue,
    dependencies: [options.path],
    getValues: records => records.map(r => RecordUtils.getFieldValue(r, options.path)),
    enumValues: schema.enumValues,
    ...(references.length && { references }),
    importedFrom,
  });

  if (!schema.isReadOnly && !options.readonly) {
    collectionCustomizer.replaceFieldWriting(name, value => {
      const path = options.path.split(':');
      const writingPath = {};

      path.reduce((nestedPath, currentPath, index) => {
        nestedPath[currentPath] = index === path.length - 1 ? value : {};

        return nestedPath[currentPath];
      }, writingPath);

      return writingPath;
    });
  }

  if (schema.isReadOnly && options.readonly === false) {
    throw new Error(
      `Readonly option should not be false because the field "${options.path}" is not writable`,
    );
  }

  for (const operator of schema.filterOperators) {
    const handler = value => ({ field: options.path, operator, value });
    collectionCustomizer.replaceFieldOperator(name, operator, handler as OperatorDefinition<S, N>);
  }

  if (schema.isSortable) {
    collectionCustomizer.replaceFieldSorting(name, [{ field: options.path, ascending: true }]);
  }
}
