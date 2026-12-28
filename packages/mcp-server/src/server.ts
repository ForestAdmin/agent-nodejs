// Import polyfills FIRST - before any MCP SDK imports
// This ensures URL.canParse is available for MCP SDK's Zod validation
import './polyfills';

import type { McpApps } from './apps/records-view';
import type { UploadOrigins } from './apps/upload-origins';
import type { FileUploadsOptions, ResolvedFileUploads } from './file-uploads/types';
import type { ForestServerClient } from './http-client';
import type { InProcessAgentDispatcher } from './in-process-agent-dispatcher';
import type { PermissionService, ToolContext } from './tool-context';
import type { TokenTtlOptions } from './utils/token-ttl';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { Express } from 'express';

import {
  EndUserRefusedError,
  createRemoteAgentClient,
  endUserHeaderOf,
} from '@forestadmin/agent-client';
import { normalizeDomainList, parseGatewayApiKey } from '@forestadmin/forestadmin-client';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { allowedMethods } from '@modelcontextprotocol/sdk/server/auth/middleware/allowedMethods.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {
  createOAuthMetadata,
  mcpAuthMetadataRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import express from 'express';
import * as http from 'http';

import { RECORDS_VIEW_TOOLS, loadMcpApps, registerRecordsView } from './apps/records-view';
import { createUploadOrigins } from './apps/upload-origins';
import EndUserScopeWarner from './end-user-scope-warner';
import EphemeralStorage from './file-uploads/ephemeral-storage';
import { resolveFileUploads } from './file-uploads/types';
import ForestOAuthProvider from './forest-oauth-provider';
import { createForestServerClient } from './http-client';
import { parseMcpListenerEnv } from './mcp-env';
import { makeIsMcpRoute, normalizeMountPath } from './mcp-paths';
import declareAssociateTool from './tools/associate';
import declareCreateTool from './tools/create';
import declareDeleteTool from './tools/delete';
import declareDescribeCollectionTool from './tools/describe-collection';
import declareDissociateTool from './tools/dissociate';
import declareExecuteActionTool from './tools/execute-action';
import declareGetActionFormTool from './tools/get-action-form';
import declareGetAvailableActionsTool from './tools/get-available-actions';
import declareGetWorkflowRunTool from './tools/get-workflow-run';
import declareListTool from './tools/list';
import declareListRelatedTool from './tools/list-related';
import declareListWorkflowsTool from './tools/list-workflows';
import declareRequestActionFileUploadTool from './tools/request-action-file-upload';
import declareTriggerWorkflowTool from './tools/trigger-workflow';
import declareUpdateTool from './tools/update';
import { agentConnectionOf } from './utils/agent-caller';
import normalizeAgentUrl from './utils/normalize-agent-url';
import { fetchForestSchema, getCollectionNames } from './utils/schema-fetcher';
import interceptResponseForErrorLogging from './utils/sse-error-logger';
import normalizeTokenTtl from './utils/token-ttl';
import { NAME, VERSION } from './version';

export const LOGO_URL = 'https://forest-assets.s3.us-east-1.amazonaws.com/logo-green.png';

export type LogLevel = 'Debug' | 'Info' | 'Warn' | 'Error';
export type Logger = (level: LogLevel, message: string) => void;

export type HttpCallback = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next?: () => void,
) => void;

function getDefaultLogFn(level: LogLevel): (message: string) => void {
  if (level === 'Error') return (msg: string) => console.error(msg);
  if (level === 'Warn') return (msg: string) => console.warn(msg);

  return (msg: string) => console.info(msg);
}

const defaultLogger: Logger = (level, message) => {
  getDefaultLogFn(level)(message);
};

function logLevelForStatus(statusCode: number): LogLevel {
  if (statusCode >= 500) return 'Error';
  if (statusCode >= 400) return 'Warn';

  return 'Info';
}

function logErrorWithStack(logger: Logger, message: string, err: Error): void {
  logger('Error', message);

  if (err.stack) {
    logger('Error', `Stack: ${err.stack}`);
  }
}

const DEFAULT_PORT = 3931;

/**
 * Whether a request made for an end user gets the tool. The workflow ones are withheld: the
 * orchestrator runs a workflow as the service account, with no end user to scope it to.
 */
const SERVED_TO_END_USERS: Readonly<Record<ToolName, boolean>> = {
  describeCollection: true,
  list: true,
  listRelated: true,
  create: true,
  update: true,
  delete: true,
  associate: true,
  dissociate: true,
  getActionForm: true,
  getAvailableActions: true,
  executeAction: true,
  requestActionFileUpload: true,
  listWorkflows: false,
  triggerWorkflow: false,
  getWorkflowRun: false,
};

