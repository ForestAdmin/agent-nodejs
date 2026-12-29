import type { ColumnSchema, DataSource, Operator } from '@forestadmin/datasource-toolkit';

import { PaginatedFilter, Projection } from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import { DataSourceCustomizer } from '../../src';

const logger = () => {};

const caller = factories.caller.build();

describe('column references across the decorator stack', () => {
  const operators = new Set<Operator>(['Equal', 'In', 'IncludesAll', 'IContains', 'Present']);
  const toPeople = { path: [], foreignCollection: 'people', foreignKeyTarget: 'id' };

  const setup = () => {
    const dataSource: DataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'people',
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.build({ isPrimaryKey: true, filterOperators: operators }),
            name: factories.columnSchema.build({ filterOperators: operators }),
          },
        }),
      }),
      factories.collection.build({
        name: 'orders',
        schema: factories.collectionSchema.build({
          searchable: false,
          fields: {
            id: factories.columnSchema.numericPrimaryKey().build(),
            title: factories.columnSchema.build({ filterOperators: operators }),
            ownerId: factories.columnSchema.build({ filterOperators: operators }),
            owner: factories.manyToOneSchema.build({
              foreignCollection: 'people',
              foreignKey: 'ownerId',
            }),
            friends: factories.columnSchema.build({
              columnType: ['String'],
              filterOperators: operators,
              references: [toPeople],
            }),
          },
        }),
      }),
    ]);
    const customizer = new DataSourceCustomizer();
    customizer.addDataSource(async () => dataSource);

    const referencesOf = async (name: string, collection = 'orders') =>
      (
        (await customizer.getDataSource(logger)).getCollection(collection).schema.fields[
          name
        ] as ColumnSchema
      ).references;

    return { customizer, dataSource, referencesOf };
  };

  const addStores = (dataSource: DataSource) =>
    dataSource.collections.push(
      factories.collection.build({
        name: 'stores',
        dataSource,
        schema: factories.collectionSchema.build({
          fields: {
            id: factories.columnSchema.build({ isPrimaryKey: true, filterOperators: operators }),
            managerId: factories.columnSchema.build({ filterOperators: operators }),
          },
        }),
      }),
    );

  it('should expose the references the datasource declares', async () => {
    expect(await setup().referencesOf('friends')).toEqual([toPeople]);
  });

  it('should follow a collection renamed when its datasource is added', async () => {
    const { dataSource } = setup();
    const customizer = new DataSourceCustomizer();
    customizer.addDataSource(async () => dataSource, { rename: { people: 'members' } });

    const { fields } = (await customizer.getDataSource(logger)).getCollection('orders').schema;

    expect((fields.friends as ColumnSchema).references).toEqual([
      { ...toPeople, foreignCollection: 'members' },
    ]);
  });

  it('should follow a renamed key and a renamed column', async () => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('people', people => people.renameField('id', 'code'));
    customizer.customizeCollection('orders', orders => orders.renameField('friends', 'pals'));

    expect(await referencesOf('pals')).toEqual([{ ...toPeople, foreignKeyTarget: 'code' }]);
  });

  it('should drop the references to a collection that is not published', async () => {
    const { customizer, referencesOf } = setup();
    customizer.removeCollection('people');

    expect(await referencesOf('friends')).toEqual([]);
  });

  it('should keep the references to a key that is not published, whose scope still applies', async () => {
    const { customizer, dataSource, referencesOf } = setup();
    const byName = { ...toPeople, foreignKeyTarget: 'name' };
    (dataSource.getCollection('orders').schema.fields.friends as ColumnSchema).references = [
      byName,
    ];
    expect(await referencesOf('friends')).toEqual([byName]);

    customizer.customizeCollection('people', people => people.removeField('name'));

    expect(await referencesOf('friends')).toEqual([byName]);
  });

  it('should tell no key once another column takes the name of one not published', async () => {
    const { customizer, dataSource, referencesOf } = setup();
    (dataSource.getCollection('orders').schema.fields.friends as ColumnSchema).references = [
      { ...toPeople, foreignKeyTarget: 'name' },
    ];
    customizer.customizeCollection('people', people =>
      people.removeField('name').renameField('id', 'name'),
    );

    expect(await referencesOf('friends')).toEqual([{ ...toPeople, foreignKeyTarget: '' }]);
  });

  describe('a foreign key whose relation is not published', () => {
    it('should refer to the records the relation led to', async () => {
      const { customizer, referencesOf } = setup();
      expect(await referencesOf('ownerId')).toBeUndefined();

      customizer.customizeCollection('people', people => people.renameField('id', 'code'));
      customizer.customizeCollection('orders', orders =>
        orders.removeField('owner').renameField('ownerId', 'sellerId'),
      );

      expect(await referencesOf('sellerId')).toEqual([
        { ...toPeople, foreignKeyTarget: 'code', isForeignKey: true },
      ]);
    });

    it('should refer to nothing more while another relation leads to the same records', async () => {
      const { customizer, referencesOf } = setup();
      customizer.customizeCollection('orders', orders =>
        orders
          .addManyToOneRelation('seller', 'people', { foreignKey: 'ownerId' })
          .removeField('owner'),
      );

      expect(await referencesOf('ownerId')).toBeUndefined();
    });

    it('should refer to nothing once the collection is removed', async () => {
      const { customizer, referencesOf } = setup();
      customizer.removeCollection('people');

      expect(await referencesOf('ownerId')).toBeUndefined();
    });
  });

  describe('a foreign key whose relation is defined again', () => {
    const toFormer = { ...toPeople, isForeignKey: true };

    it.each<[string, string, (customizer: DataSourceCustomizer) => void]>([
      [
        'of the datasource',
        'ownerId',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders.addManyToOneRelation('owner', 'stores', { foreignKey: 'ownerId' }),
          ),
      ],
      [
        'added before',
        'title',
        customizer =>
          customizer.customizeCollection('orders', orders =>
            orders
              .addManyToOneRelation('author', 'people', { foreignKey: 'title' })
              .addManyToOneRelation('author', 'stores', { foreignKey: 'title' }),
          ),
      ],
    ])('should still refer to the records one %s led to', async (_name, key, customize) => {
      const { customizer, dataSource, referencesOf } = setup();
      addStores(dataSource);
      customize(customizer);
      customizer.customizeCollection('orders', orders => orders.importField('copy', { path: key }));

      expect(await referencesOf(key)).toEqual([toFormer]);
      expect(await referencesOf('copy')).toEqual(expect.arrayContaining([toFormer]));
    });

    it('should refer to nothing more when it leads to the same records', async () => {
      const { customizer, referencesOf } = setup();
      customizer.customizeCollection('orders', orders =>
        orders.addManyToOneRelation('owner', 'people', { foreignKey: 'ownerId' }),
      );

      expect(await referencesOf('ownerId')).toBeUndefined();
    });
  });

  it('should expose the references a computed field declares', async () => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('orders', orders =>
      orders.addField('firstFriend', {
        columnType: 'String',
        dependencies: ['friends'],
        references: [toPeople],
        getValues: records => records.map(record => record.friends[0]),
      }),
    );

    expect(await referencesOf('firstFriend')).toEqual([toPeople]);
  });

  it.each([
    ['a column holding references', 'friends', toPeople],
    ['a foreign key', 'ownerId', { ...toPeople, isForeignKey: true }],
    ['the key of a related record', 'owner:id', toPeople],
  ])('should declare what an imported field copies from %s', async (_name, path, expected) => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('orders', orders => orders.importField('copy', { path }));

    expect(await referencesOf('copy')).toEqual([expected]);
  });

  it('should declare on an imported field the relation its column is given later', async () => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('orders', orders =>
      orders
        .importField('copy', { path: 'title' })
        .addManyToOneRelation('author', 'people', { foreignKey: 'title' }),
    );

    expect(await referencesOf('copy')).toEqual([{ ...toPeople, isForeignKey: true }]);
  });

  it.each<[string, (customizer: DataSourceCustomizer) => void]>([
    ['removed', customizer => customizer.removeCollection('stores')],
    [
      'no longer reached by the same relation',
      customizer =>
        customizer.customizeCollection('orders', orders =>
          orders.addManyToOneRelation('store', 'stores', { foreignKey: 'title' }),
        ),
    ],
  ])(
    'should declare the later relation of its column when the collection it is imported from is %s',
    async (_name, customize) => {
      const { customizer, dataSource, referencesOf } = setup();
      addStores(dataSource);
      customizer.customizeCollection('orders', orders =>
        orders
          .addManyToOneRelation('store', 'stores', { foreignKey: 'ownerId' })
          .importField('copy', { path: 'store:managerId' }),
      );
      customizer.customizeCollection('stores', stores =>
        stores.addManyToOneRelation('manager', 'people', { foreignKey: 'managerId' }),
      );
      customize(customizer);

      expect(await referencesOf('copy')).toContainEqual({ ...toPeople, isForeignKey: true });
    },
  );

  it('should not declare on a part of an imported column what the rest of it holds', async () => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('orders', orders =>
      orders.addField('count', {
        columnType: 'Number',
        dependencies: ['friends'],
        importedFrom: { relations: [], column: 'friends' },
        getValues: records => records.map(record => record.friends.length),
      }),
    );

    expect(await referencesOf('count')).toBeUndefined();
  });

  it('should declare nothing on an imported field that holds no key', async () => {
    const { customizer, referencesOf } = setup();
    customizer.customizeCollection('orders', orders =>
      orders.importField('ownerName', { path: 'owner:name' }),
    );

    expect(await referencesOf('ownerName')).toBeUndefined();
  });

  describe('what an imported field comes from', () => {
    const importOf = async (customizer: DataSourceCustomizer) =>
      (
        (await customizer.getDataSource(logger)).getCollection('orders').schema.fields
          .copy as ColumnSchema
      ).importedFrom;
    const owner = {
      name: 'owner',
      type: 'ManyToOne',
      foreignCollection: 'people',
      foreignKey: 'ownerId',
      foreignKeyTarget: 'id',
    };

    it.each([
      ['a column', 'title', { relations: [], column: 'title' }],
      ['a related one', 'owner:name', { relations: [owner], column: 'name' }],
    ])('should be declared for %s', async (_name, path, expected) => {
      const { customizer } = setup();
      customizer.customizeCollection('orders', orders => orders.importField('copy', { path }));

      expect(await importOf(customizer)).toEqual(expected);
    });

    it('should follow what is renamed', async () => {
      const { customizer } = setup();
      customizer.customizeCollection('orders', orders =>
        orders
          .importField('copy', { path: 'owner:name' })
          .renameField('owner', 'seller')
          .renameField('ownerId', 'sellerId'),
      );
      customizer.customizeCollection('people', people =>
        people.renameField('id', 'code').renameField('name', 'label'),
      );

      expect(await importOf(customizer)).toEqual({
        relations: [{ ...owner, name: 'seller', foreignKey: 'sellerId', foreignKeyTarget: 'code' }],
        column: 'label',
      });
    });

    it('should follow a collection renamed when its datasource is added', async () => {
      const { customizer: first } = setup();
      first.customizeCollection('orders', orders =>
        orders.importField('copy', { path: 'owner:name' }),
      );
      const customizer = new DataSourceCustomizer();
      customizer.addDataSource(first.getFactory(), { rename: { people: 'members' } });

      expect(await importOf(customizer)).toEqual({
        relations: [{ ...owner, foreignCollection: 'members' }],
        column: 'name',
      });
    });

    it('should not be declared once the collection is removed', async () => {
      const { customizer } = setup();
      customizer.customizeCollection('orders', orders =>
        orders.importField('copy', { path: 'owner:name' }),
      );
      customizer.removeCollection('people');

      expect(await importOf(customizer)).toBeUndefined();
    });
  });

  it.each([
    [
      'its column',
      'title',
      'orders',
      'title',
      { field: 'title', operator: 'IContains', value: 'abc' },
      [],
    ],
    [
      'the column of a related record',
      'store:managerId',
      'stores',
      'managerId',
      { field: 'ownerId', operator: 'In', value: ['store'] },
      [{ field: 'managerId', operator: 'IContains', value: 'abc' }],
    ],
  ])(
    'should leave an imported field out of a search excluding a collection once %s gets a relation to it',
    async (_name, path, holder, foreignKey, searched, searchedStores) => {
      const { customizer, dataSource } = setup();
      addStores(dataSource);
      customizer.customizeCollection('orders', orders =>
        orders
          .addManyToOneRelation('store', 'stores', { foreignKey: 'ownerId' })
          .importField('copy', { path })
          .replaceSearch({ onlyFields: ['copy'] }),
      );
      customizer.customizeCollection(holder, collection =>
        collection.addManyToOneRelation('later', 'people', { foreignKey }),
      );
      const orders = (await customizer.getDataSource(logger)).getCollection('orders');
      const list = jest.spyOn(dataSource.getCollection('orders'), 'list').mockResolvedValue([]);
      const listStores = jest.spyOn(dataSource.getCollection('stores'), 'list');
      listStores.mockResolvedValue([{ id: 'store' }]);
      const search = (searchExcludedCollections?: string[]) =>
        orders.list(
          caller,
          new PaginatedFilter({ search: 'abc', searchExcludedCollections }),
          new Projection('id'),
        );

      // With no field left to search, nothing is asked to the database.
      await search(['people']);
      expect(list).not.toHaveBeenCalled();

      await search();
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith(caller, expect.anything(), ['id']);
      expect(list.mock.calls[0][1].conditionTree.toPlainObject()).toEqual(searched);
      expect(
        listStores.mock.calls.map(([, filter]) => filter.conditionTree.toPlainObject()),
      ).toEqual(searchedStores);
      searchedStores.forEach(() =>
        expect(listStores).toHaveBeenCalledWith(caller, expect.anything(), ['id']),
      );
    },
  );

  it('should leave the column out of a search excluding the collection it refers to', async () => {
    const { customizer, dataSource } = setup();
    const list = jest.spyOn(dataSource.getCollection('orders'), 'list').mockResolvedValue([]);
    const orders = (await customizer.getDataSource(logger)).getCollection('orders');

    const searched = async (searchExcludedCollections?: string[]) => {
      list.mockClear();
      await orders.list(
        caller,
        new PaginatedFilter({ search: 'abc', searchExcludedCollections }),
        new Projection('id'),
      );

      expect(list).toHaveBeenCalledWith(caller, expect.anything(), ['id']);

      return list.mock.calls[0][1].conditionTree;
    };

    expect((await searched()).projection).toContain('friends');
    expect((await searched(['people'])).toPlainObject()).toEqual({
      field: 'title',
      operator: 'IContains',
      value: 'abc',
    });
  });
});
