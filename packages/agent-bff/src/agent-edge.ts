import type { AgentTransport } from './agent/agent-transport';
import type { AgentDispatcher } from './agent/in-process-transport';
import type { CustomerModel } from './ai/customer-model-query';
import type { ResolvedApiKeyConfig } from './api-key/api-key-edge';
import type { OAuthEdge } from './build-bff';
import type { BFFConfig } from './config/env-config';
import type { UnfoldSource } from './openapi/unfolded-document';
import type { Logger } from './ports/logger-port';
import type { Metrics } from './ports/metrics-port';
import type ReadModelStore from './read-model/read-model-store';
import type { AiConfiguration } from '@forestadmin/ai-proxy';
import type { Middleware } from 'koa';

import { EndUserScopeWarner } from '@forestadmin/agent-client';
import { AiClient } from '@forestadmin/ai-proxy';

import createActionRoutesMiddleware from './action/action-routes-middleware';
import createAgentStubMiddleware from './agent/agent-stub';
import AiProxyClient from './ai/ai-proxy-client';
import createAiRoutesMiddleware from './ai/ai-routes-middleware';
import {
  buildApiKeyMiddleware,
  createApiKeyUnavailableGuard,
  resolveApiKeyConfig,
} from './api-key/api-key-edge';
import createAuthModeMiddleware from './auth/auth-mode-middleware';
import createForestServerTokenMiddleware from './auth/forest-server-token-middleware';
import createContextRoutesMiddleware from './context/context-routes-middleware';
import createPerKeyOriginMiddleware from './cors/per-key-origin';
import createDataRoutesMiddleware from './data/data-routes-middleware';
import createEndUserGateMiddleware from './end-user/end-user-gate-middleware';
import createWarnForEndUserRead from './end-user/warn-for-end-user-read';
import createFilterOperatorsRoutesMiddleware from './filter-operators/filter-operators-routes-middleware';
import { tolerateEnvironmentIdFailure } from './oauth/environment-id';
import createOpenApiRoutes from './openapi/openapi-routes';
import PermissionsCache from './permissions/permissions-cache';
import PermissionsClient from './permissions/permissions-client';
import createPermissionsRoutesMiddleware from './permissions/permissions-routes-middleware';
import isAgentPath from './rate-limit/agent-path';
import createRateLimitMiddleware from './rate-limit/rate-limit-middleware';
import createReadModel from './read-model/create-read-model';
import createTimezoneMiddleware from './timezone/timezone-middleware';
import version from './version';

export function agentScoped(middleware: Middleware): Middleware {
  return async function scoped(ctx, next) {
    if (!isAgentPath(ctx.path)) {
      await next();

      return;
    }

    await middleware(ctx, next);
  };
}

interface ReadModelBundle {
  store: ReadModelStore;
  permissionsClient: PermissionsClient;
  apiKeyConfig: ResolvedApiKeyConfig;
}

/**
 * The read-model store the data routes, the action routes, the permissions endpoint and the OpenAPI
 * unfolding all share — one cache, one schema fetch — and the permissions client the context and
 * permissions routes share. Needs no agent: permissions and the schema itself come from the SaaS.
 */
function resolveReadModelBundle(
  config: BFFConfig,
  logger: Logger,
  metrics?: Metrics,
): ReadModelBundle | undefined {
  const apiKeyConfig = resolveApiKeyConfig(config);

  if (!apiKeyConfig) return undefined;

  const { store } = createReadModel({
    forestServerUrl: apiKeyConfig.forestServerUrl,
    envSecret: apiKeyConfig.forestEnvSecret,
    logger,
    metrics,
  });

  const permissionsClient = new PermissionsClient({
    forestServerUrl: apiKeyConfig.forestServerUrl,
    envSecret: apiKeyConfig.forestEnvSecret,
  });

  return { store, permissionsClient, apiKeyConfig };
}

/**
 * How this deployment reaches the agent: in-process when a dispatcher was handed over, over HTTP
 * when an AGENT_URL was configured, and not at all otherwise — which is what makes the data and
 * action routes fall back to their stub.
 */
