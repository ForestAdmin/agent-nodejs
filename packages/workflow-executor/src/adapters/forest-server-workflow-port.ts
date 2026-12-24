import type { ServerHydratedWorkflowRun, ServerReleaseRunRequest } from './server-types';
import type { Logger } from '../ports/logger-port';
import type {
  AvailableRunDispatch,
  AvailableRunsBatch,
  MalformedRunInfo,
  RenewRunLockResult,
  WorkflowPort,
} from '../ports/workflow-port';
import type { CollectionSchema } from '../types/validated/collection';
import type { StepOutcome } from '../types/validated/step-outcome';
import type { ToolConfig } from '@forestadmin/ai-proxy';
import type { HttpOptions } from '@forestadmin/forestadmin-client';

import { ServerUtils } from '@forestadmin/forestadmin-client';
import { z } from 'zod';

import createConsoleLogger from './console-logger';
import toAvailableStepExecution from './run-to-available-step-mapper';
import toUpdateStepRequest from './step-outcome-to-update-step-mapper';
import withRetry from './with-retry';
import {
  DomainValidationError,
  HydrationFailedError,
  InvalidStepDefinitionError,
  MalformedRunError,
  WorkflowExecutorError,
  WorkflowPortError,
  extractErrorMessage,
} from '../errors';
import { CollectionSchemaSchema } from '../types/validated/collection';

const ROUTES = {
  pendingRuns: (count: number) => `/api/workflow-orchestrator/pending-run?count=${count}`,
  availableRun: (runId: string) =>
    `/api/workflow-orchestrator/available-run/${encodeURIComponent(runId)}`,
  updateStep: '/api/workflow-orchestrator/update-step',
  executorMetadata: '/api/workflow-orchestrator/executor-metadata',
  releaseRun: '/api/workflow-orchestrator/release-run',
  renewRunLock: '/api/workflow-orchestrator/renew-run-lock',
  collectionSchema: (collectionName: string, runId: string) =>
    `/api/workflow-orchestrator/collection-schema/${encodeURIComponent(
      collectionName,
    )}?runId=${encodeURIComponent(runId)}`,
  accessCheck: (runId: string, userId: number) =>
    `/api/workflow-orchestrator/run/${encodeURIComponent(runId)}/access-check?userId=${userId}`,
  mcpServerConfigs: '/liana/mcp-server-configs-with-details',
};

// Forest sends relatedCollectionName as a `collection.targetKey` reference (e.g. "store.id");
// normalize it to a plain collection name (the related PK comes from the schema's primaryKeyFields).
function stripReferenceKey(name: string | undefined): string | undefined {
  return name?.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
}

const LOCK_REFUSED_STATUS = 409;

const RELEASE_ROUTE_MISSING =
  'The orchestrator cannot take back the runs this executor lets go; they resume once their ' +
  'lock expires. Expected while the executor runs ahead of the server.';

const RENEW_ROUTE_MISSING =
  'The orchestrator cannot renew the lock of a run between records; a long step may lose its ' +
  'run to the lock reaper. Expected while the executor runs ahead of the server.';

export default class ForestServerWorkflowPort implements WorkflowPort {
  private readonly options: HttpOptions;
  private readonly logger: Logger;
  private reportedMissingReleaseRoute = false;
  private reportedMissingRenewRoute = false;

  constructor(params: { envSecret: string; forestServerUrl: string; logger?: Logger }) {
    this.options = { envSecret: params.envSecret, forestServerUrl: params.forestServerUrl };
    this.logger = params.logger ?? createConsoleLogger();
  }

