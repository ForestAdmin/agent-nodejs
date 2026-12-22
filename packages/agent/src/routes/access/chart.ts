import type {
  Caller,
  Collection,
  ConditionTreeBranch,
  DateOperation,
  Filter,
} from '@forestadmin/datasource-toolkit';
import type {
  Chart,
  LeaderboardChart,
  LineChart,
  ObjectiveChart,
  PieChart,
  ValueChart,
} from '@forestadmin/forestadmin-client';
import type Router from '@koa/router';
import type { Context } from 'koa';

import {
  Aggregation,
  CollectionUtils,
  ConditionTreeFactory,
  ConditionTreeLeaf,
  FilterFactory,
  Projection,
  SchemaUtils,
  ValidationError,
} from '@forestadmin/datasource-toolkit';
import { ChartType } from '@forestadmin/forestadmin-client';
import { DateTime } from 'luxon';
import { v1 as uuidv1 } from 'uuid';

import ContextFilterFactory from '../../utils/context-filter-factory';
import FieldPathUtils from '../../utils/field-path';
import QueryStringParser from '../../utils/query-string';
import CollectionRoute from '../collection-route';

export default class ChartRoute extends CollectionRoute {
  private static readonly formats: Record<DateOperation, string> = {
    Day: 'dd/MM/yyyy',
    Week: "'W'W-kkkk",
    Month: 'MMM yy',
    Quarter: "'Q'q-yyyy",
    Year: 'yyyy',
  };

  setupRoutes(router: Router): void {
    router.post(`/stats/${this.collectionUrlSlug}`, this.handleChart.bind(this));
  }

  async handleChart(context: Context) {
    await this.services.authorization.assertCanExecuteChart(context);

    context.response.body = {
      data: {
        id: uuidv1(),
        type: 'stats',
        attributes: { value: await this.makeChart(context) },
      },
    };
  }

  private async makeChart(context: Context) {
    const chartRequest = context.request.body as Chart;
    const { renderingId, id: userId } = <Caller>context.state.user;

    context.request.body = await this.services.chartHandler.getChartWithContextInjected({
      userId,
      renderingId,
      chartRequest,
    });

    await this.services.authorization.assertCanReadQueryFields(context, this.collection, [
      'filter',
      'search',
    ]);

    switch (chartRequest.type) {
      case ChartType.Value:
        return this.makeValueChart(context);
      case ChartType.Leaderboard:
        return this.makeLeaderboardChart(context);
      case ChartType.Objective:
        return this.makeObjectiveChart(context);
      case ChartType.Pie:
        return this.makePieChart(context);
      case ChartType.Line:
        return this.makeLineChart(context);
      default:
        throw new ValidationError(`Invalid Chart type "${chartRequest.type}"`);
    }
  }

  private async makeValueChart(
    context: Context,
  ): Promise<{ countCurrent: number; countPrevious?: number }> {
    const caller = QueryStringParser.parseCaller(context);
    const result = {
      countCurrent: await this.computeValue(context, await this.getFilter(context)),
      countPrevious: undefined,
    };

    // Decided on the chart's own filter: the scopes added to it are never shifted in time.
    const chartTree = QueryStringParser.parseConditionTree(this.collection, context);
    const isAndAggregator = (chartTree as ConditionTreeBranch)?.aggregator === 'And';
    const withCountPrevious = chartTree?.someLeaf(leaf => leaf.useIntervalOperator);

    if (withCountPrevious && !isAndAggregator) {
      result.countPrevious = await this.computeValue(
        context,
        await this.getFilter(context, caller.timezone),
      );
    }

    return result;
  }

  private async makeObjectiveChart(context: Context): Promise<{ value: number }> {
    return { value: await this.computeValue(context, await this.getFilter(context)) };
  }

  private async makePieChart(context: Context): Promise<Array<{ key: string; value: number }>> {
    const {
      groupByFieldName: groupByField,
      aggregator,
      aggregateFieldName: aggregateField,
    } = <PieChart>context.request.body;

    await this.assertCanReadAggregatedFields(context, this.collection, [
      ['group a chart by', groupByField],
      ['aggregate a chart on', aggregateField],
    ]);

    const rows = await this.collection.aggregate(
      QueryStringParser.parseCaller(context),
      await this.getFilter(context),
      new Aggregation({
        operation: aggregator,
        field: aggregateField,
        groups: [{ field: groupByField }],
      }),
    );

    return rows.map(row => ({
      key: row.group[groupByField] as string,
      value: row.value as number,
    }));
  }

