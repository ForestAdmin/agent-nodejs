import type HttpRequester from '../http-requester';
import type { RecordId } from '../types';
import type { RawTree } from '@forestadmin/forestadmin-client';

import { ChartVariableMissingError, UnexpectedAgentAnswerError } from '../errors';
import serializeRecordId from '../record-id';

type Aggregated = { aggregator: 'Count' | 'Sum'; aggregateFieldName?: string | null };
type Filtered = { filter?: RawTree | null };

/**
 * A chart as the admin UI sends it to the agent (`toJSON({ forAgentApi: true })`), without its
 * collection: the collection it is read on. A field grouped through a relation is named
 * `relation:displayField`, and `filter` is the agent's condition tree.
 */
export type CollectionChartDefinition =
  | ({ type: 'Value' } & Aggregated & Filtered)
  | ({ type: 'Objective'; objective: number } & Aggregated & Filtered)
  | ({ type: 'Pie'; groupByFieldName: string } & Aggregated & Filtered)
  | ({
      type: 'Line';
      groupByFieldName: string;
      timeRange: 'Day' | 'Week' | 'Month' | 'Year';
    } & Aggregated &
      Filtered)
  | ({
      type: 'Leaderboard';
      labelFieldName: string;
      relationshipFieldName: string;
      limit: number;
    } & Aggregated);

export type QueryChartDefinition = {
  type: 'Value' | 'Objective' | 'Pie' | 'Line' | 'Leaderboard';
  query: string;
  connectionName?: string;
};

export type ApiRouteChartDefinition = {
  type: CollectionChartDefinition['type'];
  apiRoute: string;
};

/** A grouped value's key: a record reference comes as the record's fields, as the agent sends them. */
export type ChartKey = string | number | Record<string, unknown>;

export type ChartValue<Type extends string> = {
  Value: { countCurrent: number; countPrevious?: number };
  Objective: { value: number; objective?: number };
  Pie: Array<{ key: ChartKey; value: number }>;
  Line: Array<{ label: string; values: Record<string, number> }>;
  Leaderboard: Array<{ key: ChartKey; value: number }>;
}[Type & CollectionChartDefinition['type']];

export type ChartOptions = {
  /** The record the chart is shown on, which its filters can refer to. */
  recordId?: RecordId;
  /** The values of the page's templating variables, by key (`dropdown1.selectedValue`). */
  contextVariables?: Record<string, unknown>;
};

const CURRENT_USER_VARIABLE_PREFIX = 'currentUser.';
const TEMPLATE_VARIABLE = /{{([\w\s$+,:;=?@#|.^*<>()%!-]+)}}/g;

function serializedRecordId(recordId?: RecordId): string | undefined {
  if (recordId === undefined || recordId === null || recordId === '') return undefined;

  return serializeRecordId(recordId);
}

function variablesTheAgentReads(
  contextVariables: Record<string, unknown> = {},
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(contextVariables).filter(
      ([key]) => !key.startsWith(CURRENT_USER_VARIABLE_PREFIX),
    ),
  );
}

export function templatedChartBody(
  chart: Record<string, unknown>,
  { recordId, contextVariables }: ChartOptions = {},
): Record<string, unknown> {
  const record = serializedRecordId(recordId);

  return {
    ...chart,
    // Agents that template charts read the record from contextVariables, older ones from record_id.
    ...(record && { record_id: record }),
    contextVariables: {
      ...variablesTheAgentReads(contextVariables),
      ...(record && { recordId: record }),
    },
  };
}

export function injectRouteVariables(
  route: string,
  contextVariables: Record<string, unknown> = {},
): string {
  return route.replace(TEMPLATE_VARIABLE, (_, variable: string) => {
    const value = contextVariables[variable];

    if (value === undefined || value === null) throw new ChartVariableMissingError(variable);

    return encodeURIComponent(String(value));
  });
}

export async function loadStats<Value>(
  httpRequester: HttpRequester,
  path: string,
  body: Record<string, unknown>,
): Promise<Value> {
  // Read raw: the deserializer would camelCase the keys of a grouped record (`_id` becomes `Id`).
  const result = await httpRequester.query<{ data?: { attributes?: { value?: Value } } }>({
    method: 'post',
    path,
    body,
    skipDeserialization: true,
  });

  if (result?.data?.attributes?.value === undefined) {
    throw new UnexpectedAgentAnswerError(
      'The agent answered the chart with no value: check its URL and any proxy in front of it.',
    );
  }

  return result.data.attributes.value;
}
