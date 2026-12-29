import type { Collection, DataSource, FieldSchema } from '@forestadmin/datasource-toolkit';

import {
  Aggregation,
  ConditionTreeBranch,
  ConditionTreeLeaf,
  DataSourceDecorator,
  PaginatedFilter,
  Projection,
} from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import LazyJoinDecorator from '../../../src/decorators/lazy-join/collection';

describe('LazyJoinDecorator', () => {
  let dataSource: DataSource;
  let decoratedDataSource: DataSourceDecorator<LazyJoinDecorator>;

  let transactions: Collection;
  let decoratedTransactions: LazyJoinDecorator;

  beforeEach(() => {
    const card = factories.collection.build({
      name: 'cards',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.uuidPrimaryKey().build(),
          type: factories.columnSchema.build(),
        },
      }),
    });

    const user = factories.collection.build({
      name: 'uses',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.uuidPrimaryKey().build(),
          name: factories.columnSchema.build(),
        },
      }),
    });

    transactions = factories.collection.build({
      name: 'transactions',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.uuidPrimaryKey().build(),
          description: factories.columnSchema.build(),
          amountInEur: factories.columnSchema.build(),
          card_id: factories.columnSchema.uuidPrimaryKey().build(),
          card: factories.manyToOneSchema.build({
            foreignCollection: 'cards',
            foreignKey: 'card_id',
          }),
          owner: factories.manyToOneSchema.build({
            foreignCollection: 'users',
            foreignKey: 'card_id',
          }),
          user_id: factories.columnSchema.uuidPrimaryKey().build(),
          user: factories.manyToOneSchema.build({
            foreignCollection: 'users',
            foreignKey: 'user_id',
          }),
        },
      }),
    });

    dataSource = factories.dataSource.buildWithCollections([card, user, transactions]);
    decoratedDataSource = new DataSourceDecorator(dataSource, LazyJoinDecorator);
    decoratedTransactions = decoratedDataSource.getCollection('transactions');
  });

  describe('list', () => {
    describe('when projection ask for foreign key only', () => {
      test('it should not join', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card_id: 2 }]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const records = await decoratedTransactions.list(
          caller,
          filter,
          new Projection('id', 'card:id'),
        );

        expect(spy).toHaveBeenCalledWith(caller, filter, new Projection('id', 'card_id'));
        expect(records).toStrictEqual([{ id: 1, card: { id: 2 } }]);
      });

      test.each([
        ['fill the relation when the key is 0', 0, { id: 1, card: { id: 0 } }],
        ['leave the relation out when the key is an empty text', '', { id: 1 }],
        ['leave the relation out when the key is null', null, { id: 1 }],
      ])('it should %s', async (_name, key, expected) => {
        jest.spyOn(transactions, 'list').mockResolvedValue([{ id: 1, card_id: key }]);

        const records = await decoratedTransactions.list(
          factories.caller.build(),
          factories.filter.build(),
          new Projection('id', 'card:id'),
        );

        expect(records).toStrictEqual([expected]);
      });

      test('it should work with multiple relations', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card_id: 2, user_id: 3 }]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const records = await decoratedTransactions.list(
          caller,
          filter,
          new Projection('id', 'card:id', 'user:id'),
        );

        expect(spy).toHaveBeenCalledWith(
          caller,
          filter,
          new Projection('id', 'card_id', 'user_id'),
        );
        expect(records).toStrictEqual([{ id: 1, card: { id: 2 }, user: { id: 3 } }]);
      });

      test('it should fill every relation sharing a foreign key', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ card_id: 2 }, { card_id: null }]);
        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const records = await decoratedTransactions.list(
          caller,
          filter,
          new Projection('card:id', 'owner:id'),
        );

        expect(spy).toHaveBeenCalledWith(caller, filter, new Projection('card_id'));

        expect(records).toStrictEqual([{ card: { id: 2 }, owner: { id: 2 } }, {}]);
      });

      test('it should disable join on projection but not in condition tree', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card_id: 2 }]);

        const caller = factories.caller.build();
        const filter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card:type',
            operator: 'Equal',
            value: 'Visa',
          }),
        });

        const records = await decoratedTransactions.list(
          caller,
          filter,
          new Projection('id', 'card:id'),
        );

        expect(spy).toHaveBeenCalledWith(caller, filter, new Projection('id', 'card_id'));
        expect(records).toStrictEqual([{ id: 1, card: { id: 2 } }]);
      });
    });

    describe('when projection ask for multiple fields in foreign collection', () => {
      test('it should join', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card: { id: 2, type: 'Visa' } }]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();
        const projection = new Projection('id', 'card:id', 'card:type');

        const records = await decoratedTransactions.list(caller, filter, projection);

        expect(spy).toHaveBeenCalledWith(caller, filter, projection);
        expect(records).toStrictEqual([{ id: 1, card: { id: 2, type: 'Visa' } }]);
      });
    });

    describe('when condition tree is on foreign key only', () => {
      test('it should not join', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card: { id: 2, type: 'Visa' } }]);

        const caller = factories.caller.build();
        const projection = new Projection('id', 'card:id', 'card:type');
        const filter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card:id',
            operator: 'Equal',
            value: '2',
          }),
        });

        await decoratedTransactions.list(caller, filter, projection);

        const expectedFilter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card_id',
            operator: 'Equal',
            value: '2',
          }),
        });

        expect(spy).toHaveBeenCalledWith(caller, expectedFilter, projection);
      });
    });

    describe('when condition tree is on foreign collection fields', () => {
      test('it should join', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card: { id: 2, type: 'Visa' } }]);

        const caller = factories.caller.build();
        const projection = new Projection('id', 'card:id', 'card:type');
        const filter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card:type',
            operator: 'Equal',
            value: 'Visa',
          }),
        });

        await decoratedTransactions.list(caller, filter, projection);

        expect(spy).toHaveBeenCalledWith(caller, filter, projection);
      });
    });

    test('it should correctly handle null relations', async () => {
      const spy = jest.spyOn(transactions, 'list');
      spy.mockResolvedValue([{ id: 1, card_id: null }]);

      const caller = factories.caller.build();
      const filter = factories.filter.build();

      const records = await decoratedTransactions.list(
        caller,
        filter,
        new Projection('id', 'card:id'),
      );

      expect(spy).toHaveBeenCalledWith(caller, filter, new Projection('id', 'card_id'));
      expect(records).toStrictEqual([{ id: 1 }]);
    });

    describe('when projection ask for foreign key and relation', () => {
      test('it should not remove the key from the record', async () => {
        const spy = jest.spyOn(transactions, 'list');
        spy.mockResolvedValue([{ id: 1, card_id: 2 }]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const records = await decoratedTransactions.list(
          caller,
          filter,
          new Projection('id', 'card:id', 'card_id'),
        );

        expect(spy).toHaveBeenCalledWith(caller, filter, new Projection('id', 'card_id'));
        expect(records).toStrictEqual([{ id: 1, card: { id: 2 }, card_id: 2 }]);
      });
    });
  });

  describe('aggregate', () => {
    describe('when group by foreign pk', () => {
      test('it should not join', async () => {
        const spy = jest.spyOn(transactions, 'aggregate');
        spy.mockResolvedValue([
          { value: 1824.11, group: { user_id: 1 } },
          { value: 824, group: { user_id: 2 } },
          { value: 12, group: { user_id: 0 } },
        ]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const results = await decoratedTransactions.aggregate(
          caller,
          filter,
          new Aggregation({
            operation: 'Sum',
            field: 'amountInEur',
            groups: [{ field: 'user:id' }],
          }),
          1,
        );

        expect(spy).toHaveBeenCalledWith(
          caller,
          filter,
          new Aggregation({
            operation: 'Sum',
            field: 'amountInEur',
            groups: [{ field: 'user_id' }],
          }),
          1,
        );
        expect(results).toStrictEqual([
          { value: 1824.11, group: { 'user:id': 1 } },
          { value: 824, group: { 'user:id': 2 } },
          { value: 12, group: { 'user:id': 0 } },
        ]);
      });
    });

    describe('when group by the pk of relations sharing a foreign key', () => {
      test('it should fill every one', async () => {
        const spy = jest.spyOn(transactions, 'aggregate');
        spy.mockResolvedValue([{ value: 1, group: { card_id: 2 } }]);
        const caller = factories.caller.build();
        const filter = factories.filter.build();

        const result = await decoratedTransactions.aggregate(
          caller,
          filter,
          new Aggregation({
            operation: 'Count',
            groups: [{ field: 'card:id' }, { field: 'owner:id' }],
          }),
        );

        expect(spy.mock.calls).toEqual([
          [
            caller,
            filter,
            new Aggregation({
              operation: 'Count',
              groups: [{ field: 'card_id' }, { field: 'card_id' }],
            }),
            undefined,
          ],
        ]);

        expect(result).toEqual([{ value: 1, group: { 'card:id': 2, 'owner:id': 2 } }]);
      });
    });

    describe('when group by foreign field', () => {
      test('it should join', async () => {
        const spy = jest.spyOn(transactions, 'aggregate');
        spy.mockResolvedValue([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);

        const caller = factories.caller.build();
        const filter = factories.filter.build();
        const aggregation = new Aggregation({
          operation: 'Sum',
          field: 'amountInEur',
          groups: [{ field: 'user:name' }],
        });

        const results = await decoratedTransactions.aggregate(caller, filter, aggregation, 1);

        expect(spy).toHaveBeenCalledWith(caller, filter, aggregation, 1);
        expect(results).toStrictEqual([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);
      });
    });

    describe('when filter on foreign pk', () => {
      test('it should not join', async () => {
        const spy = jest.spyOn(transactions, 'aggregate');
        spy.mockResolvedValue([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);

        const caller = factories.caller.build();
        const filter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card:id',
            operator: 'Equal',
            value: 1,
          }),
        });
        const aggregation = new Aggregation({
          operation: 'Sum',
          field: 'amountInEur',
          groups: [{ field: 'user:name' }],
        });

        const results = await decoratedTransactions.aggregate(caller, filter, aggregation, 1);

        const expectedFilter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card_id',
            operator: 'Equal',
            value: 1,
          }),
        });

        expect(spy).toHaveBeenCalledWith(caller, expectedFilter, aggregation, 1);
        expect(results).toStrictEqual([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);
      });
    });

    describe('when filter on foreign field', () => {
      test('it should join', async () => {
        const spy = jest.spyOn(transactions, 'aggregate');
        spy.mockResolvedValue([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);

        const caller = factories.caller.build();
        const filter = factories.filter.build({
          conditionTree: factories.conditionTreeLeaf.build({
            field: 'card:type',
            operator: 'Equal',
            value: 'Visa',
          }),
        });
        const aggregation = new Aggregation({
          operation: 'Sum',
          field: 'amountInEur',
          groups: [{ field: 'user:name' }],
        });

        const results = await decoratedTransactions.aggregate(caller, filter, aggregation, 1);

        expect(spy).toHaveBeenCalledWith(caller, filter, aggregation, 1);
        expect(results).toStrictEqual([
          { value: 1824.11, group: { 'user:name': 'Brad' } },
          { value: 824, group: { 'user:name': 'Pit' } },
        ]);
      });
    });
  });

  describe('footprint', () => {
    let relationsGetter: jest.SpyInstance;
    let branchProjectionGetter: jest.SpyInstance;

    const buildWideCollection = (relationCount: number) => {
      const fields: Record<string, FieldSchema> = {
        id: factories.columnSchema.uuidPrimaryKey().build(),
      };

      for (let i = 0; i < relationCount; i += 1) {
        fields[`card${i}_id`] = factories.columnSchema.build();
        fields[`card${i}`] = factories.manyToOneSchema.build({
          foreignCollection: 'cards',
          foreignKey: `card${i}_id`,
        });
      }

      const child = factories.collection.build({
        name: 'wide',
        schema: factories.collectionSchema.build({ fields }),
      });
      const decorated = new DataSourceDecorator(
        factories.dataSource.buildWithCollections([child]),
        LazyJoinDecorator,
      ).getCollection('wide');

      return { child, decorated };
    };

    const range = (count: number) => Array.from({ length: count }, (_, i) => i);

    const buildOrFilter = (count: number, field: (i: number) => string) =>
      new PaginatedFilter({
        conditionTree: new ConditionTreeBranch(
          'Or',
          range(count).map(i => new ConditionTreeLeaf(field(i), 'Equal', i)),
        ),
      });

    beforeEach(() => {
      relationsGetter = jest.spyOn(Projection.prototype, 'relations', 'get');
      branchProjectionGetter = jest.spyOn(ConditionTreeBranch.prototype, 'projection', 'get');
    });

    afterEach(() => {
      relationsGetter.mockRestore();
      branchProjectionGetter.mockRestore();
    });

    const countReadsDuring = async (action: () => Promise<unknown>) => {
      relationsGetter.mockClear();
      branchProjectionGetter.mockClear();

      await action();

      return {
        relations: relationsGetter.mock.calls.length,
        branchProjection: branchProjectionGetter.mock.calls.length,
      };
    };

    describe('list', () => {
      const listWithRelationProjection = async (relationCount: number) => {
        const { child, decorated } = buildWideCollection(relationCount);
        const listSpy = jest.spyOn(child, 'list').mockResolvedValue([]);
        const caller = factories.caller.build();
        const filter = new PaginatedFilter({});
        const projection = new Projection(...range(relationCount).map(i => `card${i}:id`));

        const reads = await countReadsDuring(() => decorated.list(caller, filter, projection));

        expect(listSpy).toHaveBeenCalledWith(
          caller,
          filter,
          new Projection(...range(relationCount).map(i => `card${i}_id`)),
        );

        return reads;
      };

      const listWithRelationFilter = async (leafCount: number) => {
        const { child, decorated } = buildWideCollection(leafCount);
        const listSpy = jest.spyOn(child, 'list').mockResolvedValue([]);
        const caller = factories.caller.build();
        const filter = buildOrFilter(leafCount, i => `card${i}:id`);

        const reads = await countReadsDuring(() =>
          decorated.list(caller, filter, new Projection('id')),
        );

        expect(listSpy).toHaveBeenCalledWith(
          caller,
          buildOrFilter(leafCount, i => `card${i}_id`),
          new Projection('id'),
        );

        return reads;
      };

      test('reads the projection relations as often for 50 relations as for 2', async () => {
        const small = await listWithRelationProjection(2);
        const large = await listWithRelationProjection(50);

        expect(large).toEqual(small);
      });

      test('reads the condition tree projection and relations as often for 200 leaves as for 2', async () => {
        const small = await listWithRelationFilter(2);
        const large = await listWithRelationFilter(200);

        expect(large).toEqual(small);
      });
    });

    describe('aggregate', () => {
      const aggregateWithRelations = async (relationCount: number) => {
        const { child, decorated } = buildWideCollection(relationCount);
        const aggregateSpy = jest.spyOn(child, 'aggregate').mockResolvedValue([]);
        const caller = factories.caller.build();
        const filter = buildOrFilter(relationCount, i => `card${i}:id`);
        const aggregation = new Aggregation({
          operation: 'Count',
          groups: range(relationCount).map(i => ({ field: `card${i}:id` })),
        });

        const reads = await countReadsDuring(() =>
          decorated.aggregate(caller, filter, aggregation),
        );

        expect(aggregateSpy).toHaveBeenCalledWith(
          caller,
          buildOrFilter(relationCount, i => `card${i}_id`),
          new Aggregation({
            operation: 'Count',
            groups: range(relationCount).map(i => ({ field: `card${i}_id` })),
          }),
          undefined,
        );

        return reads;
      };

      test('reads the condition tree projection and relations as often for 50 relations as for 2', async () => {
        const small = await aggregateWithRelations(2);
        const large = await aggregateWithRelations(50);

        expect(large).toEqual(small);
      });
    });
  });
});
