import type { Stack } from '../../../src/types';
import type { ColumnSchema } from '@forestadmin/datasource-toolkit';

import mongoose, { Schema } from 'mongoose';

import FieldsGenerator from '../../../src/utils/schema/fields';
import { buildModel } from '../../_helpers';

describe('FieldsGenerator > references', () => {
  const ref = { type: Schema.Types.ObjectId, ref: 'person' };
  const personModel = mongoose.createConnection().model('person', new Schema({ name: String }));
  const root: Stack = [{ prefix: null, asFields: [], asModels: [] }];
  const toPerson = (...path: string[]) => ({
    path,
    foreignCollection: 'person',
    foreignKeyTarget: '_id',
  });

  const leadsTo = (value: unknown, [name, ...rest]: string[]): boolean => {
    if (Array.isArray(value)) return value.some(element => leadsTo(element, [name, ...rest]));
    if (name === undefined) return true;
    if (typeof value !== 'object') return false;

    return name === '**'
      ? leadsTo(value, rest) || Object.values(value).some(own => leadsTo(own, [name, ...rest]))
      : name in value && leadsTo((value as Record<string, unknown>)[name], rest);
  };

  const referencesOf = (definition: Record<string, unknown>, name: string, stack = root) => {
    const model = buildModel(new Schema(definition), 'order');

    return (FieldsGenerator.buildFieldsSchema(model, stack)[name] as ColumnSchema).references;
  };

  beforeAll(() => {
    buildModel(new Schema({ name: String }), 'person');
    buildModel(new Schema({ name: String }), 'dotted.name');
  });

  afterAll(() => {
    ['order', 'person', 'dotted.name'].forEach(name => mongoose.deleteModel(name));
  });

  it.each([
    ['a list of keys', [ref], [toPerson()]],
    ['a list declaring the reference itself', { type: [String], ref: 'person' }, [toPerson()]],
    [
      'a list referring to a model rather than to its name',
      [{ type: Schema.Types.ObjectId, ref: personModel }],
      [toPerson()],
    ],
    [
      'a key alone referring to a model rather than to its name',
      { type: Schema.Types.ObjectId, ref: personModel },
      [toPerson()],
    ],
    ['a list of lists of keys', [[ref]], [toPerson()]],
    ['a nested object', { note: String, owner: ref }, [toPerson('owner')]],
    ['a subdocument', new Schema({ deep: { owner: ref } }), [toPerson('deep', 'owner')]],
    ['a list of objects', [{ note: String, owner: ref }], [toPerson('owner')]],
    [
      'a list of objects whose id is a reference',
      [new Schema({ _id: ref, quantity: Number })],
      [toPerson('_id')],
    ],
    ['a property the columns leave out', { my__owner: ref, note: String }, [toPerson('my__owner')]],
    ['a map of keys', { type: Map, of: ref }, [toPerson('*')]],
    ['a list of maps of keys', [{ type: Map, of: ref }], [toPerson('*')]],
    [
      'a list of maps declaring the reference itself',
      [{ type: Map, of: String, ref: 'person' }],
      [toPerson('*')],
    ],
    [
      'a value of one type among several',
      { type: Schema.Types.Union, of: [ref, String] },
      [toPerson()],
    ],
    [
      'a list of values of one type among several',
      [{ type: Schema.Types.Union, of: [String, new Schema({ owner: ref })] }],
      [toPerson('owner')],
    ],
    ['a map of objects', { type: Map, of: new Schema({ owner: ref }) }, [toPerson('*', 'owner')]],
    [
      'a model named with a dot',
      [{ type: Schema.Types.ObjectId, ref: 'dotted.name' }],
      [{ path: [], foreignCollection: 'dotted_name', foreignKeyTarget: '_id' }],
    ],
  ])('should declare the keys held by %s', (_name, definition, expected) => {
    expect(referencesOf({ value: definition }, 'value')).toEqual(expected);
  });

  it.each([
    ['keys', ref, [toPerson('*')]],
    ['lists of keys', [ref], [toPerson('*')]],
    ['maps of keys', { type: Map, of: ref }, [toPerson('*', '*')]],
    ['objects', new Schema({ owner: ref }), [toPerson('*', 'owner')]],
    ['objects declared in place', { owner: ref }, [toPerson('*', 'owner')]],
    [
      'objects with a property named type',
      { type: { type: String }, owner: ref },
      [toPerson('*', 'owner')],
    ],
    ['lists declared by a type', { type: [ref] }, [toPerson('*')]],
    ['texts', String, undefined],
    ['texts, by the name of their type', 'String', undefined],
  ])(
    'should declare the keys held by a list of maps of %s when mongoose leaves out their type',
    (_name, of, expected) => {
      const schema = new Schema({ value: [{ type: Map, of }] });
      // As versions of mongoose before the one of these tests do.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (schema.path('value') as any).caster.$__schemaType = undefined;

      const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

      expect((fields.value as ColumnSchema).references).toEqual(expected);
    },
  );

  it('should read the schema of the entries itself when they are declared without an id', () => {
    const node = new Schema({ owner: ref });
    node.add({ kids: [{ type: Map, of: { type: node, _id: false } }] });
    // As versions of mongoose before the one of these tests do.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (node.path('kids') as any).caster.$__schemaType = undefined;

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(new Schema({ node }), 'order'));

    expect((fields.node as ColumnSchema).references).toContainEqual(
      toPerson('kids', '*', '**', 'kids', '*', 'owner'),
    );
  });

  it('should declare the keys held by a list of maps in a schema with its own type key', () => {
    const of = { $type: Schema.Types.ObjectId, ref: 'person' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const schema = new Schema({ value: [{ $type: Map, of }] } as any, { typeKey: '$type' });
    // As versions of mongoose before the one of these tests do.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (schema.path('value') as any).caster.$__schemaType = undefined;

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.value as ColumnSchema).references).toEqual([toPerson('*')]);
  });

  it('should declare the keys held by each kind of an embedded object', () => {
    const event = new Schema({ label: String }, { discriminatorKey: 'kind' });
    const schema = new Schema({ events: [event] });
    (schema.path('events') as Schema.Types.DocumentArray).discriminator(
      'Owned',
      new Schema({ owner: ref }),
    );

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.events as ColumnSchema).references).toEqual([toPerson('owner')]);
  });

  it('should declare the keys held by the kinds of objects held by others', () => {
    const line = new Schema({ label: String }, { discriminatorKey: 'lineKind' });
    const event = new Schema({ author: ref, lines: [line] }, { discriminatorKey: 'kind' });
    const other = { type: Schema.Types.ObjectId, ref: 'dotted.name' };
    const schema = new Schema({ events: [event] });
    const events = schema.path('events') as Schema.Types.DocumentArray;
    (event.path('lines') as Schema.Types.DocumentArray).discriminator(
      'Sold',
      new Schema({ buyer: ref }),
    );
    events.discriminator('Group', new Schema({ group: [line], at: { by: other } }));

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.events as ColumnSchema).references).toEqual(
      expect.arrayContaining([
        toPerson('author'),
        toPerson('lines', 'buyer'),
        toPerson('group', 'buyer'),
        {
          path: ['at', 'by'],
          foreignCollection: 'dotted_name',
          foreignKeyTarget: '_id',
        },
      ]),
    );
  });

  it('should declare every collection a foreign key leads to when a kind of the model changes it', () => {
    const schema = new Schema({ boss: ref, owner: ref }, { discriminatorKey: 'species' });
    schema.discriminator(
      'Dog',
      new Schema({ boss: { type: Schema.Types.ObjectId, ref: 'dotted.name' } }),
    );

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));
    mongoose.deleteModel('Dog');

    expect((fields.boss as ColumnSchema).references).toEqual([
      toPerson(),
      { path: [], foreignCollection: 'dotted_name', foreignKeyTarget: '_id' },
    ]);
    expect((fields.owner as ColumnSchema).references).toBeUndefined();
  });

  it('should declare the keys held at any depth by an object holding others of its kind', () => {
    const event = new Schema({ author: ref }, { discriminatorKey: 'kind' });
    const schema = new Schema({ events: [event] });
    (schema.path('events') as Schema.Types.DocumentArray).discriminator(
      'Group',
      new Schema({ children: [event] }),
    );

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.events as ColumnSchema).references).toEqual([
      toPerson('author'),
      toPerson('children', 'author'),
      toPerson('children', '**', 'children', 'author'),
    ]);
  });

  it('should declare the keys of such an object held by another', () => {
    const event = new Schema({ author: ref }, { discriminatorKey: 'kind' });
    const schema = new Schema({ sections: [{ events: [event] }] });
    (
      (schema.path('sections') as Schema.Types.DocumentArray).schema.path(
        'events',
      ) as Schema.Types.DocumentArray
    ).discriminator('Group', new Schema({ children: [event] }));

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.sections as ColumnSchema).references).toEqual([
      toPerson('events', 'author'),
      toPerson('events', 'children', 'author'),
      toPerson('events', 'children', '**', 'children', 'author'),
    ]);
  });

  it('should declare nothing for the other columns of such an object served as a collection', () => {
    const event = new Schema(
      { title: String, meta: { author: String }, author: ref },
      { discriminatorKey: 'kind' },
    );
    const schema = new Schema({ events: [event] });
    (schema.path('events') as Schema.Types.DocumentArray).discriminator(
      'Group',
      new Schema({ children: [event] }),
    );
    const stack = [
      { prefix: null, asFields: [], asModels: ['events'] },
      { prefix: 'events', asFields: [], asModels: [] },
    ];

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'), stack);

    expect((fields.title as ColumnSchema).references).toBeUndefined();
    expect((fields.meta as ColumnSchema).references).toBeUndefined();
  });

  it('should tell a key from another property by all the names that lead to it', () => {
    const block = new Schema({ meta: { link: { owner: String } } }, { discriminatorKey: 'kind' });
    const schema = new Schema({ blocks: [block] });
    const blocks = schema.path('blocks') as Schema.Types.DocumentArray;
    blocks.discriminator('Group', new Schema({ children: [block] }));
    blocks.discriminator(
      'Card',
      new Schema({ card: new Schema({ link: new Schema({ owner: ref }) }) }),
    );

    const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

    expect((fields.blocks as ColumnSchema).references).toEqual([
      toPerson('card', 'link', 'owner'),
      toPerson('children', 'card', 'link', 'owner'),
      toPerson('children', '**', 'children', 'card', 'link', 'owner'),
    ]);
  });

  it('should tell apart the collections that keys of the same name refer to', () => {
    const block = new Schema({ note: String }, { discriminatorKey: 'kind' });
    const schema = new Schema({ blocks: [block] });
    const blocks = schema.path('blocks') as Schema.Types.DocumentArray;
    const toOther = { type: Schema.Types.ObjectId, ref: 'dotted.name' };
    blocks.discriminator('Group', new Schema({ children: [block] }));
    blocks.discriminator('Links', new Schema({ links: [{ target: toOther }] }));
    blocks.discriminator('Card', new Schema({ cards: [{ links: [{ target: ref }] }] }));

    const { references } = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'))
      .blocks as ColumnSchema;
    const nested = {
      children: [{ children: [{ cards: [{ links: [{ target: 'ann' }] }] }] }],
    };

    expect(
      references
        .filter(({ path }) => leadsTo(nested, path))
        .map(({ foreignCollection }) => foreignCollection),
    ).toEqual(['person']);
  });

  it('should declare once the keys of objects of several kinds that hold each other', () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F'];
    const kinds = names.map(
      name =>
        new Schema({ [`owner${name}`]: ref, at: { by: ref } }, { discriminatorKey: `kind${name}` }),
    );
    kinds.forEach((kind, index) => {
      const holder = new Schema({ held: [kind] });
      (holder.path('held') as Schema.Types.DocumentArray).discriminator(
        `Holder${names[index]}`,
        new Schema(Object.fromEntries(kinds.map((other, at) => [`list${names[at]}`, [other]]))),
      );
    });

    const fields = FieldsGenerator.buildFieldsSchema(
      buildModel(new Schema({ blocks: [kinds[0]] }), 'order'),
    );
    const { references } = fields.blocks as ColumnSchema;

    expect(references.length).toBeLessThan(1000);
    expect(new Set(references.map(({ path }) => path.join())).size).toBe(references.length);
    expect(references).toEqual(
      expect.arrayContaining([
        toPerson('ownerA'),
        toPerson('listB', 'at', 'by'),
        ...names.map(name => toPerson('listB', '**', `list${name}`, `owner${name}`)),
      ]),
    );
  });

  it.each([
    ['a value with no reference', { note: String }],
    ['a reference to a model that does not exist', [{ type: String, ref: 'missing' }]],
    ['a key served with its own relation', ref],
  ])('should declare nothing for %s', (_name, definition) => {
    expect(referencesOf({ value: definition }, 'value')).toBeUndefined();
  });

  describe('when the model depends on the document', () => {
    const toDotted = { path: [], foreignCollection: 'dotted_name', foreignKeyTarget: '_id' };
    const toOrder = { path: [], foreignCollection: 'order', foreignKeyTarget: '_id' };
    const toDog = { path: [], foreignCollection: 'Dog', foreignKeyTarget: '_id' };
    const kinds = { type: String, enum: ['person', 'missing', null] };
    const byKind = { type: Schema.Types.ObjectId, refPath: 'kind' };

    it.each([
      ['a function', { value: [{ type: String, ref: () => 'person' }] }],
      ['a function, on a key alone', { value: { type: String, ref: () => 'person' } }],
      ['a path', { value: [byKind], kind: String }],
      ['a path that does not exist', { value: [byKind] }],
      [
        'a path that allows no model',
        { value: [byKind], kind: { type: String, enum: ['draft', 'published'] } },
      ],
      ['a path beside a model', { value: [{ ...byKind, ref: 'person' }] }],
      ['a function giving a path', { value: [{ type: String, refPath: () => 'kind' }] }],
    ])('should declare every model for %s', (_name, definition) => {
      const references = referencesOf(definition, 'value');

      expect(references).toHaveLength(3);
      expect(references).toEqual(expect.arrayContaining([toPerson(), toDotted, toOrder]));
    });

    it.each([
      ['an object', { type: new Schema({ owner: ref }) }, ['owner']],
      ['a list', { type: [new Schema({ owner: ref })] }, ['owner']],
      ['a map', { type: Map, of: new Schema({ owner: ref }) }, ['*', 'owner']],
    ])('should declare the keys %s holds when it declares a model too', (_name, value, path) => {
      expect(referencesOf({ value: { ...value, ref: 'person' } }, 'value')).toContainEqual(
        toPerson(...path),
      );
    });

    it.each([
      ['a key alone', { value: byKind, kind: kinds }, [toPerson()]],
      ['a list', { value: [byKind], kind: kinds }, [toPerson()]],
      [
        'the objects of a list',
        { value: [{ owner: { type: String, refPath: 'value.kind' }, kind: kinds }] },
        [toPerson('owner')],
      ],
    ])('should declare the models the path allows, for %s', (_name, definition, expected) => {
      expect(referencesOf(definition, 'value')).toEqual(expected);
    });

    it.each([
      ['allows another', kinds, { type: String, enum: ['dotted.name'] }, [toPerson(), toDotted]],
      ['allows any', kinds, String, [toPerson(), toDotted, toOrder, toDog]],
    ])(
      'should declare the models a path allows in every kind of the document, when one %s',
      (_name, ofBase, ofKind, expected) => {
        const schema = new Schema(
          { value: [byKind], kind: ofBase },
          { discriminatorKey: 'species' },
        );
        schema.discriminator('Dog', new Schema({ kind: ofKind }));

        const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));
        mongoose.deleteModel('Dog');
        const { references } = fields.value as ColumnSchema;

        expect(references).toHaveLength(expected.length);
        expect(references).toEqual(expect.arrayContaining(expected));
      },
    );

    it('should declare the models a path allows in every kind of the objects that hold it', () => {
      const owner = { type: String, refPath: 'events.kind' };
      const event = new Schema({ owner, kind: kinds }, { discriminatorKey: 'type' });
      const schema = new Schema({ events: [event] });
      (schema.path('events') as Schema.Types.DocumentArray).discriminator(
        'Other',
        new Schema({ kind: { type: String, enum: ['dotted.name'] } }),
      );

      const fields = FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'));

      expect((fields.events as ColumnSchema).references).toEqual([
        toPerson('owner'),
        { ...toDotted, path: ['owner'] },
      ]);
    });

    it('should not make a relation of a key whose model is a function', () => {
      const schema = new Schema({ value: { type: String, ref: () => 'person' } });

      expect(FieldsGenerator.buildFieldsSchema(buildModel(schema, 'order'))).not.toHaveProperty(
        'value__manyToOne',
      );
    });
  });

  it('should declare every key of a column others are flattened out of, as a relation reads it whole', () => {
    const definition = { address: { owner: ref, items: [{ product: ref }], note: String } };
    const stack = [{ prefix: null, asFields: ['address.owner'], asModels: [] }];

    expect(referencesOf(definition, 'address', stack)).toEqual([
      toPerson('owner'),
      toPerson('items', 'product'),
    ]);
  });

  it('should declare the keys held by a flattened column', () => {
    const definition = { address: { items: [{ product: ref }] } };
    const stack = [{ prefix: null, asFields: ['address.items'], asModels: [] }];

    expect(referencesOf(definition, 'address@@@items', stack)).toEqual([toPerson('product')]);
  });

  it('should declare the keys held by a column of a list served as a collection', () => {
    const definition = { items: [{ meta: { owner: ref } }] };
    const stack = [
      { prefix: null, asFields: [], asModels: ['items'] },
      { prefix: 'items', asFields: [], asModels: [] },
    ];

    expect(referencesOf(definition, 'meta', stack)).toEqual([toPerson('owner')]);
  });

  it('should declare the keys held by the elements of a list served as a collection', () => {
    const stack = [
      { prefix: null, asFields: [], asModels: ['pairs'] },
      { prefix: 'pairs', asFields: [], asModels: [] },
    ];

    expect(referencesOf({ pairs: [[ref]] }, 'content', stack)).toEqual([toPerson()]);
  });
});
