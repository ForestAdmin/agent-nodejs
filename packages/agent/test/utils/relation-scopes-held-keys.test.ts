import type { ColumnSchema, RecordData } from '@forestadmin/datasource-toolkit';

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';
import { ConditionTreeLeaf, Filter, Projection } from '@forestadmin/datasource-toolkit';

import RelationScopes from '../../src/utils/relation-scopes';
import * as factories from '../__factories__';

const collectionOf = (name: string, find: (filter: Filter) => Promise<RecordData[]>) =>
  factories.collection.build({
    name,
    schema: factories.collectionSchema.build({
      fields: {
        id: factories.columnSchema.build({ columnType: 'String', isPrimaryKey: true }),
        country: factories.columnSchema.build({ columnType: 'String' }),
      },
    }),
    list: jest.fn().mockImplementation((_caller, filter) => find(filter)),
  });

describe('keys held in a column, looked up in a collection keyed by numbers', () => {
  it.each([
    [1.5, 1.5],
    ['9007199254740993', '9007199254740993'],
    ['1.5', '1.5'],
    // An integer column would refuse it as a text, and the lookup of all the others with it.
    ['18446744073709551615', null],
    ['0x10', null],
    [true, null],
  ])('should serve %p as %p', async (key, served) => {
    const collection = factories.collection.build({
      name: 'people',
      schema: factories.collectionSchema.build({
        fields: { id: factories.columnSchema.numericPrimaryKey().build() },
      }),
      list: jest.fn().mockResolvedValue([{ id: key }]),
    });
    const scopes = new RelationScopes([], undefined, [
      { field: 'ownerId', path: [], targets: [{ collection, key: 'id', scope: null }] },
    ]);
    const records = [{ ownerId: key }];
    await scopes.redactHeldKeys(records, factories.caller.build());

    expect(records).toEqual([{ ownerId: served }]);
  });
});

it('should send as numbers the texts an integer column may refuse, and the others both ways', async () => {
  const people = collectionOf('people', async () => []);
  people.schema.fields.id = factories.columnSchema.numericPrimaryKey().build();
  const scopes = new RelationScopes([], undefined, [
    { field: 'ids', path: [], targets: [{ collection: people, key: 'id', scope: null }] },
  ]);
  const ids = ['3000000000', '1.5', 7, '42', '9007199254740993'];
  const caller = factories.caller.build();
  await scopes.redactHeldKeys([{ ids }], caller);

  expect(people.list).toHaveBeenCalledWith(
    caller,
    new Filter({
      conditionTree: new ConditionTreeLeaf('id', 'In', [
        ...[3000000000, 1.5, 7, '42', 42],
        '9007199254740993',
      ]),
    }),
    new Projection('id'),
  );
});

it('should compare UUIDs whatever their case', async () => {
  const id = '1f80c7d6-b3ad-4422-a1e9-983c8084d729';
  const people = collectionOf('people', async () => [{ id }]);
  (people.schema.fields.id as ColumnSchema).columnType = 'Uuid';
  const scopes = new RelationScopes([], undefined, [
    { field: 'ids', path: [], targets: [{ collection: people, key: 'id', scope: null }] },
  ]);
  const ids = [id.toUpperCase(), id.replace('1f', '2f')];
  const records = [{ ids }];
  await scopes.redactHeldKeys(records, factories.caller.build());

  expect(records).toEqual([{ ids: [ids[0]] }]);
});

it('should hide an object held where a key is expected, and not look it up', async () => {
  const people = collectionOf('people', async () => [{ id: 'ann' }]);
  const scopes = new RelationScopes([], undefined, [
    { field: 'ownerId', path: [], targets: [{ collection: people, key: 'id', scope: null }] },
  ]);
  const records = [{ ownerId: 'ann' }, { ownerId: { id: 'eve' } }];
  const caller = factories.caller.build();
  await scopes.redactHeldKeys(records, caller);

  expect(records).toEqual([{ ownerId: 'ann' }, { ownerId: null }]);
  expect(people.list).toHaveBeenCalledWith(
    caller,
    new Filter({ conditionTree: new ConditionTreeLeaf('id', 'In', ['ann']) }),
    new Projection('id'),
  );
});

