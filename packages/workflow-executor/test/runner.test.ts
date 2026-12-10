import type { StepContextConfig } from '../src/executors/step-executor-factory';
import type OAuthTokenService from '../src/oauth/token-service';
import type { AgentPort } from '../src/ports/agent-port';
import type { AiModelPort } from '../src/ports/ai-model-port';
import type { Logger } from '../src/ports/logger-port';
import type { RunStore } from '../src/ports/run-store';
import type { AvailableRunDispatch, WorkflowPort } from '../src/ports/workflow-port';
import type { StepMetricsReporterLifecycle } from '../src/telemetry/step-metrics-reporter';
import type { AvailableStepExecution } from '../src/types/execution-context';
import type { StepDefinition } from '../src/types/validated/step-definition';
import type { BaseChatModel } from '@forestadmin/ai-proxy';

import { drainActivityLogs } from '@forestadmin/forestadmin-client';

import {
  AiModelPortError,
  ConfigurationError,
  MalformedRunError,
  RunAlreadyInFlightError,
  RunNotFoundError,
  UserMismatchError,
} from '../src/errors';
import BaseStepExecutor from '../src/executors/base-step-executor';
import ConditionStepExecutor from '../src/executors/condition-step-executor';
import GuidanceStepExecutor from '../src/executors/guidance-step-executor';
import LoadRelatedRecordStepExecutor from '../src/executors/load-related-record-step-executor';
import McpStepExecutor from '../src/executors/mcp-step-executor';
import ReadRecordStepExecutor from '../src/executors/read-record-step-executor';
import StepExecutorFactory from '../src/executors/step-executor-factory';
import TriggerRecordActionStepExecutor from '../src/executors/trigger-record-action-step-executor';
import UpdateRecordStepExecutor from '../src/executors/update-record-step-executor';
import Runner from '../src/runner';
import SchemaCache from '../src/schema-cache';
import { TriggerType } from '../src/types/validated/execution';
import { StepExecutionMode, StepType } from '../src/types/validated/step-definition';

// ---------------------------------------------------------------------------
// Helpers
jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  drainActivityLogs: jest.fn().mockResolvedValue([]),
}));

// ---------------------------------------------------------------------------

const POLLING_INTERVAL_S = 1;
// The runner schedules its poll timer at pollingIntervalS * 1000, so advance fake timers in ms.
const POLLING_INTERVAL_MS = POLLING_INTERVAL_S * 1000;

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function createMockWorkflowPort(): jest.Mocked<WorkflowPort> {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn(),
    updateStepExecution: jest.fn().mockResolvedValue(null),
    getCollectionSchema: jest.fn(),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'renewed-lock' }),
  };
}

function createMockAiClient() {
  return {
    getModel: jest.fn().mockReturnValue({} as BaseChatModel),
    loadRemoteTools: jest.fn().mockResolvedValue([]),
    loadRemoteToolsWithFailures: jest.fn().mockResolvedValue({ tools: [], failures: [] }),
    closeConnections: jest.fn().mockResolvedValue(undefined),
  };
}

function createMockLogger(): jest.MockedFunction<Logger> {
  return jest.fn();
}

const VALID_ENV_SECRET = 'a'.repeat(64);
const VALID_AUTH_SECRET = 'test-auth-secret';

// eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-dynamic-require, global-require
const { version: EXECUTOR_VERSION } = require('../package.json') as { version: string };

function createMockRunStore(overrides: Partial<RunStore> = {}): jest.Mocked<RunStore> {
  return {
    init: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getStepExecutions: jest.fn().mockResolvedValue([]),
    saveStepExecution: jest.fn().mockResolvedValue(undefined),
    deleteStepExecution: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as jest.Mocked<RunStore>;
}

function createRunnerConfig(
  overrides: Partial<{
    agentPort: AgentPort;
    workflowPort: WorkflowPort;
    runStore: RunStore;
    aiModelPort: AiModelPort;
    logger: Logger;
    envSecret: string;
    authSecret: string;
    schemaCache: SchemaCache;
    stopTimeoutS: number;
    maxChainDepth: number;
    stepMetricsReporter: StepMetricsReporterLifecycle;
  }> = {},
) {
  return {
    agentPort: { probe: jest.fn().mockResolvedValue(undefined) } as unknown as AgentPort,
    workflowPort: createMockWorkflowPort(),
    runStore: {
      init: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      getStepExecutions: jest.fn().mockResolvedValue([]),
      saveStepExecution: jest.fn().mockResolvedValue(undefined),
      deleteStepExecution: jest.fn().mockResolvedValue(undefined),
    } as unknown as RunStore,
    pollingIntervalS: POLLING_INTERVAL_S,
    aiModelPort: createMockAiClient() as unknown as AiModelPort,
    forestServerUrl: 'https://api.forestadmin.com',
    logger: createMockLogger(),
    schemaCache: new SchemaCache(),
    envSecret: VALID_ENV_SECRET,
    authSecret: VALID_AUTH_SECRET,
    mcpOAuthTokenService: {
      getAccessToken: jest.fn().mockResolvedValue('access-token'),
    } as unknown as OAuthTokenService,
    ...overrides,
  };
}

function makeStepDefinition(stepType: StepType): StepDefinition {
  if (stepType === StepType.Condition) {
    return {
      type: StepType.Condition,
      options: ['opt1', 'opt2'],
      executionType: StepExecutionMode.Manual,
    };
  }

  if (stepType === StepType.Mcp) {
    return {
      type: StepType.Mcp,
      executionType: StepExecutionMode.AutomatedWithConfirmation,
      mcpServerId: 'default-mcp-id',
    };
  }

  if (stepType === StepType.Guidance) {
    return { type: StepType.Guidance, executionType: StepExecutionMode.Manual };
  }

  return {
    type: stepType as Exclude<StepType, StepType.Condition | StepType.Mcp | StepType.Guidance>,
    executionType: StepExecutionMode.FullyAutomated,
  };
}

function makePendingStep(
  overrides: Partial<AvailableStepExecution> & { stepType?: StepType } = {},
): AvailableStepExecution {
  const { stepType = StepType.ReadRecord, ...rest } = overrides;

  return {
    runId: 'run-1',
    stepId: 'step-1',
    stepIndex: 0,
    timezone: 'UTC',
    collectionId: 'col-1',
    triggerType: TriggerType.Manual,
    baseRecordRef: { collectionName: 'customers', recordId: ['1'], stepIndex: 0 },
    stepDefinition: makeStepDefinition(stepType),
    previousSteps: [],
    user: {
      id: 1,
      email: 'test@example.com',
      firstName: 'Test',
      lastName: 'User',
      team: 'admin',
      renderingId: 1,
      role: 'admin',
      permissionLevel: 'admin',
      tags: {},
    },
    ...rest,
  };
}

function makePendingDispatch(
  overrides: Partial<AvailableStepExecution> & { stepType?: StepType } = {},
  forestServerToken = 'test-forest-token',
) {
  return { step: makePendingStep(overrides), auth: { forestServerToken }, lockedAt: null };
}

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

let executeSpy: jest.SpyInstance;
let runner: Runner;

beforeAll(() => {
  jest.useFakeTimers();
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.clearAllTimers();

  executeSpy = jest.spyOn(BaseStepExecutor.prototype, 'execute').mockResolvedValue({
    stepOutcome: { type: 'record', stepId: 'step-1', stepIndex: 0, status: 'success' },
  });
});

afterEach(async () => {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (runner && runner.state !== 'stopped') {
    await runner.stop();
    (runner as Runner | undefined) = undefined;
  }

  jest.clearAllTimers();
});

// triggerPoll acknowledges as soon as the run is claimed and validated; the chain then runs
// detached. Tests asserting on what the chain produced must wait for it separately.
async function drainRuns(target: Runner): Promise<void> {
  await (target as unknown as { inFlightRuns: { drain(): Promise<void> } }).inFlightRuns.drain();
}

async function triggerAndDrain(
  target: Runner,
  runId: string,
  options?: Parameters<Runner['triggerPoll']>[1],
): Promise<void> {
  await target.triggerPoll(runId, options);
  await drainRuns(target);
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

describe('start', () => {
  it('should call runStore.init() on start', async () => {
    const config = createRunnerConfig();
    runner = new Runner(config);

    await runner.start();

    expect(config.runStore.init).toHaveBeenCalledTimes(1);
  });

  it('should not call runStore.init() twice if already started', async () => {
    const config = createRunnerConfig();
    runner = new Runner(config);

    await runner.start();
    await runner.start();

    expect(config.runStore.init).toHaveBeenCalledTimes(1);
  });

  it('should throw ConfigurationError when envSecret is invalid', async () => {
    runner = new Runner(createRunnerConfig({ envSecret: 'bad' }));

    await expect(runner.start()).rejects.toThrow(ConfigurationError);
    await expect(runner.start()).rejects.toThrow('envSecret must be a 64-character hex string');
  });

  it('should throw ConfigurationError when authSecret is empty', async () => {
    runner = new Runner(createRunnerConfig({ authSecret: '' }));

    await expect(runner.start()).rejects.toThrow(ConfigurationError);
    await expect(runner.start()).rejects.toThrow('authSecret must be a non-empty string');
  });

  it('probes the agent before initialising the run store', async () => {
    const agentPort = { probe: jest.fn().mockResolvedValue(undefined) } as unknown as AgentPort;
    const config = createRunnerConfig({ agentPort });
    runner = new Runner(config);

    await runner.start();

    const probeOrder = (agentPort.probe as jest.Mock).mock.invocationCallOrder[0];
    const initOrder = (config.runStore.init as jest.Mock).mock.invocationCallOrder[0];
    expect(probeOrder).toBeLessThan(initOrder);
  });

  it('does not init the run store when agent probe fails', async () => {
    const agentPort = {
      probe: jest.fn().mockRejectedValue(new Error('cannot reach agent')),
    } as unknown as AgentPort;
    const config = createRunnerConfig({ agentPort });
    runner = new Runner(config);

    await expect(runner.start()).rejects.toThrow('cannot reach agent');
    expect(config.runStore.init).not.toHaveBeenCalled();
    expect(runner.state).toBe('idle');
  });

  it('reports the executor version to the orchestrator on start', async () => {
    const config = createRunnerConfig();
    runner = new Runner(config);

    await runner.start();

    expect(config.workflowPort.reportExecutorMetadata).toHaveBeenCalledWith({
      version: EXECUTOR_VERSION,
    });
  });

  it('does not fail start and logs a warning when reporting the version rejects', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.reportExecutorMetadata.mockRejectedValueOnce(new Error('orchestrator down'));
    const logger = createMockLogger();
    runner = new Runner(createRunnerConfig({ workflowPort, logger }));

    await expect(runner.start()).resolves.toBeUndefined();
    expect(runner.state).toBe('running');

    await flushPromises();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Failed to report executor version to orchestrator',
      {
        version: EXECUTOR_VERSION,
        error: 'orchestrator down',
      },
    );
  });

  it('stringifies a non-Error rejection when logging the report failure', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.reportExecutorMetadata.mockRejectedValueOnce('boom');
    const logger = createMockLogger();
    runner = new Runner(createRunnerConfig({ workflowPort, logger }));

    await runner.start();

    await flushPromises();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Failed to report executor version to orchestrator',
      {
        version: EXECUTOR_VERSION,
        error: 'boom',
      },
    );
  });

  it('does not block start when the report never settles', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.reportExecutorMetadata.mockReturnValue(new Promise<void>(() => {}));
    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.start()).resolves.toBeUndefined();
    expect(runner.state).toBe('running');
  });
});

