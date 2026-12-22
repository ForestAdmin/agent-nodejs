/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-underscore-dangle */
import type { Stack } from '../../types';
import type { ColumnReference } from '@forestadmin/datasource-toolkit';
import type { Model, Schema } from 'mongoose';

import { escape } from '../helpers';

const startsWith = (path: string[], prefix: string[]) =>
  prefix.every((name, index) => path[index] === name);

/**
 * The keys of other collections held inside the columns of a collection.
 *
 * Read from the mongoose schema rather than from ours, which leaves out names that a column still
 * serves within its value: ids of embedded objects, private names, fields of a single kind.
 */
export default class ReferencesGenerator {
  private readonly held: ColumnReference[];
  private readonly prefix: string[];
  private readonly flattened: string[][];

  constructor(
    model: Model<unknown>,
    { prefix, asFields }: Stack[number],
    private readonly isLeaf: boolean,
  ) {
    this.held = ReferencesGenerator.inSchema(model.schema).filter(({ foreignCollection }) =>
      Object.keys(model.db.models).some(name => escape(name) === foreignCollection),
    );
    this.prefix = prefix ? prefix.split('.') : [];
    this.flattened = asFields.map(field => [...this.prefix, ...field.split('.')]);
  }

  of(column: string): ColumnReference[] {
    const base =
      this.isLeaf && column === 'content'
        ? this.prefix
        : [...this.prefix, ...column.split('@@@').flatMap(name => name.split('.'))];
    const movedOut = this.flattened.filter(path => path.length > base.length);

    return this.held
      .filter(({ path }) => startsWith(path, base) && !movedOut.some(p => startsWith(path, p)))
      .map(reference => ({ ...reference, path: reference.path.slice(base.length) }));
  }

  private static inSchema(
    schema: Schema,
    kinds: Schema[] = [],
    ancestors: Schema[] = [],
  ): ColumnReference[] {
    // A kind of embedded object may embed itself: deeper levels are not declared.
    if (ancestors.includes(schema)) return [];

    const found = [schema, ...kinds].flatMap(({ paths }) =>
      Object.entries(paths)
        // The entries of a map are read from the map.
        .filter(([name]) => !name.includes('$*'))
        .flatMap(([name, type]) =>
          this.withPrefix(name.split('.'), this.inType(type, [...ancestors, schema])),
        ),
    );

    // The kinds of an object repeat the fields they share.
    return [...new Map(found.map(one => [JSON.stringify(one), one])).values()];
  }

  private static inType(type: any, ancestors: Schema[]): ColumnReference[] {
    const isMap = type.instance === 'Map';
    const name = this.getModelName(type.options?.ref ?? type.caster?.options?.ref);

    if (name) {
      return [
        { path: isMap ? ['*'] : [], foreignCollection: escape(name), foreignKeyTarget: '_id' },
      ];
    }

    if (isMap) return this.withPrefix(['*'], this.inType(type.$__schemaType, ancestors));

    if (type.schema) {
      return this.inSchema(type.schema, Object.values(type.schema.discriminators ?? {}), ancestors);
    }

    return type.caster ? this.inType(type.caster, ancestors) : [];
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix(prefix: string[], references: ColumnReference[]): ColumnReference[] {
    return references.map(reference => ({ ...reference, path: [...prefix, ...reference.path] }));
  }
}