function endUserIdOf(authInfo: AuthInfo | undefined): string | undefined {
  const endUserId = authInfo?.extra?.endUserId;

  return typeof endUserId === 'string' ? endUserId : undefined;
}

function bearerTokenOf(req: express.Request): string | undefined {
  const [type, token] = (req.headers.authorization ?? '').split(' ');

  return type?.toLowerCase() === 'bearer' && token ? token : undefined;
}

/**
 * An invalid end user is the caller's to fix, never a reason to log in again: an MCP client starts
 * its OAuth login on any 401, and on a 403 whose `WWW-Authenticate` says `insufficient_scope`.
 */
function sendEndUserRefusal(res: express.Response, error: EndUserRefusedError): void {
  const [status, code] =
    error.reason === 'agent-cannot-enforce'
      ? [403, 'insufficient_scope']
      : [400, 'invalid_request'];

  res.status(status).json({ error: code, error_description: error.message });
}

/** Fields that are safe to log for each tool (non-sensitive data) */
const SAFE_ARGUMENTS_FOR_LOGGING: Record<string, string[]> = {
  list: ['collectionName'],
  listRelated: ['collectionName', 'relationName', 'parentRecordId'],
  create: ['collectionName'],
  update: ['collectionName', 'recordId'],
  delete: ['collectionName', 'recordIds'],
  describeCollection: ['collectionName'],
  getActionForm: ['collectionName', 'actionName', 'recordIds'],
  getAvailableActions: ['collectionName'],
  executeAction: ['collectionName', 'actionName', 'recordIds'],
  requestActionFileUpload: ['mimeType'],
  associate: ['collectionName', 'relationName', 'parentRecordId', 'targetRecordId'],
  dissociate: ['collectionName', 'relationName', 'parentRecordId', 'targetRecordIds'],
  listWorkflows: ['collectionName'],
  triggerWorkflow: ['workflowId', 'recordId'],
  getWorkflowRun: ['runId'],
};

export type ToolName =
  | 'describeCollection'
  | 'list'
  | 'listRelated'
  | 'create'
  | 'update'
  | 'delete'
  | 'associate'
  | 'dissociate'
  | 'getActionForm'
  | 'getAvailableActions'
  | 'executeAction'
  | 'listWorkflows'
  | 'triggerWorkflow'
  | 'getWorkflowRun'
  | 'requestActionFileUpload';

/**
 * Options for configuring the Forest Admin MCP Server
 */
export interface ForestMCPServerOptions {
  /** Forest Admin server URL */
  forestServerUrl?: string;
  /** Forest Admin app URL (for OAuth redirects) */
  forestAppUrl?: string;
  /** Forest Admin environment secret */
  envSecret?: string;
  /** Forest Admin authentication secret */
  authSecret?: string;
  /** Optional logger function. Defaults to console logging. */
  logger?: Logger;
  /** Optional Forest server client for dependency injection (from agent integration) */
  forestServerClient?: ForestServerClient;
  /** List of tool names to enable (allowlist). Only these tools will be exposed. New tools in future releases will NOT be auto-enabled. */
  enabledTools?: ToolName[];
  /**
   * Opt-in path prefix under which the MCP protocol and OAuth routes are mounted, e.g. '/ai'.
   * The `.well-known` discovery documents stay at the origin root (per RFC 8414/9728) but are
   * served at prefix-suffixed paths. Defaults to the origin root. Use it to avoid colliding
   * with a host app's own OAuth routes when embedded. Requires the agent to be served at the
   * domain root.
   */
  basePath?: string;
  /**
   * Standalone MCP server only (set via FOREST_AGENT_URL). Internal URL the tools use to reach
   * the agent's data layer, defaulting to the environment's public `api_endpoint`.
   */
  agentUrl?: string;
  /**
   * Set by the agent when mounted: tool calls then dispatch to the agent in-process (no socket)
   * instead of reaching its public `api_endpoint` over HTTP.
   */
  agentDispatcher?: InProcessAgentDispatcher;
  /**
   * Upper bounds on the OAuth token lifetimes this server issues. Forest grants 1 hour
   * (3600s) for an access token and 8 days (691200s) for a refresh token; each value can only
   * shorten that, never extend it. `refreshTokenSeconds` bounds the time between two interactive
   * logins. Minimum 60s for either.
   */
  tokenTtl?: TokenTtlOptions;
  /**
   * Domains of the OAuth clients allowed to use this server, e.g. ['dust.tt']; subdomains match.
   * Omit to accept any dynamically registered client.
   */
  allowedOAuthClients?: string[];
  /**
   * Action file uploads are on by default, with the objects held in memory. Pass an object to
   * configure them — a `storage` backend, size limits, ttls — or `false` to turn the feature off:
   * no `requestActionFileUpload` tool, no upload endpoint, and `executeAction` stops mentioning
   * either. See the README for the flow and the storage contract.
   *
   * @experimental Expected to change to follow the MCP file transfer specification once it
   * lands (SEP-2631).
   */
  fileUploads?: false | FileUploadsOptions;
  apps?: boolean;
}

