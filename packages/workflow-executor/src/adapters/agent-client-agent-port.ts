import type {
  ActionForm,
  AgentAudit,
  AgentPort,
  ExecuteActionQuery,
  ExecuteActionResult,
  GetActionFormInfoQuery,
  GetActionFormQuery,
  GetRecordQuery,
  GetRelatedDataQuery,
  GetRelatedRecordIdQuery,
  GetSingleRelatedDataQuery,
  Id,
  ResolvePolymorphicTypeQuery,
  UpdateRecordQuery,
} from '../ports/agent-port';
import type SchemaCache from '../schema-cache';
import type { StepUser } from '../types/execution-context';
import type { CollectionSchema, RecordData, RecordId } from '../types/validated/collection';
import type {
  ActionExecuteResult,
  RemoteAgentClient,
  SchemaAction,
  SchemaCollection,
  SelectOptions,
} from '@forestadmin/agent-client';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import {
  ActionOutcomeUnknownError,
  AgentHttpError,
  ActionFormValidationError as ClientActionFormValidationError,
  ActionRequiresApprovalError as ClientActionRequiresApprovalError,
  ApprovalRequestCreationError as ClientApprovalRequestCreationError,
  RecordNotFoundError as ClientRecordNotFoundError,
  UnknownActionFieldError,
  createRemoteAgentClient,
  isApprovalRequested,
  schemaHelpers,
} from '@forestadmin/agent-client';
import { ActivityLogBlockedError } from '@forestadmin/forestadmin-client';

import { agentPortError, flattenAgentMessage } from './agent-errors';
import { mintStepToken } from './step-user';
import {
  ActionFormValidationError,
  ActionMayHaveRunError,
  ActionRequiresApprovalError,
  ActivityLogCreationError,
  AgentProbeError,
  ApprovalRequestCreationError,
  RecordNotFoundError,
  WorkflowExecutorError,
  extractErrorMessage,
} from '../errors';
import { deserializeRecordId, serializeRecordId } from '../record-id';

// agent-client keeps the agent's own wording as the message only when the body had one; otherwise
// the message is its generic fallback and unstructuredCause holds the raw response.
function backendRefusalMessage(cause: unknown): string | undefined {
  let detail: string | undefined;

  if (cause instanceof ClientActionFormValidationError) {
    detail = cause.unstructuredCause ? undefined : cause.message;
  } else if (cause instanceof AgentHttpError) {
    detail = cause.detail;
  }

  return detail ? flattenAgentMessage(detail) : undefined;
}

// Re-wrap agent-client's semantic action error into the executor's domain error (carries userMessage
// + drives the step fallback). Anything else stays raw → AgentPortError = step error.
function mapActionExecutionError(action: string, cause: unknown): unknown {
  if (cause instanceof ClientActionRequiresApprovalError) {
    return new ActionRequiresApprovalError(action, cause.roleIdsAllowedToApprove);
  }

  if (cause instanceof ClientActionFormValidationError) {
    return new ActionFormValidationError(action, cause, backendRefusalMessage(cause));
  }

  if (cause instanceof ClientApprovalRequestCreationError) {
    return new ApprovalRequestCreationError(action, cause);
  }

  if (cause instanceof ActionOutcomeUnknownError) {
    return new ActionMayHaveRunError(action, cause);
  }

  return cause;
}

function restoreFieldNames(
  values: Record<string, unknown>,
  originalFieldNames: string[] | undefined,
): Record<string, unknown> {
  if (!originalFieldNames?.length) return values;

  const camelToOriginal: Record<string, string> = {};

  for (const name of originalFieldNames) {
    camelToOriginal[schemaHelpers.recordKey(name)] = name;
  }

  return Object.fromEntries(Object.entries(values).map(([k, v]) => [camelToOriginal[k] ?? k, v]));
}

// No id for a global action, one for a record, several for a Bulk action run once on all of them.
function toRecordIds(id: RecordId | undefined, ids: RecordId[] | undefined): RecordId[] {
  if (ids) return ids;

  return id?.length ? [id] : [];
}

const RICH_TEXT_WIDGET = 'rich text';

