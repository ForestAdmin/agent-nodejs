import type { ExportOptions, LiveQueryOptions, RecordId, SelectOptions } from '../types';
import type {
  ActionEndpointsByCollection,
  ActionExecuteOptions,
  ActionExecuteResult,
  BaseActionContext,
} from './action';
import type { RelationOptions } from './relation';
import type { ActivityLogCallOptions } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request-creator';
import type HttpRequester from '../http-requester';
import type { AgentSchema } from '../schema/agent-schema';
import type {
  ActivityLogStatus,
  ActivityLogger,
  ForestSchemaAction,
} from '@forestadmin/forestadmin-client';
import type { WriteStream } from 'fs';

import Action from './action';
import CollectionChart from './collection-chart';
import Relation from './relation';
import Segment from './segment';
import FieldFormStates from '../action-fields/field-form-states';
import { assertActionValuesExecutable } from '../action-fields/form-description';
import runLogged from '../activity-log';
import { isApprovalRequested } from '../approval-requested';
import toCount from '../count-response';
import {
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  AgentCallError,
  ApprovalRequestCreationError,
} from '../errors';
import QuerySerializer, { hasFilters, searchOf } from '../query-serializer';
import serializeRecordId from '../record-id';

export type ActionForm = Omit<Action, 'execute'>;

export type ExecuteActionOptions = ActionExecuteOptions & {
  fill?: (form: ActionForm) => Promise<void>;
};

export interface ActionHandle {
  load(): Promise<ActionForm>;
  execute(
    options?: ExecuteActionOptions,
    activityLog?: ActivityLogCallOptions,
  ): Promise<ActionExecuteResult>;
}

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

function serializeActionIds(context?: BaseActionContext): string[] {
  return (context?.recordIds ?? [context?.recordId])
    .filter((id): id is RecordId => id !== undefined && id !== null && id !== '')
    .map(serializeRecordId);
}

function isApprovalOutcome(error: unknown): boolean {
  return (
    error instanceof ActionRequiresApprovalError || error instanceof ApprovalRequestCreationError
  );
}

function listActionOf(options?: SelectOptions): 'index' | 'search' | 'filter' {
  if (searchOf(options)) return 'search';
  if (hasFilters(options)) return 'filter';

  return 'index';
}

export default class Collection extends CollectionChart {
  protected readonly name: string;
  protected readonly actionEndpoints?: ActionEndpointsByCollection;
  protected readonly createApprovalRequest?: CreateApprovalRequest;
  protected readonly activityLogger?: ActivityLogger;
  protected readonly actionTimeoutMs: number;
  protected readonly schema?: AgentSchema;

  constructor({
    name,
    httpRequester,
    actionEndpoints,
    schema,
    createApprovalRequest,
    activityLogger,
    actionTimeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
  }: {
    name: string;
    httpRequester: HttpRequester;
    actionEndpoints?: ActionEndpointsByCollection;
    schema?: AgentSchema;
    createApprovalRequest?: CreateApprovalRequest;
    activityLogger?: ActivityLogger;
    actionTimeoutMs?: number;
  }) {
    super(name, httpRequester);

    this.name = name;
    this.actionEndpoints = actionEndpoints;
    this.createApprovalRequest = createApprovalRequest;
    this.activityLogger = activityLogger;
    this.actionTimeoutMs = actionTimeoutMs;
    this.schema = schema;
  }

  action(actionName: string, actionContext?: BaseActionContext): ActionHandle {
    return {
      load: () => this.loadAction(actionName, actionContext),
      execute: (options, activityLog) =>
        this.executeAction(actionName, actionContext, options, activityLog),
    };
  }

  private async loadAction(actionName: string, actionContext?: BaseActionContext): Promise<Action> {
    const actionInfo = this.getActionInfo(this.actionEndpoints, this.name, actionName);
    const ids = serializeActionIds(actionContext);

    const fieldsFormStates = new FieldFormStates({
      actionName,
      actionPath: actionInfo.endpoint,
      collectionName: this.name,
      httpRequester: this.httpRequester,
      ids,
      hooks: actionInfo.hooks,
      fallbackFields: actionInfo.fields,
      fallbackLayout: actionInfo.layout,
      timezone: actionContext?.timezone,
      actionId: actionInfo.id,
    });

    const action = new Action({
      collectionName: this.name,
      actionName,
      httpRequester: this.httpRequester,
      actionPath: actionInfo.endpoint,
      fieldsFormStates,
      ids,
      actionId: actionInfo.id,
      createApprovalRequest: this.createApprovalRequest,
      timezone: actionContext?.timezone,
    });

    await fieldsFormStates.loadInitialState();

    return action;
  }