  private async makeLineChart(context: Context): Promise<Array<{ label: string; value: number }>> {
    const {
      aggregator,
      aggregateFieldName: aggregateField,
      groupByFieldName: groupByDateField,
      timeRange,
    } = <LineChart>context.request.body;

    await this.assertCanReadAggregatedFields(context, this.collection, [
      ['group a chart by', groupByDateField],
      ['aggregate a chart on', aggregateField],
    ]);

    const filter = await this.getFilter(context);
    const filterOnlyWithValues = filter.override({
      conditionTree: ConditionTreeFactory.intersect(
        filter.conditionTree,
        new ConditionTreeLeaf(groupByDateField, 'Present'),
      ),
    });
    const rows = await this.collection.aggregate(
      QueryStringParser.parseCaller(context),
      filterOnlyWithValues,
      new Aggregation({
        operation: aggregator,
        field: aggregateField,
        groups: [{ field: groupByDateField, operation: timeRange }],
      }),
    );

    const values = {};
    rows.forEach(row => {
      values[DateTime.fromISO(row.group[groupByDateField] as string).toISODate()] = Number(
        row.value,
      );
    });

    const dates = Object.keys(values).sort((dateA, dateB) => dateA.localeCompare(dateB));
    const last = DateTime.fromISO(dates[dates.length - 1]);

    const dataPoints = [];
    const format = ChartRoute.formats[timeRange];

    for (
      let current = DateTime.fromISO(dates[0]);
      current <= last;
      current = current.plus({ [timeRange]: 1 })
    ) {
      const label = current.toFormat(format);
      const value = values[current.toISODate()] ?? 0;
      dataPoints.push({ label, values: { value } });
    }

    return dataPoints;
  }

  private async makeLeaderboardChart(
    context: Context,
  ): Promise<Array<{ key: string; value: number }>> {
    const body = <LeaderboardChart>context.request.body;
    const field = SchemaUtils.getRelation(
      this.collection.schema,
      body.relationshipFieldName,
      this.collection.name,
    );
    let collection: string;
    let filter: Filter;
    let aggregation: Aggregation;

    if (field?.type === 'OneToMany') {
      const inverse = CollectionUtils.getInverseRelation(
        this.collection,
        body.relationshipFieldName,
      );

      if (inverse) {
        collection = field.foreignCollection;
        filter = await this.intersectScopes(
          context,
          (await this.getFilter(context)).nest(inverse),
          [{ collectionName: field.foreignCollection }],
        );
        aggregation = new Aggregation({
          operation: body.aggregator,
          field: body.aggregateFieldName,
          groups: [{ field: `${inverse}:${body.labelFieldName}` }],
        });
      }
    }

    if (field?.type === 'ManyToMany') {
      const origin = CollectionUtils.getThroughOrigin(this.collection, body.relationshipFieldName);
      const target = CollectionUtils.getThroughTarget(this.collection, body.relationshipFieldName);

      if (origin && target) {
        collection = field.throughCollection;
        filter = await this.intersectScopes(context, (await this.getFilter(context)).nest(origin), [
          { collectionName: field.throughCollection },
          { collectionName: field.foreignCollection, prefix: target },
        ]);
        aggregation = new Aggregation({
          operation: body.aggregator,
          field: body.aggregateFieldName ? `${target}:${body.aggregateFieldName}` : null,
          groups: [{ field: `${origin}:${body.labelFieldName}` }],
        });
      }
    }

    if (collection && filter && aggregation) {
      const aggregatedCollection = this.dataSource.getCollection(collection);

      await this.assertCanReadAggregatedFields(context, aggregatedCollection, [
        ['group a leaderboard by', aggregation.groups[0].field],
        ['aggregate a leaderboard on', aggregation.field],
      ]);

      // A count exposes the cardinality of the relation, which `/relationships/<name>/count` puts
      // behind `browse`. Added with the related-read checks, so it goes away with them.
      if (!aggregation.field && !this.options.skipRelationReadPermissions) {
        await this.services.authorization.assertCanBrowse(context, field.foreignCollection);
      }

      const { rowRestriction } = await this.services.authorization.getRelationScopes(
        context,
        aggregatedCollection,
        new Projection(...[aggregation.groups[0].field, aggregation.field].filter(Boolean)),
      );
      const rows = await aggregatedCollection.aggregate(
        QueryStringParser.parseCaller(context),
        filter.override({
          conditionTree: ConditionTreeFactory.intersect(filter.conditionTree, rowRestriction),
        }),
        aggregation,
        Number(body.limit),
      );

      return rows.map(row => ({
        key: row.group[aggregation.groups[0].field] as string,
        value: row.value as number,
      }));
    }

    throw new ValidationError(
      `Failed to generate leaderboard chart: parameters do not match pre-requisites`,
    );
  }