  async getAvailableRuns(count: number): Promise<AvailableRunsBatch> {
    const runs = await this.callPort('getAvailableRuns', () =>
      ServerUtils.query<ServerHydratedWorkflowRun[]>(
        this.options,
        'get',
        ROUTES.pendingRuns(count),
      ),
    );

    const pending: AvailableRunDispatch[] = [];
    const malformed: MalformedRunInfo[] = [];

    for (const run of runs) {
      try {
        const dispatch = this.toDispatch(run);
        if (dispatch) pending.push(dispatch);
      } catch (error) {
        // Reported whatever it is: an unreported failure leaves the run pending, so every poll
        // returns it and fails again.
        this.logger('Error', 'Failed to hydrate pending run', {
          runId: run.id,
          error: extractErrorMessage(error),
        });
        malformed.push(
          this.toMalformedInfo(
            run,
            error instanceof WorkflowExecutorError
              ? error
              : new HydrationFailedError(extractErrorMessage(error)),
          ),
        );
      }
    }

    return { pending, malformed };
  }

  async getAvailableRun(runId: string): Promise<AvailableRunDispatch | null> {
    const run = await this.callPort('getAvailableRun', () =>
      ServerUtils.query<ServerHydratedWorkflowRun | null>(
        this.options,
        'get',
        ROUTES.availableRun(runId),
      ),
    );

    if (!run) return null;

    try {
      return this.toDispatch(run);
    } catch (error) {
      if (error instanceof WorkflowExecutorError) {
        throw new MalformedRunError(this.toMalformedInfo(run, error));
      }

      /* istanbul ignore next — defensive fallback for unexpected non-domain errors */
      throw error;
    }
  }

  // Validates userProfile + serverToken at the adapter boundary. Split into two checks so an
  // operator can diagnose "userProfile missing" vs "serverToken missing" from the error alone.
  private toDispatch(run: ServerHydratedWorkflowRun): AvailableRunDispatch | null {
    if (!run.userProfile) {
      throw new InvalidStepDefinitionError(
        `Run ${run.id} is missing required field userProfile — ` +
          `the orchestrator must include it in the run payload`,
      );
    }

    const token = run.userProfile.serverToken;

    if (typeof token !== 'string' || !token) {
      throw new InvalidStepDefinitionError(
        `Run ${run.id} userProfile is missing serverToken — ` +
          `the orchestrator must include it in the run payload`,
      );
    }

    const step = toAvailableStepExecution(run, this.logger);
    if (!step) return null;

    return { step, auth: { forestServerToken: token }, lockedAt: run.lockedAt ?? null };
  }

  private toMalformedInfo(
    run: ServerHydratedWorkflowRun,
    err: WorkflowExecutorError,
  ): MalformedRunInfo {
    const history = Array.isArray(run.workflowHistory) ? run.workflowHistory : [];
    const pending = history.at(-1) ?? null;

    return {
      runId: String(run.id),
      stepId: pending?.stepName ?? null,
      stepIndex: pending?.stepIndex ?? null,
      userMessage: err.userMessage,
      technicalMessage: err.message,
    };
  }

  async updateStepExecution(
    runId: string,
    stepOutcome: StepOutcome,
    options?: { clearsError?: boolean },
  ): Promise<AvailableRunDispatch | null> {
    const run = await this.callPort(
      'updateStepExecution',
      () =>
        ServerUtils.query<ServerHydratedWorkflowRun | null>(
          this.options,
          'post',
          ROUTES.updateStep,
          {},
          toUpdateStepRequest(runId, stepOutcome, options),
        ),
      { retry: true },
    );

    if (!run) return null;

    let dispatch: AvailableRunDispatch | null = null;

    try {
      dispatch = this.toDispatch(run);
    } catch (error) {
      // The outcome was recorded server-side; only the chain parse failed. Fall back to the
      // next poll cycle — don't let a malformed chain response mask the successful update.
      this.logger('Error', 'Failed to parse chained next step from /update-step response', {
        runId: String(run.id),
        error: extractErrorMessage(error),
      });
    }

    if (!dispatch) await this.releaseRun(String(run.id), run.lockedAt ?? null);

    return dispatch;
  }

