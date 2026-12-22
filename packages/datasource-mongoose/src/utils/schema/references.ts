/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-underscore-dangle */
import type { Stack } from '../../types';
import type { ColumnReference } from '@forestadmin/datasource-toolkit';
import type { Model, Schema } from 'mongoose';

import { SchemaUtils } from '@forestadmin/datasource-toolkit';

import { escape } from '../helpers';

/**
 * The keys of other collections held inside the columns of a collection.
 *
 * Read from the mongoose schema rather than from ours, which leaves out names that a column still
 * serves within its value: ids of embedded objects, private names, fields of a single kind.
 */
export default class ReferencesGenerator {
  private readonly held: ColumnReference[];
  private readonly prefix: string[];

  constructor(model: Model<unknown>, { prefix }: Stack[number], private readonly isLeaf: boolean) {
    this.held = ReferencesGenerator.inSchema(model.schema).filter(({ foreignCollection }) =>
      Object.keys(model.db.models).some(name => escape(name) === foreignCollection),
    );
    this.prefix = prefix ? prefix.split('.') : [];
  }

  of(column: string): ColumnReference[] {
    const base =
      this.isLeaf && column === 'content'
        ? this.prefix
        : [...this.prefix, ...column.split('@@@').flatMap(name => name.split('.'))];

    // Those of a path flattened out of the column too: a relation reads the column whole.
    return SchemaUtils.getReferencesBeneath(this.held, base);
  }

  private static inSchema(schema: Schema, isWithinLoop = false): ColumnReference[] {
    const found = this.getPaths(schema).flatMap(([name, type]) =>
      this.withPrefix(name.split('.'), this.inType(type, isWithinLoop)),
    );

    // The kinds of an object repeat the fields they share.
    return [...new Map(found.map(one => [JSON.stringify(one), one])).values()];
  }

  private static inType(type: any, isWithinLoop: boolean): ColumnReference[] {
    const isMap = type.instance === 'Map';
    const name = this.getModelName(type.options?.ref);

    if (name) {
      return [
        { path: isMap ? ['*'] : [], foreignCollection: escape(name), foreignKeyTarget: '_id' },
      ];
    }

    if (isMap) return this.withPrefix(['*'], this.inType(type.$__schemaType, isWithinLoop));
    if (!type.schema) return type.caster ? this.inType(type.caster, isWithinLoop) : [];

    const embedded = this.getEmbedded(type.schema);
    if (!embedded.has(type.schema)) return this.inSchema(type.schema, isWithinLoop);

    // Objects that can hold others of their kind, at any depth: each kind of the loop is read once,
    // whatever leads to it.
    return isWithinLoop
      ? []
      : [...embedded]
          .filter(schema => this.getEmbedded(schema).has(schema))
          .flatMap(schema => this.withPrefix(['**'], this.inSchema(schema, true)));
  }

  /** The paths of an object, whichever its kind. The entries of a map are read from the map. */
  private static getPaths(schema: Schema): Array<[string, any]> {
    return [schema, ...Object.values<Schema>((schema as any).discriminators ?? {})]
      .flatMap(({ paths }) => Object.entries(paths))
      .filter(([name]) => !name.includes('$*'));
  }

  /** The schemas of the objects one can hold, at any depth: its own when they can be of its kind. */
  private static getEmbedded(schema: Schema, found = new Set<Schema>()): Set<Schema> {
    const schemaOf = (type: any): Schema | undefined =>
      type && (type.schema ?? schemaOf(type.$__schemaType) ?? schemaOf(type.caster));

    this.getPaths(schema).forEach(([, type]) => {
      const held = schemaOf(type);

      if (held && !found.has(held)) {
        found.add(held);
        this.getEmbedded(held, found);
      }
    });

    return found;
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix(prefix: string[], references: ColumnReference[]): ColumnReference[] {
    return references.map(reference => ({ ...reference, path: [...prefix, ...reference.path] }));
  }
}
