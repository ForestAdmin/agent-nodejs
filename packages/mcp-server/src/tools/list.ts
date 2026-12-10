import type { ToolContext } from '../tool-context';
import type { SplitFields } from '../utils/projection';
import type { ForestSchema } from '../utils/schema-fetcher';
import type { SelectOptions } from '@forestadmin/agent-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { z } from 'zod';

import { recordsResultContent, recordsToolConfig } from '../apps/records-view';
import filterSchema from '../schemas/filter';
import buildClient from '../utils/agent-caller';
import { ignoredFieldsNote, noKnownFieldError, splitKnownFields } from '../utils/projection';
import { fetchForestSchema, getFieldsOfCollection } from '../utils/schema-fetcher';
import toToolError from '../utils/tool-error';
import registerToolWithLogging from '../utils/tool-with-logging';

// Preprocess to handle LLM sending filters as JSON string instead of object
const filtersWithPreprocess = z.preprocess(val => {
  if (typeof val !== 'string') return val;

  try {
    return JSON.parse(val);
  } catch {
    // Return original value to let Zod validation produce a proper error
    return val;
  }
}, filterSchema);

const listArgumentSchema = z.object({
  collectionName: z.string(),
  search: z.string().optional(),
  filters: filtersWithPreprocess
    .describe(
      'Filters to apply on collection. To filter on a relation field, use ":" as separator in the field name, e.g. { "field": "relationName:fieldName", "operator": "Equal", "value": "..." }. One level deep max. For polymorphic relations, filtering via relation:field is not supported and will fail. Instead use two steps: 1) list the target collection to get IDs, 2) filter on the _type and _id fields directly, e.g. { "field": "commentable_type", "operator": "Equal", "value": "Post" }.',
    )
    .optional(),
  sort: z
    .object({
      field: z
        .string()
        .describe(
          'Field to sort by. For relation fields, use ":" as separator, e.g. "relationName:fieldName".',
        ),
      ascending: z.boolean().optional().default(true),
    })
    .optional(),
  shouldSearchInRelation: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether to search also on related collections'),
  fields: z
    .array(z.string())
    .describe(
      'Fields to include in the list. Reduces the amount of data returned. For sub fields, use "@@@" to separate relations, e.g. "relationName@@@fieldName". Use only names returned by describeCollection (on the related collection for sub fields); never guess them.',
    )
    .optional(),
  pagination: z
    .object({
      size: z.number().default(15).optional(),
      number: z.number().default(1).optional(),
    })
    .optional(),
  enableCount: z
    .boolean()
    .optional()
    .default(false)
    .describe('When true, also returns totalCount of matching records'),
});

export type ListArgument = z.infer<typeof listArgumentSchema>;

export function createListArgumentShape(collectionNames: string[]) {
  return {
    ...listArgumentSchema.shape,
    collectionName:
      collectionNames.length > 0 ? z.enum(collectionNames as [string, ...string[]]) : z.string(),
  };
}

const LIST_DESCRIPTION =
  'Retrieve a list of records from the specified collection. Send schema field names; read each value under its `recordKey` when describeCollection publishes one. Never read a field whose `recordKey` is null; project a field listing `sharesRecordKeyWith` without the fields it lists.';

type RpcClient = ReturnType<typeof buildClient>['rpcClient'];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function splitRequestedFields(
  options: ListArgument,
  { forestServerClient, logger }: Pick<ToolContext, 'forestServerClient' | 'logger'>,
  rpcClient: RpcClient,
): Promise<SplitFields> {
  const keepAll = (reason: string, error: unknown): SplitFields => {
    logger(
      'Warn',
      `Keeping every requested field of "${options.collectionName}": ${reason}: ${messageOf(
        error,
      )}`,
    );

    return { known: options.fields, unknown: [] };
  };

  let schema: ForestSchema;

  try {
    schema = await fetchForestSchema(forestServerClient);
  } catch (error) {
    return keepAll('the schema could not be fetched', error);
  }

  try {
    return await splitKnownFields(schema, options.collectionName, options.fields, async name =>
      (await rpcClient.collection(name).capabilities()).fields.map(field => field.name),
    );
  } catch (error) {
    return keepAll("the agent's field list could not be read", error);
  }
}

async function dropUnknownFields(
  options: ListArgument,
  ctx: Pick<ToolContext, 'forestServerClient' | 'logger'>,
  rpcClient: RpcClient,
): Promise<{ listOptions: ListArgument; ignored: string[] }> {
  if (!options.fields?.length) return { listOptions: options, ignored: [] };

  const { known, unknown } = await splitRequestedFields(options, ctx, rpcClient);

  if (unknown.length === 0) return { listOptions: options, ignored: [] };
  if (known.length === 0) throw noKnownFieldError(options.collectionName, unknown);

  return { listOptions: { ...options, fields: known }, ignored: unknown };
}

export default function declareListTool(mcpServer: McpServer, ctx: ToolContext): string {
  const { forestServerClient, logger, collectionNames } = ctx;
  const listArgumentShape = createListArgumentShape(collectionNames);

  return registerToolWithLogging(
    mcpServer,
    'list',
    {
      annotations: { readOnlyHint: true },
      title: 'List records from a collection',
      ...recordsToolConfig(LIST_DESCRIPTION, ctx.recordsView),
      inputSchema: listArgumentShape,
    },
    async (options: ListArgument, extra) => {
      const { rpcClient } = buildClient(extra, ctx);

      const errorEnhancer = async (errorMessage: string) => {
        if (errorMessage?.includes('Invalid sort')) {
          try {
            const fields = getFieldsOfCollection(
              await fetchForestSchema(forestServerClient),
              options.collectionName,
            );

            return `The sort field provided is invalid for this collection. Available fields for the collection ${
              options.collectionName
            } are: ${fields
              .filter(field => field.isSortable)
              .map(field => field.field)
              .join(', ')}.`;
          } catch (schemaError) {
            logger('Debug', `Failed to fetch schema for error enhancement: ${schemaError}`);
          }
        }

        return errorMessage;
      };

      try {
        const { listOptions, ignored } = await dropUnknownFields(options, ctx, rpcClient);
        const collection = rpcClient.collection(options.collectionName);

        const response = listOptions.enableCount
          ? await collection.listAndCount(listOptions as SelectOptions)
          : { records: await collection.list(listOptions as SelectOptions) };
        const content = recordsResultContent(response, ctx.recordsView);

        if (ignored.length === 0) return { content };

        return {
          content: [
            ...content,
            { type: 'text' as const, text: ignoredFieldsNote(options.collectionName, ignored) },
          ],
        };
      } catch (error) {
        throw await toToolError(error, { logger, errorEnhancer });
      }
    },
    logger,
  );
}
