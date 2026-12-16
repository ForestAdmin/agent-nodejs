import type { CallLogger } from './activity-log';
import type {
  ActivityLogEntry,
  ActivityLogLogger,
  ActivityLogRunOptions,
  ActivityLogStatus,
} from '@forestadmin/forestadmin-client';

import superagent from 'superagent';

import { ActivityLogBlockedError } from './errors';

export type ForestServerToken = string | (() => string | Promise<string>);

export type BrowserForestServer = {
  serverUrl: string;
  serverToken: ForestServerToken;
  renderingId: number | string;
  source?: string;
};

export type BrowserActivityLoggerOptions = BrowserForestServer & {
  collectionIdOf?: (collectionName: string) => Promise<string>;
  logger?: ActivityLogLogger;
};

export type BrowserActivityLogger = CallLogger & { readonly forestServer: BrowserForestServer };

export const APPLICATION_SOURCE_HEADER = 'Forest-Application-Source';

type ActivityLogAnswer = { id?: string | null; attributes?: { index?: string | null } };
type PendingActivityLog = { activityLog: ActivityLogAnswer; token: string };

const ACTION_TYPES: Record<ActivityLogEntry['action'], 'read' | 'write'> = {
  index: 'read',
  search: 'read',
  filter: 'read',
  listRelatedData: 'read',
  describeCollection: 'read',
  action: 'write',
  create: 'write',
  update: 'write',
  delete: 'write',
  triggerWorkflow: 'write',
  createApproval: 'write',
};

const FORBIDDEN = 403;
const UNAUTHORIZED = 401;
const BAD_REQUEST = 400;
const SERVER_ERROR = 500;
const TIMEOUT = 408;
const ENDPOINT_ABSENT_STATUSES = new Set([404, 501]);
const RETRYABLE_TRANSITION_STATUSES = new Set([0, 404, 408, 429]);
const MAX_STATUS_ATTEMPTS = 5;
const STATUS_RETRY_DELAY_MS = 500;
const FOREST_SERVER_TIMEOUT_MS = 10_000;

class ForestServerHttpError extends Error {
  constructor(readonly httpStatus: number, message: string) {
    super(message);
    this.name = 'ForestServerHttpError';
  }
}

function httpStatusOf(error: unknown): number | undefined {
  return error instanceof ForestServerHttpError ? error.httpStatus : undefined;
}

function describeCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function wait(delayMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    setTimeout(resolve, delayMs);
  });
}

function isPresent(value: string | undefined | null): boolean {
  return value !== null && value !== undefined && value !== '';
}

const consoleLogger: ActivityLogLogger = (level, message, context) => {
  const write = {
    Debug: console.debug,
    Info: console.info,
    Warn: console.warn,
    Error: console.error,
  };

  write[level](message, context ?? {});
};

export async function resolveForestServerToken(token: ForestServerToken): Promise<string> {
  return typeof token === 'function' ? token() : token;
}

export async function queryForestServer<T>(
  server: Pick<BrowserForestServer, 'serverUrl'>,
  request: {
    method: 'post' | 'patch';
    path: string;
    token: string;
    headers?: Record<string, string>;
    body: unknown;
  },
): Promise<T> {
  const url = new URL(request.path, server.serverUrl).toString();

  try {
    const response = await superagent[request.method](url)
      .timeout(FOREST_SERVER_TIMEOUT_MS)
      .set({ Authorization: `Bearer ${request.token}`, ...request.headers })
      .send(request.body as object);

    return response.body as T;
  } catch (error) {
    const { timeout, response } = (error ?? {}) as {
      timeout?: unknown;
      response?: { status?: number; body?: { errors?: { detail?: unknown }[] } };
    };

    if (timeout) throw new ForestServerHttpError(TIMEOUT, `The Forest server timed out on ${url}`);

    if (response) {
      const sent = response.body?.errors?.[0]?.detail;
      const detail = typeof sent === 'string' ? sent.trim() : '';
      const answer = `The Forest server answered ${request.method.toUpperCase()} ${
        request.path
      } with HTTP ${response.status ?? 0}`;

      throw new ForestServerHttpError(
        response.status ?? 0,
        detail ? `${answer}: ${detail}` : answer,
      );
    }

    throw error;
  }
}