describe('stop', () => {
  it('should call runStore.close() on stop', async () => {
    const config = createRunnerConfig();
    runner = new Runner(config);

    await runner.start();
    await runner.stop();

    expect(config.runStore.close).toHaveBeenCalledTimes(1);
  });

  it('should no-op when called on an idle runner', async () => {
    runner = new Runner(createRunnerConfig());

    await expect(runner.stop()).resolves.toBeUndefined();
    expect(runner.state).toBe('idle');
  });

  it('should no-op when called twice on a running runner', async () => {
    const config = createRunnerConfig();
    runner = new Runner(config);

    await runner.start();
    await runner.stop();
    await runner.stop();

    expect(config.runStore.close).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

describe('graceful shutdown', () => {
  it('state transitions: idle → running → draining → stopped', async () => {
    runner = new Runner(createRunnerConfig());

    expect(runner.state).toBe('idle');

    await runner.start();
    expect(runner.state).toBe('running');

    const stopPromise = runner.stop();
    expect(runner.state).toBe('draining');

    await stopPromise;
    expect(runner.state).toBe('stopped');
  });

  it('throws when start() is called after stop()', async () => {
    runner = new Runner(createRunnerConfig());
    await runner.start();
    await runner.stop();

    await expect(runner.start()).rejects.toThrow('Runner has been stopped and cannot be restarted');
  });

  it('logs resource cleanup failure during stop', async () => {
    const logger = createMockLogger();
    const aiClient = createMockAiClient();
    aiClient.closeConnections.mockRejectedValueOnce(new Error('connection leak'));

    runner = new Runner(
      createRunnerConfig({ logger, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await runner.start();
    await runner.stop();

    expect(logger).toHaveBeenCalledWith(
      'Error',
      'Resource cleanup failed during shutdown',
      expect.objectContaining({ error: 'connection leak' }),
    );
  });

  it('state resets to idle on start failure', async () => {
    const config = createRunnerConfig();
    (config.runStore.init as jest.Mock).mockRejectedValueOnce(new Error('init failed'));
    runner = new Runner(config);

    await expect(runner.start()).rejects.toThrow('init failed');
    expect(runner.state).toBe('idle');
  });

  it('stop() waits for in-flight steps before resolving', async () => {
    let resolveStep!: () => void;
    const stepPromise = new Promise<void>(resolve => {
      resolveStep = resolve;
    });

    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [makePendingDispatch({ runId: 'run-1', stepId: 'step-1' })],
      malformed: [],
    });

    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: () =>
        stepPromise.then(() => ({
          stepOutcome: { type: 'condition', stepId: 'step-1', stepIndex: 0, status: 'success' },
        })),
    } as never);

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    let stopResolved = false;
    const stopPromise = runner.stop().then(() => {
      stopResolved = true;
    });

    // stop() should not resolve while step is in flight
    await flushPromises();
    expect(stopResolved).toBe(false);

    // Resolve the step
    resolveStep();
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it('stop() resolves after timeout when step is stuck', async () => {
    const workflowPort = createMockWorkflowPort();
    const logger = createMockLogger();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [makePendingDispatch({ runId: 'run-1', stepId: 'stuck-step' })],
      malformed: [],
    });

    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: () => new Promise(() => {}), // never resolves
    } as never);

    // 0.05s → 50ms drain timeout (runner multiplies by 1000); keeps the real-timer stop() fast.
    runner = new Runner(createRunnerConfig({ workflowPort, logger, stopTimeoutS: 0.05 }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    jest.useRealTimers();
    await runner.stop();
    jest.useFakeTimers();

    expect(logger).toHaveBeenCalledWith(
      'Error',
      'Drain timeout — runs still in flight',
      expect.objectContaining({
        remainingRuns: ['run-1'],
        timeoutS: 0.05,
      }),
    );
    expect(runner.state).toBe('stopped');
  });

  it('stop() resolves immediately when no steps are in flight', async () => {
    const logger = createMockLogger();
    runner = new Runner(createRunnerConfig({ logger }));
    await runner.start();
    await runner.stop();

    expect(logger).not.toHaveBeenCalledWith('Info', 'Draining in-flight runs', expect.anything());
    expect(runner.state).toBe('stopped');
  });

  it('stop() awaits the activity log drain before closing resources', async () => {
    const config = createRunnerConfig();
    const callOrder: string[] = [];
    let releaseDrain!: () => void;

    (drainActivityLogs as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<string[]>(resolve => {
          releaseDrain = () => {
            callOrder.push('activityLogDrain');
            resolve([]);
          };
        }),
    );
    (config.aiModelPort.closeConnections as jest.Mock).mockImplementation(async () => {
      callOrder.push('aiClose');
    });
    (config.runStore.close as jest.Mock).mockImplementation(async () => {
      callOrder.push('runStoreClose');
    });

    runner = new Runner(config);
    await runner.start();
    const stopPromise = runner.stop();

    await Promise.resolve();
    await Promise.resolve();
    expect(callOrder).toEqual([]);

    releaseDrain();
    await stopPromise;

    expect(callOrder[0]).toBe('activityLogDrain');
    expect(callOrder.slice(1).sort()).toEqual(['aiClose', 'runStoreClose']);
  });

  it('bounds the activity log drain by the time left of stopTimeoutS and names what it left unfinished', async () => {
    const logger = createMockLogger();
    (drainActivityLogs as jest.Mock).mockResolvedValueOnce(["'index' request on 'users'"]);
    runner = new Runner(createRunnerConfig({ logger, stopTimeoutS: 5 }));
    await runner.start();

    await runner.stop();

    const [timeoutMs] = (drainActivityLogs as jest.Mock).mock.calls.at(-1);
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(5_000);
    expect(logger).toHaveBeenCalledWith('Error', 'Drain timeout — activity logs still in flight', {
      unfinished: ["'index' request on 'users'"],
      timeoutS: 5,
    });
    expect(runner.state).toBe('stopped');
  });

  it('stops after the drain timeout while a poll never answers, and says the poll was pending', async () => {
    const workflowPort = createMockWorkflowPort();
    const runStore = createMockRunStore();
    const logger = createMockLogger();
    workflowPort.getAvailableRuns.mockReturnValueOnce(new Promise(() => {}));
    runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger, stopTimeoutS: 0.05 }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    const stopping = runner.stop();
    await jest.advanceTimersByTimeAsync(50);
    await stopping;

    expect(runner.state).toBe('stopped');
    expect(runStore.close).toHaveBeenCalledWith(logger);
    expect(logger).toHaveBeenCalledWith(
      'Error',
      'Drain timeout — runs still in flight',
      expect.objectContaining({ remainingRuns: [], pollInProgress: true, timeoutS: 0.05 }),
    );
  });

  it('logs drain info when steps are in flight', async () => {
    let resolveStep!: () => void;
    const stepPromise = new Promise<void>(resolve => {
      resolveStep = resolve;
    });

    const workflowPort = createMockWorkflowPort();
    const logger = createMockLogger();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [makePendingDispatch({ runId: 'run-1', stepId: 'step-1' })],
      malformed: [],
    });

    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: () =>
        stepPromise.then(() => ({
          stepOutcome: { type: 'condition', stepId: 'step-1', stepIndex: 0, status: 'success' },
        })),
    } as never);

    runner = new Runner(createRunnerConfig({ workflowPort, logger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    resolveStep();
    await runner.stop();

    expect(logger).toHaveBeenCalledWith('Info', 'Draining in-flight runs', {
      count: 1,
      runs: ['run-1'],
    });
    expect(logger).toHaveBeenCalledWith('Info', 'All in-flight runs drained', {});
  });
});

describe('step telemetry', () => {
  function createReporter(): jest.Mocked<StepMetricsReporterLifecycle> {
    return { start: jest.fn(), stop: jest.fn().mockResolvedValue(undefined) };
  }

  it('starts the reporter when the runner starts', async () => {
    const stepMetricsReporter = createReporter();
    runner = new Runner(createRunnerConfig({ stepMetricsReporter }));

    await runner.start();

    expect(stepMetricsReporter.start).toHaveBeenCalledTimes(1);
    expect(stepMetricsReporter.stop).not.toHaveBeenCalled();
  });

  it('does not start the reporter when the agent probe fails', async () => {
    const stepMetricsReporter = createReporter();
    const agentPort = {
      probe: jest.fn().mockRejectedValue(new Error('unreachable')),
    } as unknown as AgentPort;
    runner = new Runner(createRunnerConfig({ agentPort, stepMetricsReporter }));

    await expect(runner.start()).rejects.toThrow('unreachable');

    expect(stepMetricsReporter.start).not.toHaveBeenCalled();
  });

  it('starts even when the reporter throws on start, and warns', async () => {
    const stepMetricsReporter = createReporter();
    stepMetricsReporter.start.mockImplementation(() => {
      throw new Error('boom');
    });
    const logger = createMockLogger();
    runner = new Runner(createRunnerConfig({ stepMetricsReporter, logger }));

    await runner.start();

    expect(runner.state).toBe('running');
    expect(logger).toHaveBeenCalledWith('Warn', 'Failed to start step telemetry', {
      error: 'boom',
    });
  });

  it('flushes the reporter once on stop, after the in-flight runs drained', async () => {
    const calls: string[] = [];
    let resolveStep!: () => void;
    const stepPromise = new Promise<void>(resolve => {
      resolveStep = resolve;
    });
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [makePendingDispatch({ runId: 'run-1', stepId: 'step-1' })],
      malformed: [],
    });
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: () =>
        stepPromise.then(() => {
          calls.push('step');

          return {
            stepOutcome: { type: 'condition', stepId: 'step-1', stepIndex: 0, status: 'success' },
          };
        }),
    } as never);
    const stepMetricsReporter = createReporter();
    stepMetricsReporter.stop.mockImplementation(async () => {
      calls.push('flush');
    });
    runner = new Runner(createRunnerConfig({ workflowPort, stepMetricsReporter }));
    await runner.start();
    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    const stopping = runner.stop();
    await flushPromises();
    expect(calls).toEqual([]);

    resolveStep();
    await stopping;
    await runner.stop();

    expect(calls).toEqual(['step', 'flush']);
    expect(stepMetricsReporter.stop).toHaveBeenCalledTimes(1);
  });

  it('flushes alongside the activity log drain, before closing resources', async () => {
    const stepMetricsReporter = createReporter();
    const config = createRunnerConfig({ stepMetricsReporter });
    const callOrder: string[] = [];
    let releaseDrain!: () => void;
    (drainActivityLogs as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<string[]>(resolve => {
          releaseDrain = () => resolve([]);
        }),
    );
    stepMetricsReporter.stop.mockImplementation(async () => {
      callOrder.push('flush');
    });
    (config.runStore.close as jest.Mock).mockImplementation(async () => {
      callOrder.push('runStoreClose');
    });
    runner = new Runner(config);
    await runner.start();

    const stopping = runner.stop();
    await flushPromises();
    expect(callOrder).toEqual(['flush']);

    releaseDrain();
    await stopping;

    expect(callOrder).toEqual(['flush', 'runStoreClose']);
  });

  it('stops within stopTimeoutS when the flush never ends', async () => {
    const stepMetricsReporter = createReporter();
    stepMetricsReporter.stop.mockReturnValue(new Promise(() => {}));
    const runStore = createMockRunStore();
    const logger = createMockLogger();
    runner = new Runner(
      createRunnerConfig({ stepMetricsReporter, runStore, logger, stopTimeoutS: 0.05 }),
    );
    await runner.start();

    const stopping = runner.stop();
    await jest.advanceTimersByTimeAsync(50);
    await stopping;

    expect(runner.state).toBe('stopped');
    expect(runStore.close).toHaveBeenCalledWith(logger);
    expect(logger).toHaveBeenCalledWith(
      'Debug',
      'Step telemetry flush cut short by the stop timeout',
      { timeoutS: 0.05 },
    );
  });

  it('closes resources when the flush rejects, and logs it at debug level', async () => {
    const stepMetricsReporter = createReporter();
    stepMetricsReporter.stop.mockRejectedValue(new Error('boom'));
    const runStore = createMockRunStore();
    const logger = createMockLogger();
    runner = new Runner(createRunnerConfig({ stepMetricsReporter, runStore, logger }));
    await runner.start();

    await runner.stop();

    expect(runner.state).toBe('stopped');
    expect(runStore.close).toHaveBeenCalledWith(logger);
    expect(logger).toHaveBeenCalledWith('Debug', 'Step telemetry flush failed', { error: 'boom' });
  });
});

