import type { ForestAdminClient, ForestAdminClientOptions } from './types';

import buildApplicationServices from './build-application-services';
import ForestAdminClientWithCache from './forest-admin-client-with-cache';
import ForestHttpApi from './permissions/forest-http-api';

export { default as JTWTokenExpiredError } from './permissions/errors/jwt-token-expired-error';
export { default as JTWUnableToVerifyError } from './permissions/errors/jwt-unable-to-verify-error';
export { default as ChainedSQLQueryError } from './permissions/errors/chained-sql-query-error';
export { default as EmptySQLQueryError } from './permissions/errors/empty-sql-query-error';
export { default as NonSelectSQLQueryError } from './permissions/errors/non-select-sql-query-error';
export {
  ForestAdminClientOptions,
  Logger,
  LoggerLevel,
  ForestAdminClient,
  ChartHandlerInterface,
  ContextVariablesInstantiatorInterface,
  RawTree,
  RawTreeWithSources,
  ForestAdminServerInterface,
  // MCP-specific types
  ForestSchemaField,
  ForestSchemaAction,
  ForestSchemaCollection,
  ForestSchemaMeta,
  ForestSchemaWithMeta,
  ActivityLogResponse,
  ActivityLogAction,
  ActivityLogType,
  ActivityLogWorkflow,
  CreateActivityLogParams,
  UpdateActivityLogStatusParams,
  McpWorkflow,
  McpWorkflowLookup,
  ListMcpWorkflowsParams,
  GetMcpWorkflowByIdParams,
  TriggerMcpWorkflowParams,
  GetMcpWorkflowRunParams,
  WorkflowRunState,
  WorkflowRunEngine,
  WorkflowRunTriggerType,
  WorkflowStepType,
  WorkflowTaskType,
  WorkflowStepOutgoing,
  WorkflowStepDefinition,
  WorkflowHistoryStepContext,
  WorkflowHistoryStep,
  HydratedWorkflowRun,
  WorkflowRunTriggerResult,
  // Service interfaces for MCP
  ActivityLogsServiceInterface,
  WorkflowsServiceInterface,
  SchemaServiceInterface,
} from './types';
export { IpWhitelistConfiguration } from './ip-whitelist/types';

// These types are used for the agent-generator package
export {
  CollectionActionEvent,
  CustomActionEvent,
  EnvironmentPermissionsV4,
  RenderingPermissionV4,
  UserPermissionV4,
} from './permissions/types';
export { UserInfo } from './auth/types';

export { default as generateActionsFromPermissions } from './permissions/generate-actions-from-permissions';
export {
  ActionPermission,
  ActionPermissions,
} from './permissions/generate-actions-from-permissions';
export { default as isActionAllowedForRole } from './permissions/is-action-allowed-for-role';
export {
  generateCollectionActionIdentifier,
  generateCustomActionIdentifier,
} from './permissions/generate-action-identifier';

export default function createForestAdminClient(
  options: ForestAdminClientOptions,
): ForestAdminClient {
  const {
    optionsWithDefaults,
    permission,
    renderingPermission,
    contextVariables,
    chartHandler,
    ipWhitelist,
    schema,
    activityLogs,
    workflows,
    auth,
    modelCustomizationService,
    mcpServerConfigService,
    eventsSubscription,
    eventsHandler,
  } = buildApplicationServices(new ForestHttpApi(), options);

  return new ForestAdminClientWithCache(
    optionsWithDefaults,
    permission,
    renderingPermission,
    contextVariables,
    chartHandler,
    ipWhitelist,
    schema,
    activityLogs,
    auth,
    modelCustomizationService,
    mcpServerConfigService,
    eventsSubscription,
    eventsHandler,
    workflows,
  );
}

export * from './charts/types';
export * from './schema/types';
export * from './model-customizations/types';

export { default as ContextVariablesInjector } from './utils/context-variables-injector';
export { default as ContextVariables } from './utils/context-variables';
export { default as ChartHandler } from './charts/chart-handler';
export { default as ForestAdminClientWithCache } from './forest-admin-client-with-cache';
export { default as buildApplicationServices } from './build-application-services';
export { HttpOptions } from './utils/http-options';
export { default as ForestHttpApi } from './permissions/forest-http-api';
export { default as ServerUtils } from './utils/server';
// export is necessary for the agent-generator package
export { default as SchemaService, SchemaServiceOptions } from './schema';
export { default as ActivityLogsService, ActivityLogsOptions } from './activity-logs';
export {
  default as createActivityLogger,
  APPLICATION_SOURCE_HEADER,
  drainActivityLogs,
  resolveServerToken,
} from './activity-logs/activity-logger';
export {
  default as TelemetryReporter,
  TELEMETRY_REPORT_INTERVAL_MS,
  TelemetryLogger,
  TelemetryReporterOptions,
  TelemetryRuntime,
  sendTelemetryWindow,
} from './telemetry/telemetry-reporter';
export {
  TELEMETRY_DURATION_BUCKETS_MS,
  addToDurationBuckets,
  emptyDurationBuckets,
} from './telemetry/duration-buckets';
export {
  TELEMETRY_ERROR_CLASS_PATTERN,
  TELEMETRY_UNEXPECTED_ERROR_CLASS,
} from './telemetry/error-class';
export {
  default as ActivityLogBlockedError,
  ActivityLogBlockedReason,
} from './activity-logs/activity-log-blocked-error';
export {
  ActivityLogSource,
  ActivityLogEntry,
  ActivityLogLevel,
  ActivityLogLogger,
  ActivityLogRunOptions,
  ActivityLogStatus,
  ActivityLogger,
  ActivityLoggerOptions,
  ForestServerConnection,
  ForestServerToken,
} from './activity-logs/activity-logger-types';
export { default as WorkflowsService, WorkflowsServiceOptions } from './workflows';
export {
  GatewayApiKeyClient,
  GatewayApiKeyClientOptions,
  GatewayApiKeyIdentityUser,
  GatewayApiKeyResolveError,
  GatewayApiKeyResolveErrorParams,
  GatewayService,
  ParsedGatewayApiKey,
  ResolvedGatewayApiKeyIdentity,
  parseGatewayApiKey,
} from './gateway-api-key';
export { default as parseDomainList } from './oauth-client-allowlist/parse-domain-list';
export { default as normalizeDomainList } from './oauth-client-allowlist/normalize-domain-list';
export { default as isClientAllowed } from './oauth-client-allowlist/is-client-allowed';

export * from './auth/errors';
export * from './utils/errors';
