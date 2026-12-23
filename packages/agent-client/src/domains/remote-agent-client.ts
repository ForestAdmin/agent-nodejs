import type { ActionEndpointsByCollection } from './action';
import type {
  ApiRouteChartDefinition,
  ChartOptions,
  ChartValue,
  QueryChartDefinition,
  QueryChartValue,
} from './stats';
import type { CallLogger } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request';
import type HttpRequester from '../http-requester';
import type { AgentSchema } from '../schema/agent-schema';
import type { RawTreeWithSources } from '@forestadmin/forestadmin-client';

import { EndUserRefusedError } from '../errors';
import Chart from './chart';
import Collection from './collection';
import ProjectAuditTrail from './project-audit-trail';
import { injectRouteVariables, loadQueryStats, loadStats, templatedChartBody } from './stats';
import agentCapabilitiesOf from '../agent-capabilities';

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

  /** The audit trail of every collection the caller may read whole. */
  auditTrail(): ProjectAuditTrail {
    return new ProjectAuditTrail({
      httpRequester: this.httpRequester,
      activityLogger: this.activityLogger,
    });
  }

  async queryChart<Definition extends QueryChartDefinition>(
    definition: Definition,
    options?: ChartOptions,
  ): Promise<QueryChartValue<Definition['type']>> {
    const { nativeQuery } = await agentCapabilitiesOf(this.httpRequester);

    return loadQueryStats(
      this.httpRequester,
      nativeQuery ? '/forest/_internal/native_query' : '/forest/stats',
      templatedChartBody(definition, options),
      definition.type,
    );
  }

  async apiChart<Definition extends ApiRouteChartDefinition>(
    definition: Definition,
    options?: ChartOptions,
  ): Promise<ChartValue<Definition['type']>> {
    return loadStats(
      this.httpRequester,
      injectRouteVariables(definition.apiRoute, options?.contextVariables),
      templatedChartBody(definition, options),
    );
  }

  /**
   * Resolves when the agent applies end-user scopes from its token (`resolvesEndUserScopes`), and
   * throws `EndUserRefusedError` otherwise: an agent without the flag, without the route, or that
   * cannot be reached would serve an end user with the service account's whole reach.
   */
  async assertResolvesEndUserScopes(): Promise<void> {
    let answer: { agentCapabilities?: { resolvesEndUserScopes?: unknown } } | undefined;

    try {
      answer = await this.httpRequester.query({
        method: 'post',
        path: '/forest/_internal/capabilities',
        body: { collectionNames: [] },
      });
    } catch (error) {
      throw Object.assign(new EndUserRefusedError('agent-cannot-enforce'), { cause: error });
    }

    if (answer?.agentCapabilities?.resolvesEndUserScopes !== true) {
      throw new EndUserRefusedError('agent-cannot-enforce');
    }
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