// ---------------------------------------------------------------------------
// Polling loop
// ---------------------------------------------------------------------------

describe('polling loop', () => {
  it('schedules a poll after pollingIntervalS', async () => {
    const workflowPort = createMockWorkflowPort();
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    expect(workflowPort.getAvailableRuns).not.toHaveBeenCalled();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);
  });

  it('reschedules automatically after each cycle', async () => {
    const workflowPort = createMockWorkflowPort();
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(2);
  });

  it('stop() prevents scheduling a new cycle', async () => {
    const workflowPort = createMockWorkflowPort();
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);

    await runner.stop();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS * 3);
    await flushPromises();

    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);
  });

  it('stop() clears the pending timer', async () => {
    const workflowPort = createMockWorkflowPort();
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    await runner.stop();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.getAvailableRuns).not.toHaveBeenCalled();
  });

  it('calling start() twice does not schedule two timers', async () => {
    const workflowPort = createMockWorkflowPort();
    runner = new Runner(createRunnerConfig({ workflowPort }));

    await runner.start();
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);
  });

  describe('parallel runs', () => {
    function blockExecutions(count: number): Array<() => void> {
      return Array.from({ length: count }, () => {
        const release = { fn: (): void => {} };
        executeSpy.mockReturnValueOnce(
          new Promise(resolve => {
            release.fn = () =>
              resolve({
                stepOutcome: { type: 'record', stepId: 'step-1', stepIndex: 0, status: 'success' },
              });
          }),
        );

        return () => release.fn();
      });
    }

    function batchOf(count: number, prefix = 'run') {
      return Array.from({ length: count }, (_unused, index) =>
        makePendingDispatch({ runId: `${prefix}-${index}` }),
      );
    }

    it('asks for every run slot on the first poll', async () => {
      const workflowPort = createMockWorkflowPort();
      runner = new Runner(createRunnerConfig({ workflowPort }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenCalledWith(10);
    });

    it('polls again while earlier runs are still executing, for the slots left free', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();
      const releases = blockExecutions(3);
      workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: batchOf(3), malformed: [] });
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await flushPromises();
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenNthCalledWith(2, 7);
      expect(logger).toHaveBeenCalledWith(
        'Debug',
        'Poll cycle completed',
        expect.objectContaining({ requested: 7, fetched: 0 }),
      );

      releases.forEach(release => release());
      await drainRuns(runner);
    });

    it('does not call the orchestrator while every slot is busy, and polls again later', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();
      const releases = blockExecutions(10);
      workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: batchOf(10), malformed: [] });
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await flushPromises();
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith('Debug', 'Poll cycle skipped, every run slot is busy', {
        inFlight: 10,
      });

      releases.forEach(release => release());
      await drainRuns(runner);
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenNthCalledWith(2, 10);
    });

    it('waits for runs started by a poll when stopping', async () => {
      const workflowPort = createMockWorkflowPort();
      const [release] = blockExecutions(1);
      workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: batchOf(1), malformed: [] });
      runner = new Runner(createRunnerConfig({ workflowPort }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await flushPromises();

      let stopped = false;
      const stopping = runner.stop().then(() => {
        stopped = true;
      });
      await flushPromises();

      expect(stopped).toBe(false);

      release();
      await stopping;

      expect(stopped).toBe(true);
      expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
        'run-0',
        expect.objectContaining({ status: 'success' }),
      );
    });

    it('does not start a second copy of a run already executing, and names it', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();
      const [release] = blockExecutions(1);
      workflowPort.getAvailableRuns
        .mockResolvedValueOnce({ pending: batchOf(1), malformed: [] })
        .mockResolvedValueOnce({ pending: batchOf(1), malformed: [] });
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await flushPromises();
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenNthCalledWith(2, 9);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith(
        'Info',
        'Poll cycle completed',
        expect.objectContaining({ dispatching: 0, alreadyInFlight: ['run-0'] }),
      );

      release();
      await drainRuns(runner);
    });

    it('hands back the runs a poll brought back beyond the slots a trigger took meanwhile', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();
      const releases = blockExecutions(10);

      let answer: (value: Awaited<ReturnType<WorkflowPort['getAvailableRuns']>>) => void = () => {};

      workflowPort.getAvailableRuns.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );
      workflowPort.getAvailableRun.mockResolvedValue(makePendingDispatch({ runId: 'run-T' }));
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      await runner.triggerPoll('run-T');
      answer({
        pending: batchOf(10).map((dispatch, index) => ({ ...dispatch, lockedAt: `lock-${index}` })),
        malformed: [],
      });
      await flushPromises();
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenCalledWith(10);
      expect(executeSpy).toHaveBeenCalledTimes(10);
      expect(workflowPort.releaseRun).toHaveBeenCalledTimes(1);
      expect(workflowPort.releaseRun).toHaveBeenCalledWith('run-9', 'lock-9');
      expect(logger).toHaveBeenCalledWith(
        'Info',
        'Poll answered with more runs than free slots, handing the extra back',
        { runIds: ['run-9'] },
      );

      releases.forEach(release => release());
      await drainRuns(runner);
    });

    it('hands back, without starting, what a poll brought back after stop() began', async () => {
      const logger = createMockLogger();
      const workflowPort = createMockWorkflowPort();
      const runStore = createMockRunStore();

      let answer: (value: Awaited<ReturnType<WorkflowPort['getAvailableRuns']>>) => void = () => {};

      workflowPort.getAvailableRuns.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );
      runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      const stopping = runner.stop();
      await flushPromises();
      expect(runStore.close).not.toHaveBeenCalled();
      answer({
        pending: [
          { ...makePendingDispatch({ runId: 'run-0' }), lockedAt: '2026-09-30T10:00:00.123Z' },
        ],
        malformed: [
          {
            runId: '99',
            stepId: 'broken-step',
            stepIndex: 0,
            userMessage: 'The workflow step configuration is invalid.',
            technicalMessage: 'Invalid step definition',
          },
        ],
      });
      await stopping;

      expect(runStore.close).toHaveBeenCalledWith(logger);
      expect(workflowPort.releaseRun).toHaveBeenCalledWith('run-0', '2026-09-30T10:00:00.123Z');
      expect(executeSpy).not.toHaveBeenCalled();
      expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
        '99',
        expect.objectContaining({ stepId: 'broken-step', status: 'error' }),
      );
    });

    it('logs FATAL instead of an unhandled rejection when a polled chain rejects', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();
      logger.mockImplementation((_level, message, context) => {
        if (message !== 'FATAL: in-flight chain rejected' && context?.runId === 'run-0') {
          throw new Error('host logger exploded');
        }
      });
      const unhandled: unknown[] = [];
      const collect = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', collect);
      workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: batchOf(1), malformed: [] });
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      try {
        jest.advanceTimersByTime(POLLING_INTERVAL_MS);
        await flushPromises();
        await drainRuns(runner);
        await flushPromises();

        expect(logger).toHaveBeenCalledWith(
          'Error',
          'FATAL: in-flight chain rejected',
          expect.objectContaining({ runId: 'run-0', error: 'host logger exploded' }),
        );
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', collect);
      }
    });

    it('counts a run started from the front as a busy slot', async () => {
      const workflowPort = createMockWorkflowPort();
      const [release] = blockExecutions(1);
      workflowPort.getAvailableRun.mockResolvedValue(makePendingDispatch({ runId: 'run-x' }));
      runner = new Runner(createRunnerConfig({ workflowPort }));
      await runner.start();
      await runner.triggerPoll('run-x');

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      expect(workflowPort.getAvailableRuns).toHaveBeenCalledWith(9);

      release();
      await drainRuns(runner);
    });

    it('does not start runs when stop() lands while a malformed run is being reported', async () => {
      const workflowPort = createMockWorkflowPort();
      const logger = createMockLogger();

      let finishReport: () => void = () => {};

      workflowPort.updateStepExecution.mockReturnValueOnce(
        new Promise(resolve => {
          finishReport = () => resolve(null);
        }),
      );
      workflowPort.getAvailableRuns.mockResolvedValueOnce({
        pending: batchOf(2).map((dispatch, index) => ({
          ...dispatch,
          lockedAt: `2026-09-30T10:00:00.00${index}Z`,
        })),
        malformed: [
          {
            runId: '99',
            stepId: 'broken-step',
            stepIndex: 0,
            userMessage: 'The workflow step configuration is invalid.',
            technicalMessage: 'Invalid step definition',
          },
        ],
      });
      runner = new Runner(createRunnerConfig({ workflowPort, logger }));
      await runner.start();

      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();
      const stopping = runner.stop();
      finishReport();
      await stopping;

      expect(executeSpy).not.toHaveBeenCalled();
      expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
        '99',
        expect.objectContaining({ stepId: 'broken-step', status: 'error' }),
      );
      expect(logger).toHaveBeenCalledWith(
        'Info',
        'Poll answered after stop began, handing the claimed runs back',
        { runIds: ['run-0', 'run-1'] },
      );
      expect(workflowPort.releaseRun.mock.calls).toEqual([
        ['run-0', '2026-09-30T10:00:00.000Z'],
        ['run-1', '2026-09-30T10:00:00.001Z'],
      ]);
    });

    describe('when a poll answers after stop() began', () => {
      type PollAnswer = Awaited<ReturnType<WorkflowPort['getAvailableRuns']>>;

      function answerPollLater(workflowPort: jest.Mocked<WorkflowPort>) {
        let answer: (value: PollAnswer) => void = () => {};

        workflowPort.getAvailableRuns.mockReturnValueOnce(
          new Promise(resolve => {
            answer = resolve;
          }),
        );

        return (value: PollAnswer) => answer(value);
      }

      function claimed(runId: string, lockedAt: string) {
        return { ...makePendingDispatch({ runId }), lockedAt };
      }

      it('does not hand back a claim this executor is already running', async () => {
        const workflowPort = createMockWorkflowPort();
        const [release] = blockExecutions(1);
        workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: batchOf(1), malformed: [] });
        const answerPoll = answerPollLater(workflowPort);
        runner = new Runner(createRunnerConfig({ workflowPort }));
        await runner.start();

        jest.advanceTimersByTime(POLLING_INTERVAL_MS);
        await flushPromises();
        await flushPromises();
        jest.advanceTimersByTime(POLLING_INTERVAL_MS);
        await flushPromises();
        const stopping = runner.stop();
        answerPoll({
          pending: [claimed('run-0', 'lock-0'), claimed('run-1', 'lock-1')],
          malformed: [],
        });
        await flushPromises();
        release();
        await stopping;

        expect(workflowPort.getAvailableRuns).toHaveBeenNthCalledWith(2, 9);
        expect(workflowPort.releaseRun.mock.calls).toEqual([['run-1', 'lock-1']]);
        expect(executeSpy).toHaveBeenCalledTimes(1);
      });

      it('stop() waits for the claims to be handed back before closing', async () => {
        const logger = createMockLogger();
        const workflowPort = createMockWorkflowPort();
        const runStore = createMockRunStore();

        let finishRelease: () => void = () => {};

        workflowPort.releaseRun.mockReturnValueOnce(
          new Promise(resolve => {
            finishRelease = resolve;
          }),
        );
        const answerPoll = answerPollLater(workflowPort);
        runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger }));
        await runner.start();

        jest.advanceTimersByTime(POLLING_INTERVAL_MS);
        await flushPromises();
        let stopped = false;
        const stopping = runner.stop().then(() => {
          stopped = true;
        });
        answerPoll({ pending: [claimed('run-0', 'lock-0')], malformed: [] });
        await jest.advanceTimersByTimeAsync(0);

        expect(workflowPort.releaseRun).toHaveBeenCalledWith('run-0', 'lock-0');
        expect(stopped).toBe(false);
        expect(runStore.close).not.toHaveBeenCalled();

        finishRelease();
        await stopping;

        expect(runStore.close).toHaveBeenCalledWith(logger);
      });

      it('still shuts down when handing a claim back rejects', async () => {
        const workflowPort = createMockWorkflowPort();
        const runStore = createMockRunStore();
        const logger = createMockLogger();
        workflowPort.releaseRun.mockRejectedValueOnce(new Error('orchestrator unreachable'));
        const answerPoll = answerPollLater(workflowPort);
        runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger }));
        await runner.start();

        jest.advanceTimersByTime(POLLING_INTERVAL_MS);
        await flushPromises();
        const stopping = runner.stop();
        answerPoll({ pending: [claimed('run-0', 'lock-0')], malformed: [] });
        await stopping;

        expect(runner.state).toBe('stopped');
        expect(runStore.close).toHaveBeenCalledWith(logger);
        expect(logger).toHaveBeenCalledWith(
          'Error',
          'Poll cycle failed',
          expect.objectContaining({ error: 'orchestrator unreachable' }),
        );
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

