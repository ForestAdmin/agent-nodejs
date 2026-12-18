import type { ExportOptions, LiveQueryOptions, RecordId, SelectOptions } from '../types';
import type { ActionEndpointsByCollection, BaseActionContext } from './action';
import type {
  RecordAuditTrailCursor,
  RecordAuditTrailOptions,
  RecordAuditTrailPage,
} from './audit-trail';
import type { RelationOptions } from './relation';
import type { CallLogger, CallOptions } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request';
import type HttpRequester from '../http-requester';
import type { AgentSchema } from '../schema/agent-schema';
import type { ForestSchemaAction } from '@forestadmin/forestadmin-client';
import type { WriteStream } from 'fs';

import Action from './action';
import {
  auditTrailQuery,
  cursorAlone,
  firstPageFilters,
  isFirstPage,
  readAuditTrail,
  throwRecordAuditTrailFailure,
} from './audit-trail';
import CollectionChart from './collection-chart';
import Relation from './relation';
import Segment from './segment';
import FieldFormStates from '../action-fields/field-form-states';
import runLogged from '../activity-log';
import toCount from '../count-response';
import { RecordNotFoundError } from '../errors';
import QuerySerializer, { hasFilters, searchOf } from '../query-serializer';
import serializeRecordId from '../record-id';

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

function createdRecordIds(created: unknown): string[] | undefined {
  const id = (created as { id?: unknown } | null | undefined)?.id;

  if (typeof id === 'number' || (typeof id === 'string' && id !== '')) {
    return [serializeRecordId(id)];
  }

  return undefined;
}

function serializeActionIds(context?: BaseActionContext): string[] {
  return (context?.recordIds ?? [context?.recordId])
    .filter((id): id is RecordId => id !== undefined && id !== null && id !== '')
    .map(serializeRecordId);
}

function listActionOf(options?: SelectOptions): 'index' | 'search' | 'filter' {
  if (searchOf(options)) return 'search';
  if (hasFilters(options)) return 'filter';

  return 'index';
}

// The agent sends the authors only on a request that names no page.
const FIRST_PAGE = 1;
const AUDIT_TRAIL_PAGE_SIZE = 20;
const AUDIT_TRAIL_MAX_PAGE_SIZE = 100;

function auditTrailPageSize(asked = AUDIT_TRAIL_PAGE_SIZE): number {
  return Number.isInteger(asked) && asked >= 1
    ? Math.min(asked, AUDIT_TRAIL_MAX_PAGE_SIZE)
    : AUDIT_TRAIL_PAGE_SIZE;
}

export default class Collection extends CollectionChart {
  protected readonly name: string;
  protected readonly actionEndpoints?: ActionEndpointsByCollection;
  protected readonly createApprovalRequest?: CreateApprovalRequest;
  protected readonly activityLogger?: CallLogger;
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
    activityLogger?: CallLogger;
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

