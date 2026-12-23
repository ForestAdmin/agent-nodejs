import type PublicationDataSourceDecorator from './datasource';
import type {
  Caller,
  CollectionSchema,
  ColumnSchema,
  FieldSchema,
  RecordData,
} from '@forestadmin/datasource-toolkit';

import { CollectionDecorator, SchemaUtils } from '@forestadmin/datasource-toolkit';

import withUnidentifiedImport, { isImportedThrough } from '../unidentified-import';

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

    this.declareHiddenRelations(childSchema.fields, fields);

    return { ...childSchema, fields };
  }

  /** Hidden fields included: scopes are read through the relations a published one comes from. */
  get unfilteredSchema(): CollectionSchema {
    return this.childCollection.schema;
  }

  /** A relation may be removed, but not defined again nor lead to a collection that is removed. */
  private withPublishedImport(field: FieldSchema): FieldSchema {
    if (field.type !== 'Column' || !field.importedFrom) return field;

    const isPublished = (name: string) => this.dataSource.isPublished(name);
    const isReachable =
      field.importedFrom.relations.every(relation => isPublished(relation.foreignCollection)) &&
      isImportedThrough(this.childCollection, field.importedFrom);

    const known = this.withSourceReferences(field);

    return isReachable ? known : withUnidentifiedImport(known, isPublished);
  }

  /**
   * The column a field is imported from may have become a foreign key since. What else it holds is
   * left out: the field may be only a part of it, once flattened.
   */
  private withSourceReferences(field: ColumnSchema): ColumnSchema {
    const { relations, column } = field.importedFrom;
    const source = relations.length
      ? this.childCollection.dataSource.getCollection(
          relations[relations.length - 1].foreignCollection,
        )
      : this.childCollection;
    const known = new Set((field.references ?? []).map(one => JSON.stringify(one)));
    const added = SchemaUtils.getReferences(source.schema, column).filter(
      one => one.isForeignKey && !known.has(JSON.stringify(one)),
    );

    return added.length ? { ...field, references: [...(field.references ?? []), ...added] } : field;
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

  /**
   * A foreign key still tells which record it leads to once its relation is hidden: it then refers
   * to it as a column holding keys does, for the scopes to apply.
   */
  private declareHiddenRelations(
    childFields: Record<string, FieldSchema>,
    fields: Record<string, FieldSchema>,
  ): void {
    const targetOf = (field: FieldSchema) =>
      field.type === 'ManyToOne' &&
      JSON.stringify([field.foreignKey, field.foreignCollection, field.foreignKeyTarget]);
    const published = new Set(Object.values(fields).map(targetOf));

    Object.values(childFields).forEach(relation => {
      if (relation.type !== 'ManyToOne' || published.has(targetOf(relation))) return;

      const { foreignKey, foreignCollection, foreignKeyTarget } = relation;
      const column = fields[foreignKey];
      if (column?.type !== 'Column' || !this.dataSource.isPublished(foreignCollection)) return;

      const reference = { path: [], foreignCollection, foreignKeyTarget, isForeignKey: true };
      fields[foreignKey] = { ...column, references: [...(column.references ?? []), reference] };
    });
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