describe('trigger acknowledgement', () => {
  it('resolves while the chain is still executing', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const unblockRef = { fn: (): void => {} };
    executeSpy.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          unblockRef.fn = () =>
            resolve({
              stepOutcome: { type: 'record', stepId: 'step-0', stepIndex: 0, status: 'success' },
            });
        }),
    );
    workflowPort.updateStepExecution.mockResolvedValue(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await runner.triggerPoll('run-1');

    const registry = (runner as unknown as { inFlightRuns: { has(id: string): boolean } })
      .inFlightRuns;
    expect(registry.has('run-1')).toBe(true);
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();

    await flushPromises();
    unblockRef.fn();
    await drainRuns(runner);

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ stepId: 'step-0', stepIndex: 0, status: 'success' }),
    );
  });

  it('drains a chain started by a trigger on stop()', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const unblockRef = { fn: (): void => {} };
    executeSpy.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          unblockRef.fn = () =>
            resolve({
              stepOutcome: { type: 'record', stepId: 'step-0', stepIndex: 0, status: 'success' },
            });
        }),
    );
    workflowPort.updateStepExecution.mockResolvedValue(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();
    await runner.triggerPoll('run-1');

    let stopped = false;
    const stopping = runner.stop().then(() => {
      stopped = true;
    });

    await Promise.resolve();
    expect(stopped).toBe(false);

    unblockRef.fn();
    await stopping;

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ stepId: 'step-0', status: 'success' }),
    );
  });

  it('resolves even when the chain later reports an error outcome', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockRejectedValueOnce(new Error('contract violated')),
    });

    const unblockRef = { fn: (): void => {} };
    workflowPort.updateStepExecution.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          unblockRef.fn = () => resolve(null);
        }),
    );

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1')).resolves.toBeUndefined();

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'error' }),
    );

    unblockRef.fn();
    await drainRuns(runner);
  });

  it('logs FATAL with the cause when the detached chain rejects', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    mockLogger.mockImplementationOnce(() => {
      throw new Error('host logger exploded');
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));

    await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'FATAL: in-flight chain rejected',
      expect.objectContaining({ runId: 'run-1', error: 'host logger exploded' }),
    );
  });

  it('survives a host logger that throws from the detached chain handler', async () => {
    const workflowPort = createMockWorkflowPort();
    const alwaysThrows = jest.fn(() => {
      throw new Error('host logger always explodes');
    });
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: alwaysThrows }));

    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(rejections).toStrictEqual([]);
  });

  it('still rejects when the run cannot be claimed', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRun.mockResolvedValue(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunNotFoundError);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('still rejects when the bearer user does not own the run', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-0' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1', { bearerUserId: step.user.id + 1 })).rejects.toThrow(
      UserMismatchError,
    );
    expect(executeSpy).not.toHaveBeenCalled();

    // A validation that rejects before the ack must leave no registry entry behind, or every later
    // trigger for that run would be refused as already in flight.
    await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('deduplication', () => {
  it('skips a run already tracked in inFlightRuns', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'inflight-step' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    // Block the first execution so the key stays in-flight
    const unblockRef = { fn: (): void => {} };
    executeSpy.mockReturnValueOnce(
      new Promise(resolve => {
        unblockRef.fn = () =>
          resolve({
            stepOutcome: {
              type: 'record',
              stepId: 'inflight-step',
              stepIndex: 0,
              status: 'success',
            },
          });
      }),
    );

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const poll1 = runner.triggerPoll('run-1');
    await Promise.resolve(); // let getAvailableRun resolve and step key get added

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunAlreadyInFlightError);

    expect(executeSpy).toHaveBeenCalledTimes(1);

    unblockRef.fn();
    await poll1;
    await drainRuns(runner);
  });

  it('removes the run entry after successful execution', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-dedup' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await triggerAndDrain(runner, 'run-1');
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  it('removes the run entry even when executor construction fails', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-throws' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      throw new Error('construction error');
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );

    await triggerAndDrain(runner, 'run-1');
    await triggerAndDrain(runner, 'run-1');

    // Both polls completed: the step key was cleared after the first (failed) execution
    expect(workflowPort.updateStepExecution).toHaveBeenCalledTimes(2);
    // First poll produced an error outcome from the construction failure
    expect(workflowPort.updateStepExecution).toHaveBeenNthCalledWith(
      1,
      'run-1',
      expect.objectContaining({ status: 'error', error: 'An unexpected error occurred.' }),
    );
  });
});

// ---------------------------------------------------------------------------
// PRD-468 — concurrent / duplicate triggers of the same run
// ---------------------------------------------------------------------------

describe('PRD-468 concurrent duplicate triggers', () => {
  it('executes only ONCE for concurrent triggers — the orchestrator denies the second dispatch', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-concurrent' });
    workflowPort.getAvailableRun
      .mockResolvedValueOnce({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const results = await Promise.allSettled([
      runner.triggerPoll('run-1'),
      runner.triggerPoll('run-1'),
    ]);

    await drainRuns(runner);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RunNotFoundError);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('ignores a duplicate trigger of an in-flight run WITHOUT an orchestrator round-trip', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-inflight-dup' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const unblockRef = { fn: (): void => {} };
    executeSpy.mockReturnValueOnce(
      new Promise(resolve => {
        unblockRef.fn = () =>
          resolve({
            stepOutcome: {
              type: 'record',
              stepId: 'step-inflight-dup',
              stepIndex: 0,
              status: 'success',
            },
          });
      }),
    );

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const poll1 = runner.triggerPoll('run-1');
    await flushPromises();

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunAlreadyInFlightError);

    expect(workflowPort.getAvailableRun).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledTimes(1);

    unblockRef.fn();
    await poll1;
    await drainRuns(runner);
  });

  it('signals a conflict (does not silently resolve) for a duplicate trigger of an in-flight run', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-inflight-conflict' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const unblockRef = { fn: (): void => {} };
    executeSpy.mockReturnValueOnce(
      new Promise(resolve => {
        unblockRef.fn = () =>
          resolve({
            stepOutcome: {
              type: 'record',
              stepId: 'step-inflight-conflict',
              stepIndex: 0,
              status: 'success',
            },
          });
      }),
    );

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const poll1 = runner.triggerPoll('run-1');
    await flushPromises();

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunAlreadyInFlightError);

    unblockRef.fn();
    await poll1;
    await drainRuns(runner);
  });
});

// ---------------------------------------------------------------------------
// triggerPoll
// ---------------------------------------------------------------------------

describe('triggerPoll', () => {
  it('calls getAvailableRun with the given runId and executes the step', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-A', stepId: 'step-a' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await triggerAndDrain(runner, 'run-A');

    expect(workflowPort.getAvailableRun).toHaveBeenCalledWith('run-A');
    expect(workflowPort.getAvailableRuns).not.toHaveBeenCalled();
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-A', expect.anything());
  });

  it('skips in-flight steps', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-inflight' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const unblockRef = { fn: (): void => {} };
    executeSpy.mockReturnValueOnce(
      new Promise(resolve => {
        unblockRef.fn = () =>
          resolve({
            stepOutcome: {
              type: 'record',
              stepId: 'step-inflight',
              stepIndex: 0,
              status: 'success',
            },
          });
      }),
    );

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const poll1 = runner.triggerPoll('run-1');
    await Promise.resolve();

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunAlreadyInFlightError);

    expect(executeSpy).toHaveBeenCalledTimes(1);

    unblockRef.fn();
    await poll1;
    await drainRuns(runner);
  });

  it('resolves once the run is claimed and dispatches the step', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-a' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects with RunNotFoundError when getAvailableRun returns null', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRun.mockResolvedValue(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunNotFoundError);
  });

  it('propagates errors from getAvailableRun as-is', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRun.mockRejectedValue(new Error('Network error'));

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1')).rejects.toThrow('Network error');
  });
});