it('should look a number up as a text in a column of texts', async () => {
  const people = collectionOf('people', async () => [{ id: '5' }]);
  const scopes = new RelationScopes([], undefined, [
    { field: 'ids', path: [], targets: [{ collection: people, key: 'id', scope: null }] },
  ]);
  const records = [{ ids: ['ann', 5] }];
  const caller = factories.caller.build();
  await scopes.redactHeldKeys(records, caller);

  expect(people.list).toHaveBeenCalledWith(
    caller,
    new Filter({ conditionTree: new ConditionTreeLeaf('id', 'In', ['ann', '5']) }),
    new Projection('id'),
  );
  expect(records).toEqual([{ ids: [5] }]);
});

describe('a key serving several relations', () => {
  it.each([
    ['in another case', 'ANN', 'ann'],
    ['with decimals', '12', '12.00'],
    ['with an accent', 'eve', '\u00e9ve'],
    ['with a letter written as two', 'strasse', 'stra\u00dfe'],
    ['in a way nothing here can compare', 'eve', 'unrelated'],
    ['alike', 'eve', 'eve'],
    ['in a column that may refuse it', '12.00', 12, 'Number' as const],
    ['in a column that is not served', 'eve', 'eve', null],
  ])('should be hidden when the hidden record writes it %s', async (...args) => {
    const [, key, stored, columnType = 'String' as const] = args;
    const people = collectionOf('people', async filter =>
      filter.conditionTree.projection.includes('country') ? [] : [{ id: stored }],
    );
    if (columnType) people.schema.fields.id = factories.columnSchema.build({ columnType });
    else delete people.schema.fields.id;
    const tags = collectionOf('tags', async () => [{ id: key }]);
    const scope = new ConditionTreeLeaf('country', 'Equal', 'FR');
    const scopes = new RelationScopes([], undefined, [
      {
        field: 'sharedId',
        path: [],
        isForeignKey: true,
        targets: [
          { collection: people, key: 'id', scope },
          { collection: tags, key: 'id', scope: null },
        ],
      },
    ]);
    const records = [{ sharedId: key }];
    await scopes.redactHeldKeys(records, factories.caller.build());

    expect(records).toEqual([{ sharedId: null }]);
  });

  it.each([
    ['an accent', 'eve', '\u00e9ve'],
    ['a letter written as two', 'strasse', 'stra\u00dfe'],
    ['two letters written as one', 'stra\u00dfe', 'strasse'],
    ['a space at its end', 'eve', 'eve '],
    ['a rare letter MySQL matches with any other', '\u{20000}', '\u{20001}'],
  ])('should be hidden beside the hidden one it differs from by %s', async (_name, key, stored) => {
    // The database matches both, and holds one.
    const people = collectionOf('people', async filter =>
      filter.conditionTree.projection.includes('country') ? [] : [{ id: stored }],
    );
    const tags = collectionOf('tags', async () => [{ id: key }]);
    const scopes = new RelationScopes([], undefined, [
      {
        field: 'sharedId',
        path: [],
        isForeignKey: true,
        targets: [
          {
            collection: people,
            key: 'id',
            scope: new ConditionTreeLeaf('country', 'Equal', 'FR'),
          },
          { collection: tags, key: 'id', scope: null },
        ],
      },
    ]);
    const records = [{ sharedId: key }, { sharedId: stored }];
    await scopes.redactHeldKeys(records, factories.caller.build());

    expect(records).toEqual([{ sharedId: null }, { sharedId: null }]);
  });

  it.each([
    ['its case only', 'ANN', 'ann', 'people'],
    ['the last of its many digits', '1234567890123456790', '1234567890123456789', 'tags'],
  ])('should be shown beside a hidden one that differs by %s', async (_name, shown, other, by) => {
    const people = collectionOf('people', async filter =>
      filter.conditionTree.projection.includes('country')
        ? [{ id: by === 'people' ? shown : 'none' }]
        : [{ id: other }],
    );
    const tags = collectionOf('tags', async () => (by === 'tags' ? [{ id: shown }] : []));
    const scope = new ConditionTreeLeaf('country', 'Equal', 'FR');
    const scopes = new RelationScopes([], undefined, [
      {
        field: 'sharedId',
        path: [],
        isForeignKey: true,
        targets: [
          { collection: people, key: 'id', scope },
          { collection: tags, key: 'id', scope: null },
        ],
      },
    ]);
    const records = [{ sharedId: shown }, { sharedId: other }];
    await scopes.redactHeldKeys(records, factories.caller.build());

    expect(records).toEqual([{ sharedId: shown }, { sharedId: null }]);
  });
});

