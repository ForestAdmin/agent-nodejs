import type { StepContextConfig } from './executors/step-executor-factory';
import type OAuthTokenService from './oauth/token-service';
import type { AgentPort } from './ports/agent-port';
import type { AiModelPort } from './ports/ai-model-port';
import type { Logger, LoggerLevel } from './ports/logger-port';
import type { RunStore } from './ports/run-store';
import type { AvailableRunDispatch, MalformedRunInfo, WorkflowPort } from './ports/workflow-port';
import type SchemaCache from './schema-cache';
import type { StepMetricsRecorder, StepSample } from './telemetry/step-metrics-aggregator';
import type { StepMetricsReporterLifecycle } from './telemetry/step-metrics-reporter';
import type {
  AvailableStepExecution,
  RunControl,
  StepExecutionResult,
} from './types/execution-context';
import type { StepExecutionData } from './types/step-execution-data';
import type { StepOutcome } from './types/validated/step-outcome';

import { drainActivityLogs } from '@forestadmin/forestadmin-client';

import createConsoleLogger from './adapters/console-logger';
import { DEFAULT_MAX_CHAIN_DEPTH, DEFAULT_STOP_TIMEOUT_S, MAX_CONCURRENT_RUNS } from './defaults';
import {
  MalformedRunError,
  RunAlreadyInFlightError,
  RunNotFoundError,
  UserMismatchError,
  causeMessage,
  extractErrorMessage,
} from './errors';
import StepExecutorFactory from './executors/step-executor-factory';
import InFlightRunRegistry from './in-flight-run-registry';
import RemoteToolFetcher from './remote-tool-fetcher';
import { UNEXPECTED_ERROR_CLASS } from './types/validated/step-metrics';
import { stepTypeToOutcomeType } from './types/validated/step-outcome';
import validateSecrets from './validate-secrets';

export type RunnerState = 'idle' | 'running' | 'draining' | 'stopped';

export interface RunnerConfig {
  agentPort: AgentPort;
  workflowPort: WorkflowPort;
  runStore: RunStore;
  schemaCache: SchemaCache;
  pollingIntervalS: number;
  aiModelPort: AiModelPort;
  forestServerUrl: string;
  envSecret: string;
  authSecret: string;
  logger?: Logger;
  stopTimeoutS?: number;
  // On timeout the step reports status:error; the underlying work is not aborted (Promise.race
  // limitation). Late rejections are caught and logged; late resolutions are silently discarded.
  stepTimeoutS?: number;
  // Per-AI-invocation timeout (used by BaseStepExecutor.invokeWithTools). Aborts the underlying
  // HTTP request via AbortSignal so a hanging provider is killed quickly, before stepTimeoutS
  // would fire. 0/undefined disables.
  aiInvokeTimeoutS?: number;
  // Max number of ADDITIONAL steps auto-chained via /update-step response before yielding to the
  // next poll cycle (counted after the initial step). 0 disables chaining entirely. Default 50.
  maxChainDepth?: number;
  // Per-user OAuth access-token service for oauth2 MCP steps. Wired by both the in-memory and
  // database executors, sharing the credential store the HTTP deposit endpoint writes to.
  mcpOAuthTokenService: OAuthTokenService;
  stepMetrics?: StepMetricsRecorder;
  stepMetricsReporter?: StepMetricsReporterLifecycle;
}

type StepSampleOutcome = Omit<StepSample, 'stepType' | 'durationMs'>;

const CONTRACT_VIOLATION_SAMPLE: StepSampleOutcome = {
  status: 'error',
  errorClass: UNEXPECTED_ERROR_CLASS,
  unexpected: true,
};

// eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-dynamic-require, global-require
const { version: EXECUTOR_VERSION } = require('../package.json') as { version: string };

export default class Runner {
  private readonly config: RunnerConfig;
  private pollingTimer: NodeJS.Timeout | null = null;
  private pollCycle: Promise<void> | null = null;
  private readonly inFlightRuns = new InFlightRunRegistry();
  private readonly logger: Logger;
  private readonly remoteToolFetcher: RemoteToolFetcher;
  private _state: RunnerState = 'idle';