// ---------------------------------------------------------------------------
// Chain (auto-chained steps from /update-step response)
// ---------------------------------------------------------------------------

describe('chain', () => {
  it('chains the next step dispatched by updateStepExecution', async () => {
    const workflowPort = createMockWorkflowPort();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-1' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledTimes(2);
    expect(workflowPort.updateStepExecution).toHaveBeenNthCalledWith(1, 'run-1', expect.anything());
    expect(workflowPort.updateStepExecution).toHaveBeenNthCalledWith(2, 'run-1', expect.anything());
  });

  it('builds each step with the forestServerToken of its own dispatch', async () => {
    const workflowPort = createMockWorkflowPort();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-initial' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-chained' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);

    const createSpy = jest.spyOn(StepExecutorFactory, 'create');
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await triggerAndDrain(runner, 'run-1');

    expect(createSpy.mock.calls.map(call => call[4])).toEqual(['token-initial', 'token-chained']);
  });

  it('exits the chain when the server returns a non-progressing next step', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 5 });
    // Same stepIndex → must exit the chain without executing the regression dispatch.
    const regression = makePendingStep({ runId: 'run-1', stepId: 'step-loop', stepIndex: 5 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution.mockResolvedValueOnce({
      step: regression,
      auth: { forestServerToken: 'token-regression' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledTimes(1);
    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Server returned non-progressing next step — exiting chain',
      expect.objectContaining({
        runId: 'run-1',
        currentStepIndex: 5,
        returnedRunId: 'run-1',
        returnedStepIndex: 5,
      }),
    );
  });

  it('exits the chain when the server returns a dispatch for a different runId', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    // Cross-run dispatch — server contract violation. Chain must exit to avoid leaking the
    // initial run's inFlightRuns entry.
    const foreign = makePendingStep({ runId: 'run-other', stepId: 'step-x', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution.mockResolvedValueOnce({
      step: foreign,
      auth: { forestServerToken: 'token-foreign' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Server returned non-progressing next step — exiting chain',
      expect.objectContaining({ runId: 'run-1', returnedRunId: 'run-other' }),
    );
  });

  it('yields after maxChainDepth chained steps', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    // Always return a progressing next step — the cap must stop us.
    let i = 0;
    workflowPort.updateStepExecution.mockImplementation(async () => {
      i += 1;

      return {
        step: makePendingStep({ runId: 'run-1', stepId: `step-${i}`, stepIndex: i }),
        auth: { forestServerToken: `token-${i}` },
        lockedAt: null,
      };
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger, maxChainDepth: 2 }));
    await triggerAndDrain(runner, 'run-1');

    // initial + 2 chained = 3 total executions; the 3rd update returns a next we don't chain.
    expect(executeSpy).toHaveBeenCalledTimes(3);
    expect(mockLogger).toHaveBeenCalledWith(
      'Info',
      'Chain depth cap reached — yielding to next poll',
      expect.objectContaining({ runId: 'run-1', maxDepth: 2 }),
    );
  });

  it('disables chaining when maxChainDepth is 0', async () => {
    const workflowPort = createMockWorkflowPort();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution.mockResolvedValueOnce({
      step: chained,
      auth: { forestServerToken: 'token-1' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ maxChainDepth: 0, workflowPort }));
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('dedups by runId — a concurrent triggerPoll during a chain is skipped', async () => {
    const workflowPort = createMockWorkflowPort();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValue({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });

    // Block the first step so the chain is in progress when the second triggerPoll arrives.
    const unblockRef = { fn: (): void => {} };
    executeSpy.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          unblockRef.fn = () =>
            resolve({
              stepOutcome: { type: 'record', stepId: 'step-0', stepIndex: 0, status: 'success' },
            });
        }),
    );
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-1' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);

    runner = new Runner(createRunnerConfig({ workflowPort }));

    const first = runner.triggerPoll('run-1');
    await Promise.resolve();
    // Concurrent trigger arrives — even though the chain will advance stepId, dedup is by runId.
    await expect(runner.triggerPoll('run-1')).rejects.toThrow(RunAlreadyInFlightError);

    // Only the initial step ran so far; the concurrent trigger was rejected.
    expect(executeSpy).toHaveBeenCalledTimes(1);

    unblockRef.fn();
    await first;
    await drainRuns(runner);

    // After the chain completes, the run entry is released. executeSpy ran once for initial,
    // once for chained — that's 2 total. The concurrent trigger never added a third.
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  it('exits the chain and releases the run entry when updateStepExecution throws mid-chain', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    // First triggerPoll: initial + 1 chained, then update #2 explodes.
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    // A second triggerPoll will re-dispatch the same initial — we expect it to actually run,
    // proving the run entry was released (not leaked in inFlightRuns).
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-1' },
        lockedAt: null,
      })
      .mockRejectedValueOnce(new Error('orchestrator down'))
      // Second triggerPoll's update returns null (end of chain).
      .mockResolvedValueOnce(null);

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await triggerAndDrain(runner, 'run-1');

    expect(executeSpy).toHaveBeenCalledTimes(2); // initial + 1 chained before the throw
    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Failed to report step outcome',
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'step-1',
        stepIndex: 1,
        error: 'orchestrator down',
      }),
    );

    // Run entry released — a subsequent triggerPoll executes rather than being deduped.
    await triggerAndDrain(runner, 'run-1');
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it('logs FATAL and exits the chain when a chained executor violates the never-throw contract', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-chained-fatal', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution.mockResolvedValueOnce({
      step: chained,
      auth: { forestServerToken: 'token-1' },
      lockedAt: null,
    });

    // Initial step executes normally via BaseStepExecutor.execute mock (see beforeEach). The
    // chained step gets a factory that returns an executor which rejects — violating contract.
    jest
      .spyOn(StepExecutorFactory, 'create')
      .mockImplementationOnce(async () => ({
        execute: jest.fn().mockResolvedValue({
          stepOutcome: { type: 'record', stepId: 'step-0', stepIndex: 0, status: 'success' },
        }),
      }))
      .mockImplementationOnce(async () => ({
        execute: jest.fn().mockRejectedValue(new Error('chained contract violated')),
      }));

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await triggerAndDrain(runner, 'run-1');

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'FATAL: executor contract violated — reporting synthetic error outcome',
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'step-chained-fatal',
        error: 'chained contract violated',
      }),
    );
    // 2 calls: initial success outcome (step-0) + synthetic error outcome (step-chained-fatal).
    expect(workflowPort.updateStepExecution).toHaveBeenCalledTimes(2);
    expect(workflowPort.updateStepExecution).toHaveBeenNthCalledWith(
      2,
      'run-1',
      expect.objectContaining({
        stepId: 'step-chained-fatal',
        stepIndex: 1,
        status: 'error',
        error: 'An unexpected error occurred.',
      }),
    );
  });

  it('passes undefined incomingPendingData to the factory for chained steps', async () => {
    const workflowPort = createMockWorkflowPort();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-1' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);

    const createSpy = jest.spyOn(StepExecutorFactory, 'create');

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await triggerAndDrain(runner, 'run-1', { pendingData: { userConfirmed: true } });

    // Initial dispatch carries pendingData; chained dispatch must NOT — pending data only flows
    // via the triggerPoll PATCH endpoint, never inline through the auto-chain.
    expect(createSpy).toHaveBeenNthCalledWith(
      1,
      initial,
      expect.anything(),
      expect.any(Function),
      { userConfirmed: true },
      'token-0',
    );
    expect(createSpy).toHaveBeenNthCalledWith(
      2,
      chained,
      expect.anything(),
      expect.any(Function),
      undefined,
      'token-1',
    );

    createSpy.mockRestore();
  });

  it('finishes the current step then yields when stop() is called mid-chain', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
    const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });

    // Poll cycle dispatches the initial step.
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [{ step: initial, auth: { forestServerToken: 'token-0' }, lockedAt: null }],
      malformed: [],
    });

    // updateStepExecution for the initial step triggers stop() WITHOUT awaiting — stop() drains
    // by awaiting the in-flight run promise, and awaiting it here would deadlock (the chain is
    // the in-flight run). stop() sets `_state='draining'` synchronously before suspending, so
    // the chain's next iteration observes it.
    workflowPort.updateStepExecution.mockImplementationOnce(async () => {
      void runner.stop();

      return { step: chained, auth: { forestServerToken: 'token-1' }, lockedAt: null };
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    // Let the chain reach the draining check, log, exit, and release the inFlightRuns entry so
    // stop()'s drain settles too.
    await flushPromises();

    // Only the initial step executed — the draining check prevented chaining.
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(mockLogger).toHaveBeenCalledWith(
      'Info',
      'Chain interrupted by stop() — yielding',
      expect.objectContaining({ runId: 'run-1' }),
    );
  });

  describe('handing the run back', () => {
    function lockedDispatch(
      step: AvailableStepExecution,
      lockedAt: string | null,
    ): AvailableRunDispatch {
      return { step, auth: { forestServerToken: `token-${step.stepIndex}` }, lockedAt };
    }

    function pollOnce(workflowPort: jest.Mocked<WorkflowPort>, dispatch: AvailableRunDispatch) {
      workflowPort.getAvailableRuns.mockResolvedValueOnce({ pending: [dispatch], malformed: [] });
    }

    function answerUpdateLater(workflowPort: jest.Mocked<WorkflowPort>) {
      let answer: (next: AvailableRunDispatch | null) => void = () => {};

      workflowPort.updateStepExecution.mockReturnValueOnce(
        new Promise(resolve => {
          answer = resolve;
        }),
      );

      return (next: AvailableRunDispatch | null) => answer(next);
    }

    it('hands back the step stop() keeps from running, and stop() waits for it', async () => {
      const logger = createMockLogger();
      const workflowPort = createMockWorkflowPort();
      const runStore = createMockRunStore();
      const initial = makePendingStep({ runId: 'run-1', stepId: 'step-0', stepIndex: 0 });
      const chained = makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 });

      let finishRelease: () => void = () => {};

      workflowPort.releaseRun.mockReturnValueOnce(
        new Promise(resolve => {
          finishRelease = resolve;
        }),
      );
      pollOnce(workflowPort, lockedDispatch(initial, 'lock-0'));
      const answerUpdate = answerUpdateLater(workflowPort);
      runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger }));
      await runner.start();
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      let stopped = false;
      const stopping = runner.stop().then(() => {
        stopped = true;
      });
      answerUpdate(lockedDispatch(chained, 'lock-1'));
      await jest.advanceTimersByTimeAsync(0);

      expect(workflowPort.releaseRun.mock.calls).toEqual([['run-1', 'lock-1']]);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
      expect(runStore.close).not.toHaveBeenCalled();

      finishRelease();
      await stopping;

      expect(stopped).toBe(true);
      expect(runStore.close).toHaveBeenCalledWith(logger);
    });

    it('hands back the step past the depth cap under its own lock', async () => {
      const workflowPort = createMockWorkflowPort();
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 0 }), 'lock-0'),
      );
      workflowPort.updateStepExecution
        .mockResolvedValueOnce(
          lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 1 }), 'lock-1'),
        )
        .mockResolvedValueOnce(
          lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 2 }), 'lock-2'),
        );

      runner = new Runner(createRunnerConfig({ workflowPort, maxChainDepth: 1 }));
      await triggerAndDrain(runner, 'run-1');

      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(workflowPort.releaseRun.mock.calls).toEqual([['run-1', 'lock-2']]);
    });

    it('hands back an earlier step of the same run, returned as the next step, under its own lock', async () => {
      const workflowPort = createMockWorkflowPort();
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 5 }), 'lock-initial'),
      );
      workflowPort.updateStepExecution.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 3 }), 'lock-returned'),
      );

      runner = new Runner(createRunnerConfig({ workflowPort }));
      await triggerAndDrain(runner, 'run-1');

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(workflowPort.releaseRun.mock.calls).toEqual([['run-1', 'lock-returned']]);
    });

    it('does not hand back a step of another run returned as the next step', async () => {
      const workflowPort = createMockWorkflowPort();
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 5 }), 'lock-initial'),
      );
      workflowPort.updateStepExecution.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-other', stepIndex: 6 }), 'lock-returned'),
      );

      runner = new Runner(createRunnerConfig({ workflowPort }));
      await triggerAndDrain(runner, 'run-1');

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(workflowPort.releaseRun).not.toHaveBeenCalled();
    });

    it('hands back the next step when a drain timeout stopped the runner mid-step', async () => {
      const logger = createMockLogger();
      const workflowPort = createMockWorkflowPort();
      const runStore = createMockRunStore();

      let finishStep: () => void = () => {};

      executeSpy.mockReturnValueOnce(
        new Promise(resolve => {
          finishStep = () =>
            resolve({
              stepOutcome: { type: 'record', stepId: 'step-1', stepIndex: 0, status: 'success' },
            });
        }),
      );
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 0 }), 'lock-0'),
      );
      workflowPort.updateStepExecution.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 1 }), 'lock-2'),
      );
      runner = new Runner(
        createRunnerConfig({ workflowPort, runStore, logger, stopTimeoutS: 0.05 }),
      );
      await runner.start();
      await runner.triggerPoll('run-1');

      const stopping = runner.stop();
      await jest.advanceTimersByTimeAsync(50);
      await stopping;

      expect(runner.state).toBe('stopped');
      expect(runStore.close).toHaveBeenCalledWith(logger);

      finishStep();
      await drainRuns(runner);

      expect(workflowPort.releaseRun.mock.calls).toEqual([['run-1', 'lock-2']]);
      expect(executeSpy).toHaveBeenCalledTimes(1);
    });

    it('hands nothing back when the orchestrator ends the chain', async () => {
      const workflowPort = createMockWorkflowPort();
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 0 }), 'lock-0'),
      );

      runner = new Runner(createRunnerConfig({ workflowPort }));
      await triggerAndDrain(runner, 'run-1');

      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(workflowPort.releaseRun).not.toHaveBeenCalled();
    });

    it('hands nothing back while the chain runs every step it is given', async () => {
      const workflowPort = createMockWorkflowPort();
      workflowPort.getAvailableRun.mockResolvedValueOnce(
        lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 0 }), 'lock-0'),
      );
      workflowPort.updateStepExecution
        .mockResolvedValueOnce(
          lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 1 }), 'lock-1'),
        )
        .mockResolvedValueOnce(null);

      runner = new Runner(createRunnerConfig({ workflowPort }));
      await triggerAndDrain(runner, 'run-1');

      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(workflowPort.releaseRun).not.toHaveBeenCalled();
    });

    it('still shuts down when handing the interrupted chain back rejects', async () => {
      const workflowPort = createMockWorkflowPort();
      const runStore = createMockRunStore();
      const logger = createMockLogger();
      workflowPort.releaseRun.mockRejectedValueOnce(new Error('orchestrator unreachable'));
      pollOnce(workflowPort, lockedDispatch(makePendingStep({ runId: 'run-1' }), 'lock-0'));
      const answerUpdate = answerUpdateLater(workflowPort);
      runner = new Runner(createRunnerConfig({ workflowPort, runStore, logger }));
      await runner.start();
      jest.advanceTimersByTime(POLLING_INTERVAL_MS);
      await flushPromises();

      const stopping = runner.stop();
      answerUpdate(lockedDispatch(makePendingStep({ runId: 'run-1', stepIndex: 1 }), 'lock-1'));
      await stopping;

      expect(runner.state).toBe('stopped');
      expect(runStore.close).toHaveBeenCalledWith(logger);
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'FATAL: in-flight chain rejected',
        expect.objectContaining({ runId: 'run-1', error: 'orchestrator unreachable' }),
      );
    });
  });
});

