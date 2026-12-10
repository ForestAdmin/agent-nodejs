import ForestServerAutomationPort from '../src/adapters/forest-server-automation-port';
import ForestServerTelemetryPort from '../src/adapters/forest-server-telemetry-port';
import ForestServerWorkflowPort from '../src/adapters/forest-server-workflow-port';
import AutomationPoller from '../src/automation/automation-poller';
import { buildDatabaseExecutor, buildInMemoryExecutor } from '../src/build-workflow-executor';
import { DEFAULT_AUTOMATION_POLL_INTERVAL_S, DEFAULT_SCHEMA_CACHE_TTL_S } from '../src/defaults';
import ExecutorHttpServer from '../src/http/executor-http-server';
import OAuthTokenService from '../src/oauth/token-service';
import Runner from '../src/runner';
import SchemaCache from '../src/schema-cache';
import DatabaseMcpOAuthCredentialsStore from '../src/stores/database-mcp-oauth-credentials-store';
import DatabaseStore from '../src/stores/database-store';
import InMemoryMcpOAuthCredentialsStore from '../src/stores/in-memory-mcp-oauth-credentials-store';
import InMemoryStore from '../src/stores/in-memory-store';
import StepMetricsAggregator from '../src/telemetry/step-metrics-aggregator';
import StepMetricsReporter from '../src/telemetry/step-metrics-reporter';

jest.mock('../src/runner');
jest.mock('../src/stores/in-memory-store');
jest.mock('../src/stores/database-store');
jest.mock('../src/adapters/agent-client-agent-port');
jest.mock('../src/schema-cache');
jest.mock('../src/adapters/forest-server-workflow-port');
jest.mock('../src/adapters/forest-server-automation-port');
jest.mock('../src/adapters/forest-server-telemetry-port');
jest.mock('../src/adapters/agent-client-segment-reader');
jest.mock('../src/automation/automation-poller');
jest.mock('../src/http/executor-http-server');
jest.mock('../src/adapters/ai-client-adapter');
jest.mock('../src/adapters/always-error-ai-model-port');
jest.mock('@langchain/openai', () => ({ ChatOpenAI: jest.fn() }));
jest.mock('../src/adapters/server-ai-adapter');
jest.mock('sequelize', () => ({
  Sequelize: jest.fn(),
}));

const MockedRunner = Runner as jest.MockedClass<typeof Runner>;
const MockedAutomationPoller = AutomationPoller as jest.MockedClass<typeof AutomationPoller>;
const MockedSchemaCache = SchemaCache as jest.MockedClass<typeof SchemaCache>;

