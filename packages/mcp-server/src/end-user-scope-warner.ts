import type { ForestServerClient } from './http-client';
import type { Logger } from './server';
import type { EndUserRead } from '@forestadmin/agent-client';

import { EndUserScopeWarner as ReadScopeWarner } from '@forestadmin/agent-client';

import { fetchForestSchema } from './utils/schema-fetcher';

const RELATION_TOOLS = new Set(['listRelated', 'associate', 'dissociate']);
// The tools taking list arguments: fields, filters, sort and search.
const LISTING_TOOLS = new Set(['list', 'listRelated']);
// The agent answers an update with the record and the columns of every to-one relation.
const RETURNS_TO_ONE_TOOLS = new Set(['update']);

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

function readOf({ name, arguments: args }: ToolCall): EndUserRead | undefined {
  const { collectionName, relationName, fields, filters, sort, search, shouldSearchInRelation } =
    args;

  if (typeof collectionName !== 'string') return undefined;

  const target = {
    operation: name,
    collection: collectionName,
    ...(RELATION_TOOLS.has(name) && typeof relationName === 'string' && { relation: relationName }),
  };

  if (LISTING_TOOLS.has(name)) {
    const projection = Array.isArray(fields) ? fields : 'to-one';

    return { ...target, projection, filters, sort, search, shouldSearchInRelation };
  }

  return { ...target, projection: RETURNS_TO_ONE_TOOLS.has(name) ? 'to-one' : 'none' };
}

/** Warns about the collections a tool call made for an end user reads, as agent-client tells. */
export default class EndUserScopeWarner {
  private readonly warner: ReadScopeWarner;

  constructor({
    forestServerClient,
    ...options
  }: {
    envSecret: string;
    forestServerUrl: string;
    forestServerClient: ForestServerClient;
    logger: Logger;
    now?: () => number;
  }) {
    this.warner = new ReadScopeWarner({
      ...options,
      fetchCollections: async () => (await fetchForestSchema(forestServerClient)).collections,
    });
  }

  async warnForToolCall(renderingId: number, call: ToolCall): Promise<void> {
    const read = readOf(call);

    if (read) await this.warner.warnForRead(renderingId, read);
  }
}