// ---------------------------------------------------------------------------
// MCP lazy loading
// ---------------------------------------------------------------------------

describe('a step running once per record', () => {
  let loopSpy: jest.SpyInstance | undefined;

  afterEach(() => {
    loopSpy?.mockRestore();
    loopSpy = undefined;
  });

  const outcome = {
    type: 'record' as const,
    stepId: 'step-1',
    stepIndex: 0,
    status: 'success' as const,
  };

  // Stands in for the per-record loop: asks the runner before each record, then reports.
  function fakeLoop(
    records: number,
    after: (answers: string[]) => Awaited<ReturnType<BaseStepExecutor['execute']>>,
    gate?: Promise<void>,
  ) {
    loopSpy = jest
      .spyOn(StepExecutorFactory, 'create')
      .mockImplementation(async (_step, contextConfig: StepContextConfig) => ({
        execute: async () => {
          if (gate) await gate;
          const answers: string[] = [];

          for (let i = 0; i < records; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            const answer = await contextConfig.runControl!.beforeRecord();
            answers.push(answer);
            if (answer !== 'continue') break;
          }

          return after(answers);
        },
      }));

    return loopSpy;
  }

  async function triggerWith(
    workflowPort: jest.Mocked<WorkflowPort>,
    dispatch: Partial<AvailableRunDispatch> = {},
  ) {
    workflowPort.getAvailableRun.mockResolvedValue({
      ...makePendingDispatch(),
      lockedAt: 'lock-0',
      ...dispatch,
    } as AvailableRunDispatch);
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();
    await triggerAndDrain(runner, 'run-1');
  }

  it('renews the lock the dispatch carries, then the lock each renewal returned', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock
      .mockResolvedValueOnce({ status: 'renewed', lockedAt: 'lock-1' })
      .mockResolvedValueOnce({ status: 'renewed', lockedAt: 'lock-2' });
    fakeLoop(2, () => ({ stepOutcome: outcome }));

    await triggerWith(workflowPort);

    expect(workflowPort.renewRunLock.mock.calls).toStrictEqual([
      ['run-1', 'lock-0'],
      ['run-1', 'lock-1'],
    ]);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', outcome);
  });

  it('renews a chained step with the lock its own dispatch carries', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock.mockResolvedValue({ status: 'unavailable' });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: makePendingStep({ runId: 'run-1', stepId: 'step-1', stepIndex: 1 }),
        auth: { forestServerToken: 'token-chained' },
        lockedAt: 'lock-9',
      })
      .mockResolvedValueOnce(null);
    fakeLoop(1, () => ({ stepOutcome: outcome }));

    await triggerWith(workflowPort);

    expect(workflowPort.renewRunLock.mock.calls).toStrictEqual([
      ['run-1', 'lock-0'],
      ['run-1', 'lock-9'],
    ]);
  });

  it('hands the run back with the lock it last renewed when the step yields', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock.mockResolvedValue({ status: 'renewed', lockedAt: 'lock-1' });
    fakeLoop(1, () => ({ stepOutcome: outcome, interrupted: 'yielded' }));

    await triggerWith(workflowPort);

    expect(workflowPort.releaseRun.mock.calls).toStrictEqual([['run-1', 'lock-1']]);
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
  });

  it('stops the record loop and reports nothing when the renewal is refused', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock.mockResolvedValue({ status: 'refused' });
    let answersSeen: string[] = [];
    fakeLoop(3, answers => {
      answersSeen = answers;

      return { stepOutcome: outcome, interrupted: 'stopped' };
    });

    await triggerWith(workflowPort);

    expect(answersSeen).toStrictEqual(['stop']);
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
    expect(workflowPort.releaseRun).not.toHaveBeenCalled();
  });

  it('carries on without a renewal the orchestrator cannot make', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock.mockResolvedValue({ status: 'unavailable' });
    let answersSeen: string[] = [];
    fakeLoop(2, answers => {
      answersSeen = answers;

      return { stepOutcome: outcome };
    });

    await triggerWith(workflowPort);

    expect(answersSeen).toStrictEqual(['continue', 'continue']);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', outcome);
  });

  it('makes no renewal call for a run held under no lock', async () => {
    const workflowPort = createMockWorkflowPort();
    fakeLoop(2, () => ({ stepOutcome: outcome }));

    await triggerWith(workflowPort, { lockedAt: null });

    expect(workflowPort.renewRunLock).not.toHaveBeenCalled();
  });

  it('hands the run back before the next record once the runtime is stopping', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.renewRunLock.mockResolvedValue({ status: 'renewed', lockedAt: 'lock-1' });

    let openGate: () => void = () => {};

    const gate = new Promise<void>(resolve => {
      openGate = resolve;
    });
    let answersSeen: string[] = [];
    fakeLoop(
      2,
      answers => {
        answersSeen = answers;

        return { stepOutcome: outcome, interrupted: 'yielded' };
      },
      gate,
    );
    workflowPort.getAvailableRun.mockResolvedValue({
      ...makePendingDispatch(),
      lockedAt: 'lock-0',
    } as AvailableRunDispatch);
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();
    await runner.triggerPoll('run-1');

    const stopping = runner.stop();
    openGate();
    await jest.advanceTimersByTimeAsync(0);
    await stopping;

    expect(answersSeen).toStrictEqual(['yield']);
    expect(workflowPort.releaseRun.mock.calls).toStrictEqual([['run-1', 'lock-0']]);
  });

  it('reports the error cleared for a step dispatched while it carried an error', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRun.mockResolvedValue({
      ...makePendingDispatch({ carriesError: true }),
      lockedAt: null,
    } as AvailableRunDispatch);
    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', outcome, {
      clearsError: true,
    });
  });
});

describe('MCP lazy loading (via once thunk)', () => {
  it('does not call fetchRemoteTools when there are no McpTask steps', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({ runId: 'run-1', stepType: StepType.ReadRecord });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.getMcpServerConfigs).not.toHaveBeenCalled();
    expect(aiClient.loadRemoteToolsWithFailures).not.toHaveBeenCalled();
  });

  it('skips the tool load when the orchestrator returns an empty Record', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({});

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.getMcpServerConfigs).toHaveBeenCalledTimes(1);
    expect(aiClient.loadRemoteToolsWithFailures).not.toHaveBeenCalled();
    // Distinguish the short-circuit from a regression that throws before reaching the guard:
    // the step must actually have executed and reported a success outcome.
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'success' }),
    );
  });
});

