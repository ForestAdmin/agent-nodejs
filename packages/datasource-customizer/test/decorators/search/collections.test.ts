import type { Collection, CollectionSchema } from '@forestadmin/datasource-toolkit';

import {
  Aggregation,
  ConditionTreeFactory,
  ConditionTreeLeaf,
  DataSourceDecorator,
  Filter,
  PaginatedFilter,
  Projection,
} from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import { DataSourceCustomizer } from '../../../src';
import SearchCollectionDecorator from '../../../src/decorators/search/collection';

const caller = factories.caller.build();

function buildCollection(
  schema: Partial<CollectionSchema>,
  otherCollections: Collection[] = [],
): SearchCollectionDecorator {
  const dataSource = factories.dataSource.buildWithCollections([
    factories.collection.build({
      schema: factories.collectionSchema.unsearchable().build(schema),
    }),
    ...otherCollections,
  ]);

  const decoratedDataSource = new DataSourceDecorator(dataSource, SearchCollectionDecorator);

  return decoratedDataSource.collections[0];
}

describe('SearchCollectionDecorator', () => {
  describe('disable', () => {
    it('should set the schema to isSearchable false', async () => {
      const decorator = buildCollection({});
      decorator.disable();

      expect(decorator.schema.searchable).toBe(false);
    });
  });

  describe('refineSchema', () => {
    it('should set the schema searchable', async () => {
      const decorator = buildCollection({ searchable: false });

      expect(decorator.schema.searchable).toBe(true);
    });

    describe('when replace and disable are both used', () => {
      it('should set the schema searchable', async () => {
        const decorator = buildCollection({});
        decorator.disable();

        expect(decorator.schema.searchable).toBe(false);

        decorator.replaceSearch(value => ({ field: 'id', operator: 'Equal', value }));

        expect(decorator.schema.searchable).toBe(true);
      });

      it('should set the schema not searchable', async () => {
        const decorator = buildCollection({});
        decorator.replaceSearch(value => ({ field: 'id', operator: 'Equal', value }));

        expect(decorator.schema.searchable).toBe(true);

        decorator.disable();

        expect(decorator.schema.searchable).toBe(false);
      });
    });
  });

  describe('refineFilter', () => {
    describe('when the search value is null', () => {
      test('should return the given filter to return all records', async () => {
        const decorator = buildCollection({});
        const filter = factories.filter.build({ search: null as unknown as undefined });

        expect(await decorator.refineFilter(caller, filter)).toStrictEqual(filter);
      });
    });

    describe('when the given field is not a column', () => {
      test('adds a condition to not return record if it is the only one filter', async () => {
        const decorator = buildCollection({
          fields: { fieldName: factories.oneToManySchema.build() },
        });

        const filter = factories.filter.build({ search: 'a search value' });

        expect(await decorator.refineFilter(caller, filter)).toEqual({
          search: null,
          conditionTree: ConditionTreeFactory.MatchNone,
        });
      });
    });

    describe('when the collection schema is searchable', () => {
      test('should return the given filter without adding condition', async () => {
        const decorator = buildCollection({ searchable: true });

        const filter = factories.filter.build({ search: 'a text' });

        expect(await decorator.refineFilter(caller, filter)).toStrictEqual(filter);
      });
    });

    describe('when a replacer is provided', () => {
      test('it should be used instead of the default one', async () => {
        const decorator = buildCollection({
          fields: { id: factories.columnSchema.uuidPrimaryKey().build() },
        });
        decorator.replaceSearch(value => ({ field: 'id', operator: 'Equal', value }));

        const filter = factories.filter.build({ search: 'something' });

        expect(await decorator.refineFilter(caller, filter)).toEqual({
          ...filter,
          conditionTree: new ConditionTreeLeaf('id', 'Equal', 'something'),
          search: null,
        });
      });

      test('it should allow to use the default search with options', async () => {
        const decorator = buildCollection({
          fields: {
            id: factories.columnSchema.uuidPrimaryKey().build(),
            name: factories.columnSchema.text().build(),
            description: factories.columnSchema.text().build(),
          },
        });

        decorator.replaceSearch((value, _extended, ctx) => {
          return ctx.generateSearchFilter(value, { excludeFields: ['name'] });
        });

        const filter = factories.filter.build({ search: 'something', searchExtended: true });

        expect(await decorator.refineFilter(caller, filter)).toEqual({
          ...filter,
          conditionTree: new ConditionTreeLeaf('description', 'IContains', 'something'),
          search: null,
        });
      });
    });

    describe('when a field selection is provided', () => {
      const buildTexts = () =>
        buildCollection({
          fields: {
            id: factories.columnSchema.uuidPrimaryKey().build(),
            name: factories.columnSchema.text().build(),
            description: factories.columnSchema.text().build(),
          },
        });

      test('it narrows the default search the same way the equivalent handler does', async () => {
        const decorator = buildTexts();
        decorator.replaceSearch({ excludeFields: ['name'] });

        const filter = factories.filter.build({ search: 'something', searchExtended: true });

        expect(await decorator.refineFilter(caller, filter)).toEqual({
          ...filter,
          conditionTree: new ConditionTreeLeaf('description', 'IContains', 'something'),
          search: null,
        });
      });

      test('it forwards the caller-owned extended flag rather than pinning it', async () => {
        const decorator = buildCollection(
          {
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
              holder: factories.manyToOneSchema.build({
                foreignCollection: 'holders',
                foreignKey: 'holderId',
              }),
            },
          },
          [
            factories.collection.build({
              name: 'holders',
              schema: factories.collectionSchema.build({
                fields: { name: factories.columnSchema.text().build() },
              }),
            }),
          ],
        );
        decorator.replaceSearch({ excludeFields: [] });

        const plain = await decorator.refineFilter(
          caller,
          factories.filter.build({ search: 'martin', searchExtended: false }),
        );
        const extended = await decorator.refineFilter(
          caller,
          factories.filter.build({ search: 'martin', searchExtended: true }),
        );

        expect(JSON.stringify(plain.conditionTree)).not.toContain('holder:name');
        expect(JSON.stringify(extended.conditionTree)).toContain('holder:name');
      });
    });

    describe('when the search is defined and the collection schema is not searchable', () => {
      describe('when the search is empty', () => {
        test('returns the same filter and set search as null', async () => {
          const decorator = buildCollection(factories.collectionSchema.unsearchable().build());
          const filter = factories.filter.build({ search: '     ' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            ...filter,
            search: null,
          });
        });
      });

      describe('when the filter contains already conditions', () => {
        test('should add its conditions to the filter', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains']),
              }),
            },
          });

          const filter = factories.filter.build({
            search: '"a text"',
            conditionTree: factories.conditionTreeBranch.build({
              aggregator: 'And',
              conditions: [
                factories.conditionTreeLeaf.build({
                  operator: 'Equal',
                  field: 'aFieldName',
                  value: 'fieldValue',
                }),
              ],
            }),
          });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              aggregator: 'And',
              conditions: [
                { operator: 'Equal', field: 'aFieldName', value: 'fieldValue' },
                { field: 'fieldName', operator: 'IContains', value: 'a text' },
              ],
            },
          });
        });
      });

      describe('when using bad column indication', () => {
        test('should behave as if it was not a column indication', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains', 'Contains']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'noexist:atext' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'IContains', value: 'noexist:atext' },
          });
        });
      });

      describe('when mixing indications and normal text', () => {
        test('should mix and & or', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName1: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains', 'Contains']),
              }),
              fieldName2: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains', 'Contains']),
              }),
              fieldName3: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains', 'Contains', 'NotContains']),
              }),
            },
          });

          const filter = factories.filter.build({
            search: 'fieldname1:atext -fieldname3:something "extra keywords"',
          });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              aggregator: 'And',
              conditions: [
                { field: 'fieldName1', operator: 'IContains', value: 'atext' },
                { field: 'fieldName3', operator: 'NotContains', value: 'something' },
                {
                  aggregator: 'Or',
                  conditions: [
                    { field: 'fieldName1', operator: 'IContains', value: 'extra keywords' },
                    { field: 'fieldName2', operator: 'IContains', value: 'extra keywords' },
                    { field: 'fieldName3', operator: 'IContains', value: 'extra keywords' },
                  ],
                },
              ],
            },
          });
        });
      });

      describe('when using column indication on unsupported field', () => {
        test('should behave as if it was not a column indication', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'fieldName:atext' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: ConditionTreeFactory.MatchNone,
          });
        });
      });

      describe('when using boolean search', () => {
        test('should return filter with "Equal"', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'Boolean',
                filterOperators: new Set(['Equal']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'fieldname:true' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'Equal', value: true },
          });
        });
      });

      describe('when using negated equal to null', () => {
        test('should return filter with "Present"', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['Present']),
              }),
            },
          });

          const filter = factories.filter.build({ search: '-fielDnAme:NULL' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'Present' },
          });
        });
      });

      describe('when using "equal null"', () => {
        test('should return filter with "Missing"', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['Missing']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'fielDnAme:NULL' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'Missing' },
          });
        });
      });

      describe('when using negated keyword', () => {
        test('should return filter with "notcontains"', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['NotContains']),
              }),
              fieldName2: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['NotContains']),
              }),
            },
          });

          const filter = factories.filter.build({ search: '-atext' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              aggregator: 'And',
              conditions: [
                { field: 'fieldName', operator: 'NotContains', value: 'atext' },
                { field: 'fieldName2', operator: 'NotContains', value: 'atext' },
              ],
            },
          });
        });
      });

      describe('when using negated column indication', () => {
        test('should return filter with "notcontains"', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['NotContains']),
              }),
            },
          });

          const filter = factories.filter.build({ search: '-fieldname:atext' });
          const refined = await decorator.refineFilter(caller, filter);

          expect(refined).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'NotContains', value: 'atext' },
          });
        });
      });

      describe('when the search is a string and the column type is a string', () => {
        test('should return filter with "contains" condition and "or" aggregator', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains', 'Contains']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'text' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'IContains', value: 'text' },
          });
        });
      });

      describe('when searching on a string that only supports Equal', () => {
        test('should return filter with "equal" condition', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['Equal']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'text' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'Equal', value: 'text' },
          });
        });
      });

      describe('when the search is an uuid and the column type is an uuid', () => {
        test('should return filter with "equal" condition and "or" aggregator', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'Uuid',
                filterOperators: new Set(['Equal']),
              }),
            },
          });

          const filter = factories.filter.build({ search: '2d162303-78bf-599e-b197-93590ac3d315' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              field: 'fieldName',
              operator: 'Equal',
              value: '2d162303-78bf-599e-b197-93590ac3d315',
            },
          });
        });
      });

      describe('when the search is a number and the column type is a number', () => {
        test('returns "equal" condition, "or" aggregator and cast value to Number', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'Number',
                filterOperators: new Set(['Equal']),
              }),
              fieldName2: factories.columnSchema.build({
                columnType: 'String',
                filterOperators: new Set(['IContains']),
              }),
            },
          });

          const filter = factories.filter.build({ search: '1584' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              aggregator: 'Or',
              conditions: [
                { field: 'fieldName', operator: 'Equal', value: 1584 },
                { field: 'fieldName2', operator: 'IContains', value: '1584' },
              ],
            },
          });
        });
      });

      describe('when the search is an string and the column type is an enum', () => {
        test('should return filter with "equal" condition and "or" aggregator', async () => {
          const decorator = buildCollection({
            fields: {
              fieldName: factories.columnSchema.build({
                columnType: 'Enum',
                enumValues: ['AnEnUmVaLue'],
                filterOperators: new Set(['Equal']),
              }),
            },
          });

          const filter = factories.filter.build({ search: 'anenumvalue' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: { field: 'fieldName', operator: 'Equal', value: 'AnEnUmVaLue' },
          });
        });

        describe('when the search value does not match any enum', () => {
          test('adds a condition to not return record if it is the only one filter', async () => {
            const decorator = buildCollection({
              fields: {
                fieldName: factories.columnSchema.build({
                  columnType: 'Enum',
                  enumValues: ['AEnumValue'],
                }),
              },
            });

            const filter = factories.filter.build({ search: 'NotExistEnum' });

            expect(await decorator.refineFilter(caller, filter)).toEqual({
              search: null,
              conditionTree: ConditionTreeFactory.MatchNone,
            });
          });
        });

        describe('when the enum values are not defined', () => {
          test('adds a condition to not return record if it is the only one filter', async () => {
            // enum values is not defined
            const decorator = buildCollection({
              fields: { fieldName: factories.columnSchema.build({ columnType: 'Enum' }) },
            });

            const filter = factories.filter.build({ search: 'NotExistEnum' });

            expect(await decorator.refineFilter(caller, filter)).toEqual({
              search: null,
              conditionTree: ConditionTreeFactory.MatchNone,
            });
          });
        });

        describe('when the column type is not searchable', () => {
          test('adds a condition to not return record if it is the only one filter', async () => {
            const decorator = buildCollection({
              fields: {
                fieldName: factories.columnSchema.build({ columnType: 'Boolean' }),
                originKey: factories.columnSchema.build({
                  columnType: 'String',
                  filterOperators: new Set(),
                }),
              },
            });

            const filter = factories.filter.build({ search: '1584' });

            expect(await decorator.refineFilter(caller, filter)).toEqual({
              search: null,
              conditionTree: ConditionTreeFactory.MatchNone,
            });
          });
        });
      });

      describe('when there are several fields', () => {
        test('should return all the number fields when a number is researched', async () => {
          const decorator = buildCollection({
            fields: {
              numberField1: factories.columnSchema.build({
                columnType: 'Number',
                filterOperators: new Set(['Equal']),
              }),
              numberField2: factories.columnSchema.build({
                columnType: 'Number',
                filterOperators: new Set(['Equal']),
              }),
              fieldNotReturned: factories.columnSchema.build({ columnType: 'Uuid' }),
            },
          });

          const filter = factories.filter.build({ search: '1584' });

          expect(await decorator.refineFilter(caller, filter)).toEqual({
            search: null,
            conditionTree: {
              aggregator: 'Or',
              conditions: [
                { field: 'numberField1', operator: 'Equal', value: 1584 },
                { field: 'numberField2', operator: 'Equal', value: 1584 },
              ],
            },
          });
        });

        describe('when using deep column indication', () => {
          test('should return filter with "contains" condition and "or" aggregator', async () => {
            const decorator = buildCollection(
              {
                fields: {
                  id: factories.columnSchema.uuidPrimaryKey().build(),
                  userId: factories.columnSchema.build(),
                  Rela_tioN: factories.manyToOneSchema.build({
                    foreignCollection: 'users',
                    foreignKey: 'userId',
                    foreignKeyTarget: 'id',
                  }),
                },
              },
              [
                factories.collection.build({
                  name: 'users',
                  schema: factories.collectionSchema.build({
                    fields: {
                      id: factories.columnSchema.uuidPrimaryKey().build(),
                      nAME: factories.columnSchema.build({
                        columnType: 'String',
                        filterOperators: new Set(['IContains']),
                      }),
                    },
                  }),
                }),
              ],
            );

            const filter = factories.filter.build({ search: 'relation.name:atext' });

            expect(await decorator.refineFilter(caller, filter)).toEqual({
              search: null,
              conditionTree: { field: 'Rela_tioN:nAME', operator: 'IContains', value: 'atext' },
            });
          });
        });

        describe('when using invalid deep column indication', () => {
          test('should do as if it was not an indication', async () => {
            const decorator = buildCollection(
              {
                fields: {
                  id: factories.columnSchema.uuidPrimaryKey().build(),
                  Rela_tioN: factories.oneToManySchema.build({
                    foreignCollection: 'users',
                    originKey: 'userId',
                    originKeyTarget: 'id',
                  }),
                },
              },
              [
                factories.collection.build({
                  name: 'users',
                  schema: factories.collectionSchema.build({
                    fields: {
                      id: factories.columnSchema.uuidPrimaryKey().build(),
                      bookId: factories.columnSchema.build(),
                      nAME: factories.columnSchema.build({
                        columnType: 'String',
                        filterOperators: new Set(['IContains']),
                      }),
                    },
                  }),
                }),
              ],
            );

            const filter = factories.filter.build({ search: 'relation.name:atext' });

            expect(await decorator.refineFilter(caller, filter)).toEqual(
              new PaginatedFilter({
                conditionTree: ConditionTreeFactory.fromPlainObject({
                  field: 'Rela_tioN:nAME',
                  operator: 'IContains',
                  value: 'atext',
                }),
                search: null,
              }),
            );
          });
        });

        describe('when it is a deep search with relation fields', () => {
          test('should return all the uuid fields when uuid is researched', async () => {
            const decorator = buildCollection(
              {
                fields: {
                  id: factories.columnSchema.uuidPrimaryKey().build(),
                  myPersons: factories.oneToOneSchema.build({
                    foreignCollection: 'persons',
                    originKey: 'personId',
                  }),
                  myBookPersons: factories.manyToOneSchema.build({
                    foreignCollection: 'bookPersons',
                    foreignKey: 'bookId',
                  }),
                },
              },
              [
                factories.collection.build({
                  name: 'bookPersons',
                  schema: factories.collectionSchema.build({
                    fields: {
                      bookId: factories.columnSchema.uuidPrimaryKey().build(),
                      personId: factories.columnSchema.uuidPrimaryKey().build(),
                    },
                  }),
                }),
                factories.collection.build({
                  name: 'persons',
                  schema: factories.collectionSchema.build({
                    fields: {
                      id: factories.columnSchema.uuidPrimaryKey().build(),
                    },
                  }),
                }),
              ],
            );

            const filter = factories.filter.build({
              searchExtended: true,
              search: '2d162303-78bf-599e-b197-93590ac3d315',
            });

            expect(await decorator.refineFilter(caller, filter)).toEqual({
              searchExtended: true,
              search: null,
              conditionTree: {
                aggregator: 'Or',
                conditions: [
                  { field: 'id', operator: 'Equal', value: '2d162303-78bf-599e-b197-93590ac3d315' },
                  {
                    field: 'myPersons:id',
                    operator: 'Equal',
                    value: '2d162303-78bf-599e-b197-93590ac3d315',
                  },
                  {
                    field: 'myBookPersons:bookId',
                    operator: 'Equal',
                    value: '2d162303-78bf-599e-b197-93590ac3d315',
                  },
                  {
                    field: 'myBookPersons:personId',
                    operator: 'Equal',
                    value: '2d162303-78bf-599e-b197-93590ac3d315',
                  },
                ],
              },
            });
          });
        });
      });
    });
  });
});

