import type {
  AgentOptionsWithDefaults,
  GatewayApiOptions,
  HttpCallback,
  WorkflowExecutorEmbedOptions,
} from './types';
import type {
  AgentDispatcher,
  BFFConfig,
  Bff,
  ConfigLabels,
  claimsBffPath,
} from '@forestadmin/agent-bff';

import { AGENT_VERSION } from './gateway';

const BFF_PACKAGE = '@forestadmin/agent-bff';

export const GATEWAY_API_CONFIG_LABELS: ConfigLabels = {
  FOREST_AUTH_SECRET: 'authSecret',
  FOREST_ENV_SECRET: 'envSecret',
  FOREST_SERVER_URL: 'forestServerUrl',
  FOREST_APP_URL: 'forestAppUrl',
  BFF_TOKEN_ENCRYPTION_KEY: 'api.tokenEncryptionKey',
  BFF_ALLOWED_ORIGINS: 'api.allowedOrigins',
  BFF_SESSION_TTL_SECONDS: 'api.sessionTtlSeconds',
  BFF_DEFAULT_TIMEZONE: 'api.defaultTimezone',
  BFF_AGENT_TIMEOUT_MS: 'api.agentTimeoutMs',
  BFF_ACTION_TIMEOUT_MS: 'api.actionTimeoutMs',
  BFF_AI_TIMEOUT_MS: 'api.aiTimeoutMs',
  BFF_AI_PROVIDER: 'api.ai.provider',
  BFF_AI_MODEL: 'api.ai.model',
  BFF_AI_API_KEY: 'api.ai.apiKey',
  AI_PROVIDER: 'addWorkflowExecutor ai.provider',
  AI_MODEL: 'addWorkflowExecutor ai.model',
  AI_API_KEY: 'addWorkflowExecutor ai.apiKey',
  AWS_REGION: 'the ai region or AWS_REGION',
  BFF_OPENAPI_ENABLED: 'api.openapiEnabled',
};

type EmbedAi = WorkflowExecutorEmbedOptions['ai'];

function aiEnv(ai: EmbedAi, prefix: string): NodeJS.ProcessEnv {
  return {
    [`${prefix}AI_PROVIDER`]: ai?.provider,
    [`${prefix}AI_MODEL`]: ai?.model,
    [`${prefix}AI_API_KEY`]: ai && 'apiKey' in ai ? ai.apiKey : undefined,
  };
}

export type EmbeddedBffMount = {
  prefix: string;
  name?: string;
  requiredVersion?: string;
  skipIpWhitelistWarning?: boolean;
  allowedOAuthClients?: string[];
  gateway?: boolean;
};

/** How long `stop()` waits for the activity-log writes no connection holds. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Serialize the BFF's structured log context onto the message: the agent's logger only accepts an
 * Error as its third argument, so the context would be dropped otherwise. Errors are unfolded by
 * hand — their `message` and `stack` are not enumerable, so `JSON.stringify` alone turns the one
 * value worth logging into `{}`. Never throws — logging must not break a request.
 */
function formatLog(tag: string, message: string, context?: Record<string, unknown>): string {
  if (!context || Object.keys(context).length === 0) return `${tag} ${message}`;

  try {
    const serialized = JSON.stringify(context, (_key, value) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value,
    );

    return `${tag} ${message} ${serialized}`;
  } catch {
    return `${tag} ${message} [unserializable context]`;
  }
}

/**
 * Owns the lifecycle of a BFF embedded in the agent process: configuration, dynamic loading of the
 * optional package, build, and the request handler the agent mounts under its prefix. The agent
 * only wires the callback and delegates start/stop.
 */
export default class EmbeddedBff {
  private config: BFFConfig | null = null;
  private bff: Bff | null = null;
  private stopped = false;
  private claimsBffPath: typeof claimsBffPath | null = null;

  constructor(
    private readonly options: AgentOptionsWithDefaults,
    private readonly embedOptions: GatewayApiOptions,
    private readonly mount: EmbeddedBffMount,
  ) {}

  private get name(): string {
    return this.mount.name ?? 'The embedded BFF';
  }

  private log(message: string, context?: Record<string, unknown>): string {
    return formatLog(this.mount.gateway ? '[Gateway API]' : '[BFF]', message, context);
  }