/**
 * Forest Admin MCP Server
 *
 * This server provides HTTP REST API access to Forest Admin operations
 * with OAuth authentication support.
 */

export default class ForestMCPServer {
  public httpServer?: http.Server;
  public expressApp?: Express;
  public forestServerUrl: string;
  public forestAppUrl: string;
  public forestServerClient: ForestServerClient;

  private envSecret?: string;
  private authSecret?: string;
  private logger: Logger;
  private collectionNames: string[] = [];
  private enabledTools: Set<ToolName>;
  private basePath: string;
  private agentUrl?: string;
  private agentDispatcher?: InProcessAgentDispatcher;
  private tokenTtl?: TokenTtlOptions;
  private allowedOAuthClients?: string[];
  private fileUploadsOptions?: FileUploadsOptions;
  private fileUploads?: ResolvedFileUploads;
  private apps?: McpApps;
  private uploadOrigins?: UploadOrigins;
  private ephemeralStorage?: EphemeralStorage;
  private permissionService?: PermissionService;
  private endUserScopeWarner?: EndUserScopeWarner;

  constructor(options?: ForestMCPServerOptions) {
    this.forestServerUrl = options?.forestServerUrl || 'https://api.forestadmin.com';
    this.forestAppUrl = options?.forestAppUrl || 'https://app.forestadmin.com';
    this.envSecret = options?.envSecret;
    this.authSecret = options?.authSecret;
    this.logger = options?.logger || defaultLogger;
    this.enabledTools = this.resolveEnabledTools(options);
    this.basePath = normalizeMountPath(options?.basePath);
    this.agentUrl = normalizeAgentUrl(options?.agentUrl);
    this.agentDispatcher = options?.agentDispatcher;
    this.tokenTtl = normalizeTokenTtl(options?.tokenTtl, this.logger);

    this.allowedOAuthClients = normalizeDomainList(options?.allowedOAuthClients);
    this.apps = options?.apps ? loadMcpApps() : undefined;
    this.uploadOrigins = this.apps ? createUploadOrigins(this.logger) : undefined;
    // Resolved in buildExpressApp, where the auth secret is known to be set.
    this.fileUploadsOptions = options?.fileUploads || undefined;

    // `enabledTools` is an allowlist, so declining this one feature through it would mean naming
    // every other tool and opting out of everything shipped later. Dropping it from the set here
    // turns the whole feature off through the machinery that already gates it: registration, the
    // upload endpoint, and the paragraph executeAction adds for it.
    if (options?.fileUploads === false) {
      // Said aloud when the two options contradict each other: resolveEnabledTools logs every
      // other enablement surprise, and a tool the caller named vanishing without a line in the
      // log reads as a bug in whichever config layer loses.
      if (options.enabledTools?.includes('requestActionFileUpload')) {
        this.logger(
          'Warn',
          'fileUploads: false removes requestActionFileUpload even though enabledTools lists it.',
        );
      }

      this.enabledTools.delete('requestActionFileUpload');
    }

    // Use injected forestServerClient or create default
    this.forestServerClient = options?.forestServerClient ?? this.createDefaultForestServerClient();
  }

  private createDefaultForestServerClient(): ForestServerClient {
    return createForestServerClient({
      forestServerUrl: this.forestServerUrl,
      envSecret: this.envSecret,
    });
  }

  private async fetchCollectionNames(): Promise<void> {
    try {
      const schema = await fetchForestSchema(this.forestServerClient);
      this.collectionNames = getCollectionNames(schema);
    } catch (error) {
      this.logger(
        'Warn',
        `Failed to fetch forest schema: ${error}. MCP server will operate in degraded mode without collection name validation.`,
      );
    }
  }

  /** A delegated identity gets the tools that can be scoped to its end user, read per request. */
  private enabledToolsFor(authInfo: AuthInfo | undefined): Set<ToolName> {
    if (endUserIdOf(authInfo) === undefined) return this.enabledTools;

    return new Set([...this.enabledTools].filter(name => SERVED_TO_END_USERS[name]));
  }

