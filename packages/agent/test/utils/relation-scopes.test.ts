import type { Filter } from '@forestadmin/datasource-toolkit';

import { ConditionTreeLeaf, Projection } from '@forestadmin/datasource-toolkit';

import RelationScopes from '../../src/utils/relation-scopes';
import * as factories from '../__factories__';

describe('RelationScopes', () => {
  const dataSource = factories.dataSource.buildWithCollections([
    factories.collection.build({
      name: 'cards',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.numericPrimaryKey().build(),
          accountId: factories.columnSchema.build({ columnType: 'Number' }),
          account: factories.manyToOneSchema.build({
            foreignCollection: 'accounts',
            foreignKey: 'accountId',
          }),
        },
      }),
    }),
    factories.collection.build({
      name: 'accounts',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.numericPrimaryKey().build(),
          iban: factories.columnSchema.build({ columnType: 'String' }),
          openedAt: factories.columnSchema.build({ columnType: 'Date' }),
          organizationId: factories.columnSchema.build({ columnType: 'Number' }),
          organization: factories.manyToOneSchema.build({
            foreignCollection: 'organizations',
            foreignKey: 'organizationId',
          }),
        },
      }),
    }),
    factories.collection.build({
      name: 'organizations',
      schema: factories.collectionSchema.build({
        fields: {
          id: factories.columnSchema.numericPrimaryKey().build(),
          name: factories.columnSchema.build({ columnType: 'String' }),
          tier: factories.columnSchema.build({ columnType: 'String' }),
        },
      }),
    }),
  ]);
  const accounts = dataSource.getCollection('accounts');
  const organizations = dataSource.getCollection('organizations');
  const accountScope = {
    path: 'account',
    collection: accounts,
    scope: new ConditionTreeLeaf('organization:name', 'Equal', 'OwnOrg'),
    absent: new ConditionTreeLeaf('accountId', 'Missing'),
  };
  const organizationScope = {
    path: 'account:organization',
    collection: organizations,
    scope: new ConditionTreeLeaf('tier', 'Equal', 'gold'),
    absent: new ConditionTreeLeaf('account:organizationId', 'Missing'),
  };

  const caller = factories.caller.build();
  const inScope = (collection, ids: number[]) =>
    jest
      .spyOn(collection, 'list')
      .mockReset()
      .mockResolvedValue(ids.map(id => ({ id })));

  afterEach(() => jest.restoreAllMocks());

  describe('withRelatedKeys', () => {
    test('should add the primary key of each scoped related record', () => {
      const relationScopes = new RelationScopes([accountScope, organizationScope]);

      expect(relationScopes.withRelatedKeys(new Projection('id', 'account:iban'))).toEqual([
        'id',
        'account:iban',
        'account:id',
        'account:organization:id',
      ]);
    });

    test('should leave the projection as is when no relation is scoped', () => {
      expect(new RelationScopes().withRelatedKeys(new Projection('id', 'account:iban'))).toEqual([
        'id',
        'account:iban',
      ]);
    });
  });

  describe('redact', () => {
    const projection = new Projection('id', 'account:iban');

    test('should empty a related record outside its scope and keep the root record', async () => {
      inScope(accounts, [10]);
      const relationScopes = new RelationScopes([accountScope]);

      const records = await relationScopes.redact(
        [
          { id: 1, account: { id: 10, iban: 'FR76' } },
          { id: 2, account: { id: 20, iban: 'DE22' } },
        ],
        projection,
        caller,
      );

      expect(records).toEqual([
        { id: 1, account: { iban: 'FR76' } },
        { id: 2, account: null },
      ]);
    });

    test('should ask the datasource which related records are in scope, in one query', async () => {
      const list = inScope(accounts, []);
      const relationScopes = new RelationScopes([accountScope]);

      await relationScopes.redact(
        [
          { id: 1, account: { id: 10 } },
          { id: 2, account: { id: 20 } },
        ],
        projection,
        caller,
      );

      expect(list).toHaveBeenCalledTimes(1);
      expect((list.mock.calls[0][1] as Filter).conditionTree).toEqual(
        expect.objectContaining({
          aggregator: 'And',
          conditions: [
            expect.objectContaining({ field: 'id', operator: 'In', value: [10, 20] }),
            expect.objectContaining({ field: 'organization:name', value: 'OwnOrg' }),
          ],
        }),
      );
    });

    test('should keep a related record the datasource matches on a date scope', async () => {
      inScope(accounts, [10]);
      const relationScopes = new RelationScopes([
        {
          path: 'account',
          collection: accounts,
          scope: new ConditionTreeLeaf('openedAt', 'GreaterThan', '2024-01-01T00:00:00.000Z'),
          absent: new ConditionTreeLeaf('accountId', 'Missing'),
        },
      ]);

      const records = await relationScopes.redact(
        [{ id: 1, account: { id: 10, openedAt: new Date('2025-06-01') } }],
        new Projection('id', 'account:openedAt'),
        caller,
      );

      expect(records).toEqual([{ id: 1, account: { openedAt: new Date('2025-06-01') } }]);
    });

    test('should keep a missing related record missing without querying', async () => {
      const list = inScope(accounts, []);
      const relationScopes = new RelationScopes([accountScope]);

      const records = await relationScopes.redact([{ id: 4, account: null }], projection, caller);

      expect(records).toEqual([{ id: 4, account: null }]);
      expect(list).not.toHaveBeenCalled();
    });

    test('should empty a record reached through several relations', async () => {
      inScope(organizations, [100]);
      const relationScopes = new RelationScopes([organizationScope]);

      const records = await relationScopes.redact(
        [
          { id: 1, account: { iban: 'FR76', organization: { id: 100, name: 'OwnOrg' } } },
          { id: 2, account: { iban: 'FR14', organization: { id: 200, name: 'OwnOrg' } } },
        ],
        new Projection('id', 'account:iban', 'account:organization:name'),
        caller,
      );

      expect(records).toEqual([
        { id: 1, account: { iban: 'FR76', organization: { name: 'OwnOrg' } } },
        { id: 2, account: { iban: 'FR14', organization: null } },
      ]);
    });

    test('should compare composite keys value by value', async () => {
      const slots = factories.collection.build({
        name: 'slots',
        schema: factories.collectionSchema.build({
          fields: {
            shelf: factories.columnSchema.build({
              columnType: 'String',
              isPrimaryKey: true,
              filterOperators: new Set(['Equal', 'In']),
            }),
            position: factories.columnSchema.build({
              columnType: 'String',
              isPrimaryKey: true,
              filterOperators: new Set(['Equal', 'In']),
            }),
            label: factories.columnSchema.build({ columnType: 'String' }),
          },
        }),
      });
      jest.spyOn(slots, 'list').mockResolvedValue([{ shelf: 'a|b', position: 'c' }]);
      const relationScopes = new RelationScopes([
        {
          path: 'slot',
          collection: slots,
          scope: new ConditionTreeLeaf('label', 'Equal', 'kept'),
          absent: new ConditionTreeLeaf('slotId', 'Missing'),
        },
      ]);

      const records = await relationScopes.redact(
        [
          { id: 1, slot: { shelf: 'a|b', position: 'c', label: 'kept' } },
          { id: 2, slot: { shelf: 'a', position: 'b|c', label: 'hidden' } },
        ],
        new Projection('id', 'slot:label'),
        caller,
      );

      expect(records).toEqual([
        { id: 1, slot: { label: 'kept' } },
        { id: 2, slot: null },
      ]);
    });

    test('should look up a key held as a text among numeric ones too', async () => {
      const people = factories.collection.build({
        name: 'people',
        schema: factories.collectionSchema.build({
          fields: { id: factories.columnSchema.numericPrimaryKey().build() },
        }),
        list: jest.fn().mockResolvedValue([{ id: 7 }, { id: 12 }]),
      });
      const scopes = new RelationScopes([], undefined, [
        { field: 'ids', path: [], targets: [{ collection: people, key: 'id', scope: null }] },
      ]);

      const redacted = await scopes.redact(
        [{ ids: ['7', 12, 'vip', 'NaN', '9007199254740993'] }],
        new Projection('ids'),
        factories.caller.build(),
      );

      expect(redacted).toEqual([{ ids: ['7', 12] }]);
      expect((people.list as jest.Mock).mock.calls[0][1].conditionTree.value).toEqual([
        '7',
        7,
        12,
        'vip',
        'NaN',
        '9007199254740993',
      ]);
    });

    test('should return the records untouched when no relation is scoped', async () => {
      const records = [{ id: 1, account: { iban: 'FR76', extra: true } }];

      expect(await new RelationScopes().redact(records, projection, caller)).toBe(records);
    });
  });

  describe('restrict', () => {
    test('should leave the query unrestricted when no relation is scoped', () => {
      const tree = new ConditionTreeLeaf('account:iban', 'Equal', 'FR76');

      expect(new RelationScopes().restrict(tree)).toBe(tree);
      expect(new RelationScopes().rowRestriction).toBeNull();
    });

    test('should keep absent related records only for a condition an empty value meets', () => {
      const relationScopes = new RelationScopes([accountScope]);
      const accountInScope = {
        field: 'account:organization:name',
        operator: 'Equal',
        value: 'OwnOrg',
      };
      const restricted = (operator: string, value?: unknown) =>
        relationScopes
          .restrict(new ConditionTreeLeaf('account:iban', operator as never, value))
          .toPlainObject();

      [
        ['NotEqual', 'FR76'],
        ['Missing', undefined],
        ['LessThan', 'FR76'],
        ['Equal', null],
        ['In', ['FR76', null]],
      ].forEach(([operator, value]) => {
        expect(restricted(operator as string, value)).toEqual({
          aggregator: 'And',
          conditions: [
            { field: 'account:iban', operator, value },
            {
              aggregator: 'Or',
              conditions: [accountInScope, { field: 'accountId', operator: 'Missing' }],
            },
          ],
        });
      });
      expect(restricted('In', ['FR76'])).toEqual({
        aggregator: 'And',
        conditions: [{ field: 'account:iban', operator: 'In', value: ['FR76'] }, accountInScope],
      });
      expect(restricted('StartsWith', 'FR')).toEqual({
        aggregator: 'And',
        conditions: [
          { field: 'account:iban', operator: 'StartsWith', value: 'FR' },
          accountInScope,
        ],
      });
    });

    test('should restrict the rows to the related records in scope or absent', () => {
      expect(new RelationScopes([accountScope]).rowRestriction.toPlainObject()).toEqual({
        aggregator: 'Or',
        conditions: [
          { field: 'account:organization:name', operator: 'Equal', value: 'OwnOrg' },
          { field: 'accountId', operator: 'Missing' },
        ],
      });
    });
  });
});
