import type {
  ActivityLogAction,
  ActivityLogResponse,
  ActivityLogWorkflow,
  ActivityLogsServiceInterface,
} from '../types';

export enum ActivityLogSource {
  BFF = 'BFF',
  MCP = 'MCP',
  WorkflowExecutor = 'WorkflowExecutor',
}

export type ForestServerToken = string | (() => string | Promise<string>);

export interface ForestServerConnection {
  serverUrl: string;
  serverToken: ForestServerToken;
  renderingId: number | string;
}

export type ActivityLogLevel = 'Debug' | 'Info' | 'Warn' | 'Error';

export type ActivityLogLogger = (
  level: ActivityLogLevel,
  message: string,
  context?: Record<string, unknown>,
) => void;

export interface ActivityLoggerOptions extends ForestServerConnection {
  source: ActivityLogSource;
  logger?: ActivityLogLogger;
  workflow?: ActivityLogWorkflow;
  collectionIdOf?: (collectionName: string) => Promise<string>;
  retryCreation?: boolean;
  /**
   * For a consumer whose audit credential is minted and cached for it: a 401 then means that
   * credential expired, not that the caller is refused, so a read runs and the consumer is told to
   * drop what it cached. Without it a 401 refuses the read like a 403.
   */
  onExpiredCredential?: () => void;
}

export interface ActivityLogEntry {
  action: ActivityLogAction;
  collectionName?: string;
  /** Written as is, without `collectionIdOf`, for a caller that already holds the id. */
  collectionId?: string;
  recordIds?: (string | number)[];
  label?: string;
}

export type ActivityLogStatus = 'completed' | 'failed' | 'canceled';

export interface ActivityLogRunOptions<T = unknown> {
  /** Runs once the pending entry exists, before the operation: an idempotency marker rides on it. */
  onLogged?: () => Promise<void>;
  /** The status an entry ends in, for an operation whose outcome is more than success or failure. */
  outcome?: {
    ofResult?: (result: T) => ActivityLogStatus;
    /** `pending` leaves the entry open: the operation may have run, and nobody can tell. */
    ofError?: (error: unknown) => ActivityLogStatus | 'pending';
  };
}

export interface ActivityLogger {
  readonly forestServer: ForestServerConnection & { source: ActivityLogSource };
  run<T>(
    entry: ActivityLogEntry | null,
    operation: () => Promise<T>,
    options?: ActivityLogRunOptions<T>,
  ): Promise<T>;
  /** Writes an entry for something already done, without waiting for the Forest server. */
  record(entry: ActivityLogEntry): void;
  /**
   * Settles every entry still in flight in the process, not only this logger's: loggers are built
   * per request, and the shutdown that drains them holds none of them.
   */
  drain(timeoutMs?: number): Promise<string[]>;
}

export interface ActivityLogCredentials {
  forestServerToken: string;
  renderingId: string | number;
}

export interface ActivityLogContext
  extends Omit<ActivityLoggerOptions, 'source' | keyof ForestServerConnection> {
  service: ActivityLogsServiceInterface;
  credentials: () => Promise<ActivityLogCredentials> | ActivityLogCredentials;
}

export interface PendingActivityLog {
  activityLog: ActivityLogResponse;
  forestServerToken: string;
}