  private createMcpServer(authInfo?: AuthInfo): McpServer {
    const enabledTools = this.enabledToolsFor(authInfo);
    const mcpServer = new McpServer({
      name: NAME,
      version: VERSION,
      icons: [{ src: LOGO_URL, mimeType: 'image/png' }],
    });

    const ctx: ToolContext = {
      forestServerClient: this.forestServerClient,
      logger: this.logger,
      collectionNames: this.collectionNames,
      agentDispatcher: this.agentDispatcher,
      fileUploads: this.fileUploads,
      enabledTools,
      recordsView: Boolean(this.apps),
      uploadOrigins: this.uploadOrigins,
      permissionService: this.permissionService,
    };

    const allTools: Array<{ name: ToolName; register: () => string }> = [
      { name: 'describeCollection', register: () => declareDescribeCollectionTool(mcpServer, ctx) },
      { name: 'list', register: () => declareListTool(mcpServer, ctx) },
      { name: 'listRelated', register: () => declareListRelatedTool(mcpServer, ctx) },
      { name: 'create', register: () => declareCreateTool(mcpServer, ctx) },
      { name: 'update', register: () => declareUpdateTool(mcpServer, ctx) },
      { name: 'delete', register: () => declareDeleteTool(mcpServer, ctx) },
      { name: 'associate', register: () => declareAssociateTool(mcpServer, ctx) },
      { name: 'dissociate', register: () => declareDissociateTool(mcpServer, ctx) },
      { name: 'getActionForm', register: () => declareGetActionFormTool(mcpServer, ctx) },
      {
        name: 'getAvailableActions',
        register: () => declareGetAvailableActionsTool(mcpServer, ctx),
      },
      { name: 'executeAction', register: () => declareExecuteActionTool(mcpServer, ctx) },
      { name: 'listWorkflows', register: () => declareListWorkflowsTool(mcpServer, ctx) },
      { name: 'triggerWorkflow', register: () => declareTriggerWorkflowTool(mcpServer, ctx) },
      { name: 'getWorkflowRun', register: () => declareGetWorkflowRunTool(mcpServer, ctx) },
      ...(this.fileUploads
        ? [
            {
              name: 'requestActionFileUpload' as const,
              register: () => declareRequestActionFileUploadTool(mcpServer, ctx),
            },
          ]
        : []),
    ];

    const enabledToolEntries = allTools.filter(tool => enabledTools.has(tool.name));
    const disabledToolNames = allTools
      .filter(tool => !enabledTools.has(tool.name))
      .map(tool => tool.name);

    const toolNames = enabledToolEntries.map(tool => tool.register());

    if (this.apps && RECORDS_VIEW_TOOLS.some(name => enabledTools.has(name))) {
      registerRecordsView(mcpServer, this.apps, this.uploadOrigins);
    }

    this.logger(
      'Info',
      `Tools enabled: ${toolNames.join(', ')} (${toolNames.length}/${allTools.length})`,
    );

    if (disabledToolNames.length > 0) {
      const total = allTools.length;
      this.logger(
        'Info',
        `Tools disabled: ${disabledToolNames.join(', ')} (${disabledToolNames.length}/${total})`,
      );
    }

    return mcpServer;
  }

  private resolveEnabledTools(options?: ForestMCPServerOptions): Set<ToolName> {
    const allToolNames: ToolName[] = [
      'describeCollection',
      'list',
      'listRelated',
      'create',
      'update',
      'delete',
      'associate',
      'dissociate',
      'getActionForm',
      'getAvailableActions',
      'executeAction',
      'listWorkflows',
      'triggerWorkflow',
      'getWorkflowRun',
      'requestActionFileUpload',
    ];

    const enabled = new Set(options?.enabledTools ?? allToolNames);

    if (options?.enabledTools) {
      const allToolNamesSet = new Set<string>(allToolNames);
      const unknownTools = options.enabledTools.filter(name => !allToolNamesSet.has(name));

      if (unknownTools.length > 0) {
        this.logger(
          'Warn',
          `Unknown tool names in enabledTools: ${unknownTools.join(', ')}. These will be ignored.`,
        );
      }

      if (!options.enabledTools.includes('describeCollection')) {
        this.logger(
          'Warn',
          'describeCollection was automatically enabled — it is required for the MCP server to function properly.',
        );
      }

      const notEnabled = allToolNames.filter(
        name => name !== 'describeCollection' && !enabled.has(name),
      );

      if (notEnabled.length > 0) {
        const toolList = notEnabled.join(', ');
        this.logger(
          'Info',
          `Available tools not enabled: ${toolList}. Add them to enabledTools to use them.`,
        );
      }
    }

    // describeCollection is always required
    enabled.add('describeCollection');

    return enabled;
  }

  private ensureSecretsAreSet(): { envSecret: string; authSecret: string } {
    if (!this.envSecret) {
      throw new Error(
        'FOREST_ENV_SECRET is not set. Provide it via options.envSecret or FOREST_ENV_SECRET environment variable.',
      );
    }

    if (!this.authSecret) {
      throw new Error(
        'FOREST_AUTH_SECRET is not set. Provide it via options.authSecret or FOREST_AUTH_SECRET environment variable.',
      );
    }

    return { envSecret: this.envSecret, authSecret: this.authSecret };
  }

