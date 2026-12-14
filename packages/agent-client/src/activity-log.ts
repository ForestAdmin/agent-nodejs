import type {
  ActivityLogEntry,
  ActivityLogRunOptions,
  ActivityLogger,
} from '@forestadmin/forestadmin-client';

export type CallOptions = {
  beforeCall?: () => Promise<void>;
  /** @deprecated Use `beforeCall`. */
  onLogged?: () => Promise<void>;
};

export default async function runLogged<T>(
  activityLogger: ActivityLogger | undefined,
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