/**
 * The browser twin of `createActivityLogger` from `@forestadmin/forestadmin-client`, which a page
 * cannot bundle: same options, same requests to the Forest server, same fail-closed rules.
 */
export function createActivityLogger(options: BrowserActivityLoggerOptions): BrowserActivityLogger {
  const { serverUrl, serverToken, renderingId, source, collectionIdOf } = options;
  const logger = options.logger ?? consoleLogger;
  const headers: Record<string, string> = source ? { [APPLICATION_SOURCE_HEADER]: source } : {};

  const post = <T>(path: string, token: string, body: unknown) =>
    queryForestServer<T>({ serverUrl }, { method: 'post', path, token, headers, body });

  function logUnaudited(isWrite: boolean, failure: string, context: Record<string, unknown>) {
    if (isWrite) logger('Error', `${failure}, so the write was not performed`, context);
    else logger('Warn', `${failure}, so the read ran without it`, context);
  }

  async function writeActivityLog(entry: ActivityLogEntry, token: string) {
    const type = ACTION_TYPES[entry.action];
    const records = (entry.recordIds ?? []).map(String);

    if (collectionIdOf || entry.collectionId) {
      const collectionId =
        entry.collectionId ??
        (entry.collectionName ? await collectionIdOf?.(entry.collectionName) : undefined);

      const { data } = await post<{ data: ActivityLogAnswer }>(
        '/api/activity-logs-requests',
        token,
        {
          data: {
            id: 1,
            type: 'activity-logs-requests',
            attributes: {
              type,
              action: entry.action,
              label: entry.label,
              status: 'pending',
              records,
            },
            relationships: {
              rendering: { data: { id: String(renderingId), type: 'renderings' } },
              collection: { data: collectionId ? { id: collectionId, type: 'collections' } : null },
            },
          },
        },
      );

      return data;
    }

    const { data } = await post<{ data: ActivityLogAnswer }>(
      '/api/activity-logs-requests/mcp',
      token,
      {
        type,
        action: entry.action,
        label: entry.label,
        status: 'pending',
        records,
        renderingId: String(renderingId),
        collectionModelName: entry.collectionName,
      },
    );

    return data;
  }

  async function createPending(entry: ActivityLogEntry): Promise<PendingActivityLog | null> {
    const { action } = entry;
    const isWrite = ACTION_TYPES[action] === 'write';
    const located: Record<string, unknown> = entry.collectionName
      ? { collectionName: entry.collectionName }
      : {};

    let token: string;

    try {
      token = await resolveForestServerToken(serverToken);
    } catch (error) {
      logUnaudited(isWrite, `Activity log for '${action}' has no credentials to be created with`, {
        ...located,
        cause: describeCause(error),
      });

      if (isWrite) throw new ActivityLogBlockedError('unavailable', error);

      return null;
    }

    located.renderingId = renderingId;

    let activityLog: ActivityLogAnswer;

    try {
      activityLog = await writeActivityLog(entry, token);
    } catch (error) {
      const failure = `Activity log for '${action}' could not be created`;
      const failureContext = { ...located, cause: describeCause(error) };
      const httpStatus = httpStatusOf(error);

      if (httpStatus === FORBIDDEN || httpStatus === UNAUTHORIZED) {
        logger('Error', failure, failureContext);
        throw new ActivityLogBlockedError('notAuthorized', error);
      }

      logUnaudited(isWrite, failure, failureContext);

      if (!isWrite) return null;

      throw new ActivityLogBlockedError(
        httpStatus !== undefined && ENDPOINT_ABSENT_STATUSES.has(httpStatus)
          ? 'endpointAbsent'
          : 'unavailable',
        error,
      );
    }

    if (!isPresent(activityLog?.id) || !isPresent(activityLog?.attributes?.index)) {
      logUnaudited(
        isWrite,
        `Activity log for '${action}' could not be created: the server answered with no activity ` +
          'log id or index',
        located,
      );

      if (isWrite) throw new ActivityLogBlockedError('dropped');

      return null;
    }

    return { activityLog, token };
  }

  function isRetryableTransitionFailure(error: unknown): boolean {
    const httpStatus = httpStatusOf(error);

    if (httpStatus === undefined) return true;

    return httpStatus >= SERVER_ERROR || RETRYABLE_TRANSITION_STATUSES.has(httpStatus);
  }

  async function updateStatus(
    pending: PendingActivityLog,
    status: ActivityLogStatus,
    recordIds: string[] | undefined,
    attempt = 1,
  ): Promise<void> {
    const { id, attributes } = pending.activityLog;

    try {
      await queryForestServer(
        { serverUrl },
        {
          method: 'patch',
          path: `/api/activity-logs-requests/${attributes?.index}/${id}/status`,
          token: pending.token,
          headers,
          body: recordIds?.length ? { status, records: recordIds } : { status },
        },
      );
    } catch (error) {
      // A Forest server that predates record ids on a status update refuses them: the status still lands.
      if (recordIds?.length && httpStatusOf(error) === BAD_REQUEST) {
        logger(
          'Warn',
          'The activity log status update with record ids got a 400, the status is sent alone',
          { activityLogId: id, cause: describeCause(error) },
        );

        return updateStatus(pending, status, undefined, attempt);
      }

      if (!isRetryableTransitionFailure(error) || attempt >= MAX_STATUS_ATTEMPTS) throw error;

      logger('Debug', 'Activity log status transition failed, retrying it', {
        attempt,
        attempts: MAX_STATUS_ATTEMPTS,
        cause: describeCause(error),
      });
      await wait(STATUS_RETRY_DELAY_MS);
      await updateStatus(pending, status, recordIds, attempt + 1);
    }
  }

  function mark(pending: PendingActivityLog, status: ActivityLogStatus, recordIds?: string[]) {
    updateStatus(pending, status, recordIds).catch(error => {
      logger('Error', `Failed to mark the activity log as '${status}'`, {
        activityLogId: pending.activityLog.id,
        index: pending.activityLog.attributes?.index,
        cause: describeCause(error),
      });
    });
  }

  function outcomeOf<S>(entry: ActivityLogEntry, mapper: () => S | undefined, fallback: S): S {
    try {
      return mapper() ?? fallback;
    } catch (error) {
      logger(
        'Error',
        `The '${entry.action}' activity log outcome could not be read, its default is used`,
        { collectionName: entry.collectionName, cause: describeCause(error) },
      );

      return fallback;
    }
  }

  async function run<T>(
    entry: ActivityLogEntry,
    operation: () => Promise<T>,
    { onLogged, outcome }: ActivityLogRunOptions<T> = {},
  ): Promise<T> {
    const pending = await createPending(entry);

    try {
      if (onLogged) await onLogged();
      const result = await operation();

      if (pending) {
        mark(
          pending,
          outcomeOf(entry, () => outcome?.ofResult?.(result), 'completed' as ActivityLogStatus),
          outcomeOf(entry, () => outcome?.recordIdsOf?.(result)?.map(String), undefined),
        );
      }

      return result;
    } catch (error) {
      const status = outcomeOf<ActivityLogStatus | 'pending'>(
        entry,
        () => outcome?.ofError?.(error),
        'failed',
      );

      if (pending && status !== 'pending') mark(pending, status);

      throw error;
    }
  }

  function record(entry: ActivityLogEntry): void {
    createPending(entry)
      .then(pending => {
        if (pending) mark(pending, 'completed');
      })
      .catch(error => {
        logger('Error', `The '${entry.action}' activity log could not be written`, {
          collectionName: entry.collectionName,
          cause: describeCause(error),
        });
      });
  }

  return { forestServer: { serverUrl, serverToken, renderingId, source }, run, record };
}