  /**
   * Load the package and validate the options the caller handed to `addBff()`. Called before the
   * agent mounts anything: everything checked here is caller input, and `parseConfig` throws on a
   * mistyped `tokenEncryptionKey`, timezone, timeout or url. Failing here leaves nothing serving,
   * where failing after mount() would leave the host with a live `/forest` and a bricked `/bff`.
   */
  async prepare(runtimeAi?: EmbedAi): Promise<void> {
    const bffPackage = await this.importPackage();
    const { parseConfig } = bffPackage;
    const { embedOptions } = this;

    this.assertRequiredVersion(bffPackage.version);
    const sessionTtlSeconds = this.mount.gateway ? embedOptions.sessionTtlSeconds : undefined;

    if (sessionTtlSeconds !== undefined) {
      if (!bffPackage.CONFIG_KEYS?.includes('BFF_SESSION_TTL_SECONDS')) {
        throw new Error('api.sessionTtlSeconds requires an updated @forestadmin/agent-bff.');
      }

      if (!Number.isInteger(sessionTtlSeconds)) {
        throw new Error('api.sessionTtlSeconds must be an integer in seconds.');
      }
    }

    this.claimsBffPath = bffPackage.claimsBffPath;

    const env: NodeJS.ProcessEnv = {
      FOREST_AUTH_SECRET: this.options.authSecret,
      FOREST_ENV_SECRET: this.options.envSecret,
      FOREST_SERVER_URL: this.options.forestServerUrl,
      FOREST_APP_URL: this.options.forestAppUrl,
      BFF_TOKEN_ENCRYPTION_KEY: embedOptions.tokenEncryptionKey,
      BFF_ALLOWED_ORIGINS: embedOptions.allowedOrigins?.join(','),
      BFF_SESSION_TTL_SECONDS: sessionTtlSeconds?.toString(),
      BFF_DEFAULT_TIMEZONE: embedOptions.defaultTimezone,
      BFF_AGENT_TIMEOUT_MS: embedOptions.agentTimeoutMs?.toString(),
      BFF_ACTION_TIMEOUT_MS: embedOptions.actionTimeoutMs?.toString(),
      BFF_AI_TIMEOUT_MS: embedOptions.aiTimeoutMs?.toString(),
      // Off unless asked for: the document is not filtered per caller, so mounting a BFF must not
      // publish the name of every exposed collection and field on an already-open port.
      BFF_OPENAPI_ENABLED: String(embedOptions.openapiEnabled ?? false),
      ...this.aiEnv(runtimeAi),
    };

    this.config = parseConfig(env, this.mount.gateway ? GATEWAY_API_CONFIG_LABELS : undefined, {
      agentInProcess: true,
    });
  }

  /**
   * Only the Gateway gets an AI provider: the deprecated `addBff()` checks no package version, so an
   * older BFF would ignore the setting and send ticket content to Forest's AI server instead.
   */
  private aiEnv(runtimeAi: EmbedAi): NodeJS.ProcessEnv {
    if (!this.mount.gateway) return {};

    // Counted as set only when a field is non-blank, as parseAi reads its own variables: a blank
    // `ai` must not hide the runtime's provider and send ticket content to Forest's AI server.
    const own = aiEnv(this.embedOptions.ai, 'BFF_');
    const ownAi = Object.values(own).some(value => value?.trim())
      ? this.embedOptions.ai
      : undefined;
    const chosen = ownAi ?? runtimeAi;

    // Only the setting that wins reaches parseConfig, so the precedence is decided here alone and
    // the region always belongs to the provider it is handed with.
    return {
      ...(ownAi ? own : aiEnv(runtimeAi, '')),
      AWS_REGION: (chosen && 'region' in chosen && chosen.region?.trim()) || process.env.AWS_REGION,
      AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
    };
  }

  private assertRequiredVersion(installed: string): void {
    const { requiredVersion } = this.mount;

    if (!requiredVersion || installed === requiredVersion) return;

    throw new Error(
      `addGateway({ api }) requires ${BFF_PACKAGE} ${requiredVersion}, found ${installed}. ` +
        `Install it with \`npm install ${BFF_PACKAGE}@${requiredVersion}\`.`,
    );
  }

  claims(pathname: string): boolean {
    if (!this.claimsBffPath) return false;

    return this.claimsBffPath(pathname, { docs: this.embedOptions.openapiEnabled ?? false });
  }

  /**
   * Build the BFF. Called from agent.start() after mount(), because the dispatcher only reaches the
   * agent's own stack once that stack is mounted.
   */
  async start(dispatcher: AgentDispatcher): Promise<void> {
    if (!this.config) await this.prepare();

    // Cleared before the await, not after it: a start() following a stop() has to drop the previous
    // shutdown's flag, while a stop() landing DURING the await must still be seen by the guard below.
    this.stopped = false;

    const { buildBff } = await this.importPackage();

    const bff = await buildBff({
      config: this.config as BFFConfig,
      dispatcher,
      basePath: this.mount.prefix,
      allowedOAuthClients: this.mount.allowedOAuthClients,
      gatewayVersion: AGENT_VERSION,
      ...(this.mount.gateway ? { labels: GATEWAY_API_CONFIG_LABELS } : {}),
      // Counters are the schema cache's and the action-endpoint resolver's only channel — they take
      // no logger — and every one of them reports a failure, so they go to the host's logs. Gauges
      // do not: they are periodic cache sizes, and the default console sink reports them at Info,
      // which would flood a host that only asked for a BFF.
      metrics: {
        // Tags carried through: `action_endpoint_error` and `action_endpoint_miss` name the
        // rendering, collection and action that failed, which is the whole of what makes the line
        // actionable — the metric name alone says only that something, somewhere, did not resolve.
        increment: (name, tags) => this.options.logger('Warn', this.log(`metric ${name}`, tags)),
        gauge: () => undefined,
      },
      logger: (level, message, context) => this.options.logger(level, this.log(message, context)),
    });

    // stop() may have landed while buildBff() was in flight. Assigning anyway would resurrect a
    // stopped agent's /bff — dispatching into the stack it just tore down instead of answering 503.
    if (this.stopped) return;

    this.bff = bff;

    this.options.logger(
      'Info',
      this.log(`${this.mount.name ?? 'Embedded BFF'} mounted on ${this.mount.prefix}`),
    );

    if (!this.mount.skipIpWhitelistWarning) await this.warnIfExemptFromIpWhitelist();
  }

