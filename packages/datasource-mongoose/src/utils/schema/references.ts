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

  /**
   * Objects that can hold others of their kind do at any depth. The first level is told apart, and
   * `**` is followed by all the names from one such object to a key: those it stands for may lead
   * to anything else.
   */
  private static inSchema(schema: Schema, isWithinLoop = false): ColumnReference[] {
    const { keys, objects } = this.read(schema);
    const isWithin = isWithinLoop || this.isLoop(schema);

    return this.unique([
      ...keys,
      ...objects.flatMap(({ path, schema: held }) => {
        if (!isWithin || !this.isLoop(held)) {
          return this.withPrefix(path, this.inSchema(held, isWithin));
        }

        const beneath = [...new Set([held, ...this.getEmbedded(held)])]
          .filter(embedded => this.isLoop(embedded))
          .flatMap(embedded => this.getNextKeys(embedded));

        return this.withPrefix(path, [
          ...this.read(held).keys,
          ...this.withPrefix(['**'], beneath),
        ]);
      }),
    ]);
  }

  /** The keys beneath an object, down to those of the next objects that can hold their kind. */
  private static getNextKeys(schema: Schema): ColumnReference[] {
    return this.read(schema).objects.flatMap(({ path, schema: held }) =>
      this.withPrefix(path, [
        ...this.read(held).keys,
        ...(this.isLoop(held) ? [] : this.getNextKeys(held)),
      ]),
    );
  }

  private static isLoop(schema: Schema): boolean {
    return this.getEmbedded(schema).has(schema);
  }

  /** The keys an object holds and the objects it does, whichever its kind. */
  private static read(schema: Schema): {
    keys: ColumnReference[];
    objects: Array<{ path: string[]; schema: Schema }>;
  } {
    const keys: ColumnReference[] = [];
    const objects: Array<{ path: string[]; schema: Schema }> = [];

    [schema, ...Object.values<Schema>((schema as any).discriminators ?? {})]
      .flatMap(({ paths }) => Object.entries<any>(paths))
      // The entries of a map are read from the map.
      .filter(([name]) => !name.includes('$*'))
      .forEach(([name, ownType]) => {
        const path = name.split('.');
        let type = ownType;

        // Lists and maps are crossed until a key, an object or any other value.
        while (type) {
          const isMap = type.instance === 'Map';
          if (isMap) path.push('*');

          const model = this.getModelName(type.options?.ref);

          if (model) {
            keys.push({ path, foreignCollection: escape(model), foreignKeyTarget: '_id' });
            break;
          }

          if (!isMap && type.schema) {
            objects.push({ path, schema: type.schema });
            break;
          }

          type = isMap ? type.$__schemaType : type.caster;
        }
      });

    return { keys: this.unique(keys), objects };
  }

  /** The schemas of the objects one can hold, at any depth: its own when they can be of its kind. */
  private static getEmbedded(schema: Schema, found = new Set<Schema>()): Set<Schema> {
    this.read(schema).objects.forEach(({ schema: held }) => {
      if (!found.has(held)) {
        found.add(held);
        this.getEmbedded(held, found);
      }
    });

    return found;
  }

  /** The kinds of an object repeat the fields they share. */
  private static unique(references: ColumnReference[]): ColumnReference[] {
    return [...new Map(references.map(one => [JSON.stringify(one), one])).values()];
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix(prefix: string[], references: ColumnReference[]): ColumnReference[] {
    return references.map(reference => ({ ...reference, path: [...prefix, ...reference.path] }));
  }
}
