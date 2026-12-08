import type {
  ConditionTree,
  ConditionTreeBranch,
  Operator,
  Sort,
} from '@forestadmin/datasource-toolkit';
import type {
  Dialect,
  IncludeOptions,
  Model,
  ModelAttributeColumnOptions,
  ModelDefined,
  ModelStatic,
  OrderItem,
  Sequelize,
  WhereOptions,
} from 'sequelize';

import {
  ConditionTreeFactory,
  ConditionTreeLeaf,
  Projection,
} from '@forestadmin/datasource-toolkit';
import { DataTypes, Op } from 'sequelize';

import unAmbigousField from './un-ambigous';

type LiteralPosition = 'anywhere' | 'start' | 'end';

const LIKE_ESCAPE_CHARACTER = '!';
const LIKE_SPECIAL_CHARACTERS = [LIKE_ESCAPE_CHARACTER, '%', '_'];

export default class QueryConverter {
  private model: ModelDefined<unknown, unknown>;
  private dialect: Dialect;
  private col: Sequelize['col'];
  private fn: Sequelize['fn'];
  private where: Sequelize['where'];

  constructor(model: ModelDefined<unknown, unknown>) {
    this.model = model;
    this.dialect = this.model.sequelize.getDialect() as Dialect;
    this.col = this.model.sequelize.col;
    this.fn = this.model.sequelize.fn;
    this.where = this.model.sequelize.where;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private makeWhereClause(
    colName: string,
    field: string,
    operator: Operator,
    value: unknown,
    qualifyColumns = true,
  ): WhereOptions {
    const like = (
      pattern: string,
      caseSensitive: boolean,
      not: boolean,
      literalPosition?: LiteralPosition,
    ) =>
      this.makeLikeWhereClause(colName, field, pattern, {
        caseSensitive,
        not,
        literalPosition,
        qualifyColumns,
      });

    switch (true) {
      // Presence
      case operator === 'Present':
        return { [colName]: { [Op.ne]: null } };
      case operator === 'Missing':
        return { [colName]: { [Op.is]: null } };

      // Equality
      case operator === 'Equal':
        return {
          [colName]: { [value !== null ? Op.eq : Op.is]: this.castRelatedArray(field, value) },
        };
      case operator === 'NotEqual':
        return value === null
          ? { [colName]: { [Op.ne]: value } }
          : {
              [Op.or]: [
                { [colName]: { [Op.ne]: this.castRelatedArray(field, value) } },
                { [colName]: { [Op.is]: null } },
              ],
            };
      case operator === 'In':
        return this.makeInWhereClause(colName, field, value);
      case operator === 'NotIn':
        return this.makeNotInWhereClause(colName, field, value);

      // Orderables
      case operator === 'LessThan':
        return { [colName]: { [Op.lt]: value } };
      case operator === 'GreaterThan':
        return { [colName]: { [Op.gt]: value } };
      case operator === 'LessThanOrEqual':
        return { [colName]: { [Op.lte]: value } };
      case operator === 'GreaterThanOrEqual':
        return { [colName]: { [Op.gte]: value } };

      // Strings
      case operator === 'Like':
        return like(value as string, true, false);
      case operator === 'ILike':
        return like(value as string, false, false);
      case operator === 'Contains':
        return like(`${value}`, true, false, 'anywhere');
      case operator === 'IContains':
        return like(`${value}`, false, false, 'anywhere');
      case operator === 'StartsWith':
        return like(`${value}`, true, false, 'start');
      case operator === 'IStartsWith':
        return like(`${value}`, false, false, 'start');
      case operator === 'EndsWith':
        return like(`${value}`, true, false, 'end');
      case operator === 'IEndsWith':
        return like(`${value}`, false, false, 'end');
      case operator === 'NotContains':
        return like(`${value}`, true, true, 'anywhere');
      case operator === 'NotIContains':
        return like(`${value}`, false, true, 'anywhere');

      // Arrays
      case operator === 'IncludesAll' && this.dialect === 'postgres':
        return {
          [colName]: {
            [Op.contains]: this.castRelatedArray(field, Array.isArray(value) ? value : [value]),
          },
        };
      case operator === 'IncludesNone' && this.dialect === 'postgres':
        return {
          [Op.or]: [
            { [colName]: { [Op.is]: null } },
            {
              [Op.and]: (Array.isArray(value) ? value : [value]).map(oneValue => ({
                [Op.not]: {
                  [colName]: { [Op.contains]: this.castRelatedArray(field, [oneValue]) },
                },
              })),
            },
          ],
        };

      default:
        throw new Error(`Unsupported operator: "${operator}".`);
    }
  }

  // Sequelize only casts array values to the column type when it resolves the attribute, which it
  // cannot do for `$association.column$` keys, so Postgres would compare against a text[].
  private castRelatedArray(field: string, value: unknown): unknown {
    const path = field.split('.');
    const columnName = path.pop();

    if (this.dialect !== 'postgres' || path.length === 0 || !Array.isArray(value)) return value;

    const target = path.reduce<ModelStatic<Model> | undefined>(
      (model, association) => model?.associations[association]?.target,
      this.model as unknown as ModelStatic<Model>,
    );
    const attribute = target
      ? Object.values(target.getAttributes()).find(({ field: name }) => name === columnName)
      : undefined;

    if ((attribute?.type as { key?: string })?.key !== DataTypes.ARRAY.key) return value;

    const queryGenerator = this.model.sequelize.getQueryInterface().queryGenerator as {
      escape(value: unknown, field: ModelAttributeColumnOptions): string;
    };

    return this.model.sequelize.literal(queryGenerator.escape(value, attribute));
  }

  private makeInWhereClause(colName: string, field: string, value: unknown): WhereOptions {
    const valueAsArray = value as unknown[];

    if (valueAsArray.length === 1) {
      return this.makeWhereClause(colName, field, 'Equal', valueAsArray[0]);
    }

    if (valueAsArray.includes(null)) {
      const valueAsArrayWithoutNull = valueAsArray.filter(v => v !== null);

      return {
        [Op.or]: [
          this.makeInWhereClause(colName, field, valueAsArrayWithoutNull),
          { [colName]: { [Op.is]: null } },
        ],
      };
    }

    return { [colName]: { [Op.in]: valueAsArray } };
  }

  private makeNotInWhereClause(colName: string, field: string, value: unknown): WhereOptions {
    const valueAsArray = value as unknown[];

    if (valueAsArray.includes(null)) {
      if (valueAsArray.length === 1) {
        return { [colName]: { [Op.ne]: null } };
      }

      const valueAsArrayWithoutNull = valueAsArray.filter(v => v !== null);

      return {
        [Op.and]: [
          { [colName]: { [Op.ne]: null } },
          ...valueAsArrayWithoutNull.map(v => ({
            [colName]: { [Op.ne]: v },
          })),
        ],
      };
    }

    if (valueAsArray.length === 1) {
      return {
        [Op.or]: [
          { [colName]: { [Op.is]: null } },
          ...valueAsArray.map(v => ({
            [colName]: { [Op.ne]: v },
          })),
        ],
      };
    }

    // Every row is outside an empty list. Sequelize renders `notIn: []` as nothing, which an `Or`
    // drops, so the condition is spelled out.
    if (valueAsArray.length === 0) {
      return { [Op.or]: [{ [colName]: { [Op.ne]: null } }, { [colName]: { [Op.is]: null } }] };
    }

    return {
      [Op.or]: [{ [colName]: { [Op.notIn]: valueAsArray } }, { [colName]: { [Op.is]: null } }],
    };
  }

  private makeLikeWhereClause(
    colName: string,
    field: string,
    value: string,
    {
      caseSensitive,
      not,
      literalPosition,
      qualifyColumns,
    }: {
      caseSensitive: boolean;
      not: boolean;
      literalPosition?: LiteralPosition;
      qualifyColumns: boolean;
    },
  ): WhereOptions {
    const op = not ? 'NOT LIKE' : 'LIKE';
    let condition: WhereOptions;

    // Update and destroy queries have no table alias, so the column is left unqualified there.
    const column = this.col(qualifyColumns ? unAmbigousField(this.model, field, true) : field);

    if (caseSensitive) {
      if (this.dialect === 'sqlite') {
        const sqLiteOp = not ? 'NOT GLOB' : 'GLOB';

        condition = this.where(column, sqLiteOp, this.makeGlob(value, literalPosition));
      } else if (this.dialect === 'mysql' || this.dialect === 'mariadb') {
        condition = {
          [colName]: {
            [not ? Op.notLike : Op.like]: this.makeLikePattern(value, literalPosition, {
              binary: true,
            }),
          },
        };
      } else {
        condition = {
          [colName]: { [not ? Op.notLike : Op.like]: this.makeLikePattern(value, literalPosition) },
        };
      }

      // Case insensitive
    } else if (this.dialect === 'postgres') {
      condition = {
        [colName]: { [not ? Op.notILike : Op.iLike]: this.makeLikePattern(value, literalPosition) },
      };
    } else if (
      this.dialect === 'mysql' ||
      this.dialect === 'mariadb' ||
      this.dialect === 'sqlite'
    ) {
      condition = {
        [colName]: { [not ? Op.notLike : Op.like]: this.makeLikePattern(value, literalPosition) },
      };
    } else {
      condition = this.where(
        this.fn('LOWER', column),
        op,
        this.makeLikePattern(value.toLocaleLowerCase(), literalPosition),
      );
    }

    return not ? { [Op.or]: [condition, { [colName]: { [Op.is]: null } }] } : condition;
  }

  private makeLikePattern(
    value: string,
    literalPosition?: LiteralPosition,
    { binary = false }: { binary?: boolean } = {},
  ): string | ReturnType<Sequelize['literal']> {
    if (!literalPosition && !binary) return value;

    const pattern = literalPosition ? this.makeLiteralLikePattern(value, literalPosition) : value;
    const escapedPattern = this.model.sequelize.escape(pattern);

    return this.model.sequelize.literal(
      `${binary ? `CAST(${escapedPattern} AS BINARY)` : escapedPattern}${
        literalPosition ? ` ESCAPE '${LIKE_ESCAPE_CHARACTER}'` : ''
      }`,
    );
  }

  private makeLiteralLikePattern(value: string, literalPosition: LiteralPosition): string {
    const escaped = [...value]
      .map(character =>
        LIKE_SPECIAL_CHARACTERS.includes(character) ||
        (this.dialect === 'mssql' && character === '[')
          ? `${LIKE_ESCAPE_CHARACTER}${character}`
          : character,
      )
      .join('');

    return `${literalPosition === 'start' ? '' : '%'}${escaped}${
      literalPosition === 'end' ? '' : '%'
    }`;
  }

  private makeGlob(value: string, literalPosition?: LiteralPosition): string {
    if (!literalPosition) return value.replace(/%/g, '*').replace(/_/g, '?');

    const escaped = value.replace(/[*?[]/g, '[$&]');

    return `${literalPosition === 'start' ? '' : '*'}${escaped}${
      literalPosition === 'end' ? '' : '*'
    }`;
  }

  /*
   * Delete and update sequelize methods does not provide the include options.
   * This method is developed to by pass this problem.
   */
  async getWhereFromConditionTreeToByPassInclude(
    conditionTree?: ConditionTree,
  ): Promise<WhereOptions> {
    const include = conditionTree
      ? this.getIncludeFromProjection(new Projection(), conditionTree.projection)
      : [];

    if (include.length === 0) {
      return this.getWhereFromConditionTree(conditionTree, false);
    }

    const keys = [...this.model.primaryKeyAttributes];
    const records = await this.model.findAll({
      attributes: keys,
      where: this.getWhereFromConditionTree(conditionTree),
      include,
    });
    const conditions = records.map(record => {
      const equals = keys.map(pk => new ConditionTreeLeaf(pk, 'Equal', record.get(pk)));

      return ConditionTreeFactory.intersect(...equals);
    });

    const union = ConditionTreeFactory.union(...conditions);

    return this.getWhereFromConditionTree(union);
  }

  getWhereFromConditionTree(conditionTree?: ConditionTree, qualifyColumns = true): WhereOptions {
    if (!conditionTree) return {};

    if ((conditionTree as ConditionTreeBranch).aggregator !== undefined) {
      const { aggregator, conditions } = conditionTree as ConditionTreeBranch;

      if (aggregator === null) {
        throw new Error('Invalid (null) aggregator.');
      }

      const sequelizeOperator = aggregator === 'And' ? Op.and : Op.or;

      if (!Array.isArray(conditions)) {
        throw new Error('Conditions must be an array.');
      }

      return {
        [sequelizeOperator]: conditions.map(condition =>
          this.getWhereFromConditionTree(condition, qualifyColumns),
        ),
      };
    }

    if ((conditionTree as ConditionTreeLeaf).operator !== undefined) {
      const { field, operator, value } = conditionTree as ConditionTreeLeaf;
      const isRelation = field.includes(':');

      const safeField = unAmbigousField(this.model, field);

      return this.makeWhereClause(
        isRelation ? `$${safeField}$` : safeField,
        safeField,
        operator,
        value,
        qualifyColumns,
      );
    }

    throw new Error('Invalid ConditionTree.');
  }

  getIncludeFromProjection(
    attrProjection: Projection,
    tableProjection: Projection = new Projection(),
  ): IncludeOptions[] {
    const projection = attrProjection.union(tableProjection);

    return Object.keys(projection.relations).map(name => {
      const relAttrProjection = attrProjection.relations[name] ?? new Projection();
      const relTableProjection = tableProjection.relations[name] ?? new Projection();

      return {
        association: name,
        attributes: relAttrProjection.columns,
        include: this.getIncludeFromProjection(relAttrProjection, relTableProjection),
        // A `defaultScope` on the target makes sequelize mark the include as required, degrading
        // the LEFT OUTER JOIN into an INNER JOIN and dropping parent records from lists and counts.
        required: false,
      };
    });
  }

  getOrderFromSort(sort: Sort): OrderItem[] {
    return (sort ?? []).map(({ field, ascending }): OrderItem => {
      const path = field.split(':') as [string];

      return [...path, ascending ? 'ASC' : 'DESC'];
    });
  }
}
