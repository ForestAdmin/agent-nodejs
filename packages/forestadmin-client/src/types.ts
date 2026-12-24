import type { Tokens, UserInfo } from './auth/types';
import type { ChartRequest } from './charts/chart-handler';
import type { Chart, QueryChart } from './charts/types';
import type { IpWhitelistConfiguration } from './ip-whitelist/types';
import type { McpServerConfigService, ToolConfig } from './mcp-server-config/types';
import type { ModelCustomization, ModelCustomizationService } from './model-customizations/types';
import type { TokenTags } from './permissions/end-user-scope';
import type {
  CollectionActionEvent,
  EnvironmentPermissionsV4,
  RawTree,
  RawTreeWithSources,
  RenderingPermissionV4,
  UserPermissionV4,
} from './permissions/types';
import type { ForestSchema, ForestServerActionFormLayoutElement } from './schema/types';
import type { RequestContextVariables } from './utils/context-variables';
import type ContextVariables from './utils/context-variables';
import type { HttpOptions } from './utils/http-options';
import type { ParsedUrlQuery } from 'querystring';

export type { CollectionActionEvent, RawTree, RawTreeWithSources } from './permissions/types';

export type LoggerLevel = 'Debug' | 'Info' | 'Warn' | 'Error';
export type Logger = (level: LoggerLevel, message: unknown) => void;

export type ForestAdminClientOptions = {
  envSecret: string;
  forestServerUrl?: string;
  logger?: Logger;
  permissionsCacheDurationInSeconds?: number;
  instantCacheRefresh?: boolean;
  experimental?: unknown;
};

export type ForestAdminClientOptionsWithDefaults = Required<
  Omit<ForestAdminClientOptions, 'experimental'>
> &
  Pick<ForestAdminClientOptions, 'experimental'>;

export type ForestAdminAuthServiceInterface = {
  init: () => Promise<void>;
  getUserInfo: (renderingId: number, accessToken: string) => Promise<UserInfo>;
  generateAuthorizationUrl: (params: { scope: string; state: string }) => Promise<string>;
  generateTokens: (params: { query: ParsedUrlQuery; state: string }) => Promise<Tokens>;
};

export interface ForestAdminClient {
  readonly permissionService: PermissionService;
  readonly contextVariablesInstantiator: ContextVariablesInstantiatorInterface;
  readonly chartHandler: ChartHandlerInterface;
  readonly modelCustomizationService: ModelCustomizationService;
  readonly mcpServerConfigService: McpServerConfigService;
  readonly authService: ForestAdminAuthServiceInterface;
  readonly schemaService: SchemaServiceInterface;
  readonly activityLogsService: ActivityLogsServiceInterface;
  readonly workflowsService: WorkflowsServiceInterface;

  verifySignedActionParameters<TSignedParameters>(signedParameters: string): TSignedParameters;

  getIpWhitelistConfiguration(): Promise<IpWhitelistConfiguration>;

  postSchema(schema: ForestSchema): Promise<boolean>;

  getScope(params: {
    renderingId: number | string;
    userId: number | string;
    collectionName: string;
    /**
     * The caller's token tags, as a map or as the `{ key, value }` list a signed token carries.
     * `{{currentUser.tags.endUser.<name>}}` reads only the `endUser.<name>` tag here: a scope naming
     * one the token lacks matches no record. In the list form, a malformed entry is ignored and a key
     * given two different values counts as missing.
     */
    tokenTags?: TokenTags;
  }): Promise<RawTree>;
  /** Optional so that clients built before servers sent the flag keep compiling. */
  scopeAppliesToRelatedRecords?(params: {
    renderingId: number | string;
    collectionName: string;
  }): Promise<boolean>;
  markScopesAsUpdated(renderingId: number | string): void;

  subscribeToServerEvents(): Promise<void>;
  close(): void;
  onRefreshCustomizations(handler: () => void | Promise<void>): void;
}

export interface PermissionService {
  canOnCollection(params: {
    userId: number | string;
    event: CollectionActionEvent;
    collectionName: string;
  }): Promise<boolean>;
  canTriggerCustomAction(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
  }): Promise<boolean>;
  doesTriggerCustomActionRequiresApproval(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
  }): Promise<boolean>;
  canApproveCustomAction(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
    requesterId: number | string;
  }): Promise<boolean>;
  canRequestCustomActionParameters(params: {
    userId: number | string;
    collectionName: string;
    customActionName: string;
  }): Promise<boolean>;
  canExecuteChart(params: {
    renderingId: number | string;
    userId: number | string;
    chartRequest: Chart;
  }): Promise<boolean>;
  canExecuteSegmentQuery(params: {
    userId: number | string;
    collectionName: string;
    renderingId: number | string;
    segmentQuery: string;
    connectionName?: string;
  }): Promise<boolean>;

  getConditionalTriggerCondition(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
  }): Promise<RawTreeWithSources | undefined>;
  getConditionalRequiresApprovalCondition(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
  }): Promise<RawTreeWithSources | undefined>;
  getConditionalApproveCondition(params: {
    userId: number | string;
    customActionName: string;
    collectionName: string;
  }): Promise<RawTreeWithSources | undefined>;

  getConditionalApproveConditions(params: {
    customActionName: string;
    collectionName: string;
  }): Promise<Map<number, RawTreeWithSources> | undefined>;
  getRoleIdsAllowedToApproveWithoutConditions(params: {
    customActionName: string;
    collectionName: string;
  }): Promise<Array<number>>;
}