const BASE_OPTIONS = {
  envSecret: 'a'.repeat(64),
  authSecret: 'test-secret',
  agentUrl: 'http://localhost:3310',
  httpPort: 3100,
  aiConfigurations: [
    { name: 'default', provider: 'openai' as const, model: 'gpt-4o', apiKey: 'sk-test' },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('buildInMemoryExecutor', () => {
  it('returns a WorkflowExecutor with start, stop, and state', () => {
    const executor = buildInMemoryExecutor(BASE_OPTIONS);

    expect(executor).toHaveProperty('start');
    expect(executor).toHaveProperty('stop');
    expect(executor).toHaveProperty('state');
  });

  it('wires the automation poller with its own interval and the automation ports', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, automationPollingIntervalS: 45 });

    expect(MockedAutomationPoller).toHaveBeenCalledWith(
      expect.objectContaining({
        pollingIntervalS: 45,
        automationPort: expect.any(ForestServerAutomationPort),
        instanceId: expect.stringContaining(String(process.pid)),
      }),
    );
  });

  it('defaults the automation sweep to five minutes', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedAutomationPoller).toHaveBeenCalledWith(
      expect.objectContaining({ pollingIntervalS: DEFAULT_AUTOMATION_POLL_INTERVAL_S }),
    );
  });

  it('keeps a zero sweep interval rather than replacing it with the default', () => {
    // Zero is how an operator turns the sweep off; folded into the default it would be unreachable.
    buildInMemoryExecutor({ ...BASE_OPTIONS, automationPollingIntervalS: 0 });

    expect(MockedAutomationPoller).toHaveBeenCalledWith(
      expect.objectContaining({ pollingIntervalS: 0 }),
    );
  });

  it('does not arm the sweep when it was stopped while still starting', async () => {
    // `start()` awaits twice before arming it. Without the guard the shutdown reports itself
    // complete and the suspended start arms a poller nobody will stop, which keeps launching runs.
    const executor = buildInMemoryExecutor(BASE_OPTIONS);
    const [poller] = MockedAutomationPoller.mock.instances as unknown as { start: jest.Mock }[];

    const starting = executor.start();
    await executor.stop();
    await starting;

    expect(poller.start).not.toHaveBeenCalled();
  });

  it('creates an InMemoryStore as runStore', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(InMemoryStore).toHaveBeenCalledTimes(1);
    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ runStore: expect.any(InMemoryStore) }),
    );
  });

  it('wires the in-memory OAuth credentials store into the HTTP server', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(ExecutorHttpServer).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpOAuthCredentialsStore: expect.any(InMemoryMcpOAuthCredentialsStore),
      }),
    );
  });

  it('threads executorEncryptionKey into the CredentialEncryption given to the HTTP server', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, executorEncryptionKey: 'a'.repeat(64) });

    const { credentialEncryption } = jest.mocked(ExecutorHttpServer).mock.calls[0][0];

    expect(credentialEncryption.decrypt(credentialEncryption.encrypt('x').ciphertext)).toBe('x');
  });

  it('wires an OAuth token service into the in-memory runner', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ mcpOAuthTokenService: expect.any(OAuthTokenService) }),
    );
  });

  it('creates ForestServerWorkflowPort with default forestServerUrl', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(ForestServerWorkflowPort).toHaveBeenCalledWith(
      expect.objectContaining({
        envSecret: BASE_OPTIONS.envSecret,
        forestServerUrl: 'https://api.forestadmin.com',
      }),
    );
  });

  it('creates ForestServerWorkflowPort with custom forestServerUrl', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, forestServerUrl: 'https://custom.example.com' });

    expect(ForestServerWorkflowPort).toHaveBeenCalledWith(
      expect.objectContaining({
        envSecret: BASE_OPTIONS.envSecret,
        forestServerUrl: 'https://custom.example.com',
      }),
    );
  });

  it('hands the runner the Forest server its steps write their activity logs to', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, forestServerUrl: 'https://custom.example.com' });

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ forestServerUrl: 'https://custom.example.com' }),
    );
  });

  it('creates AgentClientAgentPort with agentUrl and authSecret as agentPort singleton', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AgentClientAgentPort = require('../src/adapters/agent-client-agent-port').default;

    buildInMemoryExecutor(BASE_OPTIONS);

    expect(AgentClientAgentPort).toHaveBeenCalledWith({
      agentUrl: 'http://localhost:3310',
      authSecret: 'test-secret',
      schemaCache: expect.any(SchemaCache),
    });
  });

  it('passes an agentPort singleton to Runner', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ agentPort: expect.any(Object) }),
    );
  });

  it('creates AiClientAdapter when aiConfigurations are provided', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AiClientAdapter = require('../src/adapters/ai-client-adapter').default;

    buildInMemoryExecutor(BASE_OPTIONS);

    expect(AiClientAdapter).toHaveBeenCalledWith(
      BASE_OPTIONS.aiConfigurations,
      expect.any(Function),
    );
  });

  it('creates ServerAiAdapter when aiConfigurations is not provided', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const ServerAiAdapter = require('../src/adapters/server-ai-adapter').default;

    const { aiConfigurations, ...optionsWithoutAi } = BASE_OPTIONS;
    buildInMemoryExecutor(optionsWithoutAi);

    expect(ServerAiAdapter).toHaveBeenCalledWith({
      forestServerUrl: 'https://api.forestadmin.com',
      envSecret: BASE_OPTIONS.envSecret,
      logger: expect.any(Function),
    });
  });

  // ai-proxy holds the host logger optionally and no-ops every emit without one.
  it('gives AiClientAdapter the executor logger', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AiClientAdapter = require('../src/adapters/ai-client-adapter').default;
    const logger = jest.fn();

    buildInMemoryExecutor({ ...BASE_OPTIONS, logger });

    expect(AiClientAdapter).toHaveBeenCalledWith(BASE_OPTIONS.aiConfigurations, logger);
  });

  it('gives ServerAiAdapter the executor logger', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const ServerAiAdapter = require('../src/adapters/server-ai-adapter').default;
    const logger = jest.fn();

    const { aiConfigurations, ...optionsWithoutAi } = BASE_OPTIONS;
    buildInMemoryExecutor({ ...optionsWithoutAi, logger });

    expect(ServerAiAdapter).toHaveBeenCalledWith({
      forestServerUrl: 'https://api.forestadmin.com',
      envSecret: BASE_OPTIONS.envSecret,
      logger,
    });
  });

  it('creates AlwaysErrorAiModelPort when forceAiError is true', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AlwaysErrorAiModelPort = require('../src/adapters/always-error-ai-model-port').default;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AiClientAdapter = require('../src/adapters/ai-client-adapter').default;

    buildInMemoryExecutor({ ...BASE_OPTIONS, forceAiError: true });

    expect(AlwaysErrorAiModelPort).toHaveBeenCalledTimes(1);
    expect(AiClientAdapter).not.toHaveBeenCalled();
  });

  it('ignores forceAiError in production (NODE_ENV=production)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AlwaysErrorAiModelPort = require('../src/adapters/always-error-ai-model-port').default;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const AiClientAdapter = require('../src/adapters/ai-client-adapter').default;
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    try {
      buildInMemoryExecutor({ ...BASE_OPTIONS, forceAiError: true });

      expect(AlwaysErrorAiModelPort).not.toHaveBeenCalled();
      expect(AiClientAdapter).toHaveBeenCalledWith(
        BASE_OPTIONS.aiConfigurations,
        expect.any(Function),
      );
    } finally {
      process.env.NODE_ENV = original;
    }
  });

  it('passes pollingIntervalS with default value of 30', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(expect.objectContaining({ pollingIntervalS: 30 }));
  });

  it('passes custom pollingIntervalS', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, pollingIntervalS: 1 });

    expect(MockedRunner).toHaveBeenCalledWith(expect.objectContaining({ pollingIntervalS: 1 }));
  });

  it('applies a 5-minute default when stepTimeoutS is not configured', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(expect.objectContaining({ stepTimeoutS: 5 * 60 }));
  });

  it('respects a caller-provided stepTimeoutS over the default', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, stepTimeoutS: 30 });

    expect(MockedRunner).toHaveBeenCalledWith(expect.objectContaining({ stepTimeoutS: 30 }));
  });

  it('builds the SchemaCache with the default TTL when schemaCacheTtlS is not configured', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedSchemaCache).toHaveBeenCalledWith(DEFAULT_SCHEMA_CACHE_TTL_S);
  });

  it('builds the SchemaCache with a caller-provided schemaCacheTtlS over the default', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, schemaCacheTtlS: 5 });

    expect(MockedSchemaCache).toHaveBeenCalledWith(5);
  });

  it('falls back to the default TTL for a non-positive or non-finite schemaCacheTtlS', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, schemaCacheTtlS: 0 });

    // A 0/negative/Infinity TTL must not silently make the cache always-stale.
    expect(MockedSchemaCache).toHaveBeenCalledWith(DEFAULT_SCHEMA_CACHE_TTL_S);
  });

  it('falls back to the default timeouts for non-positive or non-finite values', () => {
    buildInMemoryExecutor({
      ...BASE_OPTIONS,
      stepTimeoutS: 0,
      aiInvokeTimeoutS: Number.POSITIVE_INFINITY,
    });

    // A bad config must never silently disable the timeout — 0/negative/Infinity fall back.
    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ stepTimeoutS: 5 * 60, aiInvokeTimeoutS: 30 }),
    );
  });

  it('applies the 30s default when aiInvokeTimeoutS is not configured', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(expect.objectContaining({ aiInvokeTimeoutS: 30 }));
  });

  it('passes secrets to Runner config', () => {
    buildInMemoryExecutor(BASE_OPTIONS);

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        envSecret: BASE_OPTIONS.envSecret,
        authSecret: BASE_OPTIONS.authSecret,
      }),
    );
  });

  it('does not pass httpPort to Runner (HTTP is composed externally)', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, httpPort: 3000 });

    expect(MockedRunner).toHaveBeenCalledWith(expect.not.objectContaining({ httpPort: 3000 }));
  });

  it.each([undefined, false])('gives the runner no step telemetry when telemetry is %p', value => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, telemetry: value });

    const [[config]] = MockedRunner.mock.calls;

    expect(config.stepMetrics).toBeUndefined();
    expect(config.stepMetricsReporter).toBeUndefined();
    expect(ForestServerTelemetryPort).not.toHaveBeenCalled();
  });

  it('gives the runner a step recorder and a reporter sending to Forest when telemetry is on', () => {
    buildInMemoryExecutor({ ...BASE_OPTIONS, telemetry: true });

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        stepMetrics: expect.any(StepMetricsAggregator),
        stepMetricsReporter: expect.any(StepMetricsReporter),
      }),
    );
    expect(ForestServerTelemetryPort).toHaveBeenCalledWith({
      envSecret: BASE_OPTIONS.envSecret,
      forestServerUrl: 'https://api.forestadmin.com',
    });
  });
});

