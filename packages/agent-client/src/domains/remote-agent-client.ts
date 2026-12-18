import type { ActionEndpointsByCollection } from './action';
import type {
  ApiRouteChartDefinition,
  ChartOptions,
  ChartValue,
  QueryChartDefinition,
} from './stats';
import type { CallLogger } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request';
import type HttpRequester from '../http-requester';
import type { AgentSchema } from '../schema/agent-schema';
import type { RawTreeWithSources } from '@forestadmin/forestadmin-client';

import Chart from './chart';
import Collection from './collection';
import { loadStats, templatedChartBody } from './stats';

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
   * Computes a chart defined by a SQL query. Agents that do not announce `canUseNativeQuery` (v1)
   * answer it on their stats route: pass `nativeQuery: false` for them.
   */
  async queryChart<Definition extends QueryChartDefinition>(
    definition: Definition,
    { nativeQuery = true, ...options }: ChartOptions & { nativeQuery?: boolean } = {},
  ): Promise<ChartValue<Definition['type']>> {
    return loadStats(
      this.httpRequester,
      nativeQuery ? '/forest/_internal/native_query' : '/forest/stats',
      templatedChartBody(definition, options),
    );
  }

  /**
   * Computes a chart served by a route of the agent's own (`apiRoute`). `route` is that route with
   * the page's variables injected, when it holds any; the body keeps the route as declared.
   */
  async apiChart<Definition extends ApiRouteChartDefinition>(
    definition: Definition,
    { route = definition.apiRoute, ...options }: ChartOptions & { route?: string } = {},
  ): Promise<ChartValue<Definition['type']>> {
    return loadStats(this.httpRequester, route, templatedChartBody(definition, options));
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
