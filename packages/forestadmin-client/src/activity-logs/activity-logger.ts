import type {
  ActivityLogContext,
  ActivityLogEntry,
  ActivityLogRunOptions,
  ActivityLogStatus,
  ActivityLogger,
  ActivityLoggerOptions,
  ForestServerToken,
} from './activity-logger-types';

import ActivityLogsService from '.';
import processDrainer from './activity-log-drainer';
import createPendingActivityLog from './create-pending-activity-log';
import markActivityLog from './mark-activity-log';
import { describeCause } from './shared';
import ForestHttpApi from '../permissions/forest-http-api';

export const APPLICATION_SOURCE_HEADER = 'Forest-Application-Source';

export async function resolveServerToken(token: ForestServerToken): Promise<string> {
  return typeof token === 'function' ? token() : token;
}

function outcomeOf<S>(
  context: ActivityLogContext,
  entry: ActivityLogEntry,
  mapper: () => S | undefined,
  fallback: S,
): S {
  try {
    return mapper() ?? fallback;
  } catch (error) {
    // The operation already settled: a broken mapper only costs its precise outcome, never the operation's.
    context.logger(
      'Error',
      `The '${entry.action}' activity log outcome could not be read, its default is used`,
      { collectionName: entry.collectionName, cause: describeCause(error) },
    );

    return fallback;
  }
}

async function runAudited<T>(
  context: ActivityLogContext,
  entry: ActivityLogEntry,
  operation: () => Promise<T>,
  { onLogged, outcome }: ActivityLogRunOptions<T> = {},
): Promise<T> {
  const pending = await createPendingActivityLog(context, entry);

  try {
    if (onLogged) await onLogged();
    const result = await operation();

    if (pending) {
      markActivityLog(
        context,
        pending,
        outcomeOf(context, entry, () => outcome?.ofResult?.(result), 'completed'),
        outcomeOf(context, entry, () => outcome?.recordIdsOf?.(result)?.map(String), undefined),
      );
    }

    return result;
  } catch (error) {
    const status = outcomeOf<ActivityLogStatus | 'pending'>(
      context,
      entry,
      () => outcome?.ofError?.(error),
      'failed',
    );

    if (pending && status !== 'pending') markActivityLog(context, pending, status);

    throw error;
  }
}

function describeOperation({ action, collectionName }: ActivityLogEntry): string {
  return collectionName ? `'${action}' request on '${collectionName}'` : `'${action}' request`;
}

export async function runWithActivityLog<T>(
  context: ActivityLogContext,
  entry: ActivityLogEntry,
  operation: () => Promise<T>,
  options?: ActivityLogRunOptions<T>,
): Promise<T> {
  return processDrainer.track(
    () => runAudited(context, entry, operation, options),
    describeOperation(entry),
  );
}

export function recordActivityLog(context: ActivityLogContext, entry: ActivityLogEntry): void {
  processDrainer
    .track(async () => {
      const pending = await createPendingActivityLog(context, entry);

      if (pending) markActivityLog(context, pending, 'completed');
    }, describeOperation(entry))
    .catch(error => {
      // The operation already ran: only its audit entry is lost, so the caller is not failed.
      context.logger('Error', `The '${entry.action}' activity log could not be written`, {
        collectionName: entry.collectionName,
        cause: describeCause(error),
      });
    });
}

export function drainActivityLogs(timeoutMs?: number): Promise<string[]> {
  return processDrainer.drain(timeoutMs);
}

export default function createActivityLogger({
  serverUrl,
  serverToken,
  renderingId,
  source,
  ...options
}: ActivityLoggerOptions): ActivityLogger {
  const context: ActivityLogContext = {
    ...options,
    service: new ActivityLogsService(new ForestHttpApi(), {
      forestServerUrl: serverUrl,
      headers: { [APPLICATION_SOURCE_HEADER]: source },
    }),
    credentials: async () => ({
      forestServerToken: await resolveServerToken(serverToken),
      renderingId,
    }),
  };

  return {
    forestServer: { serverUrl, serverToken, renderingId, source },
    run: (entry, operation, runOptions) =>
      runWithActivityLog(context, entry, operation, runOptions),
    record: entry => recordActivityLog(context, entry),
  };
}