  /**
   * Filters tool arguments to only include non-sensitive fields for logging.
   * Prevents accidentally logging sensitive data like search queries or filters.
   */
  private filterArgsForLogging(
    toolName: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const allowedFields = SAFE_ARGUMENTS_FOR_LOGGING[toolName] || [];

    return Object.fromEntries(Object.entries(args).filter(([key]) => allowedFields.includes(key)));
  }

  /**
   * Logs tool call information if the request is a tools/call method.
   */
  private logToolCallIfPresent(req: express.Request): void {
    interface McpToolCallBody {
      method?: string;
      params?: {
        name?: string;
        arguments?: Record<string, unknown>;
      };
    }

    const body = req.body as McpToolCallBody;

    if (body?.method !== 'tools/call' || !body.params?.name) {
      return;
    }

    const toolName = body.params.name;
    const args = body.params.arguments || {};
    const safeArgs = this.filterArgsForLogging(toolName, args);

    this.logger('Info', `Tool call: ${toolName} - params: ${JSON.stringify(safeArgs)}`);
  }

  private async warnAboutUnscopedCollections(req: express.Request): Promise<void> {
    type Message = { method?: string; params?: { name?: unknown; arguments?: unknown } };
    const renderingId = req.auth?.extra?.renderingId;

    if (!this.endUserScopeWarner || endUserIdOf(req.auth) === undefined) return;
    if (typeof renderingId !== 'number') return;

    // A JSON-RPC batch carries its tool calls in an array.
    const messages: Message[] = Array.isArray(req.body) ? req.body : [req.body];

    for (const message of messages) {
      if (message?.method === 'tools/call' && typeof message.params?.name === 'string') {
        // eslint-disable-next-line no-await-in-loop
        await this.endUserScopeWarner.warnForToolCall(renderingId, {
          name: message.params.name,
          arguments: (message.params.arguments ?? {}) as Record<string, unknown>,
        });
      }
    }
  }

  /**
   * Verifies the credential with this request's `X-Forest-End-User`, which the SDK's bearer
   * middleware cannot see, then lets that middleware answer as it does for any other request.
   */
  private authenticateMcpRequest(
    oauthProvider: ForestOAuthProvider,
    resourceMetadataUrl: string,
  ): express.RequestHandler {
    const bearerOptions = { requiredScopes: ['mcp:read'], resourceMetadataUrl };

    return async (req, res, next) => {
      const token = bearerTokenOf(req);

      if (!token) {
        requireBearerAuth({ verifier: oauthProvider, ...bearerOptions })(req, res, next);

        return;
      }

      let outcome: Promise<AuthInfo>;

      try {
        const authInfo = await oauthProvider.verifyAccessToken(token, {
          endUserHeader: endUserHeaderOf(req),
        });

        outcome = Promise.resolve(authInfo);
      } catch (error) {
        if (error instanceof EndUserRefusedError) {
          const keyId = parseGatewayApiKey(token)?.keyId;

          this.logger(
            'Warn',
            `MCP request refused${keyId ? ` for service account key ${keyId}` : ''}: ${
              error.message
            }`,
          );
          sendEndUserRefusal(res, error);

          return;
        }

        outcome = Promise.reject(error);
        outcome.catch(() => {});
      }

      requireBearerAuth({ verifier: { verifyAccessToken: () => outcome }, ...bearerOptions })(
        req,
        res,
        next,
      );
    };
  }

  /**
   * An end user is served only by an agent that applies their scopes from the token: any other
   * would give them the service account's whole reach. Asked on every request, so a downgraded
   * agent is refused at once and an upgraded one served at once.
   */
  private requireEndUserScopes(): express.RequestHandler {
    return async (req, res, next) => {
      if (endUserIdOf(req.auth) === undefined) {
        next();

        return;
      }

      try {
        await createRemoteAgentClient({
          agent: agentConnectionOf(this.agentDispatcher, req.auth?.extra?.environmentApiEndpoint),
          token: req.auth?.token as string,
        }).assertResolvesEndUserScopes();
        next();
      } catch (error) {
        if (!(error instanceof EndUserRefusedError)) {
          next(error);

          return;
        }

        const { cause } = error as { cause?: unknown };

        const { clientId, extra } = req.auth as AuthInfo;

        this.logger(
          'Warn',
          `MCP request refused for ${clientId}, rendering ${extra?.renderingId}, environment ${
            extra?.environmentId
          }: ${error.message}${cause ? ` (${cause})` : ''}`,
        );
        sendEndUserRefusal(res, error);
      }
    };
  }