  private async computeValue(context: Context, filter: Filter): Promise<number> {
    const { aggregator, aggregateFieldName: aggregateField } = <ValueChart | ObjectiveChart>(
      context.request.body
    );
    const aggregation = new Aggregation({ operation: aggregator, field: aggregateField });

    await this.assertCanReadAggregatedFields(context, this.collection, [
      ['aggregate a chart on', aggregateField],
    ]);

    const rows = await this.collection.aggregate(
      QueryStringParser.parseCaller(context),
      filter,
      aggregation,
    );

    return rows.length ? (rows[0].value as number) : 0;
  }

  private async assertCanReadAggregatedFields(
    context: Context,
    pathCollection: Collection,
    fields: Array<[action: string, path: string]>,
  ): Promise<void> {
    await this.services.authorization.assertHoldNoHiddenKeys(
      context,
      pathCollection,
      fields.filter(([, path]) => path).map(([action, path]) => ({ action, path })),
    );
    await this.services.authorization.assertCanReadUsages(
      context,
      this.collection.name,
      fields
        .filter(([, path]) => path)
        .map(([action, path]) => ({
          action,
          path,
          collectionName: FieldPathUtils.getLeafCollection(pathCollection, path).name,
        })),
    );
  }

  /** No record of an aggregation can be redacted afterwards, so each aggregated scope filters. */
  private async intersectScopes(
    context: Context,
    filter: Filter,
    scoped: Array<{ collectionName: string; prefix?: string }>,
  ): Promise<Filter> {
    const scopes = await Promise.all(
      scoped.map(async ({ collectionName, prefix }) => {
        const collection = this.dataSource.getCollection(collectionName);
        const scope = await this.services.authorization.getScopeForRelatedRecords(
          collection,
          context,
        );

        return prefix ? scope?.nest(prefix) : scope;
      }),
    );

    return filter.override({
      conditionTree: ConditionTreeFactory.intersect(filter.conditionTree, ...scopes),
    });
  }

  /** With `previousPeriodTimezone`, the chart's own filter is shifted to the previous period. */
  private async getFilter(context: Context, previousPeriodTimezone?: string): Promise<Filter> {
    await this.services.authorization.assertCanExecuteLiveQuerySegment(
      context,
      this.collection.name,
    );

    const scope = await this.services.authorization.getScope(this.collection, context);
    const queryScopes = await this.services.authorization.getQueryRelationScopes(
      context,
      this.collection,
      ['filter', 'search'],
    );
    let filter = ContextFilterFactory.build(
      this.collection,
      context,
      scope,
      undefined,
      queryScopes,
    );

    if (previousPeriodTimezone) {
      const chartFilter = filter.override({
        conditionTree: QueryStringParser.parseConditionTree(this.collection, context),
      });
      const previousTree = FilterFactory.getPreviousPeriodFilter(
        chartFilter,
        previousPeriodTimezone,
      ).conditionTree;
      filter = filter.override({
        conditionTree: ContextFilterFactory.restrictTree(previousTree, scope, queryScopes),
      });
    }

    // Rows are grouped and totalled on related records in scope or absent, as lists serve them.
    // A leaderboard names fields of another collection, restricted once it is known.
    const chartFields = ChartRoute.getRowFields(context.request.body as Chart);
    const chartScopes = chartFields.length
      ? await this.services.authorization.getRelationScopes(
          context,
          this.collection,
          new Projection(...chartFields),
        )
      : null;

    return filter.override({
      conditionTree: ConditionTreeFactory.intersect(
        filter.conditionTree,
        chartScopes?.rowRestriction,
      ),
    });
  }

  /** The fields of the charted collection a chart groups or aggregates its rows on. */
  private static getRowFields(chart: Chart): string[] {
    if (chart.type === ChartType.Pie || chart.type === ChartType.Line) {
      const { groupByFieldName, aggregateFieldName } = chart as PieChart | LineChart;

      return [groupByFieldName, aggregateFieldName].filter(Boolean);
    }

    if (chart.type === ChartType.Value || chart.type === ChartType.Objective) {
      return [(chart as ValueChart | ObjectiveChart).aggregateFieldName].filter(Boolean);
    }

    return [];
  }
}