describe('buildDatabaseExecutor', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
  const { Sequelize: MockedSequelize } = require('sequelize');

  const DB_OPTIONS = {
    ...BASE_OPTIONS,
    database: { uri: 'postgres://localhost/mydb', dialect: 'postgres' as const },
  };

  it('returns a WorkflowExecutor with start, stop, and state', () => {
    const executor = buildDatabaseExecutor(DB_OPTIONS);

    expect(executor).toHaveProperty('start');
    expect(executor).toHaveProperty('stop');
    expect(executor).toHaveProperty('state');
  });

  it('creates a DatabaseStore as runStore', () => {
    buildDatabaseExecutor(DB_OPTIONS);

    expect(DatabaseStore).toHaveBeenCalledTimes(1);
    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ runStore: expect.any(DatabaseStore) }),
    );
  });

  it('wires the database OAuth credentials store into the HTTP server', () => {
    buildDatabaseExecutor(DB_OPTIONS);

    expect(ExecutorHttpServer).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpOAuthCredentialsStore: expect.any(DatabaseMcpOAuthCredentialsStore),
      }),
    );
  });

  it('threads executorEncryptionKey into the CredentialEncryption given to the HTTP server', () => {
    buildDatabaseExecutor({ ...DB_OPTIONS, executorEncryptionKey: 'a'.repeat(64) });

    const { credentialEncryption } = jest.mocked(ExecutorHttpServer).mock.calls[0][0];

    expect(credentialEncryption.decrypt(credentialEncryption.encrypt('x').ciphertext)).toBe('x');
  });

  it('creates Sequelize with uri and passes remaining options through', () => {
    buildDatabaseExecutor(DB_OPTIONS);

    expect(MockedSequelize).toHaveBeenCalledWith('postgres://localhost/mydb', {
      dialect: 'postgres',
      logging: false,
    });
  });

  it('passes extra Sequelize options (logging, pool, ssl, etc.)', () => {
    buildDatabaseExecutor({
      ...BASE_OPTIONS,
      database: {
        uri: 'postgres://localhost/mydb',
        dialect: 'postgres',
        logging: false,
        pool: { max: 10, min: 2 },
      },
    });

    expect(MockedSequelize).toHaveBeenCalledWith('postgres://localhost/mydb', {
      dialect: 'postgres',
      logging: false,
      pool: { max: 10, min: 2 },
    });
  });

  it('forwards a caller-provided logging function to Sequelize', () => {
    const customLogger = jest.fn();
    buildDatabaseExecutor({
      ...BASE_OPTIONS,
      database: { uri: 'postgres://localhost/mydb', logging: customLogger },
    });

    expect(MockedSequelize).toHaveBeenCalledWith(
      'postgres://localhost/mydb',
      expect.objectContaining({ logging: customLogger }),
    );
  });

  it('keeps logging disabled when the caller passes logging: undefined', () => {
    buildDatabaseExecutor({
      ...BASE_OPTIONS,
      database: { uri: 'postgres://localhost/mydb', logging: undefined },
    });

    expect(MockedSequelize).toHaveBeenCalledWith(
      'postgres://localhost/mydb',
      expect.objectContaining({ logging: false }),
    );
  });

  it('creates Sequelize with options only when no uri is provided', () => {
    buildDatabaseExecutor({
      ...BASE_OPTIONS,
      database: { dialect: 'postgres', host: 'db.example.com', port: 5432, database: 'mydb' },
    });

    expect(MockedSequelize).toHaveBeenCalledWith({
      dialect: 'postgres',
      host: 'db.example.com',
      port: 5432,
      database: 'mydb',
      logging: false,
    });
  });

  it('shares the same common dependencies as buildInMemoryExecutor', () => {
    buildDatabaseExecutor(DB_OPTIONS);

    expect(ForestServerWorkflowPort).toHaveBeenCalledWith(
      expect.objectContaining({
        envSecret: BASE_OPTIONS.envSecret,
        forestServerUrl: 'https://api.forestadmin.com',
      }),
    );
    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ agentPort: expect.any(Object) }),
    );
  });

  it('gives the runner no step telemetry when telemetry is unset', () => {
    buildDatabaseExecutor(DB_OPTIONS);

    const [[config]] = MockedRunner.mock.calls;

    expect(config.stepMetrics).toBeUndefined();
    expect(config.stepMetricsReporter).toBeUndefined();
    expect(ForestServerTelemetryPort).not.toHaveBeenCalled();
  });

  it('gives the runner a step recorder and a reporter when telemetry is on', () => {
    buildDatabaseExecutor({ ...DB_OPTIONS, telemetry: true });

    expect(MockedRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        stepMetrics: expect.any(StepMetricsAggregator),
        stepMetricsReporter: expect.any(StepMetricsReporter),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// WorkflowExecutor composeur (start, stop, signal handlers, shutdown)
// ---------------------------------------------------------------------------

describe('WorkflowExecutor lifecycle', () => {
  let executor: ReturnType<typeof buildInMemoryExecutor>;
  let onSpy: jest.SpyInstance;
  let removeSpy: jest.SpyInstance;

  beforeEach(() => {
    // Setup Runner mock to have start/stop/state
    MockedRunner.prototype.start = jest.fn().mockResolvedValue(undefined);
    MockedRunner.prototype.stop = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(MockedRunner.prototype, 'state', {
      get: () => 'running',
      configurable: true,
    });

    onSpy = jest.spyOn(process, 'on');
    removeSpy = jest.spyOn(process, 'removeListener');

    executor = buildInMemoryExecutor(BASE_OPTIONS);
  });

  afterEach(() => {
    onSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('start() calls runner.start and server.start', async () => {
    await executor.start();

    expect(MockedRunner.prototype.start).toHaveBeenCalled();
  });

  it('start() registers SIGTERM and SIGINT handlers', async () => {
    await executor.start();

    expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
  });

  it('stop() removes signal handlers', async () => {
    await executor.start();
    await executor.stop();

    expect(removeSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
  });

  it('does not register signal handlers when manageProcessSignals is false', async () => {
    const exec = buildInMemoryExecutor({ ...BASE_OPTIONS, manageProcessSignals: false });
    await exec.start();

    // Embedded in a host process: the executor must never touch the host's signals.
    expect(onSpy).not.toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(onSpy).not.toHaveBeenCalledWith('SIGINT', expect.any(Function));
  });

  it('still drains the runner on stop() when manageProcessSignals is false', async () => {
    const exec = buildInMemoryExecutor({ ...BASE_OPTIONS, manageProcessSignals: false });
    await exec.start();
    await exec.stop();

    expect(removeSpy).not.toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(MockedRunner.prototype.stop).toHaveBeenCalled();
  });

  it('starts the automation poller once the HTTP server is up', async () => {
    await executor.start();

    expect(MockedAutomationPoller.prototype.start).toHaveBeenCalledTimes(1);
  });

  it('drains the automation poller before the runner', async () => {
    const order: string[] = [];
    MockedAutomationPoller.prototype.stop.mockImplementation(async () => {
      order.push('poller');
    });
    MockedRunner.prototype.stop.mockImplementation(async () => {
      order.push('runner');
    });

    await executor.start();
    await executor.stop();

    // The poller only ever calls out, so it has nothing to hand over to the runner.
    expect(order).toEqual(['poller', 'runner']);
  });

  it('stop() calls runner.stop', async () => {
    await executor.start();
    await executor.stop();

    expect(MockedRunner.prototype.stop).toHaveBeenCalled();
  });

  it('concurrent stop() calls share the same promise', async () => {
    await executor.start();

    const [r1, r2] = await Promise.all([executor.stop(), executor.stop()]);

    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
    // runner.stop is only called once (shared promise)
    expect(MockedRunner.prototype.stop).toHaveBeenCalledTimes(1);
  });

  it('stop() continues if HTTP server close fails', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { default: MockedHttpServer } = require('../src/http/executor-http-server');
    MockedHttpServer.prototype.stop = jest.fn().mockRejectedValue(new Error('server error'));
    MockedHttpServer.prototype.start = jest.fn().mockResolvedValue(undefined);

    const exec = buildInMemoryExecutor(BASE_OPTIONS);
    await exec.start();
    await exec.stop();

    // runner.stop still called despite server.stop failure
    expect(MockedRunner.prototype.stop).toHaveBeenCalled();
  });

  it('start() stops the runner when server.start fails (all-or-nothing boot)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { default: MockedHttpServer } = require('../src/http/executor-http-server');
    const originalStart = MockedHttpServer.prototype.start;
    MockedHttpServer.prototype.start = jest.fn().mockRejectedValue(new Error('migration failed'));

    try {
      const exec = buildInMemoryExecutor(BASE_OPTIONS);

      await expect(exec.start()).rejects.toThrow('migration failed');
      // the migration source is in server.start(); the runner must not be left polling
      expect(MockedRunner.prototype.stop).toHaveBeenCalled();
    } finally {
      MockedHttpServer.prototype.start = originalStart;
    }
  });

  it('state getter returns runner state', () => {
    expect(executor.state).toBe('running');
  });

  it('SIGTERM handler calls shutdown and sets exitCode=0 on success', async () => {
    jest.useFakeTimers();
    const originalExitCode = process.exitCode;
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    try {
      await executor.start();

      const sigtermCall = onSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
      if (!sigtermCall) throw new Error('SIGTERM handler not registered');
      const handler = sigtermCall[1] as () => Promise<void>;

      await handler();

      expect(process.exitCode).toBe(0);
      expect(MockedRunner.prototype.stop).toHaveBeenCalled();

      // Verify safety-net timer is scheduled and triggers process.exit when fired
      jest.runAllTimers();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      process.exitCode = originalExitCode;
      exitSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('SIGTERM handler sets exitCode=1 when shutdown throws', async () => {
    jest.useFakeTimers();
    const originalExitCode = process.exitCode;
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    MockedRunner.prototype.stop = jest.fn().mockRejectedValue(new Error('stop failed'));

    try {
      const exec = buildInMemoryExecutor(BASE_OPTIONS);
      await exec.start();

      const sigtermCall = onSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
      if (!sigtermCall) throw new Error('SIGTERM handler not registered');
      const handler = sigtermCall[1] as () => Promise<void>;

      await handler();

      expect(process.exitCode).toBe(1);

      jest.runAllTimers();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.exitCode = originalExitCode;
      exitSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('encryption key startup warning', () => {
  it('warns at startup when the encryption key is unset (no default key — fail closed)', () => {
    const logger = jest.fn();

    buildInMemoryExecutor({ ...BASE_OPTIONS, executorEncryptionKey: undefined, logger });

    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('FOREST_EXECUTOR_ENCRYPTION_KEY'),
    );
  });

  it('does not warn when the encryption key is set', () => {
    const logger = jest.fn();

    buildInMemoryExecutor({ ...BASE_OPTIONS, executorEncryptionKey: 'a'.repeat(64), logger });

    expect(logger).not.toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('FOREST_EXECUTOR_ENCRYPTION_KEY'),
    );
  });
});
