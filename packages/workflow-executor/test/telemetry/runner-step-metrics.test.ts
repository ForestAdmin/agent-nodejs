import type { StepContextConfig } from '../../src/executors/step-executor-factory';
import type OAuthTokenService from '../../src/oauth/token-service';
import type { AgentPort } from '../../src/ports/agent-port';
import type { AiModelPort } from '../../src/ports/ai-model-port';
import type { Logger } from '../../src/ports/logger-port';
import type { AvailableRunDispatch, WorkflowPort } from '../../src/ports/workflow-port';
import type { StepMetricsRecorder } from '../../src/telemetry/step-metrics-aggregator';
import type {
  AvailableStepExecution,
  StepExecutionResult,
} from '../../src/types/execution-context';
import type { StepExecutionData } from '../../src/types/step-execution-data';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { StepDefinition } from '../../src/types/validated/step-definition';

import StepExecutorFactory from '../../src/executors/step-executor-factory';
import Runner from '../../src/runner';
import SchemaCache from '../../src/schema-cache';
import InMemoryStore from '../../src/stores/in-memory-store';
import StepMetricsAggregator from '../../src/telemetry/step-metrics-aggregator';
import {
  StepExecutionMode,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  drainActivityLogs: jest.fn().mockResolvedValue([]),
}));

const RUN_ID = 'run-1';
const COMPANY: RecordRef = { collectionName: 'companies', recordId: [7], stepIndex: 0 };
const ubo = (id: number): RecordRef => ({ collectionName: 'ubos', recordId: [id], stepIndex: 1 });

const SCHEMAS: Record<string, CollectionSchema> = {
  companies: {
    collectionName: 'companies',
    collectionId: 'col-companies',
    collectionDisplayName: 'Companies',
    primaryKeyFields: ['id'],
    fields: [
      {
        fieldName: 'ubos',
        displayName: 'UBOs',
        isRelationship: true,
        relationType: 'HasMany',
        relatedCollectionName: 'ubos',
      },
      { fieldName: 'name', displayName: 'Name', isRelationship: false, type: 'String' },
    ],
    actions: [],
  },
  ubos: {
    collectionName: 'ubos',
    collectionId: 'col-ubos',
    collectionDisplayName: 'UBOs',
    primaryKeyFields: ['id'],
    fields: [{ fieldName: 'pep', displayName: 'PEP', isRelationship: false, type: 'Boolean' }],
    actions: [],
  },
};

const LOAD_UBOS: Step = {
  stepDefinition: {
    type: StepType.LoadRelatedRecord,
    executionType: StepExecutionMode.Manual,
    title: 'Load UBOs',
    preRecordedArgs: {
      selectedRecordStepId: WORKFLOW_START_STEP_ID,
      relationName: 'ubos',
      multiple: true,
    },
  },
  stepOutcome: { type: 'record', stepId: 'load-ubos', stepIndex: 1, status: 'success' },
};

const LOADED_UBOS: StepExecutionData = {
  type: 'load-related-record',
  stepIndex: 1,
  executionParams: { name: 'ubos', displayName: 'UBOs' },
  executionResult: {
    relation: { name: 'ubos', displayName: 'UBOs' },
    records: [ubo(1), ubo(2), ubo(3)],
  },
  selectedRecordRef: COMPANY,
};

const USER = {
  id: 1,
  email: 'jane@example.com',
  firstName: 'Jane',
  lastName: 'Doe',
  team: 'Operations',
  renderingId: 1,
  role: 'admin',
  permissionLevel: 'admin',
  tags: {},
} as AvailableStepExecution['user'];

function makeStep(
  stepDefinition: StepDefinition,
  overrides: Partial<AvailableStepExecution> = {},
): AvailableStepExecution {
  return {
    runId: RUN_ID,
    stepId: 'current-step',
    stepIndex: 3,
    collectionId: 'col-companies',
    triggerType: 'manual',
    baseRecordRef: COMPANY,
    stepDefinition,
    previousSteps: [],
    user: USER,
    timezone: 'UTC',
    ...overrides,
  } as AvailableStepExecution;
}

const readUbos: StepDefinition = {
  type: StepType.ReadRecord,
  executionType: StepExecutionMode.FullyAutomated,
  title: 'Get UBO data',
  preRecordedArgs: { selectedRecordStepId: 'load-ubos', fieldNames: ['pep'] },
};