describe('MCP fetch scoping', () => {
  it('passes only the matching config to the tool load when step.mcpServerId is set', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'id-A',
      },
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({
      'server-A': { id: 'id-A', url: 'https://a.example', type: 'http', headers: {} },
      'server-B': { id: 'id-B', url: 'https://b.example', type: 'http', headers: {} },
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenCalledTimes(1);
    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenCalledWith({
      'server-A': expect.objectContaining({ id: 'id-A' }),
    });
  });

  // Matching by Record key would let a renamed server collide with another config's id.
  it('matches by config.id, not by the Record key (server name)', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        // mcpServerId resembles a server name from another entry, but must match by id.
        mcpServerId: 'server-A',
      },
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({
      'server-A': { id: 'id-A', url: 'https://a.example', type: 'http', headers: {} },
      'server-B': { id: 'server-A', url: 'https://b.example', type: 'http', headers: {} },
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenCalledWith({
      'server-B': expect.objectContaining({ id: 'server-A' }),
    });
  });

  it('skips the tool load and warns with availableMcpServerIds when no config matches', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const logger = createMockLogger();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'id-missing',
      },
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({
      'server-A': { id: 'id-A', url: 'https://a.example', type: 'http', headers: {} },
      'server-B': { id: 'id-B', url: 'https://b.example', type: 'http', headers: {} },
    });

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger,
      }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.getMcpServerConfigs).toHaveBeenCalledTimes(1);
    expect(aiClient.loadRemoteToolsWithFailures).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'MCP step targets a server not advertised by the orchestrator',
      {
        requestedMcpServerId: 'id-missing',
        mcpServerName: undefined,
        availableMcpServerIds: expect.arrayContaining(['id-A', 'id-B']),
      },
    );
  });

  it('warns distinctly when orchestrator returns no MCP configs at all', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const logger = createMockLogger();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'id-A',
      },
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({});

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger,
      }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(aiClient.loadRemoteToolsWithFailures).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'MCP step targets a server but orchestrator returned no MCP configs',
      { requestedMcpServerId: 'id-A', mcpServerName: undefined, availableMcpServerIds: [] },
    );
    expect(logger).not.toHaveBeenCalledWith(
      'Warn',
      'MCP step targets a server not advertised by the orchestrator',
      expect.anything(),
    );
  });

  // The diagnostic must not short-circuit dispatch — the executor is still constructed (and
  // will surface NoMcpToolsError downstream). Asserting on executeSpy.mock.instances bypasses
  // the global execute() spy to confirm the executor saw the (empty) tool list.
  it('logs the reported failure and still dispatches to the executor with no tools', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const logger = createMockLogger();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-1',
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'id-A',
      },
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    workflowPort.getMcpServerConfigs.mockResolvedValue({
      'server-A': { id: 'id-A', url: 'https://a.example', type: 'http', headers: {} },
    });
    aiClient.loadRemoteToolsWithFailures.mockResolvedValue({
      tools: [],
      failures: [{ server: 'server-A', kind: 'connection', error: new Error('socket hang up') }],
    });

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger,
      }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(logger).toHaveBeenCalledWith('Error', 'MCP servers failed to load tools', {
      requestedMcpServerId: 'id-A',
      mcpServerName: 'server-A',
      failures: [{ server: 'server-A', kind: 'connection', error: 'socket hang up' }],
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const executorInstance = executeSpy.mock.instances[0];
    expect(executorInstance).toBeInstanceOf(McpStepExecutor);
    expect(
      (executorInstance as unknown as { remoteTools: readonly unknown[] }).remoteTools,
    ).toEqual([]);
  });

  it('re-scopes the tool load per dispatch when chained MCP steps target different servers', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const mcpDef = (id: string) =>
      ({
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: id,
      } as const);
    const initial = makePendingStep({
      runId: 'run-1',
      stepId: 'step-0',
      stepIndex: 0,
      stepType: StepType.Mcp,
      stepDefinition: mcpDef('id-A'),
    });
    const chained = makePendingStep({
      runId: 'run-1',
      stepId: 'step-1',
      stepIndex: 1,
      stepType: StepType.Mcp,
      stepDefinition: mcpDef('id-B'),
    });
    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: initial,
      auth: { forestServerToken: 'token-0' },
      lockedAt: null,
    });
    workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: chained,
        auth: { forestServerToken: 'token-1' },
        lockedAt: null,
      })
      .mockResolvedValueOnce(null);
    workflowPort.getMcpServerConfigs.mockResolvedValue({
      'server-A': { id: 'id-A', url: 'https://a.example', type: 'http', headers: {} },
      'server-B': { id: 'id-B', url: 'https://b.example', type: 'http', headers: {} },
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenCalledTimes(2);
    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenNthCalledWith(1, {
      'server-A': expect.objectContaining({ id: 'id-A' }),
    });
    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenNthCalledWith(2, {
      'server-B': expect.objectContaining({ id: 'id-B' }),
    });
  });
});

// ---------------------------------------------------------------------------
// getExecutor — factory
// ---------------------------------------------------------------------------

describe('StepExecutorFactory.create — factory', () => {
  const makeContextConfig = (): StepContextConfig => ({
    aiModelPort: {
      getModel: jest.fn().mockReturnValue({} as BaseChatModel),
    } as unknown as AiModelPort,
    agentPort: { probe: jest.fn().mockResolvedValue(undefined) } as unknown as AgentPort,
    workflowPort: {} as WorkflowPort,
    runStore: {} as RunStore,
    schemaCache: new SchemaCache(),
    logger: jest.fn(),
    forestServerUrl: 'https://api.forestadmin.com',
  });

  it('dispatches Condition steps to ConditionStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.Condition });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(ConditionStepExecutor);
  });

  it('dispatches ReadRecord steps to ReadRecordStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.ReadRecord });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(ReadRecordStepExecutor);
  });

  it('dispatches UpdateRecord steps to UpdateRecordStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.UpdateRecord });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(UpdateRecordStepExecutor);
  });

  it('dispatches TriggerAction steps to TriggerRecordActionStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.TriggerAction });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(TriggerRecordActionStepExecutor);
  });

  it('dispatches LoadRelatedRecord steps to LoadRelatedRecordStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.LoadRelatedRecord });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(LoadRelatedRecordStepExecutor);
  });

  it('dispatches McpTask steps to McpStepExecutor and forwards step.mcpServerId to fetchRemoteTools', async () => {
    const step = makePendingStep({
      stepType: StepType.Mcp,
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'srv-42',
      },
    });
    const fetchRemoteTools = jest
      .fn()
      .mockResolvedValue({ tools: [], mcpServerName: 'Production Slack' });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), fetchRemoteTools);
    expect(executor).toBeInstanceOf(McpStepExecutor);
    expect(fetchRemoteTools).toHaveBeenCalledWith('srv-42', 1);
    expect(
      (
        executor as unknown as { getExtraLogContext(): Record<string, unknown> }
      ).getExtraLogContext(),
    ).toEqual({ mcpServerId: 'srv-42', mcpServerName: 'Production Slack' });
  });

  it('dispatches Guidance steps to GuidanceStepExecutor', async () => {
    const step = makePendingStep({ stepType: StepType.Guidance });
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    expect(executor).toBeInstanceOf(GuidanceStepExecutor);
  });

  it('returns an executor with an error outcome for an unknown step type', async () => {
    const step = {
      ...makePendingStep(),
      stepDefinition: { type: 'unknown-type' as StepType },
    } as unknown as AvailableStepExecution;
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), jest.fn());
    const { stepOutcome } = await executor.execute();
    expect(stepOutcome.status).toBe('error');
    expect(stepOutcome.error).toBe('An unexpected error occurred while processing this step.');
  });

  it('returns an executor with an error outcome when loadTools rejects for a McpTask step', async () => {
    const step = makePendingStep({ stepType: StepType.Mcp });
    const loadTools = jest.fn().mockRejectedValueOnce(new Error('MCP server down'));
    const executor = await StepExecutorFactory.create(step, makeContextConfig(), loadTools);
    const { stepOutcome } = await executor.execute();
    expect(stepOutcome.status).toBe('error');
    expect(stepOutcome.type).toBe('mcp');
    expect(stepOutcome.error).toBe('An unexpected error occurred.');
  });

  it('logs cause message when construction error has an Error cause', async () => {
    const rootCause = new Error('root cause');
    const error = new Error('wrapper');
    (error as Error & { cause: Error }).cause = rootCause;
    const logger = jest.fn();
    const contextConfig: StepContextConfig = {
      ...makeContextConfig(),
      aiModelPort: {
        getModel: jest.fn().mockImplementationOnce(() => {
          throw error;
        }),
      } as unknown as AiModelPort,
      logger,
    };

    await StepExecutorFactory.create(makePendingStep(), contextConfig, jest.fn());

    expect(logger).toHaveBeenCalledWith(
      'Error',
      'Step execution failed unexpectedly',
      expect.objectContaining({ cause: 'root cause' }),
    );
  });

  it('surfaces the userMessage when construction throws a WorkflowExecutorError', async () => {
    const contextConfig: StepContextConfig = {
      ...makeContextConfig(),
      aiModelPort: {
        getModel: jest.fn().mockImplementationOnce(() => {
          throw new AiModelPortError('getModel', new Error('boom'));
        }),
      } as unknown as AiModelPort,
    };

    const executor = await StepExecutorFactory.create(makePendingStep(), contextConfig, jest.fn());
    const { stepOutcome } = await executor.execute();

    expect(stepOutcome.status).toBe('error');
    expect(stepOutcome.error).toBe(
      'The AI service is unavailable. Please try again or contact your administrator.',
    );
  });

  it('logs cause as undefined when construction error cause is not an Error instance', async () => {
    const error = new Error('wrapper');
    (error as Error & { cause: string }).cause = 'plain string';
    const logger = jest.fn();
    const contextConfig: StepContextConfig = {
      ...makeContextConfig(),
      aiModelPort: {
        getModel: jest.fn().mockImplementationOnce(() => {
          throw error;
        }),
      } as unknown as AiModelPort,
      logger,
    };

    await StepExecutorFactory.create(makePendingStep(), contextConfig, jest.fn());

    expect(logger).toHaveBeenCalledWith(
      'Error',
      'Step execution failed unexpectedly',
      expect.objectContaining({ cause: undefined }),
    );
  });

  it('calls getModel with step.user.id for AI usage attribution', async () => {
    const cfg = makeContextConfig();
    const step = makePendingStep({ stepType: StepType.ReadRecord }); // user.id = 1

    await StepExecutorFactory.create(step, cfg, jest.fn());

    expect(cfg.aiModelPort.getModel).toHaveBeenCalledWith({
      aiConfigName: step.stepDefinition.aiConfigName,
      userId: step.user.id,
    });
  });
});

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

