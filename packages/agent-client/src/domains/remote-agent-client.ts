import type { ActionEndpointsByCollection } from './action';
import type {
  ProjectAuditTrailCursor,
  ProjectAuditTrailOptions,
  ProjectAuditTrailPage,
} from './audit-trail';
import type { CallLogger } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request';
import type HttpRequester from '../http-requester';
import type { AgentSchema } from '../schema/agent-schema';
import type { RawTreeWithSources } from '@forestadmin/forestadmin-client';

import {
  assertTimelineSortable,
  auditTrailQuery,
  cursorAlone,
  firstPageFilters,
  isFirstPage,
  readAuditTrail,
  throwProjectAuditTrailFailure,
} from './audit-trail';
import Chart from './chart';
import Collection from './collection';
import runLogged from '../activity-log';

export type SmartActionPermissionsOverride = Partial<{
  triggerEnabled: boolean;
  triggerConditions: RawTreeWithSources;
  approvalRequired: boolean;
  approvalRequiredConditions: RawTreeWithSources;
  userApprovalEnabled: boolean;
  userApprovalConditions: RawTreeWithSources;
  selfApprovalEnabled: boolean;
}>;

export type CollectionPermissionsOverride = Partial<{
  browseEnabled: boolean;
  deleteEnabled: boolean;
  editEnabled: boolean;
  exportEnabled: boolean;
  addEnabled: boolean;
  readEnabled: boolean;
}>;

export type PermissionsOverride = Record<
  string,
  {
    collection: CollectionPermissionsOverride;
    actions: Record<string, SmartActionPermissionsOverride>;
  }
>;

type CollectionName<T> = keyof T & string;

export default class RemoteAgentClient<
  TypingsSchema extends Record<string, unknown> = Record<string, unknown>,
> extends Chart {
  protected actionEndpoints?: ActionEndpointsByCollection;
  readonly schema?: AgentSchema;
  protected createApprovalRequest?: CreateApprovalRequest;
  protected activityLogger?: CallLogger;
  protected actionTimeoutMs?: number;

  private overridePermissions?: (permissions: PermissionsOverride) => Promise<void>;

  constructor(params?: {
    actionEndpoints?: ActionEndpointsByCollection;
    schema?: AgentSchema;
    httpRequester: HttpRequester;
    overridePermissions?: (permissions: PermissionsOverride) => Promise<void>;
    createApprovalRequest?: CreateApprovalRequest;
    activityLogger?: CallLogger;
    actionTimeoutMs?: number;
  }) {
    super();
    if (!params) return;
    this.httpRequester = params.httpRequester;
    this.schema = params.schema;
    this.actionEndpoints = params.actionEndpoints ?? params.schema?.actionEndpoints;
    this.overridePermissions = params.overridePermissions;
    this.createApprovalRequest = params.createApprovalRequest;
    this.activityLogger = params.activityLogger;
    this.actionTimeoutMs = params.actionTimeoutMs;
  }

  async overrideCollectionPermission(
    collectionName: CollectionName<TypingsSchema>,
    permissions: CollectionPermissionsOverride,
  ) {
    await this.overridePermissions?.({
      [collectionName]: {
        collection: permissions,
        actions: {},
      },
    });
  }

  async overrideActionPermission(
    collectionName: CollectionName<TypingsSchema>,
    actionName: string,
    permissions: SmartActionPermissionsOverride,
  ) {
    await this.overridePermissions?.({
      [collectionName]: {
        collection: {},
        actions: {
          [actionName]: permissions,
        },
      },
    });
  }

  async clearPermissionOverride() {
    await this.overridePermissions?.({});
  }

  /**
   * One page of the audit trail of every collection the caller may read whole. Its first page logs
   * the project history as opened, as the admin UI does when it shows it, and again on each refetch.
   */
  async auditTrail(options: ProjectAuditTrailOptions = {}): Promise<ProjectAuditTrailPage> {
    const firstPage = isFirstPage(options);
    const cursor: ProjectAuditTrailCursor = firstPage
      ? { position: {}, pageSize: options.pageSize, filters: firstPageFilters(options) }
      : cursorAlone(options);

    await assertTimelineSortable(this.httpRequester, cursor.filters.sort);

    const read = () => this.readAuditTrailPage(cursor);

    if (!firstPage) return read();

    return runLogged(this.activityLogger, { action: 'openProjectHistory' }, read);
  }

  private async readAuditTrailPage({
    position,
    pageSize,
    filters,
  }: ProjectAuditTrailCursor): Promise<ProjectAuditTrailPage> {
    const answer = await this.httpRequester
      .query<unknown>({
        method: 'get',
        path: '/forest/_audit-trail',
        query: {
          ...auditTrailQuery(filters),
          ...(pageSize && { 'page[size]': pageSize }),
          ...(position.after && { after: position.after }),
          ...(position.before && { before: position.before }),
          ...(position.excludeIds?.length && { excludeIds: position.excludeIds.join(',') }),
        },
        skipDeserialization: true,
      })
      .catch(error => throwProjectAuditTrailFailure(this.httpRequester, error));
    const { data, meta } = readAuditTrail(answer);

    return {
      entries: data,
      cursor: meta?.cursor ? { position: meta.cursor, pageSize, filters } : null,
      ...(meta?.availableUsers && { availableUsers: meta.availableUsers }),
    };
  }

  collection(name: CollectionName<TypingsSchema>): Collection {
    return new Collection({
      name,
      httpRequester: this.httpRequester,
      actionEndpoints: this.actionEndpoints,
      schema: this.schema,
      createApprovalRequest: this.createApprovalRequest,
      activityLogger: this.activityLogger,
      actionTimeoutMs: this.actionTimeoutMs,
    });
  }
}