describe('getSearchedFields', () => {
  const buildCards = () =>
    buildCollection(
      {
        fields: {
          id: factories.columnSchema.uuidPrimaryKey().build(),
          panLast4: factories.columnSchema.build({ columnType: 'String' }),
          holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
          holder: factories.manyToOneSchema.build({
            foreignCollection: 'holders',
            foreignKey: 'holderId',
          }),
        },
      },
      [
        factories.collection.build({
          name: 'holders',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              nationalId: factories.columnSchema.build({ columnType: 'String' }),
            },
          }),
        }),
      ],
    );

  test('it names the relation column the dot syntax reaches, without extended search', () => {
    const searched = buildCards().getSearchedFields('holder.nationalId:1850', false);

    expect(searched).toContainEqual({ path: 'holder:nationalId', collection: 'holders' });
  });

  test('it names every to-one column an extended search reaches', () => {
    const searched = buildCards().getSearchedFields('martin', true);

    expect(searched).toContainEqual({ path: 'holder:nationalId', collection: 'holders' });
  });

  test('it names none of them when the search is not extended', () => {
    const searched = buildCards().getSearchedFields('martin', false);

    expect(searched.every(({ collection }) => collection !== 'holders')).toBe(true);
  });

  test('it says it cannot tell when a replacer picks the fields', () => {
    const decorator = buildCards();
    decorator.replaceSearch(value => ({ field: 'id', operator: 'Equal', value }));

    expect(decorator.getSearchedFields('martin', true)).toBeNull();
  });

  describe('when a field selection narrows the default search', () => {
    // Every column searchable by an `IContains` term, so what the condition tree reads can be
    // compared against what the footprint claims.
    const buildSearchableCards = () =>
      buildCollection(
        {
          fields: {
            id: factories.columnSchema.uuidPrimaryKey().build(),
            panLast4: factories.columnSchema.text().build(),
            holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
            holder: factories.manyToOneSchema.build({
              foreignCollection: 'holders',
              foreignKey: 'holderId',
            }),
          },
        },
        [
          factories.collection.build({
            name: 'holders',
            schema: factories.collectionSchema.build({
              fields: { nationalId: factories.columnSchema.text().build() },
            }),
          }),
        ],
      );

    test('it answers the footprint instead of refusing to tell', () => {
      const decorator = buildCards();
      decorator.replaceSearch({ excludeFields: ['panLast4'] });

      expect(decorator.getSearchedFields('martin', true)).toContainEqual({
        path: 'holder:nationalId',
        collection: 'holders',
      });
    });

    test('it drops an excluded field from the footprint', () => {
      const decorator = buildCards();
      decorator.replaceSearch({ excludeFields: ['panLast4'] });

      const searched = decorator.getSearchedFields('martin', true);

      expect(searched.every(({ path }) => path !== 'panLast4')).toBe(true);
    });

    test('it names the leaf collection of an included relation path, extended or not', () => {
      const decorator = buildCards();
      decorator.replaceSearch({ includeFields: ['holder:nationalId'] });

      expect(decorator.getSearchedFields('martin', false)).toContainEqual({
        path: 'holder:nationalId',
        collection: 'holders',
      });
    });

    test('it reports only the replaced set when onlyFields is given', () => {
      const decorator = buildCards();
      decorator.replaceSearch({ onlyFields: ['holder:nationalId'] });

      expect(decorator.getSearchedFields('martin', true)).toEqual([
        { path: 'holder:nationalId', collection: 'holders' },
      ]);
    });

    test('it covers every path the search actually reads', async () => {
      const decorator = buildSearchableCards();
      decorator.replaceSearch({ includeFields: ['holder:nationalId'] });

      const footprint = decorator
        .getSearchedFields('martin', true)
        .map(({ path }) => path)
        .sort();

      const { conditionTree } = await decorator.refineFilter(
        caller,
        factories.filter.build({ search: 'martin', searchExtended: true }),
      );
      const read = [...new Set(conditionTree.projection)].sort();

      expect(read).toContain('holder:nationalId');
      expect(footprint).toEqual(expect.arrayContaining(read));
    });

    test('it covers every path the search actually reads once excludeFields dropped one', async () => {
      const decorator = buildSearchableCards();
      decorator.replaceSearch({ excludeFields: ['panLast4'] });

      const footprint = decorator
        .getSearchedFields('martin', true)
        .map(({ path }) => path)
        .sort();

      const { conditionTree } = await decorator.refineFilter(
        caller,
        factories.filter.build({ search: 'martin', searchExtended: true }),
      );
      const read = [...new Set(conditionTree.projection)].sort();

      expect(read).not.toContain('panLast4');
      expect(read).toContain('holder:nationalId');
      expect(footprint).toEqual(expect.arrayContaining(read));
    });

    test('it excludes a column whose name the selection spells in another case', async () => {
      const decorator = buildCollection({
        fields: {
          id: factories.columnSchema.uuidPrimaryKey().build(),
          pan_last4: factories.columnSchema.text().build(),
          label: factories.columnSchema.text().build(),
        },
      });
      decorator.replaceSearch({ excludeFields: ['panLast4'] });

      const { conditionTree } = await decorator.refineFilter(
        caller,
        factories.filter.build({ search: 'martin', searchExtended: false }),
      );

      expect(decorator.getSearchedFields('martin', false).map(({ path }) => path)).not.toContain(
        'pan_last4',
      );
      expect(conditionTree).toEqual(new ConditionTreeLeaf('label', 'IContains', 'martin'));
    });

    test('it excludes a relation path the selection spells in another case', () => {
      const decorator = buildCollection(
        {
          fields: {
            id: factories.columnSchema.uuidPrimaryKey().build(),
            holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
            holder: factories.manyToOneSchema.build({
              foreignCollection: 'holders',
              foreignKey: 'holderId',
            }),
          },
        },
        [
          factories.collection.build({
            name: 'holders',
            schema: factories.collectionSchema.build({
              fields: { national_id: factories.columnSchema.text().build() },
            }),
          }),
        ],
      );
      decorator.replaceSearch({ excludeFields: ['holder:nationalId'] });

      expect(decorator.getSearchedFields('martin', true).map(({ path }) => path)).not.toContain(
        'holder:national_id',
      );
    });

    // `onlyFields` drops the `field:term` syntax from the searchable set, and the walker then
    // searches the replaced set with the term reassembled.
    test('it covers what a dot-syntax term reads once onlyFields replaced the set', async () => {
      const decorator = buildSearchableCards();
      decorator.replaceSearch({ onlyFields: ['holder:nationalId'] });

      const footprint = decorator.getSearchedFields('panLast4:1850', true).map(({ path }) => path);

      const { conditionTree } = await decorator.refineFilter(
        caller,
        factories.filter.build({ search: 'panLast4:1850', searchExtended: true }),
      );
      const read = [...new Set(conditionTree.projection)];

      expect(footprint).toEqual(['holder:nationalId']);
      expect(footprint).toEqual(expect.arrayContaining(read));
    });
  });

  describe('when the filter leaves collections out of the search', () => {
    const buildCardsWithHolder = () =>
      buildCollection(
        {
          fields: {
            id: factories.columnSchema.uuidPrimaryKey().build(),
            label: factories.columnSchema.text().build(),
            holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
            holder: factories.manyToOneSchema.build({
              foreignCollection: 'holders',
              foreignKey: 'holderId',
            }),
          },
        },
        [
          factories.collection.build({
            name: 'holders',
            schema: factories.collectionSchema.build({
              fields: {
                name: factories.columnSchema.text().build(),
                regionId: factories.columnSchema.build({ columnType: 'Uuid' }),
                region: factories.manyToOneSchema.build({
                  foreignCollection: 'regions',
                  foreignKey: 'regionId',
                }),
              },
            }),
          }),
          factories.collection.build({
            name: 'regions',
            schema: factories.collectionSchema.build({
              fields: { name: factories.columnSchema.text().build() },
            }),
          }),
        ],
      );
    const searching = (search: string, excluded = ['holders']) =>
      Object.assign(factories.filter.build({ search, searchExtended: true }), {
        searchExcludedCollections: excluded,
      });

    test('a field reached through a left-out collection two relations away is not searched', async () => {
      const decorator = buildCardsWithHolder();
      decorator.replaceSearch({ includeFields: ['holder:region:name'] });

      const filter = await decorator.refineFilter(caller, searching('martin', ['regions']));

      expect(filter.conditionTree.projection).toContain('holder:name');
      expect(filter.conditionTree.projection).not.toContain('holder:region:name');
    });

    test('an extended search keeps the fields of the card and drops the left-out relation', async () => {
      const decorator = buildCardsWithHolder();

      const filter = await decorator.refineFilter(caller, searching('martin'));

      expect(filter.conditionTree).toEqual(new ConditionTreeLeaf('label', 'IContains', 'martin'));
    });

    test('an included field on the left-out relation is not searched', async () => {
      const decorator = buildCardsWithHolder();
      decorator.replaceSearch({ includeFields: ['holder:name'] });

      const filter = await decorator.refineFilter(caller, searching('martin'));

      expect(filter.conditionTree).toEqual(new ConditionTreeLeaf('label', 'IContains', 'martin'));
    });

    test('a term typed on a field of the left-out relation reads none of its fields', async () => {
      const decorator = buildCardsWithHolder();
      decorator.replaceSearch({ excludeFields: [] });

      const filter = await decorator.refineFilter(caller, searching('holder.name:martin'));

      expect(filter.conditionTree.projection).toEqual(['label']);
    });

    test("a handler's generated search drops the left-out relation", async () => {
      const decorator = buildCardsWithHolder();
      decorator.replaceSearch((value, extended, ctx) =>
        ctx.generateSearchFilter(value, { extended }),
      );

      const filter = await decorator.refineFilter(caller, searching('martin'));

      expect(filter.conditionTree).toEqual(new ConditionTreeLeaf('label', 'IContains', 'martin'));
    });

    test('the left-out relation stays out below a collection rename', async () => {
      const dataSource = factories.dataSource.buildWithCollections([
        factories.collection.build({
          name: 'cards',
          schema: factories.collectionSchema.unsearchable().build({
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              label: factories.columnSchema.text().build(),
              holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
              holder: factories.manyToOneSchema.build({
                foreignCollection: 'holders',
                foreignKey: 'holderId',
              }),
            },
          }),
          list: jest.fn().mockResolvedValue([]),
        }),
        factories.collection.build({
          name: 'holders',
          schema: factories.collectionSchema.build({
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              name: factories.columnSchema.text().build(),
            },
          }),
        }),
      ]);
      const customized = new DataSourceCustomizer().addDataSource(async () => dataSource);
      const served = await new DataSourceCustomizer()
        .addDataSource(async () => customized.getDataSource(() => {}), {
          rename: { holders: 'customers' },
        })
        .getDataSource(() => {});

      await served.getCollection('cards').list(
        caller,
        new PaginatedFilter({
          search: 'martin',
          searchExtended: true,
          searchExcludedCollections: ['customers'],
        }),
        new Projection('id'),
      );

      const { list } = dataSource.getCollection('cards');
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith(
        caller,
        expect.objectContaining({
          conditionTree: new ConditionTreeLeaf('label', 'IContains', 'martin'),
          search: null,
        }),
        new Projection('id'),
      );
    });

    const searchingHolders = {
      search: 'martin',
      searchExtended: true,
      searchExcludedCollections: ['holders'],
    };
    const leftOutSearch = expect.objectContaining({
      conditionTree: new ConditionTreeLeaf('label', 'IContains', 'martin'),
      search: null,
    });

    test.each([
      {
        operation: 'list',
        run: (cards: Collection) =>
          cards.list(caller, new PaginatedFilter(searchingHolders), new Projection('id')),
        expected: [caller, leftOutSearch, new Projection('id')],
      },
      {
        operation: 'aggregate',
        run: (cards: Collection) =>
          cards.aggregate(
            caller,
            new Filter(searchingHolders),
            new Aggregation({ operation: 'Count' }),
          ),
        expected: [caller, leftOutSearch, new Aggregation({ operation: 'Count' }), undefined],
      },
      {
        operation: 'delete',
        run: (cards: Collection) => cards.delete(caller, new Filter(searchingHolders)),
        expected: [caller, leftOutSearch],
      },
    ])(
      'the left-out relation stays out of $operation through every customization layer',
      async ({ operation, run, expected }) => {
        const dataSource = factories.dataSource.buildWithCollections([
          factories.collection.build({
            name: 'cards',
            schema: factories.collectionSchema.unsearchable().build({
              fields: {
                id: factories.columnSchema.uuidPrimaryKey().build(),
                label: factories.columnSchema.text().build(),
                holderId: factories.columnSchema.build({ columnType: 'Uuid' }),
                holder: factories.manyToOneSchema.build({
                  foreignCollection: 'holders',
                  foreignKey: 'holderId',
                }),
              },
            }),
            list: jest.fn().mockResolvedValue([]),
            aggregate: jest.fn().mockResolvedValue([]),
            delete: jest.fn().mockResolvedValue(undefined),
          }),
          factories.collection.build({
            name: 'holders',
            schema: factories.collectionSchema.build({
              fields: {
                id: factories.columnSchema.uuidPrimaryKey().build(),
                name: factories.columnSchema.text().build(),
              },
            }),
          }),
        ]);
        const customized = new DataSourceCustomizer()
          .addDataSource(async () => dataSource)
          .customizeCollection('cards', cards => cards.renameField('holder', 'owner'));
        // The agent serves the developer's customizer through its own no-code one.
        const served = await new DataSourceCustomizer({ strategy: 'NoCode' })
          .addDataSource(async () => customized.getDataSource(() => {}))
          .getDataSource(() => {});

        await run(served.getCollection('cards'));

        const reached = dataSource.getCollection('cards')[operation];
        expect(reached).toHaveBeenCalledTimes(1);
        expect(reached).toHaveBeenCalledWith(...expected);
      },
    );

    describe('on the foreign key of a many-to-one', () => {
      const uuid = '2d162303-78bf-599e-b197-93590ac3d315';
      const keyColumn = () =>
        factories.columnSchema.build({ columnType: 'Uuid', filterOperators: new Set(['Equal']) });
      const buildCardsWithKeys = () =>
        buildCollection(
          {
            fields: {
              id: factories.columnSchema.uuidPrimaryKey().build(),
              holderId: keyColumn(),
              holder: factories.manyToOneSchema.build({
                foreignCollection: 'holders',
                foreignKey: 'holderId',
              }),
            },
          },
          [
            factories.collection.build({
              name: 'holders',
              schema: factories.collectionSchema.build({
                fields: {
                  regionId: keyColumn(),
                  region: factories.manyToOneSchema.build({
                    foreignCollection: 'regions',
                    foreignKey: 'regionId',
                  }),
                },
              }),
            }),
            factories.collection.build({ name: 'regions' }),
          ],
        );

      test('a key pointing to a left-out collection is not searched', async () => {
        const filter = await buildCardsWithKeys().refineFilter(caller, searching(uuid));

        expect(filter.conditionTree.projection).toEqual(['id']);
      });

      test('a key on a related record pointing to a left-out collection is not searched', async () => {
        const filter = await buildCardsWithKeys().refineFilter(
          caller,
          searching(uuid, ['regions']),
        );

        expect(filter.conditionTree.projection).toEqual(['id', 'holderId']);
      });

      test('a key pointing to a collection kept in the search is still searched', async () => {
        const filter = await buildCardsWithKeys().refineFilter(caller, searching(uuid, []));

        expect(filter.conditionTree.projection).toEqual(['id', 'holderId', 'holder:regionId']);
      });
    });
  });
});
