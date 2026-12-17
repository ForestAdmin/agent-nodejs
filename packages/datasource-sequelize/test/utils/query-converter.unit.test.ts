/* eslint-disable @typescript-eslint/no-non-null-assertion,@typescript-eslint/no-explicit-any */

import type { Aggregator, ConditionTree, Operator } from '@forestadmin/datasource-toolkit';
import type { Dialect } from 'sequelize';

import {
  ConditionTreeBranch,
  ConditionTreeLeaf,
  Projection,
  Sort,
} from '@forestadmin/datasource-toolkit';
import { DataTypes, Op, Sequelize } from 'sequelize';

import QueryConverter from '../../src/utils/query-converter';

describe('Utils > QueryConverter', () => {
  const setupModel = (dialect: Dialect = 'postgres') => {
    const sequelize = new Sequelize({ dialect });
    const model = sequelize.define('model', {
      __field_1__: {
        type: DataTypes.STRING,
      },
      __field_2__: {
        type: DataTypes.STRING,
      },
      __renamed_field__: {
        type: DataTypes.STRING,
        field: 'fieldRenamed',
      },
    });

    return model;
  };

  describe('getWhereFromConditionTreeToByPassInclude', () => {
    describe('with a condition tree acting on relation', () => {
      it('should generate a valid "where" clause with the primary keys', async () => {
        const conditionTree = new ConditionTreeLeaf('relation:__field__', 'Equal', '__value__');

        const sequelize = new Sequelize({ dialect: 'postgres' });
        const model = sequelize.define('model', {
          idA: {
            type: DataTypes.INTEGER,
            primaryKey: true,
          },
          idB: {
            type: DataTypes.INTEGER,
            primaryKey: true,
          },
        });
        const relation = sequelize.define('relation', {
          __field__: {
            type: DataTypes.STRING,
            field: 'fieldName',
          },
        });
        model.belongsTo(relation);

        model.findAll = jest
          .fn()
          .mockResolvedValue([
            { get: jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2) },
            { get: jest.fn().mockReturnValueOnce(3).mockReturnValueOnce(4) },
          ]);

        const queryConverter = new QueryConverter(model);
        const where = await queryConverter.getWhereFromConditionTreeToByPassInclude(conditionTree);

        expect(where).toEqual({
          [Op.or]: [
            { [Op.and]: [{ idA: { [Op.eq]: 1 } }, { idB: { [Op.eq]: 2 } }] },
            { [Op.and]: [{ idA: { [Op.eq]: 3 } }, { idB: { [Op.eq]: 4 } }] },
          ],
        });
      });
    });

    describe('with a condition tree without relation', () => {
      it('should generate a valid where clause with ids', async () => {
        const conditionTree = new ConditionTreeLeaf('__field_1__', 'Equal', '__value__');
        const model = setupModel();
        const queryConverter = new QueryConverter(model);
        const where = await queryConverter.getWhereFromConditionTreeToByPassInclude(conditionTree);

        expect(where).toEqual({ __field_1__: { [Op.eq]: '__value__' } });
      });
    });

    describe('without condition tree', () => {
      it('should generate a valid where clause with ids', async () => {
        const model = setupModel();
        const queryConverter = new QueryConverter(model);
        const where = await queryConverter.getWhereFromConditionTreeToByPassInclude(undefined);

        expect(where).toEqual({});
      });
    });
  });

  describe('getWhereFromConditionTree', () => {
    it('should fail with an invalid conditionTree', () => {
      const conditionTree = {
        operator: undefined,
      } as unknown as ConditionTreeBranch;

      const model = setupModel();
      const queryConverter = new QueryConverter(model);

      expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).toThrow(
        'Invalid ConditionTree.',
      );
    });

    describe('with a condition tree', () => {
      describe('when a null condition tree is given', () => {
        it('should return an empty object', () => {
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(queryConverter.getWhereFromConditionTree(undefined)).toEqual({});
        });
      });

      describe('with a ConditionTreeBranch node', () => {
        it('should fail when aggregator is empty', () => {
          const conditionTree = new ConditionTreeBranch(null as unknown as Aggregator, [
            new ConditionTreeLeaf('__field__', 'Equal', '__value__'),
            new ConditionTreeLeaf('__field__', 'Equal', '__value__'),
          ]);

          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).toThrow(
            'Invalid (null) aggregator.',
          );
        });

        it('should throw an error when conditions is not an array', () => {
          const conditionTree = new ConditionTreeBranch('And', null as unknown as ConditionTree[]);
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).toThrow(
            'Conditions must be an array.',
          );
        });

        it('should not throw an error when there is no condition', () => {
          const conditionTree = new ConditionTreeBranch('And', []);
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).not.toThrow();
        });

        describe('with only one condition', () => {
          it('should not throw an error with the And aggregator', () => {
            const conditionTree = new ConditionTreeBranch('And', [
              new ConditionTreeLeaf('__field_1__', 'Equal', '__value_1__'),
            ]);

            const model = setupModel();
            const queryConverter = new QueryConverter(model);

            expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).not.toThrow();
          });

          it('should not throw an error with the Or aggregator', () => {
            const conditionTree = new ConditionTreeBranch('Or', [
              new ConditionTreeLeaf('__field_1__', 'Equal', '__value_1__'),
            ]);

            const model = setupModel();
            const queryConverter = new QueryConverter(model);

            expect(() => queryConverter.getWhereFromConditionTree(conditionTree)).not.toThrow();
          });
        });

        it.each([
          ['And', Op.and],
          ['Or', Op.or],
        ])(
          'should generate a "%s where" Sequelize filter from conditions',
          (aggregator, operator) => {
            const conditions = [
              new ConditionTreeLeaf('__field_1__', 'Equal', '__value_1__'),
              new ConditionTreeLeaf('__field_2__', 'Equal', '__value_2__'),
            ];

            const conditionTree = new ConditionTreeBranch(aggregator as Aggregator, conditions);

            const model = setupModel();
            const queryConverter = new QueryConverter(model);

            expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
              [operator]: [
                { [conditions[0].field]: { [Op.eq]: conditions[0].value } },
                { [conditions[1].field]: { [Op.eq]: conditions[1].value } },
              ],
            });
          },
        );
      });

      describe('with a ConditionTreeLeaf node', () => {
        const simpleArrayValue = [21, 42, 84];
        const arrayValueWithNull = [21, 42, null, 84];
        const integerValue = 42;
        const stringValue = 'VaLuE';

        it.each([
          ['Equal', integerValue, { __field_1__: { [Op.eq]: integerValue } }],
          ['Equal', null, { __field_1__: { [Op.is]: null } }],
          ['GreaterThan', integerValue, { __field_1__: { [Op.gt]: integerValue } }],
          ['In', [null], { __field_1__: { [Op.is]: null } }],
          [
            'In',
            [null, 2],
            { [Op.or]: [{ __field_1__: { [Op.eq]: 2 } }, { __field_1__: { [Op.is]: null } }] },
          ],
          ['In', simpleArrayValue, { __field_1__: { [Op.in]: simpleArrayValue } }],
          [
            'In',
            arrayValueWithNull,
            {
              [Op.or]: [
                { __field_1__: { [Op.in]: simpleArrayValue } },
                { __field_1__: { [Op.is]: null } },
              ],
            },
          ],
          ['In', [integerValue], { __field_1__: { [Op.eq]: integerValue } }],
          ['IncludesAll', simpleArrayValue, { __field_1__: { [Op.contains]: simpleArrayValue } }],
          ['LessThan', integerValue, { __field_1__: { [Op.lt]: integerValue } }],
          ['Missing', undefined, { __field_1__: { [Op.is]: null } }],
          [
            'NotEqual',
            integerValue,
            {
              [Op.or]: [
                { __field_1__: { [Op.ne]: integerValue } },
                { __field_1__: { [Op.is]: null } },
              ],
            },
          ],
          [
            'NotEqual',
            null,
            {
              __field_1__: { [Op.ne]: null },
            },
          ],
          [
            'NotIn',
            [2],
            { [Op.or]: [{ __field_1__: { [Op.is]: null } }, { __field_1__: { [Op.ne]: 2 } }] },
          ],
          ['NotIn', [null], { __field_1__: { [Op.ne]: null } }],
          [
            'NotIn',
            [],
            { [Op.or]: [{ __field_1__: { [Op.ne]: null } }, { __field_1__: { [Op.is]: null } }] },
          ],
          [
            'NotIn',
            simpleArrayValue,
            {
              [Op.or]: [
                { __field_1__: { [Op.notIn]: simpleArrayValue } },
                { __field_1__: { [Op.is]: null } },
              ],
            },
          ],
          [
            'NotIn',
            arrayValueWithNull,
            {
              [Op.and]: [
                { __field_1__: { [Op.ne]: null } },
                { __field_1__: { [Op.ne]: 21 } },
                { __field_1__: { [Op.ne]: 42 } },
                { __field_1__: { [Op.ne]: 84 } },
              ],
            },
          ],
          [
            'NotIn',
            [null, integerValue],
            {
              [Op.and]: [
                { __field_1__: { [Op.ne]: null } },
                { __field_1__: { [Op.ne]: integerValue } },
              ],
            },
          ],
          ['Present', undefined, { __field_1__: { [Op.ne]: null } }],
          [
            'NotContains',
            stringValue,
            {
              [Op.or]: [
                {
                  __field_1__: { [Op.notLike]: { val: `'%${stringValue}%' ESCAPE '!'` } },
                },
                { __field_1__: { [Op.is]: null } },
              ],
            },
          ],
          [
            'NotIContains',
            stringValue,
            {
              [Op.or]: [
                {
                  __field_1__: { [Op.notILike]: { val: `'%${stringValue}%' ESCAPE '!'` } },
                },
                { __field_1__: { [Op.is]: null } },
              ],
            },
          ],
        ])(
          'should generate a "where" Sequelize filter from a "%s" operator',
          (operator, value, where) => {
            const conditionTree = new ConditionTreeLeaf('__field_1__', operator as Operator, value);

            const model = setupModel();
            const queryConverter = new QueryConverter(model);
            const sequelizeFilter = queryConverter.getWhereFromConditionTree(conditionTree);

            expect(sequelizeFilter).toEqual(where);
          },
        );

        it.each([
          ['Contains', Op.like, '%a!_b!%!!%'],
          ['IContains', Op.iLike, '%a!_b!%!!%'],
          ['StartsWith', Op.like, 'a!_b!%!!%'],
          ['IStartsWith', Op.iLike, 'a!_b!%!!%'],
          ['EndsWith', Op.like, '%a!_b!%!!'],
          ['IEndsWith', Op.iLike, '%a!_b!%!!'],
        ])('should escape the wildcards of a "%s" value', (operator, comparator, pattern) => {
          const conditionTree = new ConditionTreeLeaf('__field_1__', operator as Operator, 'a_b%!');
          const queryConverter = new QueryConverter(setupModel());

          expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
            __field_1__: { [comparator]: { val: `'${pattern}' ESCAPE '!'` } },
          });
        });

        it('should lower both sides on a dialect without case-insensitive LIKE', () => {
          const model = setupModel();
          jest.spyOn(model.sequelize, 'getDialect').mockReturnValue('oracle');
          const queryConverter = new QueryConverter(model);
          const conditionTree = new ConditionTreeLeaf('__field_1__', 'IContains', 'A_b');

          expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
            attribute: { fn: 'LOWER', args: [{ col: 'model.__field_1__' }] },
            comparator: 'LIKE',
            logic: { val: "'%a!_b%' ESCAPE '!'" },
          });
        });

        it.each([
          ['mssql', 'IContains', { fn: 'LOWER', args: [{ col: '__field_1__' }] }],
          ['sqlite', 'Contains', { col: '__field_1__' }],
        ] as const)(
          'should leave the column unqualified for an update or delete on %s',
          async (dialect, operator, attribute) => {
            const queryConverter = new QueryConverter(setupModel(dialect));

            const where = await queryConverter.getWhereFromConditionTreeToByPassInclude(
              new ConditionTreeLeaf('__field_1__', operator, 'x'),
            );

            expect(where).toEqual(expect.objectContaining({ attribute }));
          },
        );

        describe('with  "sqlite" dialect', () => {
          const model = setupModel('sqlite');
          const queryConverter = new QueryConverter(model);

          it('should return a correct squelizeFilter with NOT GLOB for a NOT CONTAINS case', () => {
            const conditionTree = new ConditionTreeLeaf('__field_1__', 'NotContains', 'test');
            const sequelizeFilter = queryConverter.getWhereFromConditionTree(conditionTree);
            expect(sequelizeFilter).toEqual({
              [Op.or]: [
                {
                  attribute: { col: 'model.__field_1__' },
                  comparator: 'NOT GLOB',
                  logic: '*test*',
                },
                {
                  __field_1__: {
                    [Op.is]: null,
                  },
                },
              ],
            });
          });
        });

        describe('with "Like" operator', () => {
          it.each([
            ['mariadb', { __field_1__: { [Op.like]: { val: "CAST('VaLuE' AS BINARY)" } } }],
            ['mssql', { __field_1__: { [Op.like]: 'VaLuE' } }],
            ['mysql', { __field_1__: { [Op.like]: { val: "CAST('VaLuE' AS BINARY)" } } }],
            ['postgres', { __field_1__: { [Op.like]: 'VaLuE' } }],
          ])('should generate a "where" Sequelize filter for "%s"', (dialect, where) => {
            const tree = new ConditionTreeLeaf('__field_1__', 'Like', 'VaLuE');
            const model = setupModel(dialect as Dialect);
            const queryConverter = new QueryConverter(model);
            const sequelizeFilter = queryConverter.getWhereFromConditionTree(tree);

            expect(sequelizeFilter).toEqual(where);
          });
        });

        describe('with "ILike" operator', () => {
          it.each([
            ['mariadb', { __field_1__: { [Op.like]: 'VaLuE' } }],
            [
              'mssql',
              {
                attribute: { fn: 'LOWER', args: [{ col: 'model.__field_1__' }] },
                comparator: 'LIKE',
                logic: 'value',
              },
            ],
            ['mysql', { __field_1__: { [Op.like]: 'VaLuE' } }],
            ['postgres', { __field_1__: { [Op.iLike]: 'VaLuE' } }],
          ])('should generate a "where" Sequelize filter for "%s"', (dialect, where) => {
            const tree = new ConditionTreeLeaf('__field_1__', 'ILike', 'VaLuE');
            const model = setupModel(dialect as Dialect);
            const queryConverter = new QueryConverter(model);
            const sequelizeFilter = queryConverter.getWhereFromConditionTree(tree);

            expect(sequelizeFilter).toEqual(where);
          });
        });

        it('should fail with an invalid operator', () => {
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(() =>
            queryConverter.getWhereFromConditionTree(
              new ConditionTreeLeaf('__field_1__', '__invalid__' as Operator, '__value__'),
            ),
          ).toThrow('Unsupported operator: "__invalid__".');
        });
      });

      describe('with a renamed field', () => {
        it('should generate a valid where clause', () => {
          const conditionTree = new ConditionTreeLeaf('__renamed_field__', 'Equal', '__value__');
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
            fieldRenamed: { [Op.eq]: '__value__' },
          });
        });
      });

      describe('with a condition tree acting on relation', () => {
        const setupModelWithRelation = () => {
          const model = setupModel();
          const relation = model.sequelize!.define('relation', {
            __field_a__: {
              type: DataTypes.STRING,
              field: 'fieldNameA',
            },
          });
          const relationB = model.sequelize!.define('relationB', {
            __field_b__: {
              type: DataTypes.STRING,
              field: 'fieldNameB',
            },
          });

          relation.belongsTo(relationB);
          model.belongsTo(relation);

          return model;
        };

        it('should generate a valid where clause', () => {
          const conditionTree = new ConditionTreeLeaf('relation:__field_a__', 'Equal', '__value__');
          const model = setupModelWithRelation();
          const queryConverter = new QueryConverter(model);

          expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
            '$relation.fieldNameA$': { [Op.eq]: '__value__' },
          });
        });

        describe('with deep relation', () => {
          it('should generate a valid where clause', () => {
            const conditionTree = new ConditionTreeLeaf(
              'relation:relationB:__field_b__',
              'Equal',
              '__value__',
            );

            const model = setupModelWithRelation();
            const queryConverter = new QueryConverter(model);

            expect(queryConverter.getWhereFromConditionTree(conditionTree)).toEqual({
              '$relation.relationB.fieldNameB$': { [Op.eq]: '__value__' },
            });
          });
        });
      });

      describe('with an array field reached through a relation', () => {
        const setupModelWithArrayRelations = () => {
          const sequelize = new Sequelize({ dialect: 'postgres' });
          const model = sequelize.define('model', {
            __field_1__: { type: DataTypes.STRING },
          });
          const team = sequelize.define('team', {
            badges: {
              type: DataTypes.ARRAY(DataTypes.ENUM('alpha', 'beta', 'gamma')),
              field: 'badge_list',
            },
            name: { type: DataTypes.STRING },
          });
          const group = sequelize.define('group', {
            labels: { type: DataTypes.ARRAY(DataTypes.STRING) },
          });

          team.belongsTo(group);
          model.belongsTo(team);

          return { model, sequelize };
        };

        it('should cast an enum array value to the column type', () => {
          const { model, sequelize } = setupModelWithArrayRelations();
          const queryConverter = new QueryConverter(model);

          expect(
            queryConverter.getWhereFromConditionTree(
              new ConditionTreeLeaf('team:badges', 'IncludesAll', ['alpha', 'beta']),
            ),
          ).toEqual({
            '$team.badge_list$': {
              [Op.contains]: sequelize.literal(`ARRAY['alpha','beta']::"enum_teams_badge_list"[]`),
            },
          });
        });

        it('should cast a string array value to the column type through two relations', () => {
          const { model, sequelize } = setupModelWithArrayRelations();
          const queryConverter = new QueryConverter(model);

          expect(
            queryConverter.getWhereFromConditionTree(
              new ConditionTreeLeaf('team:group:labels', 'Equal', ["o'clock", 'blue']),
            ),
          ).toEqual({
            '$team.group.labels$': {
              [Op.eq]: sequelize.literal(`ARRAY['o''clock','blue']::VARCHAR(255)[]`),
            },
          });
        });

        it('should leave the value unchanged on a field that is not an array', () => {
          const { model } = setupModelWithArrayRelations();
          const queryConverter = new QueryConverter(model);

          expect(
            queryConverter.getWhereFromConditionTree(
              new ConditionTreeLeaf('team:name', 'IncludesAll', ['alpha']),
            ),
          ).toEqual({ '$team.name$': { [Op.contains]: ['alpha'] } });
        });
      });
    });

    describe('with array operator', () => {
      it.each([
        ['In', Op.in],
        ['IncludesAll', Op.contains],
      ])('should handle array values "%s"', (operator, sequelizeOperator) => {
        const model = setupModel();
        const queryConverter = new QueryConverter(model);

        const sequelizeFilter = queryConverter.getWhereFromConditionTree(
          new ConditionTreeLeaf('__field_1__', operator as Operator, [42, 43]),
        );

        expect(sequelizeFilter).toHaveProperty('__field_1__', { [sequelizeOperator]: [42, 43] });
      });

      describe('NotIn', () => {
        it('should handle array values', () => {
          const model = setupModel();
          const queryConverter = new QueryConverter(model);

          const sequelizeFilter = queryConverter.getWhereFromConditionTree(
            new ConditionTreeLeaf('__field_1__', 'NotIn', [42, 43]),
          );

          expect(sequelizeFilter).toEqual({
            [Op.or]: [
              { __field_1__: { [Op.notIn]: [42, 43] } },
              { __field_1__: { [Op.is]: null } },
            ],
          });
        });
      });
    });
  });

  describe('getOrderFromSort', () => {
    it('should omit the "order" clause when condition list is empty', () => {
      const model = setupModel();
      const queryConverter = new QueryConverter(model);

      expect(queryConverter.getOrderFromSort(new Sort())).toEqual([]);
    });

    it('should honor values from "sort"', () => {
      const sort = new Sort(
        { field: '__a__', ascending: true },
        { field: '__b__', ascending: false },
      );

      const model = setupModel();
      const queryConverter = new QueryConverter(model);

      expect(queryConverter.getOrderFromSort(sort)).toEqual([
        ['__a__', 'ASC'],
        ['__b__', 'DESC'],
      ]);
    });
  });

  describe('getIncludeFromProjection', () => {
    describe('when projection have relation field', () => {
      it('should add include with attributes', () => {
        const projection = new Projection('model:another_field');
        const model = setupModel();
        const queryConverter = new QueryConverter(model);

        expect(queryConverter.getIncludeFromProjection(projection)).toEqual([
          { association: 'model', include: [], attributes: ['another_field'], required: false },
        ]);
      });

      it('should add include recursively with attributes', () => {
        const projection = new Projection('model:another_model:a_field');
        const model = setupModel();
        const queryConverter = new QueryConverter(model);

        expect(queryConverter.getIncludeFromProjection(projection)).toEqual([
          {
            association: 'model',
            include: [
              {
                association: 'another_model',
                include: [],
                attributes: ['a_field'],
                required: false,
              },
            ],
            attributes: [],
            required: false,
          },
        ]);
      });

      it('should add include', () => {
        const projection = new Projection('model:another_field');
        const model = setupModel();
        const queryConverter = new QueryConverter(model);

        expect(queryConverter.getIncludeFromProjection(new Projection(), projection)).toEqual([
          { association: 'model', include: [], attributes: [], required: false },
        ]);
      });

      it('should add include recursively', () => {
        const projection = new Projection('model:another_model:a_field');
        const model = setupModel();
        const queryConverter = new QueryConverter(model);

        expect(queryConverter.getIncludeFromProjection(new Projection(), projection)).toEqual([
          {
            association: 'model',
            include: [
              { association: 'another_model', include: [], attributes: [], required: false },
            ],
            attributes: [],
            required: false,
          },
        ]);
      });
    });
  });
});
