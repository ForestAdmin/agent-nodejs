/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-underscore-dangle */
import type { Stack } from '../../types';
import type { ColumnReference } from '@forestadmin/datasource-toolkit';
import type { Model, Schema } from 'mongoose';

import { SchemaUtils } from '@forestadmin/datasource-toolkit';

import { escape } from '../helpers';

type Kind = ColumnReference['kindFields'][number];

type SchemaContent = {
  keys: ColumnReference[];
  objects: Array<Pick<ColumnReference, 'path' | 'kindFields'> & { schema: Schema }>;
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
      this.readThrough(from).objects.flatMap(({ path, schema: held, kindFields }) =>
        withPrefix(path, referencesOf(held), kindFields),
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

      objects.forEach(({ path, schema: held, kindFields }) => {
        if (this.isLoop(held)) {
          content.objects.push({ path, schema: held, kindFields });
        } else {
          const beneath = this.readThrough(held);
          content.keys.push(...ReferencesGenerator.withPrefix(path, beneath.keys, kindFields));
          content.objects.push(
            ...ReferencesGenerator.withPrefix(path, beneath.objects, kindFields),
          );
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

    [schema, ...Object.values<Schema>((schema as any).discriminators ?? {})]
      .flatMap(({ paths }) => Object.entries<any>(paths))
      // The entries of a map are read from the map.
      .filter(([name]) => !name.includes('$*'))
      .forEach(([name, ownType]) => {
        const path = name.split('.');
        // The kind of the document is a column of its own.
        const isOfKind = !schema.paths[name] && schema !== this.model.schema;
        const { discriminatorKey } = (schema as any).options;
        const ofKind = () =>
          isOfKind && { kindFields: [{ name: discriminatorKey, depth: path.length }] };
        let type = ownType;

        // Lists and maps are crossed until a key, an object or any other value.
        while (type) {
          const isMap = type.instance === 'Map';
          if (isMap) path.push('*');

          const models = this.getModelNames(type.options);

          if (models.length) {
            models.forEach(model =>
              keys.push({
                path,
                foreignCollection: escape(model),
                foreignKeyTarget: '_id',
                ...ofKind(),
              }),
            );
            break;
          }

          if (!isMap && type.schema) {
            objects.push({ path, schema: type.schema, ...ofKind() });
            break;
          }

          type = isMap ? type.$__schemaType : type.caster;
        }
      });

    return { keys: ReferencesGenerator.unique(keys), objects };
  }

  /** The kinds of an object repeat the fields they share, and objects of several kinds a path. */
  private static unique(references: ColumnReference[]): ColumnReference[] {
    const places = new Map<string, { reference: ColumnReference; kinds: Map<string, Kind> }>();

    references.forEach(({ kindFields = [], ...reference }) => {
      const place = JSON.stringify(reference);
      if (!places.has(place)) places.set(place, { reference, kinds: new Map() });
      kindFields.forEach(kind => places.get(place).kinds.set(JSON.stringify(kind), kind));
    });

    return [...places.values()].map(({ reference, kinds }) => ({
      ...reference,
      ...(kinds.size && { kindFields: [...kinds.values()] }),
    }));
  }

  /** Every model a key may refer to: all of them when it depends on the document. */
  private getModelNames(options: { ref?: unknown; refPath?: unknown } = {}): string[] {
    const { ref, refPath } = options;
    const name = ReferencesGenerator.getModelName(ref);

    if (name) return [name];
    if (!ref && !refPath) return [];

    const models = Object.keys(this.model.db.models);
    const allowed =
      typeof refPath === 'string' && (this.model.schema.path(refPath) as any)?.enumValues;
    const named = models.filter(model => allowed && allowed.includes(model));

    return named.length ? named : models;
  }

  /** Undefined when the model depends on the document, as with a function. */
  private static getModelName(ref: unknown): string | undefined {
    return typeof ref === 'string' ? ref : (ref as Model<unknown>)?.modelName;
  }

  private static withPrefix<Held extends Pick<ColumnReference, 'path' | 'kindFields'>>(
    prefix: string[],
    held: Held[],
    kindFields: ColumnReference['kindFields'] = [],
  ): Held[] {
    return held.map(one => {
      const above = kindFields.map(({ name, depth }) => ({ name, depth: depth + one.path.length }));
      const all = [...above, ...(one.kindFields ?? [])];

      return { ...one, path: [...prefix, ...one.path], ...(all.length && { kindFields: all }) };
    });
  }
}