// setFields refuses a value two ways: an unknown field, or the change-hook request it makes rejecting
// it. Anything else is the agent or the caller faltering, and blaming the form would misdirect.
function isRejectedFormValue(cause: unknown): boolean {
  if (cause instanceof UnknownActionFieldError) return true;

  return cause instanceof AgentHttpError && cause.refusesFormValue;
}

type SchemaEntries = [string, CollectionSchema][];

function rethrowNotFound(error: unknown, collection: string, id: RecordId): never {
  if (error instanceof ClientRecordNotFoundError) throw new RecordNotFoundError(collection, id);

  throw error;
}

function sameEntries(a: SchemaEntries, b: SchemaEntries): boolean {
  return (
    a.length === b.length && a.every(([name, schema], i) => b[i][0] === name && b[i][1] === schema)
  );
}

function clientSchemaOf(entries: SchemaEntries): SchemaCollection[] {
  // The executor's schema carries no action id, so the name stands in as smart_action_id.
  return entries.map(([name, schema]) => ({
    name,
    fields: [
      ...schema.primaryKeyFields.map(field => ({ field, isPrimaryKey: true })),
      ...schema.fields
        .filter(field => field.isRelationship && !schema.primaryKeyFields.includes(field.fieldName))
        .map(field => ({ field: field.fieldName, displayName: field.displayName })),
    ],
    actions: schema.actions.map(action => ({
      id: action.name,
      name: action.name,
      endpoint: action.endpoint,
      hooks: action.hooks as SchemaAction['hooks'],
      fields: action.fields as SchemaAction['fields'],
      layout: action.layout as SchemaAction['layout'],
    })),
  }));
}

export default class AgentClientAgentPort implements AgentPort {
  private readonly agentUrl: string;
  private readonly authSecret: string;
  private readonly schemaCache: SchemaCache;
  private readonly schemas = new Map<
    number,
    { entries: SchemaEntries; schema: SchemaCollection[] }
  >();

  // One client per step: keyed by the step's activity logger, or by its user for the calls that
  // are not logged. agent-client derives its schema once per schema array, so the array is shared.
  private readonly clients = new WeakMap<
    ActivityLogger | StepUser,
    { schema: SchemaCollection[]; client: RemoteAgentClient }
  >();

  constructor(params: { agentUrl: string; authSecret: string; schemaCache: SchemaCache }) {
    this.agentUrl = params.agentUrl;
    this.authSecret = params.authSecret;
    this.schemaCache = params.schemaCache;
  }