export function resolveTransport(
  config: BFFConfig,
  dispatcher: AgentDispatcher | undefined,
): AgentTransport | undefined {
  const timeoutMs = config.agentTimeoutMs;

  if (dispatcher) return { agent: { dispatcher }, timeoutMs };
  if (config.agentUrl) return { agent: { url: config.agentUrl }, timeoutMs };

  return undefined;
}

/**
 * When unfolding is possible, in ONE place: the document needs the AGENT_URL the store does not,
 * because a collection's field set comes from the agent capabilities. The server passes the bundle it
 * already built for the data routes; the CLI goes through `resolveUnfoldSource`. Silent on purpose —
 * the two report a missing configuration differently.
 */
function toUnfoldSource(
  bundle: ReadModelBundle | undefined,
  transport: AgentTransport | undefined,
  logger: Logger,
): UnfoldSource | undefined {
  if (!bundle || !transport) return undefined;

  return { store: bundle.store, transport, logger };
}

/**
 * Metrics are dropped rather than logged: without an explicit sink `createReadModel` builds a console
 * one, which reports gauges at `Info`, and `createConsoleLogger` sends `Info` to `console.info` — the
 * stdout the document is written to. The server keeps its metrics; the export has no sink for them
 * anyway.
 */
const UNMEASURED: Metrics = { increment: () => undefined, gauge: () => undefined };

export function resolveUnfoldSource(config: BFFConfig, logger: Logger): UnfoldSource | undefined {
  return toUnfoldSource(
    resolveReadModelBundle(config, logger, UNMEASURED),
    resolveTransport(config, undefined),
    logger,
  );
}

interface AgentRouteEdge {
  middlewares: Middleware[];
  writesActivityLogs?: boolean;
}

// The data middleware falls through to the action middleware on a non-data path.
function buildAgentRouteMiddlewares(
  bundle: ReadModelBundle | undefined,
  transport: AgentTransport | undefined,
  logger: Logger,
  permissionsCache: PermissionsCache,
  actionTimeoutMs: number,
): AgentRouteEdge {
  if (!bundle) {
    logger(
      'Warn',
      'Data, action and permissions endpoints disabled: FOREST_SERVER_URL, FOREST_ENV_SECRET or FOREST_AUTH_SECRET is missing',
    );

    return { middlewares: [createAgentStubMiddleware()] };
  }

  const { store, permissionsClient, apiKeyConfig } = bundle;

  const permissionsMiddleware = createPermissionsRoutesMiddleware({
    store,
    client: permissionsClient,
    cache: permissionsCache,
    logger,
  });

  if (!transport) {
    logger('Warn', 'Data and action endpoints disabled: AGENT_URL is missing');

    return { middlewares: [permissionsMiddleware, createAgentStubMiddleware()] };
  }

  const { forestServerUrl, forestEnvSecret } = apiKeyConfig;
  const warnForEndUserRead = createWarnForEndUserRead(
    new EndUserScopeWarner({
      envSecret: forestEnvSecret,
      forestServerUrl,
      fetchCollections: async () => (await store.getSchemaSnapshot()).collections,
      logger,
    }),
  );

  return {
    middlewares: [
      permissionsMiddleware,
      createDataRoutesMiddleware({
        store,
        transport,
        logger,
        forestServerUrl,
        warnForEndUserRead,
      }),
      createActionRoutesMiddleware({
        store,
        transport,
        logger,
        forestServerUrl,
        warnForEndUserRead,
        actionTimeoutMs,
      }),
    ],
    writesActivityLogs: true,
  };
}

/** Same retry budget as the runtime: a provider's brief overload should not fail a Zendesk agent. */
const CUSTOMER_MODEL_MAX_RETRIES = 2;

/** Built at boot, so a model the provider client refuses stops the Gateway, not the first query. */
function buildCustomerModel(ai: AiConfiguration, timeoutMs: number, logger: Logger): CustomerModel {
  const model = new AiClient({
    aiConfigurations: [{ maxRetries: CUSTOMER_MODEL_MAX_RETRIES, ...ai } as AiConfiguration],
  }).getModel();

  logger('Info', `AI queries go to the ${ai.provider} model ${ai.model}, not Forest's AI server`);

  return { model, modelName: ai.model, timeoutMs };
}

