import RelationScopes from '../../src/utils/relation-scopes';
import * as factories from '../__factories__';

describe('keys held in a column, looked up in a collection keyed by numbers', () => {
  it.each([
    [1.5, 1.5],
    ['1.5', '1.5'],
    ['18446744073709551615', '18446744073709551615'],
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