  constructor(config: RunnerConfig) {
    this.config = config;
    this.logger = config.logger ?? createConsoleLogger();
    this.remoteToolFetcher = new RemoteToolFetcher(
      config.workflowPort,
      config.aiModelPort,
      this.logger,
      config.mcpOAuthTokenService,
    );
  }

  get state(): RunnerState {
    return this._state;
  }

  async start(): Promise<void> {
    if (this._state === 'stopped' || this._state === 'draining') {
      throw new Error('Runner has been stopped and cannot be restarted');
    }

    if (this._state === 'running') return;

    validateSecrets({ envSecret: this.config.envSecret, authSecret: this.config.authSecret });

    // Probe the agent first so we fail fast without opening DB connections when unreachable.
    await this.config.agentPort.probe();
    this.logger('Info', 'Agent probe passed', {});
    await this.config.runStore.init(this.logger);

    this._state = 'running';

    this.pushMetadataToOrchestrator();
    this.startStepMetricsReporter();
    this.schedulePoll();
  }

  async stop(): Promise<void> {
    if (this._state === 'idle' || this._state === 'stopped' || this._state === 'draining') return;

    this._state = 'draining';
    this.logger('Info', 'Graceful shutdown initiated', { inFlightRuns: this.inFlightRuns.size });

    if (this.pollingTimer !== null) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }

    const timeoutS = this.config.stopTimeoutS ?? DEFAULT_STOP_TIMEOUT_S;
    const deadline = Date.now() + timeoutS * 1000;

    try {
      // Drain in-flight runs (each entry may cover a whole auto-chain), and the poll in progress,
      // which hands back whatever it claims now that nothing will run it.
      if (this.inFlightRuns.size > 0 || this.pollCycle) {
        this.logger('Info', 'Draining in-flight runs', {
          count: this.inFlightRuns.size,
          runs: [...this.inFlightRuns.keys()],
        });

        let drainTimer: NodeJS.Timeout | undefined;
        const drainResult = await Promise.race([
          Promise.all([this.pollCycle, this.inFlightRuns.drain()]).then(() => {
            if (drainTimer) clearTimeout(drainTimer);

            return 'drained' as const;
          }),
          new Promise<'timeout'>(resolve => {
            drainTimer = setTimeout(() => resolve('timeout'), timeoutS * 1000);
          }),
        ]);

        if (drainResult === 'timeout') {
          this.logger('Error', 'Drain timeout — runs still in flight', {
            remainingRuns: [...this.inFlightRuns.keys()],
            pollInProgress: this.pollCycle !== null,
            timeoutS,
          });
        } else {
          this.logger('Info', 'All in-flight runs drained', {});
        }
      }

      // Wait for fire-and-forget activity-log transitions to settle before closing resources —
      // otherwise audit-trail rows can be left stuck in Pending.
      const remainingMs = Math.max(deadline - Date.now(), 0);
      const [unfinishedActivityLogs] = await Promise.all([
        drainActivityLogs(remainingMs),
        this.flushStepMetrics(remainingMs, timeoutS),
      ]);

      if (unfinishedActivityLogs.length > 0) {
        this.logger('Error', 'Drain timeout — activity logs still in flight', {
          unfinished: unfinishedActivityLogs,
          timeoutS,
        });
      }

      const results = await Promise.allSettled([
        this.config.aiModelPort.closeConnections(),
        this.config.runStore.close(this.logger),
      ]);

      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger('Error', 'Resource cleanup failed during shutdown', {
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      }
    } finally {
      this._state = 'stopped';
      this.logger('Info', 'Workflow executor stopped', {});
    }
  }

  async getRunStepExecutions(runId: string): Promise<StepExecutionData[]> {
    return this.config.runStore.getStepExecutions(runId);
  }

