import type { AgentToken } from './http-requester';
import type { SchemaCollection } from './schema/agent-schema';
import type { PlainFilter, PlainSortClause } from '@forestadmin/datasource-toolkit';

export type RecordId = string | number | Array<string | number>;

export type BaseOptions = {
  filters?: PlainFilter['conditionTree']; // Filters to apply to the query
  sort?: PlainSortClause | PlainSortClause[]; // Sort clause for the query
  search?: string; // Search term for the query
  fields?: string[]; // Fields to include in the response
  shouldSearchInRelation?: boolean; // Whether to search also on related collections
};

export type ExportOptions = BaseOptions & { maxTimeAllowed?: number };

export type LiveQueryOptions = {
  connectionName: string;
  query: string;
};

export type SegmentOptions = BaseOptions & {
  liveQuerySegment?: {
    connectionName: string;
    query: string;
  }; // Optional live query segment
};

export type SelectOptions = BaseOptions & {
  pagination?: {
    size?: number; // number of items per page
    number?: number; // current page number
  };
  segmentQuery?: string; // SQL query for live query segments
  connectionName?: string; // Connection name for live query segments
  timezone?: string; // Time zone of this call, overriding the client default
};

/** A file for a File action field. A Node `Buffer` is a `Uint8Array`, so both runtimes fit. */
export type File = {
  mimeType: string;
  buffer: Uint8Array;
  name: string;
  charset?: string;
};

export type ClientOptions = {
  schema?: readonly SchemaCollection[];
  token?: AgentToken;
  timeoutMs?: number;
  actionTimeoutMs?: number;
  /** Default timezone sent on every agent request. Defaults to `Europe/Paris`. */
  timezone?: string;
};
