import type { ToolContext } from '../tool-context';
import type { SelectOptions } from '@forestadmin/agent-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { z } from 'zod';

import { recordsResultContent, recordsToolConfig } from '../apps/records-view';
import filterSchema from '../schemas/filter';
import buildClient from '../utils/agent-caller';
import { ignoredFieldsNote, splitKnownFields } from '../utils/projection';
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

async function dropUnknownFields(
  options: ListArgument,
  forestServerClient: ToolContext['forestServerClient'],
  rpcClient: ReturnType<typeof buildClient>['rpcClient'],
): Promise<{ listOptions: ListArgument; ignored: string[] }> {
  if (!options.fields?.length) return { listOptions: options, ignored: [] };

  const schema = await fetchForestSchema(forestServerClient).catch(() => undefined);
  const { known, unknown } = await splitKnownFields(
    schema,
    options.collectionName,
    options.fields,
    async name => {
      const capabilities = await rpcClient.collection(name).capabilities();

      return capabilities.fields.map(field => field.name);
    },
  );

  if (unknown.length === 0) return { listOptions: options, ignored: [] };

  const { fields, ...rest } = options;

  return { listOptions: known.length ? { ...rest, fields: known } : rest, ignored: unknown };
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
        const { listOptions, ignored } = await dropUnknownFields(
          options,
          forestServerClient,
          rpcClient,
        );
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