  private async executeAction(
    actionName: string,
    context: BaseActionContext | undefined,
    {
      fill,
      signedApprovalRequest,
      approvalRequestMessage,
      skipApprovalRequest,
    }: ExecuteActionOptions = {},
    activityLog?: ActivityLogCallOptions,
  ): Promise<ActionExecuteResult> {
    const collectionName = this.name;
    const recordIds = serializeActionIds(context);
    let isExecuteSent = false;

    const isOutcomeUnknown = (error: unknown): error is AgentCallError =>
      isExecuteSent && error instanceof AgentCallError && error.mayHaveRun;
    let result: ActionExecuteResult;

    try {
      result = await runLogged(
        this.activityLogger,
        {
          action: 'action',
          collectionName,
          recordIds,
          label: `triggered the action "${actionName}"`,
        },
        async () => {
          const action = await this.loadAction(actionName, context);
          if (fill) await fill(action);
          // The agent runs a signed approval request on its signed values, not on this form's.
          if (!signedApprovalRequest) assertActionValuesExecutable(action);
          isExecuteSent = true;

          return action.execute({
            signedApprovalRequest,
            approvalRequestMessage,
            skipApprovalRequest,
            maxTimeAllowed: this.actionTimeoutMs,
          });
        },
        {
          onLogged: activityLog?.onLogged,
          outcome: {
            ofResult: (executed): ActivityLogStatus =>
              isApprovalRequested(executed) ? 'canceled' : 'completed',
            ofError: error => {
              if (isOutcomeUnknown(error)) return 'pending';

              return isApprovalOutcome(error) ? 'canceled' : 'failed';
            },
          },
        },
      );
    } catch (error) {
      if (isOutcomeUnknown(error)) throw new ActionOutcomeUnknownError(error);
      throw error;
    }

    if (isApprovalRequested(result)) {
      this.activityLogger?.record({
        action: 'createApproval',
        collectionName,
        recordIds,
        label: `requested an approval for the action "${actionName}"`,
      });
    }

    return result;
  }

  segment(name: string): Segment {
    return new Segment(name, this.name, this.httpRequester);
  }

  liveQuerySegment(options: LiveQueryOptions): Segment {
    // there is no name for live query
    return new Segment(undefined, this.name, this.httpRequester, options);
  }

  relation(name: string, parentId: RecordId, options?: string | RelationOptions): Relation {
    const { listedCollection, ...relationOptions } =
      typeof options === 'string' ? { listedCollection: options } : options ?? {};

    return new Relation({
      ...relationOptions,
      listedCollection: listedCollection ?? this.relationTargetOf(name),
      name,
      collectionName: this.name,
      parentId,
      httpRequester: this.httpRequester,
      activityLogger: this.activityLogger,
    });
  }

  private relationTargetOf(name: string): string | undefined {
    const target = this.schema?.collection(this.name).relation(name);

    return target && target.polymorphic === false ? target.target : undefined;
  }

  async search<Data = unknown>(content: string): Promise<Data[]> {
    return this.list({ search: content });
  }

  async list<Data = unknown>(
    options?: SelectOptions,
    activityLog?: ActivityLogCallOptions,
  ): Promise<Data[]> {
    return runLogged(
      this.activityLogger,
      { action: listActionOf(options), collectionName: this.name },
      () => this.fetchList<Data>(options),
      activityLog,
    );
  }

  async listAndCount<Data = unknown>(
    options?: SelectOptions,
    activityLog?: ActivityLogCallOptions,
  ): Promise<{ records: Data[]; totalCount: number | null }> {
    return runLogged(
      this.activityLogger,
      { action: listActionOf(options), collectionName: this.name },
      async () => {
        const [records, totalCount] = await Promise.all([
          this.fetchList<Data>(options),
          this.count(options),
        ]);

        return { records, totalCount };
      },
      activityLog,
    );
  }

  private fetchList<Data>(options?: SelectOptions): Promise<Data[]> {
    return this.httpRequester.query<Data[]>({
      method: 'get',
      path: `/forest/${this.name}`,
      query: QuerySerializer.serialize(options, this.name),
    });
  }

  async exportCsv(stream: WriteStream, options?: ExportOptions): Promise<void> {
    await this.httpRequester.stream({
      path: `/forest/${this.name}.csv`,
      contentType: 'text/csv',
      query: {
        // QuerySerializer.serialize sends fields[collection]=... to filter which fields are returned
        ...QuerySerializer.serialize(options, this.name),
        // header is used separately by the CSV generator to build the first row of the CSV file
        ...(options?.fields && { header: JSON.stringify(options.fields) }),
      },
      stream,
    });
  }