  async getRecord(
    { collection, id, fields }: GetRecordQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<RecordData> {
    return this.callAgent('getRecord', async () => {
      const client = this.createClient(user, audit);
      // Fetch by id through the agent's by-id route (like update/delete): the recordId is an
      // opaque ordered token and the agent — the only party that knows the primary key column
      // order — does the matching. No primaryKeyFields ordering assumption here.
      let record: Record<string, unknown> | null;

      try {
        record = await client
          .collection(collection)
          .getOne<Record<string, unknown>>(id, { ...(fields?.length && { fields }) });
      } catch (error) {
        if (error instanceof AgentHttpError && error.status === 404) {
          throw new RecordNotFoundError(collection, id);
        }

        throw error;
      }

      // Some agents answer a missing composite-key record with a 200 + empty body instead of 404.
      if (!record || Object.keys(record).length === 0) {
        throw new RecordNotFoundError(collection, id);
      }

      return {
        collectionName: collection,
        recordId: id,
        values: restoreFieldNames(record, fields),
      };
    });
  }

  async updateRecord(
    { collection, id, values }: UpdateRecordQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<RecordData> {
    return this.callAgent('updateRecord', async () => {
      const client = this.createClient(user, audit);
      const updatedRecord = await client
        .collection(collection)
        .update<Record<string, unknown>>(id, values, audit);

      return {
        collectionName: collection,
        recordId: id,
        values: restoreFieldNames(updatedRecord, Object.keys(values)),
      };
    });
  }

  async getRelatedData(
    { collection, id, relation, relatedSchema, limit, fields, filters }: GetRelatedDataQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<RecordData[]> {
    return this.callAgent('getRelatedData', async () => {
      const client = this.createClient(user, audit);
      const rows = await client
        .collection(collection)
        .relation(relation, id, { listedCollection: relatedSchema.collectionName })
        .list<Record<string, unknown>>(
          {
            ...(limit !== null && { pagination: { size: limit, number: 1 } }),
            ...(fields?.length && { fields }),
            ...(filters !== undefined && { filters: filters as SelectOptions['filters'] }),
          },
          audit,
        );

      return rows.map(row => {
        const restored = restoreFieldNames(
          row,
          relatedSchema.fields.map(f => f.fieldName),
        );

        // For composite PKs, rebuilding the id from primaryKeyFields assumes the schema's
        // (alphabetical) order matches the agent's column order — it may not, which would
        // mis-pair the key. Use the agent's opaque record id (pipe-joined when composite),
        // like getSingleRelatedData, so it round-trips through the by-id route.
        const recordId =
          relatedSchema.primaryKeyFields.length > 1
            ? deserializeRecordId(String(row.id))
            : relatedSchema.primaryKeyFields.map(f => restored[f] as string | number);

        return {
          collectionName: relatedSchema.collectionName,
          recordId,
          values: restored,
        };
      });
    });
  }

  async getSingleRelatedData(
    { collection, id, relation, relatedSchema, fields }: GetSingleRelatedDataQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<RecordData | null> {
    // Refused here, before any call, so an id the agent would misread fails with the step's own error.
    serializeRecordId(id);

    return this.callAgent('getSingleRelatedData', async () => {
      const { collectionName, primaryKeyFields } = relatedSchema;
      const projection = fields?.length ? fields : [primaryKeyFields[0]];
      const related = await this.createClient(user, audit, relatedSchema)
        .collection(collection)
        .relation(relation, id, { listedCollection: collectionName })
        .get({ fields: projection })
        .catch(error => rethrowNotFound(error, collection, id));

      return (
        related && {
          collectionName: related.collection,
          recordId: related.id,
          values: restoreFieldNames(related.values, projection),
        }
      );
    });
  }

  async getRelatedRecordId(
    { collection, id, relation, relatedSchema }: GetRelatedRecordIdQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<Id[] | null> {
    serializeRecordId(id);

    return this.callAgent('getRelatedRecordId', async () => {
      const { collectionName, primaryKeyFields } = relatedSchema;
      const target = await this.createClient(user, audit, relatedSchema)
        .collection(collection)
        .relation(relation, id, { listedCollection: collectionName })
        .target(primaryKeyFields[0])
        .catch(error => rethrowNotFound(error, collection, id));

      if (!target) return null;

      // A pipe in a single-key value is data, not packing.
      return primaryKeyFields.length > 1 ? deserializeRecordId(target.id) : [target.id];
    });
  }

  async executeAction(
    {
      collection,
      action,
      id,
      ids,
      values,
      approvalMessage,
      skipApprovalRequest,
    }: ExecuteActionQuery,
    user: StepUser,
    audit?: AgentAudit,
  ): Promise<ExecuteActionResult> {
    return this.callAgent('executeAction', async () => {
      const client = this.createClient(user, audit);
      const form = await client
        .collection(collection)
        .action(action, { recordIds: toRecordIds(id, ids) });

      if (values) {
        try {
          await form.setFields(values);
        } catch (cause) {
          if (isRejectedFormValue(cause)) {
            throw new ActionFormValidationError(action, cause, backendRefusalMessage(cause));
          }

          throw cause;
        }
      }

      let executeResult: ActionExecuteResult;

      try {
        executeResult = await form.execute(
          { approvalRequestMessage: approvalMessage, skipApprovalRequest },
          { beforeCall: audit?.beforeCall },
        );
      } catch (cause) {
        throw mapActionExecutionError(action, cause);
      }

      return isApprovalRequested(executeResult) ? executeResult : { result: executeResult };
    });
  }

  async getActionFormInfo(
    { collection, action, id }: GetActionFormInfoQuery,
    user: StepUser,
  ): Promise<{ hasForm: boolean }> {
    return this.callAgent('getActionFormInfo', async () => {
      const client = this.createClient(user);
      const act = await client.collection(collection).action(action, { recordIds: [id] });

      return { hasForm: act.getFields().length > 0 };
    });
  }

  async getActionForm(
    { collection, action, id, ids, values }: GetActionFormQuery,
    user: StepUser,
  ): Promise<ActionForm> {
    return this.callAgent('getActionForm', async () => {
      const client = this.createClient(user);
      const act = await client
        .collection(collection)
        .action(action, { recordIds: toRecordIds(id, ids) });

      // Soft-apply so dependent fields are revealed by change hooks; unknown fields (dropped by a
      // prior hook) come back in skippedFields rather than throwing (mirrors MCP get-action-form).
      const skippedFields = values ? await act.tryToSetFields(values) : [];

      const { fields, requiredFields, invalidValues, canExecute } = act.describeForm();

      return {
        fields: fields.map(
          ({ name, type, value, isRequired, description, widget, enumValues, allowedValues }) => ({
            name,
            type,
            value,
            isRequired,
            ...(description ? { description } : {}),
            ...(widget === RICH_TEXT_WIDGET ? { isRichText: true } : {}),
            ...(enumValues !== undefined ? { enumValues: enumValues ?? undefined } : {}),
            ...(allowedValues ? { allowedValues } : {}),
          }),
        ),
        canExecute,
        requiredFields,
        invalidValues,
        skippedFields,
      };
    });
  }

  private async callAgent<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (cause) {
      if (cause instanceof WorkflowExecutorError) throw cause;
      if (cause instanceof ActivityLogBlockedError) throw new ActivityLogCreationError(cause);
      throw agentPortError(operation, cause);
    }
  }

  private mintToken(user: StepUser): string {
    return mintStepToken(user, this.authSecret);
  }

  private createClient(
    user: StepUser,
    audit?: AgentAudit,
    relatedSchema?: CollectionSchema,
  ): RemoteAgentClient {
    const activityLogger = audit?.activityLogger;
    const schema = this.clientSchemaOf(user.renderingId, relatedSchema);
    const held = this.clients.get(activityLogger ?? user);

    if (held?.schema === schema) return held.client;

    const client = createRemoteAgentClient({
      agent: { url: this.agentUrl },
      token: () => this.mintToken(user),
      schema,
      activityLogger,
    });
    this.clients.set(activityLogger ?? user, { schema, client });

    return client;
  }

  async resolvePolymorphicType(
    { collection, id, relation }: ResolvePolymorphicTypeQuery,
    user: StepUser,
  ): Promise<{ type: string; id: string } | null> {
    return this.callAgent('resolvePolymorphicType', async () => {
      const target = await this.createClient(user)
        .collection(collection)
        .relation(relation, id)
        .target()
        .catch(error => rethrowNotFound(error, collection, id));

      return target?.type ? { type: target.type, id: target.id } : null;
    });
  }

  // Hits GET /forest/ (public, no auth required across all agent versions). A 4xx here means
  // the URL points to something that isn't a Forest agent. JWT is validated naturally on first step.
  async probe(): Promise<void> {
    const url = `${this.agentUrl.replace(/\/+$/, '')}/forest/`;

    let response: Response;

    try {
      response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(5_000) });
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      const reason = isTimeout ? 'timeout after 5000ms' : extractErrorMessage(error);
      throw new AgentProbeError(`cannot reach ${this.agentUrl} (${reason})`, { cause: error });
    }

    if (!response.ok) {
      throw new AgentProbeError(
        `${this.agentUrl} responded with ${response.status} ${response.statusText}`,
      );
    }
  }

  // Rebuilt only when the rendering's cached schemas changed, a collection resolved mid-step
  // included: a client built on an older array would not know that collection's actions.
  // The collection a call reads stays in it even when its cache entry expired since it was read.
  private clientSchemaOf(
    renderingId: number,
    relatedSchema?: CollectionSchema,
  ): SchemaCollection[] {
    const entries: SchemaEntries = [...this.schemaCache.entriesForRendering(renderingId)];

    if (relatedSchema && !entries.some(([name]) => name === relatedSchema.collectionName)) {
      entries.push([relatedSchema.collectionName, relatedSchema]);
    }

    const held = this.schemas.get(renderingId);

    if (held && sameEntries(held.entries, entries)) return held.schema;

    const schema = clientSchemaOf(entries);
    this.schemas.set(renderingId, { entries, schema });

    return schema;
  }
}