  async triggerPoll(
    runId: string,
    options?: { pendingData?: unknown; bearerUserId?: number },
  ): Promise<void> {
    // Best-effort local short-circuit: skip the orchestrator round-trip when THIS instance is
    // already running the run. It is NOT a concurrency guard — inFlightRuns is per-instance and a
    // deployment can run several executors, so genuine duplicate-execution prevention is the
    // orchestrator's job (it atomically claims a pending run; concurrent triggers get nothing).
    this.assertRunNotInFlight(runId);

    let dispatch: AvailableRunDispatch | null;

    try {
      dispatch = await this.config.workflowPort.getAvailableRun(runId);
    } catch (err) {
      if (err instanceof MalformedRunError) {
        await this.reportMalformedRun(err.info);
      }

      throw err;
    }

    if (!dispatch) throw new RunNotFoundError(runId);

    const { step } = dispatch;

    if (options?.bearerUserId !== undefined && step.user.id !== options.bearerUserId) {
      throw new UserMismatchError(runId, options.bearerUserId, step.user.id);
    }

    // Not awaited: the chain's outcome travels through updateStepExecution, never through this
    // response.
    this.dispatchDetached(dispatch, options?.pendingData);
  }

  private dispatchDetached(dispatch: AvailableRunDispatch, incomingPendingData?: unknown): void {
    const { step } = dispatch;

    void this.executeStep(dispatch, incomingPendingData).catch(error => {
      const context = {
        runId: step.runId,
        stepId: step.stepId,
        stepIndex: step.stepIndex,
        error: extractErrorMessage(error),
        cause: causeMessage(error),
        stack: error instanceof Error ? error.stack : undefined,
      };

      // A throwing host logger must not reject this handler — nothing awaits it, so that would
      // take the process down instead of the one run.
      try {
        this.logger('Error', 'FATAL: in-flight chain rejected', context);
      } catch {
        /* empty */
      }
    });
  }

  private assertRunNotInFlight(runId: string): void {
    if (this.inFlightRuns.has(runId)) {
      this.logger('Info', 'Trigger ignored — run already in flight', { runId });

      throw new RunAlreadyInFlightError(runId);
    }
  }

  private schedulePoll(): void {
    if (this._state !== 'running') return;
    this.pollingTimer = setTimeout(() => {
      this.pollCycle = this.runPollCycle().finally(() => {
        this.pollCycle = null;
      });
    }, this.config.pollingIntervalS * 1000);
  }

