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
  logger: ActivityLogLogger;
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
    /** The records a successful operation produced, for an entry written before they existed. */
    recordIdsOf?: (result: T) => (string | number)[] | undefined;
  };
}

export interface ActivityLogger {
  readonly forestServer: ForestServerConnection & { source: ActivityLogSource };
  run<T>(
    entry: ActivityLogEntry,
    operation: () => Promise<T>,
    options?: ActivityLogRunOptions<T>,
  ): Promise<T>;
  /** Writes an entry for something already done, without waiting for the Forest server. */
  record(entry: ActivityLogEntry): void;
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
