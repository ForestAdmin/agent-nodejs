import type PublicationDataSourceDecorator from './datasource';
import type {
  Caller,
  CollectionSchema,
  FieldSchema,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { CollectionDecorator, SchemaUtils } from '@forestadmin/datasource-toolkit';

/** This decorator allows hiding fields */
export default class PublicationCollectionDecorator extends CollectionDecorator {
  override readonly dataSource: PublicationDataSourceDecorator;
  private readonly blacklist: Set<string> = new Set();

  /** Show/hide fields from the schema */
  changeFieldVisibility(name: string, visible: boolean): void {
    SchemaUtils.throwIfMissingField(this.childCollection.schema, name, this.childCollection.name);

    if (SchemaUtils.isPrimaryKey(this.childCollection.schema, name)) {
      throw new Error(`Cannot hide primary key`);
    }

    if (!visible) this.blacklist.add(name);
    else this.blacklist.delete(name);
    this.markSchemaAsDirty();
  }

  override async create(caller: Caller, data: RecordData[]): Promise<RecordData[]> {
    const records = await super.create(caller, data);

    return records.map(childRecord => {
      const record = {};

      for (const key of Object.keys(childRecord)) {
        if (!this.blacklist.has(key)) record[key] = childRecord[key];
      }

      return record;
    });
  }

  protected override refineSchema(childSchema: CollectionSchema): CollectionSchema {
    const fields: Record<string, FieldSchema> = {};

    for (const [name, field] of Object.entries(childSchema.fields)) {
      if (this.isPublished(name)) {
        fields[name] = this.withPublishedReferences(this.withPublishedImport(field));
      }
    }

    return { ...childSchema, fields };
  }

  /** Hidden fields included: scopes are read through the relations a published one comes from. */
  get unfilteredSchema(): CollectionSchema {
    return this.childCollection.schema;
  }

  /**
   * Nothing can be read through a collection that is removed. What comes from further on is then
   * declared as the key of no record, so that it is hidden from whoever has a scope there.
   */
  private withPublishedImport(field: FieldSchema): FieldSchema {
    if (field.type !== 'Column' || !field.importedFrom) return field;

    const { relations, column } = field.importedFrom;
    const removed = relations.findIndex(
      ({ foreignCollection }) => !this.dataSource.isPublished(foreignCollection),
    );
    if (removed === -1) return field;

    return {
      ...field,
      importedFrom: { relations: relations.slice(0, removed), column },
      references: [
        ...(field.references ?? []),
        ...relations
          .slice(removed + 1)
          .map(({ foreignCollection }) => ({ path: [], foreignCollection, foreignKeyTarget: '' })),
      ],
    };
  }

  private withPublishedReferences(field: FieldSchema): FieldSchema {
    if (field.type !== 'Column' || !field.references) return field;

    return {
      ...field,
      // Kept when only its target is hidden: the scopes of the collection still apply.
      references: field.references.filter(({ foreignCollection }) =>
        this.dataSource.isPublished(foreignCollection),
      ),
    };
  }

  private isPublished(name: string): boolean {
    // Explicitly hidden
    if (this.blacklist.has(name)) return false;

    // Implicitly hidden
    const field = SchemaUtils.getField(
      this.childCollection.schema,
      name,
      this.childCollection.name,
    );

    if (field.type === 'ManyToOne') {
      return (
        this.dataSource.isPublished(field.foreignCollection) &&
        this.isPublished(field.foreignKey) &&
        this.dataSource.getCollection(field.foreignCollection).isPublished(field.foreignKeyTarget)
      );
    }

    if (field.type === 'OneToOne' || field.type === 'OneToMany') {
      return (
        this.dataSource.isPublished(field.foreignCollection) &&
        this.dataSource.getCollection(field.foreignCollection).isPublished(field.originKey) &&
        this.isPublished(field.originKeyTarget)
      );
    }

    if (field.type === 'ManyToMany') {
      return (
        this.dataSource.isPublished(field.throughCollection) &&
        this.dataSource.isPublished(field.foreignCollection) &&
        this.dataSource.getCollection(field.throughCollection).isPublished(field.foreignKey) &&
        this.dataSource.getCollection(field.throughCollection).isPublished(field.originKey) &&
        this.isPublished(field.originKeyTarget) &&
        this.dataSource.getCollection(field.foreignCollection).isPublished(field.foreignKeyTarget)
      );
    }

    return true;
  }

  public override markSchemaAsDirty(): void {
    return super.markSchemaAsDirty();
  }
}