const renameCompany: StepDefinition = {
  type: StepType.UpdateRecord,
  executionType: StepExecutionMode.FullyAutomated,
  title: 'Rename company',
  preRecordedArgs: {
    selectedRecordStepId: WORKFLOW_START_STEP_ID,
    fieldName: 'name',
    value: 'Acme',
  },
};

function makeAgentPort(): jest.Mocked<AgentPort> {
  return {
    getRecord: jest.fn(async ({ collection, id }: { collection: string; id: unknown[] }) => ({
      collectionName: collection,
      recordId: id,
      values: { pep: false, name: 'Old name' },
    })),
    updateRecord: jest.fn(),
    getRelatedData: jest.fn().mockResolvedValue([]),
    getSingleRelatedData: jest.fn().mockResolvedValue(null),
    resolvePolymorphicType: jest.fn().mockResolvedValue(null),
    executeAction: jest.fn(),
    getActionFormInfo: jest.fn(),
    getActionForm: jest.fn(),
    probe: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<AgentPort>;
}

function makeWorkflowPort(): jest.Mocked<WorkflowPort> {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn(),
    updateStepExecution: jest.fn().mockResolvedValue(null),
    getCollectionSchema: jest.fn().mockImplementation(async (name: string) => SCHEMAS[name]),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'lock-1' }),
  };
}

async function setup({
  step = makeStep(readUbos),
  stored = [],
  stepMetrics = { record: jest.fn(), recordTokenUsage: jest.fn() },
}: {
  step?: AvailableStepExecution;
  stored?: StepExecutionData[];
  stepMetrics?: StepMetricsRecorder | null;
} = {}) {
  const runStore = new InMemoryStore();
  await Promise.all(stored.map(execution => runStore.saveStepExecution(RUN_ID, execution)));
  const workflowPort = makeWorkflowPort();
  workflowPort.getAvailableRun.mockResolvedValue({
    step,
    auth: { forestServerToken: 'forest-token' },
    lockedAt: 'lock-0',
  } as AvailableRunDispatch);
  const agentPort = makeAgentPort();
  const logger: jest.MockedFunction<Logger> = jest.fn();
  const runner = new Runner({
    agentPort,
    workflowPort,
    runStore,
    schemaCache: new SchemaCache(),
    pollingIntervalS: 60,
    aiModelPort: {
      getModel: jest.fn(),
      closeConnections: jest.fn().mockResolvedValue(undefined),
    } as unknown as AiModelPort,
    forestServerUrl: 'https://api.forestadmin.com',
    envSecret: 'a'.repeat(64),
    authSecret: 'auth-secret',
    logger,
    mcpOAuthTokenService: {} as OAuthTokenService,
    ...(stepMetrics && { stepMetrics }),
  });

  await runner.start();

  const dispatch = async () => {
    await runner.triggerPoll(RUN_ID);
    await (runner as unknown as { inFlightRuns: { drain(): Promise<void> } }).inFlightRuns.drain();
  };

  return { runner, dispatch, workflowPort, agentPort, logger, record: stepMetrics?.record };
}

function executorReturning(result: StepExecutionResult) {
  return jest
    .spyOn(StepExecutorFactory, 'create')
    .mockResolvedValue({ execute: jest.fn().mockResolvedValue(result) });
}

function executorRejecting(error: Error) {
  return jest
    .spyOn(StepExecutorFactory, 'create')
    .mockResolvedValue({ execute: jest.fn().mockRejectedValue(error) });
}

const recordOutcome = (status: 'success' | 'error' | 'awaiting-input', extra = {}) => ({
  type: 'record' as const,
  stepId: 'current-step',
  stepIndex: 3,
  status,
  ...extra,
});

const throwingRecorder: StepMetricsRecorder = {
  record: () => {
    throw new Error('aggregator broke');
  },
  recordTokenUsage: jest.fn(),
};

function executorReportingTokens() {
  return jest
    .spyOn(StepExecutorFactory, 'create')
    .mockImplementation(async (_step, contextConfig: StepContextConfig) => ({
      execute: jest.fn().mockImplementation(async () => {
        contextConfig.reportTokenUsage?.({
          stepType: StepType.ReadRecord,
          model: 'gpt-4o',
          inputTokens: 120,
          outputTokens: 30,
          cachedTokens: 20,
        });

        return { stepOutcome: recordOutcome('success') };
      }),
    }));
}