export interface ChartHandlerInterface {
  getChartWithContextInjected(params: {
    userId: string | number;
    renderingId: string | number;
    chartRequest: ChartRequest;
  }): Promise<Chart>;
  getQueryForChart(params: {
    userId: string | number;
    renderingId: string | number;
    chartRequest: ChartRequest<QueryChart>;
  }): Promise<{ query: string; contextVariables: Record<string, unknown> }>;
}

export interface ContextVariablesInstantiatorInterface {
  buildContextVariables(params: {
    requestContextVariables?: RequestContextVariables;
    renderingId: string | number;
    userId: string | number;
  }): Promise<ContextVariables>;
}

/**
 * Schema field definition from Forest Admin.
 */
export interface ForestSchemaField {
  field: string;
  type: string;
  isFilterable?: boolean;
  isSortable?: boolean;
  enums: string[] | null;
  inverseOf?: string | null;
  reference: string | null;
  isReadOnly: boolean;
  isRequired: boolean;
  integration?: string | null;
  validations?: unknown[];
  defaultValue?: unknown;
  isPrimaryKey: boolean;
  relationship?: 'HasMany' | 'BelongsToMany' | 'BelongsTo' | 'HasOne' | null;
  polymorphicReferencedModels?: string[];
}

/**
 * Schema action definition from Forest Admin.
 */
export interface ForestSchemaAction {
  id: string;
  name: string;
  type: 'single' | 'bulk' | 'global';
  endpoint: string;
  description?: string;
  submitButtonLabel?: string;
  download: boolean;
  fields: {
    field: string;
    type: string;
    isRequired?: boolean;
    isReadOnly?: boolean;
    defaultValue?: unknown;
    label?: string;
    description?: string;
    enums?: string[];
    hook?: string;
    // Widget options (dropdown/radio/checkbox/color values...) — the static form's only source
    // for consumers like getMultipleChoiceField() once the /hooks/load probe is skipped.
    widgetEdit?: {
      name?: string;
      parameters: {
        // Absent on widgets that carry no choices — a file picker emits `{}` on v1 and the upload
        // constraints on v2.
        static?: {
          options?: { label: string; value: string }[];
          enableOpacity?: boolean;
          quickPalette?: string[];
        };
      };
    };
  }[];
  hooks: {
    load: boolean;
    change: unknown[];
  };
  // Only emitted for static forms (hooks.load: false): the schema then carries the full form.
  layout?: ForestServerActionFormLayoutElement[];
}

/**
 * Schema collection definition from Forest Admin.
 */
export interface ForestSchemaCollection {
  name: string;
  fields: ForestSchemaField[];
  actions?: ForestSchemaAction[];
}

/**
 * Top-level metadata of a published schema: which agent produced it, and in which version. Both are
 * optional because no server-side validation enforces them, so a consumer must handle their absence
 * rather than assume the shape.
 */
export interface ForestSchemaMeta {
  liana?: string;
  liana_version?: string;
}

export interface ForestSchemaWithMeta {
  collections: ForestSchemaCollection[];
  meta: ForestSchemaMeta;
}

/**
 * Activity log response from the Forest Admin server.
 */
export interface ActivityLogResponse {
  id: string;
  attributes: {
    index: string;
  };
}

/**
 * Valid activity log actions.
 */
export type ActivityLogAction =
  | 'index'
  | 'search'
  | 'filter'
  | 'action'
  | 'create'
  | 'update'
  | 'delete'
  | 'listRelatedData'
  | 'describeCollection'
  | 'triggerWorkflow'
  | 'createApproval'
  | 'openRecordHistory'
  | 'openProjectHistory'
  | 'export';

export type ActivityLogType = 'read' | 'write';

export interface CreateActivityLogParams {
  forestServerToken: string;
  renderingId: string;
  action: ActivityLogAction;
  type: ActivityLogType;
  collectionName?: string;
  recordId?: string | number;
  recordIds?: string[] | number[];
  label?: string;
  workflow?: ActivityLogWorkflow;
}