  async releaseRun(runId: string, lockedAt: string | null): Promise<void> {
    if (!lockedAt) return;

    try {
      const body: ServerReleaseRunRequest = { runId: Number(runId), lockedAt };
      await ServerUtils.query<void>(this.options, 'post', ROUTES.releaseRun, {}, body);
    } catch (error) {
      if ((error as { status?: number })?.status === 404) {
        this.logger(this.reportedMissingReleaseRoute ? 'Debug' : 'Warn', RELEASE_ROUTE_MISSING, {
          runId,
          forestServerUrl: this.options.forestServerUrl,
        });
        this.reportedMissingReleaseRoute = true;

        return;
      }

      this.logger('Warn', 'Failed to hand a run back to the orchestrator', {
        runId,
        error: extractErrorMessage(error),
      });
    }
  }

  async renewRunLock(runId: string, lockedAt: string): Promise<RenewRunLockResult> {
    try {
      const renewed = await ServerUtils.query<{ lockedAt: string }>(
        this.options,
        'post',
        ROUTES.renewRunLock,
        {},
        { runId: Number(runId), lockedAt },
      );

      return { status: 'renewed', lockedAt: renewed.lockedAt };
    } catch (error) {
      const httpStatus = (error as { status?: number })?.status;
      if (httpStatus === LOCK_REFUSED_STATUS) return { status: 'refused' };

      if (httpStatus === 404) {
        this.logger(this.reportedMissingRenewRoute ? 'Debug' : 'Warn', RENEW_ROUTE_MISSING, {
          runId,
          forestServerUrl: this.options.forestServerUrl,
        });
        this.reportedMissingRenewRoute = true;

        return { status: 'unavailable' };
      }

      // A 401 or 403 is unavailable too: only a 409 says the lock is gone, and stopping on
      // anything else would drop a run the orchestrator still holds for this executor.
      this.logger('Warn', 'Failed to renew the lock of a run', {
        runId,
        httpStatus,
        errorName: error instanceof Error ? error.name : undefined,
        error: extractErrorMessage(error),
      });

      return { status: 'unavailable' };
    }
  }

  async getCollectionSchema(collectionName: string, runId: string): Promise<CollectionSchema> {
    return this.callPort(
      'getCollectionSchema',
      async () => {
        const response = await ServerUtils.query<unknown>(
          this.options,
          'get',
          ROUTES.collectionSchema(collectionName, runId),
        );

        try {
          const schema = CollectionSchemaSchema.parse(response);

          return {
            ...schema,
            fields: schema.fields.map(field => ({
              ...field,
              relatedCollectionName: stripReferenceKey(field.relatedCollectionName),
            })),
          };
        } catch (err) {
          if (err instanceof z.ZodError) {
            // runId is passed for observability — the schema call is scoped to a run.
            throw new DomainValidationError(Number(runId) || 0, err);
          }

          /* istanbul ignore next — zod.parse only throws ZodError; defensive fallback */
          throw err;
        }
      },
      { retry: true },
    );
  }

  async reportExecutorMetadata({ version }: { version: string }): Promise<void> {
    await this.callPort(
      'reportExecutorMetadata',
      () => ServerUtils.query<void>(this.options, 'post', ROUTES.executorMetadata, {}, { version }),
      { retry: true },
    );
  }

  async getMcpServerConfigs(): Promise<Record<string, ToolConfig>> {
    return this.callPort(
      'getMcpServerConfigs',
      () =>
        ServerUtils.query<Record<string, ToolConfig>>(this.options, 'get', ROUTES.mcpServerConfigs),
      { retry: true },
    );
  }

  async hasRunAccess(runId: string, user: { id: number }): Promise<boolean> {
    return this.callPort('hasRunAccess', async () => {
      const { hasAccess } = await ServerUtils.query<{ hasAccess: boolean }>(
        this.options,
        'get',
        ROUTES.accessCheck(runId, user.id),
      );

      return hasAccess === true;
    });
  }

  private async callPort<T>(
    operation: string,
    fn: () => Promise<T>,
    options?: { retry?: boolean },
  ): Promise<T> {
    const run = options?.retry ? () => withRetry(operation, fn, { logger: this.logger }) : fn;

    try {
      return await run();
    } catch (cause) {
      if (cause instanceof WorkflowExecutorError) throw cause;
      throw new WorkflowPortError(operation, cause);
    }
  }
}
