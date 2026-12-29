/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-underscore-dangle */
import type { Stack } from '../../types';
import type { ColumnReference } from '@forestadmin/datasource-toolkit';
import type { Model, Schema } from 'mongoose';

import { SchemaUtils } from '@forestadmin/datasource-toolkit';

import { escape } from '../helpers';

type SchemaContent = {
  keys: ColumnReference[];
  objects: Array<{ path: string[]; schema: Schema }>;
};

/**
 * The keys of other collections held inside the columns of a collection.
 *
 * Read from the mongoose schema rather than from ours, which leaves out names that a column still
 * serves within its value: ids of embedded objects, private names, fields of a single kind.
 */
export default class ReferencesGenerator {
  private readonly held: ColumnReference[];
  private readonly prefix: string[];
  private readonly contents = new Map<Schema, SchemaContent>();
  private readonly embedded = new Map<Schema, Set<Schema>>();

  constructor(
    private readonly model: Model<unknown>,
    { prefix }: Stack[number],
    private readonly isLeaf: boolean,
  ) {
    this.held = this.inSchema(model.schema).filter(({ foreignCollection }) =>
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
   * Objects that can hold others of their kind do at any depth: `**` stands for those in between,
   * and is followed by the property that leads to the last one, so that no other is mistaken for
   * it. The first two are told apart, as the first may be served as columns.
   */
  private inSchema(schema: Schema): ColumnReference[] {
    const { withPrefix } = ReferencesGenerator;
    const next = (from: Schema, referencesOf: (held: Schema) => ColumnReference[]) =>
      this.readThrough(from).objects.flatMap(({ path, schema: held }) =>
        withPrefix(path, referencesOf(held)),
      );
    const keysOf = (held: Schema) => this.readThrough(held).keys;
    const atAnyDepth = (held: Schema) => [
      ...keysOf(held),
      ...withPrefix(
        ['**'],
        [...new Set([held, ...this.getEmbedded(held)])]
          .filter(embedded => this.isLoop(embedded))
          .flatMap(embedded => next(embedded, keysOf)),
      ),
    ];

    return ReferencesGenerator.unique([
      ...keysOf(schema),
      ...next(schema, held => [...keysOf(held), ...next(held, atAnyDepth)]),
    ]);
  }

  /** The keys an object holds, down to the next objects that can hold others of their kind. */
  private readThrough(schema: Schema): SchemaContent {
    if (!this.contents.has(schema)) {
      const { keys, objects } = this.read(schema);
      const content = { keys: [...keys], objects: [] };

      objects.forEach(({ path, schema: held }) => {
        if (this.isLoop(held)) {
          content.objects.push({ path, schema: held });
        } else {
          const beneath = this.readThrough(held);
          content.keys.push(...ReferencesGenerator.withPrefix(path, beneath.keys));
          content.objects.push(...ReferencesGenerator.withPrefix(path, beneath.objects));
        }
      });

      this.contents.set(schema, content);
    }

    return this.contents.get(schema);
  }

  private isLoop(schema: Schema): boolean {
    return this.getEmbedded(schema).has(schema);
  }

  /** The schemas of the objects one can hold, at any depth: its own when they can be of its kind. */
  private getEmbedded(schema: Schema): Set<Schema> {
    if (!this.embedded.has(schema)) {
      const found = new Set<Schema>();
      const visit = (one: Schema) =>
        this.read(one).objects.forEach(({ schema: held }) => {
          if (!found.has(held)) {
            found.add(held);
            visit(held);
          }
        });

      visit(schema);
      this.embedded.set(schema, found);
    }

    return this.embedded.get(schema);
  }

  /** The keys an object holds and the objects it does, whichever its kind. */
  private read(schema: Schema): SchemaContent {
    const keys: ColumnReference[] = [];
    const objects: SchemaContent['objects'] = [];

    // Lists, maps and values of several types are crossed until a key, an object or any other value.
    const visit = (name: string[], type: any): void => {
      if (!type) return;

      const isMap = type.instance === 'Map';
      const path = isMap ? [...name, '*'] : name;

      // A type declaring a model may hold others.
      this.getModelNames(type.options).forEach(model =>
        keys.push({ path, foreignCollection: escape(model), foreignKeyTarget: '_id' }),
      );

      if (isMap) {
        visit(path, ReferencesGenerator.getEntries(type, schema));
      } else if (type.schema) {
        objects.push({ path, schema: type.schema });
      } else if (type.schemaTypes) {
        type.schemaTypes.forEach((one: any) => visit(path, one));
      } else {
        visit(path, type.caster);
      }
    };

    [schema, ...Object.values<Schema>((schema as any).discriminators ?? {})]
      .flatMap(({ paths }) => Object.entries<any>(paths))
      // The entries of a map are read from the map.
      .filter(([name]) => !name.includes('$*'))
      .forEach(([name, ownType]) => visit(name.split('.'), ownType));

    return { keys: ReferencesGenerator.unique(keys), objects };
  }

  /** The type of the entries of a map, which most versions of mongoose leave out within a list. */
  private static getEntries(map: any, { constructor, options }: any): any {
    if (map.$__schemaType || !map.options?.of) return map.$__schemaType;

    const { typeKey } = options;
    // Read as a field: mongoose refuses in a map some of what it takes in one within a list.
    const read = (entry: any) => new constructor({ entry }, { typeKey }).path('entry');

    const { of } = map.options;
    if (of.constructor !== Object) return read(of);

    // As mongoose reads it, an object can have a property named type.
    const isTyped = typeKey in of && !(typeKey === 'type' && of.type?.type);
    if (!isTyped) return read(new constructor(of, { typeKey }));

    // Turned off, `_id` has mongoose copy a schema, which one holding itself would do forever.
    const { _id: omitted, ...type } = of;

    return read(type);
  }

  /** The kinds of an object repeat the fields they share, and objects of several kinds a path. */
  private static unique(references: ColumnReference[]): ColumnReference[] {
    return [
      ...new Map(
        references.map((reference): [string, ColumnReference] => [
          JSON.stringify(reference),
          reference,
        ]),
      ).values(),
    ];
  }

  /** Every model a key may refer to: all of them when it depends on the document. */
  private getModelNames(options: { ref?: unknown; refPath?: unknown } = {}): string[] {
    const { ref, refPath } = options;
    const name = ReferencesGenerator.getModelName(ref);

    // Mongoose follows the path when both are set.
    if (name && !refPath) return [name];
    if (!ref && !refPath) return [];

    const models = Object.keys(this.model.db.models);
    const allowed =
      typeof refPath === 'string'
        ? ReferencesGenerator.getAllowed(this.model.schema, refPath)
        : [[]];
    const areKnown = allowed.every(names => models.some(model => names.includes(model)));

    return areKnown ? models.filter(model => allowed.flat().includes(model)) : models;
  }

  /** The values a path allows in each kind of the document, and of the objects that lead to it. */
  private static getAllowed(schema: Schema, path: string): string[][] {
    const kinds = Object.values<Schema>((schema as any).discriminators ?? {});

    return [schema, ...kinds].flatMap(kind => {
      const paths = kind.paths as Record<string, any>;
      if (paths[path]) return [paths[path].enumValues ?? []];
      const holder = Object.keys(paths).find(
        name => path.startsWith(`${name}.`) && paths[name].schema,
      );

      return holder
        ? ReferencesGenerator.getAllowed(paths[holder].schema, path.slice(holder.length + 1))
        : [[]];
    });
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix<Held extends { path: string[] }>(
    prefix: string[],
    held: Held[],
  ): Held[] {
    return held.map(one => ({ ...one, path: [...prefix, ...one.path] }));
  }
}