  /**
   * The whitelist exempts a caller arriving over a loopback socket with no proxy hop, which is
   * exactly what the in-process transport looks like — so every BFF request escapes it. That is the
   * decision, not an oversight: propagating the caller's ip would make the embedded mode stricter
   * than the standalone one, where the whitelist only ever sees the BFF's own host, and would refuse
   * the browsers a third-party UI is made of. What it must not be is silent — an operator who turned
   * the whitelist on to close a door has no other way to learn this door is not part of it.
   *
   * Reads the configuration itself rather than borrowing the one `IpWhitelist` already fetched: that
   * route keeps it private, and reaching into it would put BFF concerns in an unrelated part of the
   * agent. Costs one round-trip at boot. Never fails the boot: a warning is not worth refusing to
   * serve over, and this is the same posture as the rest of the BFF's startup.
   */
  private async warnIfExemptFromIpWhitelist(): Promise<void> {
    try {
      const { isFeatureEnabled } =
        await this.options.forestAdminClient.getIpWhitelistConfiguration();

      if (!isFeatureEnabled) return;

      this.options.logger(
        'Warn',
        this.log(
          `The IP whitelist is enabled for this environment, but requests served under ` +
            `${this.mount.prefix} are not subject to it: they reach the agent in-process, which the ` +
            `whitelist exempts as a trusted loopback caller. A resolved API key or a valid OAuth ` +
            `session is still required.`,
        ),
      );
    } catch (error) {
      this.options.logger(
        'Debug',
        this.log('Could not read the IP whitelist configuration', {
          cause: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  /** Drop what the BFF read from the SaaS. Called on a restart, which means the schema moved. */
  invalidate(): void {
    this.bff?.invalidate();
  }

  /**
   * Stop answering. The host application keeps whatever middleware it registered, so without this
   * a stopped agent would go on serving BFF data through a dispatcher pointing at a dead stack.
   *
   * Drains before returning: the activity-log status transitions are fired without `await`, so
   * nothing else holds them and a shutdown would leave the entries `pending`.
   *
   * The drain is bounded, like the standalone server's. Here the host owns the connections, so
   * there is no connection deadline to share and the budget is the caller's alone: unbounded, a
   * stalled audit store would hold the process until its orchestrator sends SIGKILL, and the
   * drain would not finish anyway. What the deadline leaves unfinished is logged by name.
   */
  async stop(): Promise<void> {
    const { bff } = this;

    this.bff = null;
    this.stopped = true;

    if (!bff?.drainActivityLogs) return;

    const timeoutMs = this.embedOptions.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
    const unfinished = await bff.drainActivityLogs(timeoutMs);

    if (unfinished.length === 0) return;

    this.options.logger(
      'Warn',
      this.log(
        `Stopped ${
          this.mount.gateway ? 'the Gateway API' : 'the embedded BFF'
        } with activity logs still in flight`,
        {
          timeoutMs,
          unfinished,
        },
      ),
    );
  }

  /**
   * The callback the agent registers under the mount prefix, handed requests already stripped of
   * it: terminal, it never strips nor calls `next`. Answers 503 rather than falling through while
   * the BFF is not serving: a 404 from the host would read as "wrong url" instead of "not
   * available".
   * Boot and shutdown are told apart, because a probe should wait on the first and drain on the
   * second.
   */
  readonly handle: HttpCallback = (req, res) => {
    if (!this.bff) {
      const type = this.stopped ? 'bff_stopped' : 'bff_not_started';
      const message = this.stopped
        ? `${this.name} was stopped with the agent.`
        : `${this.name} is not started yet.`;

      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { type, status: 503, message } }));

      return;
    }

    this.bff.callback(req, res);
  };

  /**
   * Dynamically load the optional @forestadmin/agent-bff package. Deferred so agents that embed no
   * BFF never load its code at startup.
   */
  private async importPackage() {
    try {
      return await import('@forestadmin/agent-bff');
    } catch (error) {
      // The original reason is kept: the package resolves from the host's own node_modules, so this
      // also fires on a broken transitive dependency, a SyntaxError from a partial install, or a
      // throw during the package's own evaluation — none of which "install it" would fix.
      const { message } = error as Error;
      const wrapped = new Error(
        `${this.name} requires the \`@forestadmin/agent-bff\` package, which failed to ` +
          `load: ${message}. Install it with \`npm install @forestadmin/agent-bff\`.`,
      );
      // Assigned rather than passed to the constructor: the repo targets ES2020, whose lib types no
      // options bag on Error. A plain assignment carries the cause on every runtime, and the reason
      // is in the message regardless of what reads it.
      (wrapped as Error & { cause?: unknown }).cause = error;

      throw wrapped;
    }
  }
}