/** The workflow run an activity log belongs to, as the browser engine sends it. */
export interface ActivityLogWorkflow {
  runId: string;
  name: string;
  stepName?: string;
  optionName?: string;
}

export interface UpdateActivityLogStatusParams {
  forestServerToken: string;
  activityLog: ActivityLogResponse;
  status: 'completed' | 'failed' | 'canceled';
  recordIds?: string[];
}

/**
 * Service interface for activity logs operations (MCP-related).
 */
export interface ActivityLogsServiceInterface {
  createActivityLog: (params: CreateActivityLogParams) => Promise<ActivityLogResponse>;
  createMcpActivityLog: (params: CreateActivityLogParams) => Promise<ActivityLogResponse>;
  updateActivityLogStatus: (params: UpdateActivityLogStatusParams) => Promise<void>;
}

/**
 * An MCP-enabled workflow, as returned by the Forest server's workflow listing endpoint.
 */
export interface McpWorkflow {
  workflowId: string;
  name: string;
  collectionName: string | null;
}

export interface ListMcpWorkflowsParams {
  forestServerToken: string;
  renderingId: string;
  collectionName?: string;
}

/**
 * A single workflow resolved by id: the match is resolved inside Postgres, so the client never
 * receives or deserializes the full workflow list. Unlike the listing, this also carries
 * `mcpEnabled`: an existing-but-MCP-disabled workflow is returned with `mcpEnabled: false` rather
 * than hidden, so the caller can tell an unknown workflow from a disabled one and reject the
 * latter without starting a run. `name` is what makes the fail-closed audit label possible in the
 * enabled case; the start endpoint stays the guard that refuses a disabled trigger.
 */
export interface McpWorkflowLookup {
  /** Echo of the requested id — the server returns it so the payload is self-describing. */
  workflowId: string;
  name: string;
  collectionName: string | null;
  mcpEnabled: boolean;
}

export interface GetMcpWorkflowByIdParams {
  forestServerToken: string;
  renderingId: string;
  workflowId: string;
}

/**
 * The lifecycle state of a workflow run, as persisted by the orchestrator.
 */
export type WorkflowRunState = 'started' | 'pending' | 'loading' | 'aborted' | 'finished';

/**
 * The outcome of starting a workflow run: the run continues asynchronously server-side.
 * `runId` is normalized to a string so it can be fed back to `getMcpWorkflowRun` as-is.
 * Workflow name and collection are not part of this contract — the audit label is resolved
 * up front via `getMcpWorkflowById`.
 */
export interface WorkflowRunTriggerResult {
  runId: string;
  runState: WorkflowRunState;
}

export interface TriggerMcpWorkflowParams {
  forestServerToken: string;
  renderingId: string;
  workflowId: string;
  recordId: string;
}

export type WorkflowRunEngine = 'orchestrator' | 'browser';

export type WorkflowRunTriggerType = 'manual' | 'webhook' | 'mcp';

export type WorkflowStepType =
  | 'task'
  | 'condition'
  | 'end'
  | 'escalation'
  | 'start-sub-workflow'
  | 'close-sub-workflow';

export type WorkflowTaskType =
  | 'guideline'
  | 'trigger-action'
  | 'get-data'
  | 'update-data'
  | 'load-related-record'
  | 'mcp-server';

export interface WorkflowStepOutgoing {
  stepId: string;
  buttonText: string | null;
  buttonColor?: string | null;
  answer?: string;
}

/**
 * The resolved BPMN definition of a step. Common fields are typed; task-type-specific
 * fields (completionType, inputType, preRecordedArgs, mcpServerId, ...) vary by `taskType`
 * and are left open via the index signature.
 */
export interface WorkflowStepDefinition {
  type: WorkflowStepType;
  title: string;
  prompt?: string;
  executionType: 'manual' | 'automated-with-confirmation' | 'fully-automated';
  automaticCompletion: boolean;
  outgoing: WorkflowStepOutgoing[];
  taskType?: WorkflowTaskType;
  [key: string]: unknown;
}

export interface WorkflowHistoryStepContext {
  manuallyCompleted?: true;
  completedBy?: number;
  subWorkflowVersion?: string;
  selectedOption?: string;
  error?: string;
  childrenWorkflowId?: string;
  escalationState?: 'escalated' | 'error';
  awaitingInputReason?: 'needs-oauth-reauth';
}

/**
 * One entry in a run's history: the step and its resolved definition plus per-step context.
 */
export interface WorkflowHistoryStep {
  stepName: string;
  stepIndex: number;
  originalStepIndex?: number;
  done: boolean;
  revised?: boolean;
  cancelled?: boolean;
  childrenWorkflowId?: string;
  isCardStep: boolean;
  context?: WorkflowHistoryStepContext;
  stepDefinition: WorkflowStepDefinition;
}

