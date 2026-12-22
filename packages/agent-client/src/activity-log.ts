import type { SelectOptions } from './types';
import type {
  ActivityLogEntry,
  ActivityLogRunOptions,
  ActivityLogger,
} from '@forestadmin/forestadmin-client';
import type { WriteStream } from 'fs';

import { hasFilters, searchOf } from './query-serializer';

export type CallLogger = Pick<ActivityLogger, 'run' | 'record'>;

export type CallOptions = {
  beforeCall?: () => Promise<void>;
  /** @deprecated Use `beforeCall`. */
  onLogged?: () => Promise<void>;
};

export function listActionOf(options?: SelectOptions): 'index' | 'search' | 'filter' {
  if (searchOf(options)) return 'search';
  if (hasFilters(options)) return 'filter';

  return 'index';
}

export default async function runLogged<T>(
  activityLogger: CallLogger | undefined,
  entry: ActivityLogEntry,
  operation: () => Promise<T>,
  options?: CallOptions & Pick<ActivityLogRunOptions<T>, 'outcome'>,
): Promise<T> {
  const beforeCall = options?.beforeCall ?? options?.onLogged;

  if (activityLogger) {
    return activityLogger.run(
      entry,
      operation,
      options && { onLogged: beforeCall, outcome: options.outcome },
    );
  }

  if (beforeCall) await beforeCall();

  return operation();
}

export function runLoggedExport(
  activityLogger: CallLogger | undefined,
  collectionName: string,
  stream: WriteStream,
  operation: () => Promise<void>,
): Promise<void> {
  // A file that cannot be opened fails while the entry is created, before the export listens to it:
  // unheard, that error would crash the process.
  stream.on('error', () => {});

  return runLogged(activityLogger, { action: 'export', collectionName }, operation);
}