  /**
   * Handles an incoming MCP request.
   * Logs the request, intercepts the response for error logging, and delegates to the transport.
   */
  private async handleMcpRequest(req: express.Request, res: express.Response): Promise<void> {
    const rpcMethod = req.body?.method || 'unknown';
    this.logger('Info', `Incoming ${req.method} ${req.path} [${rpcMethod}]`);

    this.logToolCallIfPresent(req);
    interceptResponseForErrorLogging(res, this.logger);

    // Not awaited, so the call is never delayed. The warner catches its own failures: what can
    // still reject is the injected logger throwing, which must not become an unhandled rejection.
    this.warnAboutUnscopedCollections(req).catch(() => undefined);

    const server = this.createMcpServer(req.auth);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    const cleanup = async () => {
      await transport.close();
    };

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);

      // The Hono adapter inside @modelcontextprotocol/sdk catches errors internally
      // and writes 500 directly to the response without logging. Detect and log these.
      if (res.statusCode >= 500) {
        this.logger('Error', `Transport returned HTTP ${res.statusCode} for [${rpcMethod}]`);
      }
    } finally {
      if (res.writableEnded) {
        await cleanup().catch(err => {
          this.logger('Warn', `Error during MCP cleanup: ${err}`);
        });
      } else {
        res.on('close', () => {
          cleanup().catch(err => {
            this.logger('Warn', `Error during MCP cleanup: ${err}`);
          });
        });
      }
    }
  }

  /**
   * Build and return the Express app without starting a standalone server.
   * Useful for embedding the MCP server into another application.
   *
   * @param baseUrl - Optional base URL override. If not provided, will use the
   *                  environmentApiEndpoint from Forest Admin API.
   * @returns The configured Express application
   */
  async buildExpressApp(baseUrl?: URL): Promise<Express> {
    const { envSecret, authSecret } = this.ensureSecretsAreSet();

    // On unless requestActionFileUpload is absent from enabledTools — dropped by the caller, or by
    // the fileUploads: false branch in the constructor, which lands in the same set. Gating on
    // that keeps executeAction from advertising an upload tool the server never registered.
    // `!this.fileUploads` because an agent rebuilds its router on every customization refresh:
    // re-initializing would hand the new app a different store than the urls already in flight.
    if (this.enabledTools.has('requestActionFileUpload') && !this.fileUploads) {
      // No backend given: hold the objects here. Correct for one instance only, which
      // EphemeralStorage announces the first time something actually asks for a destination —
      // warning at boot would tax every agent, including those with no file field at all.
      if (!this.fileUploadsOptions?.storage) {
        this.ephemeralStorage = new EphemeralStorage(this.logger);
      }

      this.fileUploads = resolveFileUploads(
        {
          ...this.fileUploadsOptions,
          ...(this.ephemeralStorage && { storage: this.ephemeralStorage }),
        },
        authSecret,
        this.logger,
      );

      // Said here rather than in resolveFileUploads, which cannot tell the in-memory store from a
      // provided one: the tool reports maxBytes to the model verbatim, so a value above what the
      // whole store holds promises a size every upload of which is refused — with "the store is
      // full", on an empty store.
      if (
        this.ephemeralStorage &&
        this.fileUploads.maxBytes > this.fileUploads.ephemeralMaxTotalBytes
      ) {
        this.logger(
          'Warn',
          `fileUploads.maxBytes=${this.fileUploads.maxBytes} exceeds what the in-memory store ` +
            `holds in total (${this.fileUploads.ephemeralMaxTotalBytes} bytes, ` +
            'ephemeralMaxTotalBytes), so an upload that large is always refused. Raise ' +
            'ephemeralMaxTotalBytes too, or configure a storage backend.',
        );
      }
    }

    await this.fetchCollectionNames();

    const app = express();

    // Trust proxy headers when behind a reverse proxy (e.g., load balancer, nginx)
    // This is required for express-rate-limit to correctly identify clients
    app.set('trust proxy', 1);

    app.use(
      cors({
        origin: '*',
      }),
    );

    // Initialize OAuth provider
    const oauthProvider = new ForestOAuthProvider({
      forestServerUrl: this.forestServerUrl,
      forestAppUrl: this.forestAppUrl,
      envSecret,
      authSecret,
      logger: this.logger,
      agentUrl: this.agentUrl,
      tokenTtl: this.tokenTtl,
      allowedOAuthClients: this.allowedOAuthClients,
    });
    await oauthProvider.initialize();
    this.permissionService = oauthProvider.permissionService;

    // Use provided baseUrl or get it from the OAuth provider (environmentApiEndpoint)
    const effectiveBaseUrl = baseUrl || oauthProvider.getBaseUrl();

    if (!effectiveBaseUrl) {
      throw new Error(
        'Could not determine base URL for MCP server. ' +
          'Either provide a baseUrl parameter or ensure the Forest Admin environment has an api_endpoint configured.',
      );
    }

    const { basePath: prefix } = this;

    // OAuth discovery must be served at the origin root, so a mount prefix only works when the
    // agent itself is at the domain root. Fail loudly rather than advertise URLs we can't serve.
    if (prefix && effectiveBaseUrl.pathname !== '/') {
      throw new Error(
        `basePath "${prefix}" requires the agent to be served at the domain root, but its ` +
          `base URL has a path ("${effectiveBaseUrl.pathname}"). Remove the basePath or mount ` +
          `the agent at the root.`,
      );
    }

    const mountBase = prefix ? new URL(`${prefix.slice(1)}/`, effectiveBaseUrl) : effectiveBaseUrl;
    const issuerUrl = prefix ? new URL(prefix.slice(1), effectiveBaseUrl) : effectiveBaseUrl;

    const scopesSupported = ['mcp:read'];

    // Create OAuth metadata with custom registration_endpoint pointing to Forest Admin
    const oauthMetadata = createOAuthMetadata({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      scopesSupported,
    });

    oauthMetadata.token_endpoint_auth_methods_supported = ['none'];
    oauthMetadata.response_types_supported = ['code'];
    oauthMetadata.code_challenge_methods_supported = ['S256'];

    oauthMetadata.token_endpoint = `${mountBase.href}oauth/token`;
    oauthMetadata.authorization_endpoint = `${mountBase.href}oauth/authorize`;
    // Override registration_endpoint to point to Forest Admin server
    oauthMetadata.registration_endpoint = `${this.forestServerUrl}/oauth/register`;
    // Remove revocation_endpoint from metadata (not supported)
    delete oauthMetadata.revocation_endpoint;

    // Body parsers MUST come before OAuth handlers because the token handler
    // expects req.body to be parsed. When proxied from Koa, the body is already
    // available but Express needs to see it properly.
    // Ahead of the body parsers: they would consume the stream for any content type they
    // claim, and this endpoint needs the raw body. Also ahead of allowedMethods(['POST']).
    if (this.ephemeralStorage && this.fileUploads) {
      const uploadsPath = `${prefix}/mcp/uploads`;
      const publicBaseUrl = new URL(uploadsPath, effectiveBaseUrl).href;

      this.ephemeralStorage.configure({
        maxBytes: this.fileUploads.maxBytes,
        maxTotalBytes: this.fileUploads.ephemeralMaxTotalBytes,
        ttlSeconds: this.fileUploads.handleTtlSeconds,
        issuedTtlSeconds: this.fileUploads.uploadUrlTtlSeconds,
        publicBaseUrl,
      });
      this.uploadOrigins?.add(publicBaseUrl);

      app.use(uploadsPath, this.ephemeralStorage.createRouter());
    }

    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));

    // Request logging middleware - logs every request with response status
    app.use((req, res, next) => {
      const startTime = Date.now();

      res.on('finish', () => {
        const duration = Date.now() - startTime;
        const level = logLevelForStatus(res.statusCode);
        this.logger(
          level,
          `[${res.statusCode}] ${req.method} ${req.baseUrl || req.path} - ${duration}ms`,
        );
      });

      next();
    });

    app.use(
      `${prefix}/oauth/authorize`,
      authorizationHandler({
        provider: oauthProvider,
      }),
    );
    app.use(`${prefix}/oauth/token`, tokenHandler({ provider: oauthProvider }));

    // The resourceServerUrl includes the /mcp path to match RFC 9728 requirements.
    const mcpResourceUrl = new URL('mcp', mountBase);

    if (prefix) {
      // Serve both discovery documents ourselves at the RFC 8414/9728 prefix-suffixed paths.
      // mcpAuthMetadataRouter would additionally mount the authorization-server metadata at the
      // bare origin root, which would shadow a host app's own root discovery.
      app.use(
        `/.well-known/oauth-protected-resource${mcpResourceUrl.pathname}`,
        metadataHandler({
          resource: mcpResourceUrl.href,
          authorization_servers: [oauthMetadata.issuer],
          scopes_supported: scopesSupported,
        }),
      );
      app.use(`/.well-known/oauth-authorization-server${prefix}`, metadataHandler(oauthMetadata));
    } else {
      app.use(
        mcpAuthMetadataRouter({
          oauthMetadata,
          resourceServerUrl: mcpResourceUrl,
          scopesSupported,
        }),
      );
    }

    app.use(allowedMethods(['POST']));

    const resourceMetadataUrl = new URL(
      `/.well-known/oauth-protected-resource${mcpResourceUrl.pathname}`,
      effectiveBaseUrl,
    ).href;

    this.endUserScopeWarner ??= new EndUserScopeWarner({
      envSecret,
      forestServerUrl: this.forestServerUrl,
      forestServerClient: this.forestServerClient,
      logger: this.logger,
    });

    app.post(
      `${prefix}/mcp`,
      this.authenticateMcpRequest(oauthProvider, resourceMetadataUrl),
      this.requireEndUserScopes(),
      (req, res) => {
        this.handleMcpRequest(req, res).catch(error => {
          const mcpMethod = req.body?.method || 'unknown';
          const err = error instanceof Error ? error : new Error(String(error));
          logErrorWithStack(
            this.logger,
            `MCP Error on method '${mcpMethod}': ${err.message || error}`,
            err,
          );

          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: '2.0',
              error: {
                code: -32603,
                message: err.message || 'Internal server error',
              },
              id: null,
            });
          } else {
            this.logger(
              'Warn',
              `Cannot send error response (headers already sent) for method '${mcpMethod}'`,
            );
          }
        });
      },
    );

    // Global error handler to catch any unhandled errors
    // Express requires all 4 parameters to recognize this as an error handler
    // Capture logger reference so the error handler closure does not depend on 'this'
    const { logger } = this;
    app.use(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      (err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
        logErrorWithStack(
          logger,
          `Unhandled error on ${req.method} ${req.path}: ${err.message}`,
          err,
        );

        if (!res.headersSent) {
          res.status(500).json({
            error: 'internal_server_error',
            error_description: err.message,
          });
        }
      },
    );

    this.expressApp = app;

    return app;
  }

  /**
   * Build and return an HTTP callback that can be used as middleware.
   * The callback handles the MCP OAuth, `.well-known` and protocol routes (scoped under
   * `basePath` when set) and calls next() for every other route.
   *
   * @param baseUrl - Optional base URL override. If not provided, will use the
   *                  environmentApiEndpoint from Forest Admin API.
   * @returns An HTTP callback function
   */
  async getHttpCallback(baseUrl?: URL): Promise<HttpCallback> {
    const app = await this.buildExpressApp(baseUrl);
    const isMcpRoute = makeIsMcpRoute(this.basePath);

    return (req, res, next) => {
      const url = req.url || '/';

      if (isMcpRoute(url)) {
        // Fix for streams that have been consumed by another framework (like Koa)
        // Express's finalhandler calls unpipe() which expects _readableState.pipes to exist
        // Node.js unpipe() accesses _readableState.pipes.length, so pipes must be an array
        /* eslint-disable @typescript-eslint/no-explicit-any, no-underscore-dangle */
        const reqAny = req as any;

        // Ensure _readableState exists with proper structure
        if (!reqAny._readableState) {
          reqAny._readableState = {
            pipes: [],
            pipesCount: 0,
            flowing: null,
            ended: true,
            endEmitted: true,
            reading: false,
          };
        } else if (!Array.isArray(reqAny._readableState.pipes)) {
          // pipes must be an array for Node.js unpipe() to work
          reqAny._readableState.pipes = [];
        }
        /* eslint-enable @typescript-eslint/no-explicit-any, no-underscore-dangle */

        // Handle MCP route with Express app
        app(req, res);
      } else if (next) {
        // Not an MCP route, call next middleware
        next();
      } else {
        // No next callback and not an MCP route - this shouldn't happen in normal usage
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    };
  }

  /**
   * Run the MCP server as a standalone HTTP server.
   */
  async run(): Promise<void> {
    const { port: configuredPort, publicUrl: configuredUrl } = parseMcpListenerEnv(process.env);
    const port = configuredPort ?? DEFAULT_PORT;

    if (port === 0 && !configuredUrl) {
      throw new Error(
        'MCP_SERVER_PORT=0 binds a port chosen by the OS, which cannot be in the url advertised ' +
          'to clients. Set FOREST_MCP_SERVER_URL to the public url they should use.',
      );
    }

    const baseUrl = new URL(configuredUrl || `http://localhost:${port}`);

    const app = await this.buildExpressApp(baseUrl);

    // Create HTTP server from Express app
    this.httpServer = http.createServer(app);

    this.httpServer.listen(port, () => {
      this.logger(
        'Info',
        `Forest Admin MCP Server running on port ${port}, advertising ${baseUrl.href}`,
      );

      if (!configuredUrl) {
        this.logger(
          'Warn',
          `Advertising http://localhost:${port} to clients. Deployed behind a public url? Set ` +
            'FOREST_MCP_SERVER_URL, or remote OAuth and file uploads will point at localhost.',
        );
      }
    });
  }
}