/**
 * The full hydrated workflow run as returned by the orchestrator for MCP consumption.
 * It exposes the whole run — including internal fields (userId, bpmnVersion, collectionId,
 * step indices, per-step context) — so the LLM has maximum context about where the run is
 * and what each step does. The orchestrator carries no record payload (records live in the
 * executor), but identifiers (`selectedRecordId`) and executor-reported error strings
 * (`context.error`) may still contain customer data.
 */
export interface HydratedWorkflowRun {
  id: number;
  userId: number;
  renderingId: number;
  collectionId: string;
  workflowId: string;
  bpmnVersion: string;
  selectedRecordId: string;
  runState: WorkflowRunState;
  engine: WorkflowRunEngine;
  triggerType: WorkflowRunTriggerType;
  lockedAt: string | null;
  createdAt: string;
  updatedAt: string;
  workflowHistory: WorkflowHistoryStep[];
}

export interface GetMcpWorkflowRunParams {
  forestServerToken: string;
  renderingId: string;
  runId: string;
}

/**
 * Service interface for workflow operations (MCP-related).
 */
export interface WorkflowsServiceInterface {
  listMcpEnabledWorkflows: (params: ListMcpWorkflowsParams) => Promise<McpWorkflow[]>;
  getMcpWorkflowById: (params: GetMcpWorkflowByIdParams) => Promise<McpWorkflowLookup>;
  triggerMcpWorkflow: (params: TriggerMcpWorkflowParams) => Promise<WorkflowRunTriggerResult>;
  getMcpWorkflowRun: (params: GetMcpWorkflowRunParams) => Promise<HydratedWorkflowRun>;
}

/**
 * Service interface for schema operations (extended for MCP).
 */
export interface SchemaServiceInterface {
  getSchema: () => Promise<ForestSchemaCollection[]>;
}

export interface ForestAdminServerInterface {
  getEnvironmentPermissions?: (...args) => Promise<EnvironmentPermissionsV4>;
  getUsers?: (...args) => Promise<UserPermissionV4[]>;
  getRenderingPermissions?: (renderingId: number, ...args) => Promise<RenderingPermissionV4>;
  getModelCustomizations?: (options: HttpOptions) => Promise<ModelCustomization[]>;
  getMcpServerConfigs?: (options: HttpOptions) => Promise<Record<string, ToolConfig>>;
  makeAuthService?(options: ForestAdminClientOptionsWithDefaults): ForestAdminAuthServiceInterface;

  // Schema operations
  getSchema?: (options: HttpOptions) => Promise<ForestSchemaCollection[]>;
  getSchemaWithMeta?: (options: HttpOptions) => Promise<ForestSchemaWithMeta>;
  postSchema?: (options: HttpOptions, schema: object) => Promise<void>;
  checkSchemaHash?: (options: HttpOptions, hash: string) => Promise<{ sendSchema: boolean }>;

  // IP whitelist operations
  getIpWhitelistRules?: (options: HttpOptions) => Promise<IpWhitelistRulesResponse>;

  // Activity logs operations
  createActivityLog?: (
    options: ActivityLogHttpOptions,
    body: object,
  ) => Promise<ActivityLogResponse>;
  createMcpActivityLog?: (
    options: ActivityLogHttpOptions,
    body: object,
  ) => Promise<ActivityLogResponse>;
  updateActivityLogStatus?: (
    options: ActivityLogHttpOptions,
    index: string,
    id: string,
    body: object,
  ) => Promise<void>;

  // Workflow operations
  listMcpEnabledWorkflows?: (
    options: ActivityLogHttpOptions,
    renderingId: string,
    collectionName?: string,
  ) => Promise<McpWorkflow[]>;
  getMcpWorkflowById?: (
    options: ActivityLogHttpOptions,
    renderingId: string,
    workflowId: string,
  ) => Promise<McpWorkflowLookup>;
  triggerMcpWorkflow?: (
    options: ActivityLogHttpOptions,
    renderingId: string,
    workflowId: string,
    recordId: string,
  ) => Promise<WorkflowRunTriggerResult>;
  getMcpWorkflowRun?: (
    options: ActivityLogHttpOptions,
    renderingId: string,
    runId: string,
  ) => Promise<HydratedWorkflowRun>;
}

export type ActivityLogHttpOptions = {
  forestServerUrl: string;
  bearerToken: string;
  headers?: Record<string, string>;
};

export type IpWhitelistRulesResponse = {
  data: {
    attributes: {
      use_ip_whitelist: boolean;
      rules: Array<
        | { type: 0; ip: string }
        | { type: 1; ipMinimum: string; ipMaximum: string }
        | { type: 2; range: string }
      >;
    };
  };
};