describe('Runner step telemetry', () => {
  let runner: Runner | undefined;

  beforeAll(() => {
    jest.useFakeTimers();
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  afterEach(async () => {
    await runner?.stop();
    runner = undefined;
    jest.restoreAllMocks();
  });

  it('records one sample for a step running once per record over 3 records', async () => {
    const aggregator = new StepMetricsAggregator({ executorVersion: '1.0.0' });
    const ctx = await setup({
      step: makeStep(readUbos, { previousSteps: [LOAD_UBOS] }),
      stored: [LOADED_UBOS],
      stepMetrics: aggregator,
    });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.agentPort.getRecord).toHaveBeenCalledTimes(3);
    expect(aggregator.takeSnapshot().entries).toStrictEqual([
      {
        stepType: StepType.ReadRecord,
        status: 'success',
        unexpected: false,
        count: 1,
        durationBuckets: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ]);
  });

  it('records the step type, duration and outcome of a successful step', async () => {
    executorReturning({ stepOutcome: recordOutcome('success') });
    jest.spyOn(performance, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1250);
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'success',
      unexpected: false,
      durationMs: 250,
    });
  });

  it('records a failed step with its error kind and the failure the step named', async () => {
    executorReturning({
      stepOutcome: recordOutcome('error', { error: 'No records available', errorKind: 'operator' }),
      failure: { errorClass: 'NoRecordsError', unexpected: false },
    });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'error',
      errorKind: 'operator',
      errorClass: 'NoRecordsError',
      unexpected: false,
      durationMs: expect.any(Number),
    });
  });

  it('records a failure the step named unexpected as unexpected', async () => {
    executorReturning({
      stepOutcome: recordOutcome('error', { error: 'An unexpected error occurred.' }),
      failure: { errorClass: 'Unexpected', unexpected: true },
    });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'error',
      errorClass: 'Unexpected',
      unexpected: true,
      durationMs: expect.any(Number),
    });
  });

  it('records a step awaiting input under that status', async () => {
    executorReturning({ stepOutcome: recordOutcome('awaiting-input') });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'awaiting-input',
      unexpected: false,
      durationMs: expect.any(Number),
    });
  });

  it('records one unexpected error sample when the executor contract is broken', async () => {
    executorRejecting(new TypeError('boom'));
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'error',
      errorClass: 'Unexpected',
      unexpected: true,
      durationMs: expect.any(Number),
    });
  });

  it('records one unexpected error sample when the step executor cannot be built', async () => {
    jest.spyOn(StepExecutorFactory, 'create').mockRejectedValue(new Error('cannot build'));
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.ReadRecord,
      status: 'error',
      errorClass: 'Unexpected',
      unexpected: true,
      durationMs: expect.any(Number),
    });
  });

  it('counts the building of the step executor in the duration', async () => {
    const now = jest.spyOn(performance, 'now').mockReturnValueOnce(1000);
    jest.spyOn(StepExecutorFactory, 'create').mockImplementation(async () => {
      now.mockReturnValueOnce(1400);

      return { execute: jest.fn().mockResolvedValue({ stepOutcome: recordOutcome('success') }) };
    });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.record).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 400 }));
  });

  it('records a step replayed from its saved result under its status', async () => {
    const ctx = await setup({
      step: makeStep(renameCompany),
      stored: [
        {
          type: 'update-record',
          stepIndex: 3,
          idempotencyPhase: 'done',
          executionParams: { name: 'name', displayName: 'Name', value: 'Acme' },
          executionResult: { updatedValues: { name: 'Acme' } },
          selectedRecordRef: COMPANY,
        },
      ],
    });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.agentPort.updateRecord).not.toHaveBeenCalled();
    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(ctx.record).toHaveBeenCalledWith({
      runId: RUN_ID,
      stepType: StepType.UpdateRecord,
      status: 'success',
      unexpected: false,
      durationMs: expect.any(Number),
    });
  });

  it('records nothing for a step handed back for later', async () => {
    executorReturning({ stepOutcome: recordOutcome('awaiting-input'), interrupted: 'yielded' });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.workflowPort.releaseRun).toHaveBeenCalledWith(RUN_ID, 'lock-0');
    expect(ctx.record).not.toHaveBeenCalled();
  });

  it('records nothing for a step stopped on a lost lock', async () => {
    executorReturning({ stepOutcome: recordOutcome('awaiting-input'), interrupted: 'stopped' });
    const ctx = await setup();
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.workflowPort.updateStepExecution).not.toHaveBeenCalled();
    expect(ctx.record).not.toHaveBeenCalled();
  });

  it('records one sample per chained step', async () => {
    jest
      .spyOn(StepExecutorFactory, 'create')
      .mockResolvedValueOnce({
        execute: jest.fn().mockResolvedValue({ stepOutcome: recordOutcome('success') }),
      })
      .mockResolvedValueOnce({
        execute: jest.fn().mockResolvedValue({
          stepOutcome: { type: 'condition', stepId: 'decide', stepIndex: 4, status: 'success' },
        }),
      });
    const ctx = await setup();
    ({ runner } = ctx);
    ctx.workflowPort.updateStepExecution
      .mockResolvedValueOnce({
        step: makeStep(
          { type: StepType.Condition, executionType: StepExecutionMode.Manual, options: ['a'] },
          { stepId: 'decide', stepIndex: 4 },
        ),
        auth: { forestServerToken: 'forest-token' },
        lockedAt: 'lock-1',
      })
      .mockResolvedValueOnce(null);

    await ctx.dispatch();

    expect((ctx.record as jest.Mock).mock.calls.map(([sample]) => sample.stepType)).toStrictEqual([
      StepType.ReadRecord,
      StepType.Condition,
    ]);
  });

  it('still reports the outcome when the aggregator throws, and warns', async () => {
    const outcome = recordOutcome('success');
    executorReturning({ stepOutcome: outcome });
    const ctx = await setup({ stepMetrics: throwingRecorder });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.workflowPort.updateStepExecution).toHaveBeenCalledWith(RUN_ID, outcome);
    expect(ctx.logger).toHaveBeenCalledWith('Warn', 'Failed to record step telemetry', {
      runId: RUN_ID,
      stepId: 'current-step',
      stepIndex: 3,
      error: 'aggregator broke',
    });
  });

  it('still reports the outcome when the aggregator and the host logger both throw', async () => {
    const outcome = recordOutcome('success');
    executorReturning({ stepOutcome: outcome });
    const ctx = await setup({ stepMetrics: throwingRecorder });
    ({ runner } = ctx);
    ctx.logger.mockImplementation((_level, message) => {
      if (message === 'Failed to record step telemetry') throw new Error('logger broke');
    });

    await ctx.dispatch();

    expect(ctx.workflowPort.updateStepExecution).toHaveBeenCalledWith(RUN_ID, outcome);
  });

  it('still reports the synthetic error outcome when the aggregator throws on a broken contract', async () => {
    executorRejecting(new TypeError('boom'));
    const ctx = await setup({ stepMetrics: throwingRecorder });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.workflowPort.updateStepExecution).toHaveBeenCalledWith(RUN_ID, {
      type: 'record',
      stepId: 'current-step',
      stepIndex: 3,
      status: 'error',
      error: 'An unexpected error occurred.',
    });
  });

  it('runs and reports a step when no recorder is configured', async () => {
    const outcome = recordOutcome('success');
    executorReturning({ stepOutcome: outcome });
    const ctx = await setup({ stepMetrics: null });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(ctx.workflowPort.updateStepExecution).toHaveBeenCalledWith(RUN_ID, outcome);
  });

  it('counts the tokens a step reports in the window', async () => {
    executorReportingTokens();
    const aggregator = new StepMetricsAggregator({ executorVersion: '1.0.0' });
    const ctx = await setup({ stepMetrics: aggregator });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(aggregator.takeSnapshot().tokens).toStrictEqual([
      {
        stepType: StepType.ReadRecord,
        model: 'gpt-4o',
        inputTokens: 120,
        outputTokens: 30,
        cachedTokens: 20,
      },
    ]);
  });

  it('hands the step no token reporter when telemetry is off', async () => {
    const create = executorReportingTokens();
    const ctx = await setup({ stepMetrics: null });
    ({ runner } = ctx);

    await ctx.dispatch();

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1]).not.toHaveProperty('reportTokenUsage');
  });
});
