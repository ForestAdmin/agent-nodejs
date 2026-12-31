import type CollectionRenameDataSourceDecorator from './datasource';
import type {
  Caller,
  CollectionSchema,
  FieldSchema,
  PaginatedFilter,
} from '@forestadmin/datasource-toolkit';

import { CollectionDecorator } from '@forestadmin/datasource-toolkit';

/**
 * This decorator renames collections.
 * It should be used with RenameCollectionDataSourceDecorator, and not the raw DataSourceDecorator
 */
export default class RenameCollectionCollectionDecorator extends CollectionDecorator {
  override readonly dataSource: CollectionRenameDataSourceDecorator;

  override get name() {
    return this.dataSource.getCollectionName(super.name);
  }

  /** Collections left out of a search are named as the layers below know them. */
  protected override async refineFilter(
    caller: Caller,
    filter?: PaginatedFilter,
  ): Promise<PaginatedFilter> {
    if (!filter?.searchExcludedCollections) return filter;

    return filter.override({
      searchExcludedCollections: filter.searchExcludedCollections.map(name =>
        this.dataSource.getChildCollectionName(name),
      ),
    });
  }

  protected override refineSchema(childSchema: CollectionSchema): CollectionSchema {
    const fields: Record<string, FieldSchema> = {};

    for (const [name, oldSchema] of Object.entries(childSchema.fields)) {
      const schema = { ...oldSchema };

      if (schema.type !== 'Column') {
        schema.foreignCollection = this.dataSource.getCollectionName(schema.foreignCollection);

        if (schema.type === 'ManyToMany') {
          schema.throughCollection = this.dataSource.getCollectionName(schema.throughCollection);
        }
      } else {
        if (schema.references) {
          schema.references = schema.references.map(reference => ({
            ...reference,
            foreignCollection: this.dataSource.getCollectionName(reference.foreignCollection),
          }));
        }

        if (schema.importedFrom) {
          schema.importedFrom = {
            ...schema.importedFrom,
            relations: schema.importedFrom.relations.map(relation => ({
              ...relation,
              foreignCollection: this.dataSource.getCollectionName(relation.foreignCollection),
            })),
          };
        }
      }

      fields[name] = schema;
    }

    return { ...childSchema, fields };
  }

  /**
   * Override visibility of the markSchemaAsDirty method so that we can call it
   * from the datasource.
   */
  public override markSchemaAsDirty(): void {
    return super.markSchemaAsDirty();
  }
}