it.each([
  ['stra\u00dfe', 'strasse', ['red', 'blue', '\u0440\u0435\u0434', '\u00e9t\u00e9']],
  [
    '\u043a\u0438\u0435\u0432',
    '\u041a\u0418\u0415\u0412',
    ['\u043c\u043e\u0441\u043a\u0432\u0430', 'kiev'],
  ],
])(
  'should hide only the keys a hidden record may be written as: %s',
  async (stored, alike, shown) => {
    const people = collectionOf('people', async filter =>
      filter.conditionTree.projection.includes('country') ? [] : [{ id: stored }],
    );
    const tags = collectionOf('tags', async () => [stored, alike, ...shown].map(id => ({ id })));
    const scope = new ConditionTreeLeaf('country', 'Equal', 'FR');
    const scopes = new RelationScopes([], undefined, [
      {
        field: 'sharedId',
        path: [],
        isForeignKey: true,
        targets: [
          { collection: people, key: 'id', scope },
          { collection: tags, key: 'id', scope: null },
        ],
      },
    ]);
    const records = [stored, alike, ...shown].map(sharedId => ({ sharedId }));
    await scopes.redactHeldKeys(records, factories.caller.build());

    expect(records.map(({ sharedId }) => sharedId)).toEqual([null, null, ...shown]);
  },
);

it.each(['hex' as const, 'datauri' as const])(
  'should look a foreign key up in a binary column served as %s',
  async mode => {
    const bytes = Buffer.from('0aff', 'hex');
    const list = jest.fn().mockImplementation(async () => [{ id: 1, code: bytes }]);
    const customizer = new DataSourceCustomizer();
    customizer
      .addDataSource(async () =>
        factories.dataSource.buildWithCollections([
          factories.collection.build({
            name: 'people',
            schema: factories.collectionSchema.build({
              fields: {
                id: factories.columnSchema.numericPrimaryKey().build(),
                code: factories.columnSchema.build({
                  columnType: 'Binary',
                  filterOperators: new Set(['In', 'Equal']),
                }),
              },
            }),
            list,
          }),
        ]),
      )
      .customizeCollection('people', people => people.replaceFieldBinaryMode('code', mode));
    const people = (await customizer.getDataSource(() => {})).getCollection('people');
    const scopes = new RelationScopes([], undefined, [
      { field: 'ownerCode', path: [], targets: [{ collection: people, key: 'code', scope: null }] },
    ]);
    const records = ['0aff', '0bff'].map(ownerCode => ({ ownerCode }));

    const caller = factories.caller.build();

    await scopes.redactHeldKeys(records, caller);

    expect(records).toEqual([{ ownerCode: '0aff' }, { ownerCode: null }]);
    expect(list).toHaveBeenCalledWith(
      caller,
      expect.objectContaining({
        conditionTree: new ConditionTreeLeaf('code', 'In', [bytes, Buffer.from('0bff', 'hex')]),
      }),
      new Projection('code', 'id'),
    );
  },
);
