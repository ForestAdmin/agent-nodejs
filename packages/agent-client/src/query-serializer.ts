import type { SelectOptions } from './types';
import type { PlainFilter, PlainSortClause } from '@forestadmin/datasource-toolkit';

import toWireFilter from './filter-wire-format';

export function searchOf(options?: SelectOptions): string | undefined {
  return options?.search?.trim() || undefined;
}

export function hasFilters(options?: SelectOptions): boolean {
  return !!options?.filters && Object.keys(options.filters).length > 0;
}

/** Whether the agent searches the related collections too: only with a search text to extend. */
export function isSearchExtended(options?: SelectOptions): boolean {
  return !!searchOf(options) && !!options?.shouldSearchInRelation;
}

const RELATION_SEPARATOR = '@@@';

export interface ProjectedField {
  relation?: string;
  field: string;
}

/**
 * The fields a projection names, `relation@@@field` naming one of a relation. Blank entries and
 * those missing either side are left out. The agent splits what it receives on commas, so
 * `relation@@@a,b` names two fields of `relation`.
 */
export function projectedFieldsOf(fields: string[]): ProjectedField[] {
  return fields.flatMap(entry => {
    const separatorIndex = entry.indexOf(RELATION_SEPARATOR);
    const isRelated = separatorIndex !== -1;
    const relation = isRelated ? entry.substring(0, separatorIndex).trim() : undefined;

    if (relation === '') return [];

    return (isRelated ? entry.substring(separatorIndex + RELATION_SEPARATOR.length) : entry)
      .split(',')
      .map(field => field.trim())
      .filter(Boolean)
      .map(field => ({ relation, field }));
  });
}

export default class QuerySerializer {
  static serialize(query: SelectOptions, collectionName: string): Record<string, unknown> {
    if (!query) return {};

    const { fields, sort, filters, pagination, segmentQuery, connectionName, timezone } = query;

    const serialized = {
      search: searchOf(query),
      segmentQuery,
      connectionName,
      timezone,
      sort: QuerySerializer.formatSort(sort),
      filters: QuerySerializer.formatFilters(filters),
      searchExtended: isSearchExtended(query) || undefined,
      'page[size]': pagination?.size,
      'page[number]': pagination?.number,
      ...(fields?.length ? QuerySerializer.formatFields(collectionName, fields) : {}),
    };

    // An undefined `timezone` would erase the default the requester spreads this query over.
    return Object.fromEntries(
      Object.entries(serialized).filter(([, value]) => value !== undefined),
    );
  }

  private static formatSort(sort: PlainSortClause | PlainSortClause[]): string {
    const clauses = Array.isArray(sort) ? sort : [sort].filter(Boolean);
    if (!clauses.length) return undefined;

    return clauses.map(({ field, ascending }) => (ascending ? field : `-${field}`)).join(',');
  }

  private static formatFilters(filters: PlainFilter['conditionTree']): string {
    if (!filters) return undefined;

    return JSON.stringify(toWireFilter(filters));
  }

  private static formatFields(collectionName: string, fields: string[]): Record<string, string> {
    if (!fields) return {};

    const projectionName = `fields[${collectionName}]`;
    const projection: Record<string, string[]> = {
      [projectionName]: [],
    };

    const add = (key: string, name: string) => {
      projection[key] ??= [];
      if (!projection[key].includes(name)) projection[key].push(name);
    };

    projectedFieldsOf(fields).forEach(({ relation, field }) => {
      add(projectionName, relation ?? field);
      if (relation !== undefined) add(`fields[${relation}]`, field);
    });

    // Join per type (`fields[users]=id,name`): an array would serialize as repeated params,
    // which Ruby (Rack) agents collapse to the last value only — dropping every field but one.
    return Object.fromEntries(
      Object.entries(projection).map(([key, values]) => [key, values.join(',')]),
    );
  }
}
