import type {
  ActivityLogEntry,
  ActivityLogRunOptions,
  ActivityLogger,
} from '@forestadmin/forestadmin-client';

export type ActivityLogCallOptions = Pick<ActivityLogRunOptions, 'onLogged'>;

export default async function runLogged<T>(
  activityLogger: ActivityLogger | undefined,
  entry: ActivityLogEntry | null,
  operation: () => Promise<T>,
  options?: ActivityLogRunOptions<T>,
): Promise<T> {
  if (activityLogger) return activityLogger.run(entry, operation, options);
  if (options?.onLogged) await options.onLogged();

  return operation();
}