describe('error handling', () => {
  it("reports a failed step's outcome without its failure attribution", async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [makePendingDispatch({ runId: 'run-1', stepId: 'step-1' })],
      malformed: [],
    });
    const stepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'error',
      error: 'No records available',
      errorKind: 'operator',
    };
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockResolvedValue({
        stepOutcome,
        failure: { errorClass: 'NoRecordsError', unexpected: false },
      }),
    } as never);

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();
    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();
    await flushPromises();

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', stepOutcome);
  });

  it('reports a fallback error outcome when buildContext throws (getModel throws)', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const aiClient = createMockAiClient();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-err' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      throw new Error('AI not configured');
    });

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger: mockLogger,
      }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Step execution failed unexpectedly',
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'step-err',
        stepIndex: 0,
        error: 'AI not configured',
      }),
    );
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', {
      type: 'record',
      stepId: 'step-err',
      stepIndex: 0,
      status: 'error',
      error: 'An unexpected error occurred.',
    });
  });

  it('reports type mcp in fallback error outcome for McpTask steps', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-mcp-err',
      stepType: StepType.Mcp,
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      throw new Error('AI not configured');
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'mcp', status: 'error' }),
    );
  });

  it('logs unexpected errors with runId, stepId, and stack when getModel throws', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const aiClient = createMockAiClient();
    const error = new Error('something blew up');
    const step = makePendingStep({ runId: 'run-2', stepId: 'step-log' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      throw error;
    });

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger: mockLogger,
      }),
    );
    await triggerAndDrain(runner, 'run-2');

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Step execution failed unexpectedly',
      expect.objectContaining({
        runId: 'run-2',
        stepId: 'step-log',
        stepIndex: 0,
        error: 'something blew up',
        stack: expect.any(String),
      }),
    );
  });

  it('does not re-throw if updateStepExecution fails after a construction error', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const mockLogger = createMockLogger();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-fallback' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      throw new Error('construction error');
    });
    workflowPort.updateStepExecution.mockRejectedValueOnce(new Error('update failed'));

    runner = new Runner(
      createRunnerConfig({
        workflowPort,
        aiModelPort: aiClient as unknown as AiModelPort,
        logger: mockLogger,
      }),
    );

    await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Failed to report step outcome',
      expect.objectContaining({ runId: 'run-1', stepId: 'step-fallback', error: 'update failed' }),
    );
  });

  it('logs FATAL and posts a synthetic error outcome if executor.execute() rejects', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const step = makePendingStep({
      runId: 'run-1',
      stepId: 'step-fatal',
      stepType: StepType.ReadRecord,
    });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    // Simulate a broken executor that violates the never-throw contract
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockRejectedValueOnce(new Error('contract violated')),
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await triggerAndDrain(runner, 'run-1');

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'FATAL: executor contract violated — reporting synthetic error outcome',
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'step-fatal',
        stepIndex: 0,
        error: 'contract violated',
      }),
    );
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('run-1', {
      type: 'record',
      stepId: 'step-fatal',
      stepIndex: 0,
      status: 'error',
      error: 'An unexpected error occurred.',
    });
  });

  it.each([
    [StepType.Condition, 'condition'],
    [StepType.Mcp, 'mcp'],
    [StepType.Guidance, 'guidance'],
    [StepType.ReadRecord, 'record'],
    [StepType.UpdateRecord, 'record'],
    [StepType.TriggerAction, 'record'],
    [StepType.LoadRelatedRecord, 'record'],
  ])(
    'synthetic error outcome uses the %s-matching outcome type',
    async (stepType, expectedOutcomeType) => {
      const workflowPort = createMockWorkflowPort();
      const step = makePendingStep({ runId: 'run-1', stepId: 'step-f', stepType });
      workflowPort.getAvailableRun.mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      });
      jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
        execute: jest.fn().mockRejectedValueOnce(new Error('boom')),
      });

      runner = new Runner(createRunnerConfig({ workflowPort }));
      await triggerAndDrain(runner, 'run-1');

      expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ type: expectedOutcomeType, status: 'error' }),
      );
    },
  );

  it('logs a second FATAL (without rethrowing) when the synthetic error POST also fails', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-double' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockRejectedValueOnce(new Error('contract violated')),
    });
    workflowPort.updateStepExecution.mockRejectedValueOnce(new Error('orchestrator unreachable'));

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await expect(triggerAndDrain(runner, 'run-1')).resolves.toBeUndefined();

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'FATAL: also failed to report synthetic error outcome',
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'step-double',
        reportError: 'orchestrator unreachable',
      }),
    );
  });

  it('releases the inFlightRuns entry after a FATAL so a subsequent triggerPoll executes', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-release' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    // Only the FIRST call fails the contract — second call runs normally via BaseStepExecutor
    // mock from beforeEach.
    jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockRejectedValueOnce(new Error('contract violated')),
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await triggerAndDrain(runner, 'run-1');
    await triggerAndDrain(runner, 'run-1');

    // 2 POSTs: 1st is the synthetic error for the failed attempt, 2nd is the success outcome
    // produced by the default BaseStepExecutor.execute mock on the 2nd trigger.
    expect(workflowPort.updateStepExecution).toHaveBeenCalledTimes(2);
  });

  it('reports an outcome when getModel throws a non-Error throwable', async () => {
    const workflowPort = createMockWorkflowPort();
    const aiClient = createMockAiClient();
    const step = makePendingStep({ runId: 'run-1', stepId: 'step-string-throw' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });
    aiClient.getModel.mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/no-throw-literal
      throw 'plain string error';
    });

    runner = new Runner(
      createRunnerConfig({ workflowPort, aiModelPort: aiClient as unknown as AiModelPort }),
    );
    await triggerAndDrain(runner, 'run-1');

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ status: 'error', error: 'An unexpected error occurred.' }),
    );
  });

  it('emits Poll cycle completed at debug level on an empty poll', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    workflowPort.getAvailableRuns.mockResolvedValue({ pending: [], malformed: [] });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(mockLogger).toHaveBeenCalledWith('Debug', 'Poll cycle completed', {
      requested: 10,
      fetched: 0,
      dispatching: 0,
      malformed: 0,
    });
    expect(mockLogger).not.toHaveBeenCalledWith('Info', 'Poll cycle completed', expect.anything());
  });

  it('catches getAvailableRuns failure, logs it, and reschedules', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    workflowPort.getAvailableRuns
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValue({ pending: [], malformed: [] });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Poll cycle failed',
      expect.objectContaining({ error: 'network error' }),
    );

    // After the error, the cycle should have been rescheduled
    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.getAvailableRuns).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// malformed run reporting
// ---------------------------------------------------------------------------

describe('malformed run reporting', () => {
  const malformedInfo = {
    runId: '99',
    stepId: 'pending-step',
    stepIndex: 2,
    userMessage: 'The workflow step configuration is invalid. Please check the workflow designer.',
    technicalMessage: 'Invalid step definition: some detail',
  };

  it('runPollCycle reports each malformed run via updateStepExecution', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [],
      malformed: [malformedInfo],
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith('99', {
      type: 'record',
      stepId: 'pending-step',
      stepIndex: 2,
      status: 'error',
      error: malformedInfo.userMessage,
    });
  });

  it('runPollCycle skips updateStepExecution and logs when stepIndex is null', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [],
      malformed: [{ ...malformedInfo, stepId: null, stepIndex: null }],
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Malformed run cannot be reported — no available step identified',
      expect.objectContaining({ runId: '99' }),
    );
  });

  it('runPollCycle logs when updateStepExecution itself fails but keeps running', async () => {
    const workflowPort = createMockWorkflowPort();
    const mockLogger = createMockLogger();
    workflowPort.updateStepExecution.mockRejectedValueOnce(new Error('orchestrator unreachable'));
    workflowPort.getAvailableRuns.mockResolvedValueOnce({
      pending: [],
      malformed: [malformedInfo],
    });

    runner = new Runner(createRunnerConfig({ workflowPort, logger: mockLogger }));
    await runner.start();

    jest.advanceTimersByTime(POLLING_INTERVAL_MS);
    await flushPromises();

    expect(mockLogger).toHaveBeenCalledWith(
      'Error',
      'Malformed run — also failed to report',
      expect.objectContaining({ runId: '99', reportError: 'orchestrator unreachable' }),
    );
  });

  it('triggerPoll reports the malformed run via updateStepExecution before rethrowing', async () => {
    const workflowPort = createMockWorkflowPort();
    workflowPort.getAvailableRun.mockRejectedValue(new MalformedRunError(malformedInfo));

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('99')).rejects.toBeInstanceOf(MalformedRunError);

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      '99',
      expect.objectContaining({ status: 'error', stepIndex: 2 }),
    );
  });
});

// ---------------------------------------------------------------------------
// getRunStepExecutions
// ---------------------------------------------------------------------------

describe('getRunStepExecutions', () => {
  it('delegates to runStore.getStepExecutions and returns the result', async () => {
    const steps = [{ type: 'condition' as const, stepIndex: 0 }];
    const runStore = createMockRunStore({
      getStepExecutions: jest.fn().mockResolvedValue(steps),
    });
    runner = new Runner(createRunnerConfig({ runStore }));

    const result = await runner.getRunStepExecutions('run-1');

    expect(result).toEqual(steps);
    expect(runStore.getStepExecutions).toHaveBeenCalledWith('run-1');
  });
});

// ---------------------------------------------------------------------------
// triggerPoll with options (bearerUserId, pendingData)
// ---------------------------------------------------------------------------

describe('triggerPoll with options', () => {
  it('succeeds when bearerUserId matches step.user.id', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1' }); // user.id = 1
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await expect(runner.triggerPoll('run-1', { bearerUserId: 1 })).resolves.toBeUndefined();

    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('throws UserMismatchError when bearerUserId does not match step.user.id', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1' }); // user.id = 1
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await expect(runner.triggerPoll('run-1', { bearerUserId: 999 })).rejects.toThrow(
      UserMismatchError,
    );
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('skips user check when bearerUserId is undefined', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1' });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));
    await expect(runner.triggerPoll('run-1', {})).resolves.toBeUndefined();

    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('passes pendingData through to executor via context when provided', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepIndex: 0 });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const createSpy = jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockResolvedValue({
        stepOutcome: { type: 'record', stepId: 'step-1', stepIndex: 0, status: 'success' },
      }),
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await triggerAndDrain(runner, 'run-1', { pendingData: { userConfirmed: true, value: 'new' } });

    expect(createSpy).toHaveBeenCalledWith(
      step,
      expect.anything(),
      expect.any(Function),
      { userConfirmed: true, value: 'new' },
      'test-forest-token',
    );

    createSpy.mockRestore();
  });

  it('passes undefined incomingPendingData when no pendingData option is provided', async () => {
    const workflowPort = createMockWorkflowPort();
    const step = makePendingStep({ runId: 'run-1', stepIndex: 0 });
    workflowPort.getAvailableRun.mockResolvedValue({
      step,
      auth: { forestServerToken: 'test-forest-token' },
      lockedAt: null,
    });

    const createSpy = jest.spyOn(StepExecutorFactory, 'create').mockResolvedValueOnce({
      execute: jest.fn().mockResolvedValue({
        stepOutcome: { type: 'record', stepId: 'step-1', stepIndex: 0, status: 'success' },
      }),
    });

    runner = new Runner(createRunnerConfig({ workflowPort }));

    await triggerAndDrain(runner, 'run-1');

    expect(createSpy).toHaveBeenCalledWith(
      step,
      expect.anything(),
      expect.any(Function),
      undefined,
      'test-forest-token',
    );

    createSpy.mockRestore();
  });
});