  async count(options?: SelectOptions): Promise<number | null> {
    return toCount(
      await this.httpRequester.query({
        method: 'get',
        path: `/forest/${this.name}/count`,
        query: QuerySerializer.serialize(options, this.name),
        skipDeserialization: true,
      }),
    );
  }

  async capabilities(activityLog?: ActivityLogCallOptions): Promise<{
    fields: { name: string; type: string; operators: string[] }[];
  }> {
    return runLogged(this.activityLogger, null, () => this.fetchCapabilities(), activityLog);
  }

  private async fetchCapabilities(): Promise<{
    fields: { name: string; type: string; operators: string[] }[];
  }> {
    const result = await this.httpRequester.query<{
      collections: {
        name: string;
        fields: { name: string; type: string; operators: string[] }[];
      }[];
    }>({
      method: 'post',
      path: '/forest/_internal/capabilities',
      body: { collectionNames: [this.name] },
    });

    const collection = result.collections.find(c => c.name === this.name);

    if (!collection) {
      throw new Error(
        `Collection "${this.name}" not found in capabilities response. ` +
          `Available: ${result.collections.map(c => c.name).join(', ') || 'none'}`,
      );
    }

    return { fields: collection.fields };
  }

  async delete<Data = unknown>(
    ids: RecordId[],
    activityLog?: ActivityLogCallOptions,
  ): Promise<Data> {
    const serializedIds = ids.map(serializeRecordId);
    const requestBody = {
      data: {
        attributes: { collection_name: this.name, ids: serializedIds },
        type: 'action-requests',
      },
    };

    return runLogged(
      this.activityLogger,
      { action: 'delete', collectionName: this.name, recordIds: serializedIds, label: 'deleted' },
      () =>
        this.httpRequester.query<Data>({
          method: 'delete',
          path: `/forest/${this.name}`,
          body: requestBody,
        }),
      activityLog,
    );
  }

  async create<Data = unknown>(
    attributes: Record<string, unknown>,
    activityLog?: ActivityLogCallOptions,
  ): Promise<Data> {
    const requestBody = { data: { attributes, type: this.name } };

    return runLogged(
      this.activityLogger,
      { action: 'create', collectionName: this.name, label: 'created' },
      () =>
        this.httpRequester.query<Data>({
          method: 'post',
          path: `/forest/${this.name}`,
          body: requestBody,
        }),
      activityLog,
    );
  }

  async update<Data = unknown>(
    id: RecordId,
    attributes: Record<string, unknown>,
    activityLog?: ActivityLogCallOptions,
  ): Promise<Data> {
    const serializedId = serializeRecordId(id);
    const requestBody = { data: { attributes, type: this.name, id: serializedId } };

    return runLogged(
      this.activityLogger,
      { action: 'update', collectionName: this.name, recordIds: [serializedId], label: 'updated' },
      () =>
        this.httpRequester.query<Data>({
          method: 'put',
          path: `/forest/${this.name}/${serializedId}`,
          body: requestBody,
        }),
      activityLog,
    );
  }

  async getOne<Data = unknown>(
    id: RecordId,
    options?: SelectOptions,
    {
      skipDeserialization = false,
      activityLog,
    }: { skipDeserialization?: boolean; activityLog?: ActivityLogCallOptions } = {},
  ): Promise<Data> {
    const serializedId = serializeRecordId(id);

    return runLogged(
      this.activityLogger,
      { action: 'index', collectionName: this.name, recordIds: [serializedId] },
      () =>
        this.httpRequester.query<Data>({
          method: 'get',
          path: `/forest/${this.name}/${serializedId}`,
          query: QuerySerializer.serialize(options, this.name),
          skipDeserialization,
        }),
      activityLog,
    );
  }

  private getActionInfo(
    actionEndpoints: ActionEndpointsByCollection | undefined,
    collectionName: string,
    actionName: string,
  ): Pick<ForestSchemaAction, 'id' | 'endpoint' | 'layout'> &
    Partial<Pick<ForestSchemaAction, 'hooks' | 'fields'>> {
    if (!actionEndpoints) {
      throw new Error(
        `Action ${actionName} cannot run: the client was built without a schema, pass \`schema\` to createRemoteAgentClient`,
      );
    }

    const collection = actionEndpoints[collectionName];
    if (!collection) throw new Error(`Collection ${collectionName} not found in schema`);

    const action = collection[actionName];

    if (!action) {
      throw new Error(`Action ${actionName} not found in collection ${collectionName}`);
    }

    if (!action.endpoint) {
      throw new Error(`Action ${actionName} not found in collection ${collectionName}`);
    }

    return {
      id: action.id,
      endpoint: action.endpoint,
      hooks: action.hooks,
      fields: action.fields,
      layout: action.layout,
    };
  }
}
