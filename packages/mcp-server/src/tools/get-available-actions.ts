import type { Logger } from '../server';
import type { PermissionService, ToolContext } from '../tool-context';
import type { ForestAction, ForestSchema } from '../utils/schema-fetcher';
import type { SelectOptions } from '@forestadmin/agent-client';
import type { RawTreeWithSources } from '@forestadmin/forestadmin-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { AgentHttpError, deserializeRecordId, schemaHelpers } from '@forestadmin/agent-client';
import { z } from 'zod';

import { recordIdSchema } from '../utils/action-helpers';
import buildClient from '../utils/agent-caller';
import { fetchForestSchema, getActionsOfCollection } from '../utils/schema-fetcher';
import toToolError from '../utils/tool-error';
import registerToolWithLogging from '../utils/tool-with-logging';

export const MAX_RECORD_IDS = 100;

type RecordId = string | number;
type Filters = SelectOptions['filters'];
type RemoteCollection = ReturnType<ReturnType<typeof buildClient>['rpcClient']['collection']>;
type ToolExtra = Parameters<typeof buildClient>[0];
type Count = (filters: Filters) => Promise<number | undefined>;

interface GetAvailableActionsArgument {
  collectionName: string;
  recordIds: RecordId[];
}

interface ActionRule {
  name: string;
  isGlobal: boolean;
  condition?: RawTreeWithSources;
}

function createArgumentShape(collectionNames: string[]) {
  return {
    collectionName:
      collectionNames.length > 0 ? z.enum(collectionNames as [string, ...string[]]) : z.string(),
    recordIds: z
      .array(recordIdSchema)
      .min(1)
      .max(MAX_RECORD_IDS)
      .describe(
        'The IDs of the records the actions would run on. ' +
          'A composite primary key uses the packed id form (values joined by "|").',
      ),
  };
}

function userIdOf(authExtra: Record<string, unknown> | undefined): number {
  const userId = authExtra?.userId;

  if (typeof userId !== 'number') {
    throw new Error('Invalid or missing userId in authentication context');
  }

  return userId;
}

function appliesTo(action: ForestAction, recordIds: RecordId[]): boolean {
  return action.type !== 'single' || recordIds.length === 1;
}

async function ruleOf(
  permissionService: PermissionService,
  params: { userId: number; collectionName: string; customActionName: string },
  action: ForestAction,
): Promise<ActionRule | undefined> {
  if (!(await permissionService.canTriggerCustomAction(params))) return undefined;

  return {
    name: action.name,
    isGlobal: action.type === 'global',
    condition: await permissionService.getConditionalTriggerCondition(params),
  };
}

async function rulesOf(
  permissionService: PermissionService,
  userId: number,
  schema: ForestSchema,
  { collectionName, recordIds }: GetAvailableActionsArgument,
): Promise<ActionRule[]> {
  const actions = getActionsOfCollection(schema, collectionName).filter(action =>
    appliesTo(action, recordIds),
  );
  const rules = await Promise.all(
    actions.map(action =>
      ruleOf(permissionService, { userId, collectionName, customActionName: action.name }, action),
    ),
  );

  return rules.filter((rule): rule is ActionRule => rule !== undefined);
}

function toFilters(tree: RawTreeWithSources): Filters {
  if ('aggregator' in tree) {
    return { aggregator: tree.aggregator, conditions: tree.conditions.map(toFilters) } as Filters;
  }

  return { field: tree.field, operator: tree.operator, value: tree.value } as Filters;
}

function compositeIdFilterOf(primaryKeys: string[], recordId: RecordId): Filters {
  const parts = deserializeRecordId(String(recordId));

  if (parts.length !== primaryKeys.length) {
    throw new Error(
      `The record id "${recordId}" does not match the primary key ` +
        `(${primaryKeys.join(', ')}): join its values with "|"`,
    );
  }

  return {
    aggregator: 'And',
    conditions: primaryKeys.map((field, index) => ({
      field,
      operator: 'Equal',
      value: parts[index],
    })),
  };
}

