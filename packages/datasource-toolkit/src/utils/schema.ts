import type {
  CollectionSchema,
  ColumnReference,
  ColumnSchema,
  FieldSchema,
  ManyToManySchema,
  OneToManySchema,
  RelationSchema,
} from '../interfaces/schema';

import {
  AlreadyDefinedFieldError,
  MissingColumnError,
  MissingFieldError,
  MissingRelationError,
  RelationFieldAccessDeniedError,
} from '../errors';

export default class SchemaUtils {
  static throwIfAlreadyDefinedField(
    schema: CollectionSchema,
    fieldName: string,
    collectionName?: string,
  ): void {
    SchemaUtils.throwIfAccessingFieldFromRelation(fieldName, collectionName);

    if (schema.fields[fieldName]) {
      throw new AlreadyDefinedFieldError({ fieldName, collectionName });
    }
  }

  static throwIfMissingField(
    schema: CollectionSchema,
    fieldName: string,
    collectionName?: string,
  ): void {
    SchemaUtils.throwIfAccessingFieldFromRelation(fieldName, collectionName);

    if (!schema.fields[fieldName]) {
      throw new MissingFieldError({
        fieldName,
        availableFields: Object.keys(schema.fields),
        collectionName,
      });
    }
  }

  static getField(
    schema: CollectionSchema,
    fieldName: string,
    collectionName?: string,
  ): FieldSchema {
    SchemaUtils.throwIfMissingField(schema, fieldName, collectionName);

    return schema.fields[fieldName];
  }

  static getColumn(
    schema: CollectionSchema,
    fieldName: string,
    collectionName?: string,
  ): ColumnSchema {
    SchemaUtils.throwIfAccessingFieldFromRelation(fieldName, collectionName);

    const columns = SchemaUtils.getColumnNames(schema);

    if (!columns.find(name => name === fieldName)) {
      throw new MissingColumnError({ fieldName, availableFields: columns, collectionName });
    }

    return schema.fields[fieldName] as ColumnSchema;
  }

  static getRelation(
    schema: CollectionSchema,
    relationName: string,
    collectionName?: string,
  ): RelationSchema {
    SchemaUtils.throwIfAccessingFieldFromRelation(relationName, collectionName);

    const field = Object.prototype.hasOwnProperty.call(schema.fields, relationName)
      ? schema.fields[relationName]
      : undefined;

    if (!field || field.type === 'Column') {
      throw new MissingRelationError({
        fieldName: relationName,
        availableFields: Object.keys(schema.fields).filter(
          name => schema.fields[name].type !== 'Column',
        ),
        collectionName,
      });
    }

    return field;
  }

  static getPrimaryKeys(schema: CollectionSchema): string[] {
    return Object.keys(schema.fields).filter(name => this.isPrimaryKey(schema, name));
  }

  static isPrimaryKey(schema: CollectionSchema, fieldName: string): boolean {
    const field = this.getField(schema, fieldName);

    return field.type === 'Column' && field.isPrimaryKey;
  }

  static isForeignKey(schema: CollectionSchema, name: string): boolean {
    const field = this.getField(schema, name);

    return (
      field.type === 'Column' &&
      Object.values(schema.fields).some(
        relation => relation.type === 'ManyToOne' && relation.foreignKey === name,
      )
    );
  }

  static getToManyRelation(
    schema: CollectionSchema,
    relationName: string,
  ): ManyToManySchema | OneToManySchema {
    const relationFieldSchema = this.getRelation(schema, relationName);

    if (relationFieldSchema.type !== 'OneToMany' && relationFieldSchema.type !== 'ManyToMany') {
      throw new Error(
        `Relation ${relationName} has invalid type should be one of ` +
          `${'OneToMany'} or ${'ManyToMany'}.`,
      );
    }

    return relationFieldSchema as ManyToManySchema | OneToManySchema;
  }

  static getColumnNames(schema: CollectionSchema): string[] {
    return Object.keys(schema.fields).filter(
      name => SchemaUtils.getField(schema, name).type === 'Column',
    );
  }

  private static throwIfAccessingFieldFromRelation(
    fieldName: string,
    collectionName?: string,
  ): void {
    if (fieldName.includes(':')) {
      throw new RelationFieldAccessDeniedError({ fieldName, collectionName });
    }
  }

  /** The keys of other collections a column holds: those it declares, and itself as a foreign key. */
  static getReferences(schema: CollectionSchema, fieldName: string): ColumnReference[] {
    const field = schema.fields[fieldName];
    const declared = field?.type === 'Column' ? field.references ?? [] : [];
    const asForeignKey = Object.values(schema.fields).flatMap(relation =>
      relation.type === 'ManyToOne' && relation.foreignKey === fieldName
        ? [
            {
              path: [],
              foreignCollection: relation.foreignCollection,
              foreignKeyTarget: relation.foreignKeyTarget,
              isForeignKey: true,
            },
          ]
        : [],
    );

    return [...declared, ...asForeignKey];
  }

  /**
   * Among references, those held by what is found at `names`, their path starting from there. A
   * place in a list is named by its number, which no path does. A value that no key identifies is
   * hidden whole, so its reference holds for every part of it.
   */
  static getReferencesBeneath(references: ColumnReference[], names: string[]): ColumnReference[] {
    if (!names.length) return references;

    const [first, ...others] = names;

    const beneath = references.flatMap(reference => {
      const { path, ...target } = reference;
      const [name, ...rest] = path;

      if (!path.length && !target.foreignKeyTarget) return [reference];

      if (name === '**') {
        return [
          ...SchemaUtils.getReferencesBeneath([{ path: rest, ...target }], [first]),
          { path: ['**', ...rest], ...target },
        ];
      }

      return [
        ...(name === '*' || name === first ? [{ path: rest, ...target }] : []),
        ...(/^\d+$/.test(first) && name !== first ? [reference] : []),
      ];
    });

    return SchemaUtils.getReferencesBeneath(beneath, others);
  }
}