  async action(actionName: string, actionContext?: BaseActionContext): Promise<Action> {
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
      activityLogger: this.activityLogger,
      executeTimeoutMs: this.actionTimeoutMs,
    });

    await fieldsFormStates.loadInitialState();

    return action;
  }

  segment(name: string): Segment {
    return new Segment(name, this.name, this.httpRequester, undefined, this.activityLogger);
  }

  liveQuerySegment(options: LiveQueryOptions): Segment {
    // there is no name for live query
    return new Segment(undefined, this.name, this.httpRequester, options, this.activityLogger);
  }

  /** @deprecated Pass `{ listedCollection }` instead of the bare collection name. */
  relation(name: string, parentId: RecordId, listedCollection: string): Relation;
  relation(name: string, parentId: RecordId, options?: RelationOptions): Relation;
  relation(name: string, parentId: RecordId, options?: string | RelationOptions): Relation;
  relation(name: string, parentId: RecordId, options?: string | RelationOptions): Relation {
    const { listedCollection, ...relationOptions } =
      typeof options === 'string' ? { listedCollection: options } : options ?? {};
    const relatedCollection = listedCollection ?? this.relationTargetOf(name);

    return new Relation({
      ...relationOptions,
      listedCollection: relatedCollection,
      relatedPrimaryKeys:
        relatedCollection && this.schema?.collection(relatedCollection).primaryKeys,
      displayName: this.schema?.collection(this.name).displayName(name),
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

  async list<Data = unknown>(options?: SelectOptions, callOptions?: CallOptions): Promise<Data[]> {
    return runLogged(
      this.activityLogger,
      { action: listActionOf(options), collectionName: this.name },
      () => this.fetchList<Data>(options),
      callOptions,
    );
  }

  async listAndCount<Data = unknown>(
    options?: SelectOptions,
    callOptions?: CallOptions,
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
      callOptions,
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
    return runLogged(this.activityLogger, { action: 'export', collectionName: this.name }, () =>
      this.streamCsv(stream, options),
    );
  }

  private async streamCsv(stream: WriteStream, options?: ExportOptions): Promise<void> {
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

  /**
   * One page of a record's audit trail. Its first page logs the history as opened, as the admin UI
   * does when it shows it, and again on each refetch.
   */
  async auditTrail(
    recordId: RecordId,
    options: RecordAuditTrailOptions = {},
  ): Promise<RecordAuditTrailPage> {
    const serializedId = serializeRecordId(recordId);
    const firstPage = isFirstPage(options);
    const cursor: RecordAuditTrailCursor = firstPage
      ? {
          collection: this.name,
          recordId: serializedId,
          pageNumber: FIRST_PAGE,
          pageSize: auditTrailPageSize(options.pageSize),
          filters: firstPageFilters(options),
        }
      : cursorAlone(options);

    if (cursor.collection !== this.name || cursor.recordId !== serializedId) {
      throw new Error('This cursor belongs to another record: read that record with it');
    }

    const read = () => this.readAuditTrailPage(cursor);

    if (!firstPage) return read();

    return runLogged(
      this.activityLogger,
      { action: 'openRecordHistory', collectionName: this.name, recordIds: [serializedId] },
      read,
    );
  }

  private async readAuditTrailPage(cursor: RecordAuditTrailCursor): Promise<RecordAuditTrailPage> {
    const { recordId: serializedId, pageNumber, pageSize, filters } = cursor;
    const answer = await this.httpRequester
      .query<unknown>({
        method: 'get',
        path: `/forest/_audit-trail/${this.name}/${encodeURIComponent(serializedId)}`,
        query: {
          ...auditTrailQuery(filters),
          'page[size]': pageSize,
          ...(pageNumber > FIRST_PAGE && { 'page[number]': pageNumber }),
        },
        skipDeserialization: true,
      })
      .catch(error =>
        throwRecordAuditTrailFailure(
          this.httpRequester,
          error,
          () => new RecordNotFoundError(this.name, serializedId),
        ),
      );
    const { data, meta } = readAuditTrail(answer);
    const read = (pageNumber - FIRST_PAGE) * pageSize + data.length;
    const hasNextPage = meta?.count === undefined ? data.length === pageSize : read < meta.count;

    return {
      entries: data,
      ...(meta?.count !== undefined && { count: meta.count }),
      ...(meta?.availableUsers && { availableUsers: meta.availableUsers }),
      cursor: hasNextPage ? { ...cursor, pageNumber: pageNumber + 1 } : null,
    };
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

  async capabilities(): Promise<{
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

  async delete<Data = unknown>(ids: RecordId[], callOptions?: CallOptions): Promise<Data> {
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
      callOptions,
    );
  }

  async create<Data = unknown>(
    attributes: Record<string, unknown>,
    callOptions?: CallOptions,
  ): Promise<Data> {
    const requestBody = { data: { attributes, type: this.name } };

    return runLogged<Data>(
      this.activityLogger,
      { action: 'create', collectionName: this.name, label: 'created' },
      () =>
        this.httpRequester.query<Data>({
          method: 'post',
          path: `/forest/${this.name}`,
          body: requestBody,
        }),
      { ...callOptions, outcome: { recordIdsOf: createdRecordIds } },
    );
  }

  async update<Data = unknown>(
    id: RecordId,
    attributes: Record<string, unknown>,
    callOptions?: CallOptions,
  ): Promise<Data> {
    const serializedId = serializeRecordId(id);
    const requestBody = { data: { attributes, type: this.name, id: serializedId } };

    return runLogged(
      this.activityLogger,
      { action: 'update', collectionName: this.name, recordIds: [serializedId], label: 'updated' },
      () =>
        this.httpRequester.query<Data>({
          method: 'put',
          path: `/forest/${this.name}/${encodeURIComponent(serializedId)}`,
          body: requestBody,
        }),
      callOptions,
    );
  }

  async getOne<Data = unknown>(
    id: RecordId,
    options?: SelectOptions,
    {
      skipDeserialization = false,
      activityLog,
    }: {
      /** @deprecated Read a relation with `relation(name, id).get()` or `.target()` instead. */
      skipDeserialization?: boolean;
      activityLog?: CallOptions;
    } = {},
  ): Promise<Data> {
    const serializedId = serializeRecordId(id);

    return runLogged(
      this.activityLogger,
      { action: 'index', collectionName: this.name, recordIds: [serializedId] },
      () =>
        this.httpRequester.query<Data>({
          method: 'get',
          path: `/forest/${this.name}/${encodeURIComponent(serializedId)}`,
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