function idsFilterOf(schema: ForestSchema, collectionName: string, recordIds: RecordId[]): Filters {
  const { primaryKeys } = schemaHelpers
    .agentSchemaOf(schema.collections)
    .collection(collectionName);

  if (primaryKeys.length === 0) {
    throw new Error(
      `Cannot check the action conditions of "${collectionName}": it has no primary key`,
    );
  }

  if (primaryKeys.length === 1) return { field: primaryKeys[0], operator: 'In', value: recordIds };

  return {
    aggregator: 'Or',
    conditions: recordIds.map(recordId => compositeIdFilterOf(primaryKeys, recordId)),
  };
}

function isRefusal(error: unknown): error is AgentHttpError {
  return (
    error instanceof AgentHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.kind !== 'overloaded'
  );
}

async function countOrUndetermined(
  collection: RemoteCollection,
  filters: Filters,
  logger: Logger,
): Promise<number | undefined> {
  try {
    const count = await collection.count({ filters });

    if (!Number.isFinite(count)) {
      throw new Error('Cannot check the action conditions: the agent did not return a count');
    }

    return count;
  } catch (error) {
    if (!isRefusal(error)) throw error;

    logger(
      'Warn',
      `getAvailableActions: the agent refused a condition count (HTTP ${error.status}), ` +
        'so the action stays listed and the agent checks it on execution',
    );

    return undefined;
  }
}

function countingWith(collection: RemoteCollection, logger: Logger): Count {
  const counts = new Map<string, Promise<number | undefined>>();

  return filters => {
    const key = JSON.stringify(filters ?? null);
    let count = counts.get(key);

    if (!count) {
      count = countOrUndetermined(collection, filters, logger);
      counts.set(key, count);
    }

    return count;
  };
}

async function isAvailable(
  rule: ActionRule,
  count: Count,
  recordsFilter: () => Filters,
): Promise<boolean> {
  if (!rule.condition) return true;

  const selection = rule.isGlobal ? undefined : recordsFilter();
  const condition = toFilters(rule.condition);
  const [selected, matching] = await Promise.all([
    count(selection),
    count(selection ? { aggregator: 'And', conditions: [selection, condition] } : condition),
  ]);

  return selected === undefined || matching === undefined || matching === selected;
}

async function availableActionsOf(
  ctx: ToolContext,
  options: GetAvailableActionsArgument,
  extra: ToolExtra,
): Promise<string[]> {
  const userId = userIdOf(extra.authInfo?.extra);

  if (!ctx.permissionService) {
    throw new Error('Action permissions are not available on this server');
  }

  const schema = await fetchForestSchema(ctx.forestServerClient);
  const rules = await rulesOf(ctx.permissionService, userId, schema, options);

  if (!rules.some(rule => rule.condition)) return rules.map(rule => rule.name);

  const { rpcClient } = buildClient(extra, ctx, schema);
  const count = countingWith(rpcClient.collection(options.collectionName), ctx.logger);
  const recordsFilter = () => idsFilterOf(schema, options.collectionName, options.recordIds);
  const available = await Promise.all(rules.map(rule => isAvailable(rule, count, recordsFilter)));

  return rules.filter((_, index) => available[index]).map(rule => rule.name);
}

export default function declareGetAvailableActionsTool(
  mcpServer: McpServer,
  ctx: ToolContext,
): string {
  const { logger, collectionNames } = ctx;

  return registerToolWithLogging(
    mcpServer,
    'getAvailableActions',
    {
      annotations: { readOnlyHint: true },
      title: 'List the actions available on records',
      description:
        'Return the names of the actions the user can run right now on all the given records. ' +
        'Call it before proposing or running an action on records, and offer only the actions it returns.',
      inputSchema: createArgumentShape(collectionNames),
    },
    async (options: GetAvailableActionsArgument, extra) => {
      try {
        const actions = await availableActionsOf(ctx, options, extra);

        return { content: [{ type: 'text', text: JSON.stringify({ actions }) }] };
      } catch (error) {
        throw await toToolError(error, { logger });
      }
    },
    logger,
  );
}
