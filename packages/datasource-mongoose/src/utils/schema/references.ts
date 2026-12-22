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

  private static inSchema(
    schema: Schema,
    kinds: Schema[] = [],
    ancestors: Schema[] = [],
    isRepeated = false,
  ): ColumnReference[] {
    // A kind of embedded object may embed itself, at any depth.
    if (ancestors.includes(schema)) {
      return isRepeated ? [] : this.withPrefix(['**'], this.inSchema(schema, kinds, [], true));
    }

    const found = [schema, ...kinds].flatMap(({ paths }) =>
      Object.entries(paths)
        // The entries of a map are read from the map.
        .filter(([name]) => !name.includes('$*'))
        .flatMap(([name, type]) =>
          this.withPrefix(name.split('.'), this.inType(type, [...ancestors, schema], isRepeated)),
        ),
    );

    // The kinds of an object repeat the fields they share.
    return [...new Map(found.map(one => [JSON.stringify(one), one])).values()];
  }

  private static inType(type: any, ancestors: Schema[], isRepeated: boolean): ColumnReference[] {
    const isMap = type.instance === 'Map';
    const name = this.getModelName(type.options?.ref);

    if (name) {
      return [
        { path: isMap ? ['*'] : [], foreignCollection: escape(name), foreignKeyTarget: '_id' },
      ];
    }

    if (isMap)
      return this.withPrefix(['*'], this.inType(type.$__schemaType, ancestors, isRepeated));

    if (type.schema) {
      const kinds = Object.values<Schema>(type.schema.discriminators ?? {});

      return this.inSchema(type.schema, kinds, ancestors, isRepeated);
    }

    return type.caster ? this.inType(type.caster, ancestors, isRepeated) : [];
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix(prefix: string[], references: ColumnReference[]): ColumnReference[] {
    return references.map(reference => ({ ...reference, path: [...prefix, ...reference.path] }));
  }
}
