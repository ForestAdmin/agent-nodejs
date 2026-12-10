import type { PermissionService, ToolContext } from '../tool-context';
import type { ForestSchema } from '../utils/schema-fetcher';
import type { SelectOptions } from '@forestadmin/agent-client';
import type { RawTreeWithSources } from '@forestadmin/forestadmin-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { schemaHelpers } from '@forestadmin/agent-client';
import { z } from 'zod';

import buildClient from '../utils/agent-caller';
import { fetchForestSchema, getActionsOfCollection } from '../utils/schema-fetcher';
import toToolError from '../utils/tool-error';
import registerToolWithLogging from '../utils/tool-with-logging';

type RecordId = string | number;
type Filters = SelectOptions['filters'];
type RemoteCollection = ReturnType<ReturnType<typeof buildClient>['rpcClient']['collection']>;

interface GetAvailableActionsArgument {
  collectionName: string;
  recordIds: RecordId[];
}

interface ActionRule {
  name: string;
  canTrigger: boolean;
  condition?: RawTreeWithSources;
}

function createArgumentShape(collectionNames: string[]) {
  return {
    collectionName:
      collectionNames.length > 0 ? z.enum(collectionNames as [string, ...string[]]) : z.string(),
    recordIds: z
      .array(z.union([z.string(), z.number()]))
      .describe('The IDs of the records the actions would run on.'),
  };
}

function userIdOf(authExtra: Record<string, unknown> | undefined): number {
  const userId = authExtra?.userId;

  if (typeof userId !== 'number') {
    throw new Error('Invalid or missing userId in authentication context');
  }

  return userId;
}

async function ruleOf(
  permissionService: PermissionService,
  params: { userId: number; collectionName: string; customActionName: string },
): Promise<ActionRule> {
  if (!(await permissionService.canTriggerCustomAction(params))) {
    return { name: params.customActionName, canTrigger: false };
  }

  return {
    name: params.customActionName,
    canTrigger: true,
    condition: await permissionService.getConditionalTriggerCondition(params),
  };
}

function idsFilterOf(schema: ForestSchema, collectionName: string, recordIds: RecordId[]): Filters {
  const { primaryKeys } = schemaHelpers
    .agentSchemaOf(schema.collections)
    .collection(collectionName);

  if (primaryKeys.length !== 1) {
    throw new Error(
      `Cannot check the action conditions of "${collectionName}": it needs exactly one primary key`,
    );
  }

  return { field: primaryKeys[0], operator: 'In', value: recordIds };
}

async function countOf(collection: RemoteCollection, filters: Filters): Promise<number> {
  const count = await collection.count({ filters });

  if (!Number.isFinite(count)) {
    throw new Error('Cannot check the action conditions: the agent did not return a count');
  }

  return count;
}

async function conditionsMatchedByAll(
  collection: RemoteCollection,
  idsFilter: Filters,
  conditions: Map<string, RawTreeWithSources>,
): Promise<Set<string>> {
  const keys = [...conditions.keys()];
  const [recordsCount, ...matchingCounts] = await Promise.all([
    countOf(collection, idsFilter),
    ...keys.map(key =>
      countOf(collection, {
        aggregator: 'And',
        conditions: [idsFilter, conditions.get(key) as Filters],
      }),
    ),
  ]);

  return new Set(keys.filter((_, index) => matchingCounts[index] === recordsCount));
}

export default function declareGetAvailableActionsTool(
  mcpServer: McpServer,
  ctx: ToolContext,
): string {
  const { forestServerClient, logger, collectionNames } = ctx;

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
        const userId = userIdOf(extra.authInfo?.extra);

        if (!ctx.permissionService) {
          throw new Error('Action permissions are not available on this server');
        }

        const schema = await fetchForestSchema(forestServerClient);
        const rules = await Promise.all(
          getActionsOfCollection(schema, options.collectionName).map(action =>
            ruleOf(ctx.permissionService, {
              userId,
              collectionName: options.collectionName,
              customActionName: action.name,
            }),
          ),
        );
        const conditions = new Map(
          rules
            .filter(rule => rule.canTrigger && rule.condition)
            .map(rule => [JSON.stringify(rule.condition), rule.condition]),
        );
        let matched = new Set<string>();

        if (conditions.size > 0) {
          const { rpcClient } = buildClient(extra, ctx, schema);

          matched = await conditionsMatchedByAll(
            rpcClient.collection(options.collectionName),
            idsFilterOf(schema, options.collectionName, options.recordIds),
            conditions,
          );
        }

        const actions = rules
          .filter(
            rule =>
              rule.canTrigger && (!rule.condition || matched.has(JSON.stringify(rule.condition))),
          )
          .map(rule => rule.name);

        return { content: [{ type: 'text', text: JSON.stringify({ actions }) }] };
      } catch (error) {
        throw await toToolError(error, { logger });
      }
    },
    logger,
  );
}