  private async runPollCycle(): Promise<void> {
    try {
      const freeSlots = MAX_CONCURRENT_RUNS - this.inFlightRuns.size;

      if (freeSlots <= 0) {
        this.logger('Debug', 'Poll cycle skipped, every run slot is busy', {
          inFlight: this.inFlightRuns.size,
        });

        return;
      }

      const { pending, malformed } = await this.config.workflowPort.getAvailableRuns(freeSlots);
      // Each reportMalformedRun has its own try/catch, no individual failure poisons the cycle.
      await Promise.allSettled(malformed.map(info => this.reportMalformedRun(info)));

      const claimed = pending.filter(d => !this.inFlightRuns.has(d.step.runId));

      if (this._state !== 'running') {
        this.logger('Info', 'Poll answered after stop began, handing the claimed runs back', {
          runIds: claimed.map(d => d.step.runId),
        });
        await Promise.all(claimed.map(d => this.handBack(d)));

        return;
      }

      // A trigger may have taken a slot while the poll was awaited.
      const slotsLeft = Math.max(0, MAX_CONCURRENT_RUNS - this.inFlightRuns.size);
      const dispatchable = claimed.slice(0, slotsLeft);
      const overCapacity = claimed.slice(slotsLeft);

      dispatchable.forEach(d => this.dispatchDetached(d));

      if (overCapacity.length) {
        this.logger(
          'Info',
          'Poll answered with more runs than free slots, handing the extra back',
          {
            runIds: overCapacity.map(d => d.step.runId),
          },
        );
        await Promise.all(overCapacity.map(d => this.handBack(d)));
      }

      const logLevel = Runner.getPollingLogLevel({
        pending: pending.length,
        dispatched: dispatchable.length,
        malformed: malformed.length,
      });
      this.logger(logLevel, 'Poll cycle completed', {
        requested: freeSlots,
        fetched: pending.length,
        dispatching: dispatchable.length,
        malformed: malformed.length,
        ...(claimed.length < pending.length && {
          alreadyInFlight: pending.filter(d => !claimed.includes(d)).map(d => d.step.runId),
        }),
      });
    } catch (error) {
      this.logger('Error', 'Poll cycle failed', {
        error: extractErrorMessage(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    } finally {
      this.schedulePoll();
    }
  }

  // Posts an error outcome so the orchestrator marks the run failed and stops re-dispatching it.
  // Idempotent server-side. If stepIndex is null (empty/corrupt history), log loudly and skip —
  // ops has to clean up manually.
  private async reportMalformedRun(info: MalformedRunInfo): Promise<void> {
    if (info.stepId === null || info.stepIndex === null) {
      this.logger('Error', 'Malformed run cannot be reported — no available step identified', {
        runId: info.runId,
        error: info.technicalMessage,
      });

      return;
    }

    try {
      await this.config.workflowPort.updateStepExecution(info.runId, {
        type: 'record',
        stepId: info.stepId,
        stepIndex: info.stepIndex,
        status: 'error',
        error: info.userMessage,
      });
      this.logger('Error', 'Malformed run reported as error', {
        runId: info.runId,
        stepIndex: info.stepIndex,
        error: info.technicalMessage,
      });
    } catch (reportErr) {
      this.logger('Error', 'Malformed run — also failed to report', {
        runId: info.runId,
        mappingError: info.technicalMessage,
        reportError: extractErrorMessage(reportErr),
      });
    }
  }

  private executeStep(
    dispatch: AvailableRunDispatch,
    incomingPendingData?: unknown,
  ): Promise<void> {
    // The tracked promise covers the entire auto-chain for this run plus the map cleanup —
    // register it once, clean up once. Storing per-step entries (or Promise.resolve()) would
    // break drain: Promise.allSettled would see already-resolved entries and stop waiting while
    // the chain is still running.
    return this.inFlightRuns.track(
      dispatch.step.runId,
      this.doExecuteStep(dispatch, incomingPendingData),
    );
  }

  private async doExecuteStep(
    dispatch: AvailableRunDispatch,
    incomingPendingData?: unknown,
  ): Promise<void> {
    const { step } = dispatch;
    let currentStep = step;
    let currentToken = dispatch.auth.forestServerToken;
    let currentIncomingData = incomingPendingData;
    // The lock this chain holds on the run: a step running once per record renews it per record.
    const lock = { lockedAt: dispatch.lockedAt };
    let chainedCount = 0; // additional steps chained after the initial one
    const maxDepth = this.config.maxChainDepth ?? DEFAULT_MAX_CHAIN_DEPTH;

    this.logger('Debug', 'Run started executing', {
      runId: step.runId,
      stepId: step.stepId,
      stepIndex: step.stepIndex,
      triggerType: step.triggerType,
    });

    // Sequential by design: each step's outcome drives the next dispatch; steps within one run
    // cannot overlap. The no-await-in-loop rule doesn't apply here.
    /* eslint-disable no-await-in-loop, no-constant-condition */
    while (true) {
      let result: StepExecutionResult;
      const startedAt = performance.now();

      try {
        const executor = await StepExecutorFactory.create(
          currentStep,
          { ...this.contextConfig, runControl: this.runControlFor(currentStep.runId, lock) },
          (mcpServerId, userId) => this.remoteToolFetcher.fetch(mcpServerId, userId),
          currentIncomingData,
          currentToken,
        );
        result = await executor.execute();
      } catch (error) {
        this.recordStepSample(currentStep, startedAt, CONTRACT_VIOLATION_SAMPLE);
        this.logger(
          'Error',
          'FATAL: executor contract violated — reporting synthetic error outcome',
          {
            runId: currentStep.runId,
            stepId: currentStep.stepId,
            stepIndex: currentStep.stepIndex,
            error: extractErrorMessage(error),
          },
        );

        // Report a synthetic error outcome so the orchestrator marks the run failed and stops
        // re-dispatching — without this, the contract-violating step loops forever.
        const syntheticOutcome: StepOutcome = {
          type: stepTypeToOutcomeType(currentStep.stepDefinition.type),
          stepId: currentStep.stepId,
          stepIndex: currentStep.stepIndex,
          status: 'error',
          error: 'An unexpected error occurred.',
        };

        try {
          await this.config.workflowPort.updateStepExecution(currentStep.runId, syntheticOutcome);
        } catch (reportErr) {
          this.logger('Error', 'FATAL: also failed to report synthetic error outcome', {
            runId: currentStep.runId,
            stepId: currentStep.stepId,
            reportError: extractErrorMessage(reportErr),
          });
        }

        return;
      }

      // A lost lock means another holder or an abort owns the run now: report nothing. A yield
      // hands the run back, its records done so far saved, for whoever claims it next.
      if (result.interrupted === 'stopped') {
        this.logger('Info', 'Step stopped between records: the run was aborted or its lock lost', {
          runId: currentStep.runId,
          stepIndex: currentStep.stepIndex,
        });

        return;
      }

      if (result.interrupted === 'yielded') {
        await this.config.workflowPort.releaseRun(currentStep.runId, lock.lockedAt);

        return;
      }

      this.recordStepSample(currentStep, startedAt, Runner.toSampleOutcome(result));

      let nextDispatch: AvailableRunDispatch | null;

      try {
        // Only a step dispatched with an error asks for it to be cleared, so every other report
        // stays exactly what it was.
        nextDispatch = currentStep.carriesError
          ? await this.config.workflowPort.updateStepExecution(
              currentStep.runId,
              result.stepOutcome,
              { clearsError: true },
            )
          : await this.config.workflowPort.updateStepExecution(
              currentStep.runId,
              result.stepOutcome,
            );
      } catch (error) {
        this.logger('Error', 'Failed to report step outcome', {
          runId: currentStep.runId,
          stepId: currentStep.stepId,
          stepIndex: currentStep.stepIndex,
          error: extractErrorMessage(error),
          cause: causeMessage(error),
          stack: error instanceof Error ? error.stack : undefined,
        });

        return;
      }

      if (nextDispatch === null) {
        this.logger('Info', 'Chain completed — orchestrator returned no further step', {
          runId: currentStep.runId,
          stepIndex: currentStep.stepIndex,
        });

        return;
      }

      // Progression safety: the server must advance the workflow within the same run. A cross-run
      // dispatch would execute under the initial run's inFlightRuns key (and leak the map entry
      // on cleanup); a non-progressing stepIndex would loop forever. Both are server bugs —
      // exit the chain and let the next poll re-fetch authoritative state.
      if (
        nextDispatch.step.runId !== currentStep.runId ||
        nextDispatch.step.stepIndex <= currentStep.stepIndex
      ) {
        this.logger('Error', 'Server returned non-progressing next step — exiting chain', {
          runId: currentStep.runId,
          currentStepIndex: currentStep.stepIndex,
          returnedRunId: nextDispatch.step.runId,
          returnedStepIndex: nextDispatch.step.stepIndex,
        });
        // Another run's lock may be held by another chain or instance still executing it.
        if (nextDispatch.step.runId === currentStep.runId) await this.handBack(nextDispatch);

        return;
      }

      // Cap check BEFORE incrementing: chainedCount counts chained steps we've already executed.
      // maxDepth=2 means "run up to 2 chained steps after the initial one" (3 total).
      if (chainedCount >= maxDepth) {
        this.logger('Info', 'Chain depth cap reached — yielding to next poll', {
          runId: currentStep.runId,
          stepIndex: currentStep.stepIndex,
          maxDepth,
        });
        await this.handBack(nextDispatch);

        return;
      }

      // Graceful stop: finish the current step, then yield instead of chaining further. Also once
      // a drain timeout has marked the runner stopped while this step was still running.
      if (this._state === 'draining' || this._state === 'stopped') {
        this.logger('Info', 'Chain interrupted by stop() — yielding', {
          runId: currentStep.runId,
          stepIndex: currentStep.stepIndex,
        });
        await this.handBack(nextDispatch);

        return;
      }

      chainedCount += 1;
      currentStep = nextDispatch.step;
      currentToken = nextDispatch.auth.forestServerToken;
      lock.lockedAt = nextDispatch.lockedAt;
      currentIncomingData = undefined; // chained steps never carry pending data
    }
    /* eslint-enable no-await-in-loop, no-constant-condition */
  }

  private recordStepSample(
    step: AvailableStepExecution,
    startedAt: number,
    outcome: StepSampleOutcome,
  ): void {
    if (!this.config.stepMetrics) return;

    try {
      this.config.stepMetrics.record({
        stepType: step.stepDefinition.type,
        durationMs: performance.now() - startedAt,
        ...outcome,
      });
    } catch (error) {
      // Best-effort: the sample is dropped and the step outcome is still reported, even when the
      // host logger throws while warning about it.
      try {
        this.logger('Warn', 'Failed to record step telemetry', {
          runId: step.runId,
          stepId: step.stepId,
          stepIndex: step.stepIndex,
          error: extractErrorMessage(error),
        });
      } catch {
        /* empty */
      }
    }
  }

  private static toSampleOutcome({ stepOutcome, failure }: StepExecutionResult): StepSampleOutcome {
    return {
      status: stepOutcome.status,
      ...(stepOutcome.errorKind && { errorKind: stepOutcome.errorKind }),
      ...(failure && { errorClass: failure.errorClass }),
      unexpected: failure?.unexpected ?? false,
    };
  }

  private handBack(dispatch: AvailableRunDispatch): Promise<void> {
    return this.config.workflowPort.releaseRun(dispatch.step.runId, dispatch.lockedAt);
  }

  // Asked before each record: yield once stopping, so a drain never waits on a long record loop.
  // A run held under no lock has nothing to renew.
  private runControlFor(runId: string, lock: { lockedAt: string | null }): RunControl {
    return {
      beforeRecord: async () => {
        if (this._state === 'draining' || this._state === 'stopped') return 'yield';
        if (lock.lockedAt === null) return 'continue';

        const renewal = await this.config.workflowPort.renewRunLock(runId, lock.lockedAt);
        if (renewal.status === 'refused') return 'stop';
        if (renewal.status === 'renewed') lock.lockedAt = renewal.lockedAt;

        return 'continue';
      },
    };
  }

  private get contextConfig(): StepContextConfig {
    return {
      aiModelPort: this.config.aiModelPort,
      agentPort: this.config.agentPort,
      workflowPort: this.config.workflowPort,
      runStore: this.config.runStore,
      schemaCache: this.config.schemaCache,
      logger: this.logger,
      forestServerUrl: this.config.forestServerUrl,
      stepTimeoutS: this.config.stepTimeoutS,
      aiInvokeTimeoutS: this.config.aiInvokeTimeoutS,
    };
  }

  private static getPollingLogLevel({
    pending,
    dispatched,
    malformed,
  }: {
    pending: number;
    dispatched: number;
    malformed: number;
  }): Extract<LoggerLevel, 'Debug' | 'Info'> {
    return pending === 0 && dispatched === 0 && malformed === 0 ? 'Debug' : 'Info';
  }

  private startStepMetricsReporter(): void {
    try {
      this.config.stepMetricsReporter?.start();
    } catch (error) {
      this.logger('Warn', 'Failed to start step telemetry', { error: extractErrorMessage(error) });
    }
  }

  private async flushStepMetrics(timeoutMs: number, timeoutS: number): Promise<void> {
    const reporter = this.config.stepMetricsReporter;
    if (!reporter) return;

    let timer: NodeJS.Timeout | undefined;

    try {
      const result = await Promise.race([
        reporter.stop().then(() => 'flushed' as const),
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        }),
      ]);

      if (result === 'timeout') {
        this.logger('Debug', 'Step telemetry flush cut short by the stop timeout', { timeoutS });
      }
    } catch (error) {
      this.logger('Debug', 'Step telemetry flush failed', { error: extractErrorMessage(error) });
    } finally {
      clearTimeout(timer);
    }
  }

  private pushMetadataToOrchestrator(): void {
    this.config.workflowPort.reportExecutorMetadata({ version: EXECUTOR_VERSION }).catch(error => {
      this.logger('Warn', 'Failed to report executor version to orchestrator', {
        version: EXECUTOR_VERSION,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
