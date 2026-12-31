import type { Collection, ColumnSchema } from '@forestadmin/datasource-toolkit';

import { SchemaUtils } from '@forestadmin/datasource-toolkit';

export default class FieldPathUtils {
  static getLeafCollection(collection: Collection, path: string): Collection {
    const index = path.indexOf(':');

    if (index === -1) return collection;

    const relation = SchemaUtils.getRelation(
      collection.schema,
      path.substring(0, index),
      collection.name,
    );

    return FieldPathUtils.getLeafCollection(
      collection.dataSource.getCollection(relation.foreignCollection),
      path.substring(index + 1),
    );
  }

  /** Undefined when the path names no column, which only a chart lets through. */
  static getColumn(collection: Collection, path: string): ColumnSchema | undefined {
    const { fields } = FieldPathUtils.getLeafCollection(collection, path).schema;
    const field = fields[path.substring(path.lastIndexOf(':') + 1)];

    return field?.type === 'Column' ? field : undefined;
  }
}