export function buildAiMiddlewares(
  config: BFFConfig,
  oauth: OAuthEdge,
  logger: Logger,
): Middleware[] {
  const { session, resolveEnvironmentId } = oauth;

  if (!session) {
    logger('Warn', 'AI query route disabled: the deployment carries no OAuth session');

    return [];
  }

  const client = new AiProxyClient({
    forestServerUrl: session.forestServerUrl,
    timeoutMs: config.aiTimeoutMs,
  });

  return [
    createAiRoutesMiddleware({
      client,
      sessionTokens: session.sessionTokens,
      resolveEnvironmentId,
      customerModel: config.ai && buildCustomerModel(config.ai, config.aiTimeoutMs, logger),
      logger,
    }),
  ];
}

interface AgentEdge {
  middlewares: Middleware[];
  invalidate(): void;
  writesActivityLogs?: boolean;
  servesFilterOperators: boolean;
}

export function buildAgentMiddlewares(
  config: BFFConfig,
  logger: Logger,
  oauth: OAuthEdge,
  aiMiddlewares: Middleware[],
  basePath: string,
  transport: AgentTransport | undefined,
  metrics: Metrics | undefined,
  allowedOriginsLabel = 'BFF_ALLOWED_ORIGINS',
): AgentEdge {
  const { forestAuthSecret, defaultTimezone } = config;

  if (!forestAuthSecret) {
    logger('Warn', 'Agent edge disabled: FOREST_AUTH_SECRET is missing');

    return { middlewares: [], invalidate: () => undefined, servesFilterOperators: false };
  }

  const apiKeyStep = buildApiKeyMiddleware(config, logger) ?? createApiKeyUnavailableGuard(logger);
  // One store for the whole edge. The document only unfolds when the agent is reachable too: with no
  // AGENT_URL every data path answers 501, so concrete paths would advertise a dead surface.
  const bundle = resolveReadModelBundle(config, logger, metrics);
  const source = toUnfoldSource(bundle, transport, logger);
  const permissionsCache = new PermissionsCache();
  const routeEdge = buildAgentRouteMiddlewares(
    bundle,
    transport,
    logger,
    permissionsCache,
    config.actionTimeoutMs,
  );

  const chain: Middleware[] = [
    createAuthModeMiddleware({
      authSecret: forestAuthSecret,
      accessTokenKey: oauth.session?.accessTokenKey,
    }),
    apiKeyStep,
    // After both auth middlewares: the resolver it lands reads what they put on the context.
    createForestServerTokenMiddleware({ session: oauth.session, logger }),
    createRateLimitMiddleware({
      maxRequests: config.rateLimitMaxRequests,
      windowMs: config.rateLimitWindowMs,
    }),
    createPerKeyOriginMiddleware({
      logger,
      serverAllowedOrigins: config.allowedOrigins,
      allowedOriginsLabel,
    }),
    createEndUserGateMiddleware({ transport, logger }),
    createOpenApiRoutes({
      version,
      enabled: config.openapiEnabled,
      source,
      hasAiQueryRoute: aiMiddlewares.length > 0,
      publicUrl: config.publicUrl,
      basePath,
    }),
    ...(bundle
      ? [
          createContextRoutesMiddleware({
            store: bundle.store,
            client: bundle.permissionsClient,
            cache: permissionsCache,
            logger,
            resolveEnvironmentId: oauth.resolveEnvironmentId
              ? tolerateEnvironmentIdFailure(oauth.resolveEnvironmentId, logger)
              : undefined,
          }),
        ]
      : []),
    ...(bundle && transport
      ? [createFilterOperatorsRoutesMiddleware({ store: bundle.store, transport, logger })]
      : []),
    ...aiMiddlewares,
    createTimezoneMiddleware({ defaultTimezone }),
    ...routeEdge.middlewares,
  ];

  return {
    middlewares: chain.map(agentScoped),
    invalidate: () => {
      // The one trace an invalidation leaves: the operator asked "the schema is wrong" needs to
      // establish that one happened and when, and the age gauge cannot say it.
      logger('Info', 'Dropping the SaaS read caches on host request');
      bundle?.store.invalidate();
      permissionsCache.clear();
    },
    writesActivityLogs: routeEdge.writesActivityLogs,
    servesFilterOperators: Boolean(bundle && transport),
  };
}
