import type { AgentCapabilities } from '../agent-capabilities';
import type HttpRequester from '../http-requester';

import agentCapabilitiesOf from '../agent-capabilities';
import AgentHttpError, { AuditTrailUnavailableError, UnexpectedAgentAnswerError } from '../errors';

const NOT_FOUND = 404;

export type AuditOperation = 'create' | 'update' | 'delete' | 'action' | 'action_failed';

export type AuditTrailEntry = {
  id: string | number;
  timestamp: string;
  operation: AuditOperation;
  collection: string;
  recordId: string | null;
  userId: number;
  userFirstName?: string | null;
  userLastName?: string | null;
  userEmail?: string | null;
  correlationKey: string;
  actionName?: string | null;
  status?: 'pending' | 'done';
  previousValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
};

export type AuditTrailUser = {
  id: number | string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
};

export type AuditTrailOptions = {
  /** Newest first unless `asc`. */
  sort?: 'asc' | 'desc';
  userIds?: Array<string | number>;
  operations?: AuditOperation[];
  /** Matched against the action name, the author, and the keys and values of the change. */
  search?: string;
  startDate?: string;
  endDate?: string;
  /** The time zone `startDate` and `endDate` are read in. Defaults to the client's. */
  timezone?: string;
};

export type FirstPageOptions = AuditTrailOptions & { pageSize?: number; cursor?: never };

/** Handed back by a page: passed alone, it reads the next page with the first page's filters. */
export type RecordAuditTrailCursor = {
  collection: string;
  recordId: string;
  pageNumber: number;
  pageSize: number;
  filters: AuditTrailOptions;
};

export type RecordAuditTrailOptions = FirstPageOptions | { cursor: RecordAuditTrailCursor };

export type TimelinePosition = {
  after?: string;
  before?: string;
  excludeIds?: Array<string | number>;
};

/** Handed back by a page: passed alone, it reads the next page with the first page's filters. */
export type ProjectAuditTrailCursor = {
  position: TimelinePosition;
  pageSize?: number;
  filters: AuditTrailOptions;
};

export type ProjectAuditTrailOptions = FirstPageOptions | { cursor: ProjectAuditTrailCursor };

export type RecordAuditTrailPage = {
  entries: AuditTrailEntry[];
  count?: number;
  /** The authors matching the filters, on the first page only. */
  availableUsers?: AuditTrailUser[];
  /** `null` once there is no further page. */
  cursor: RecordAuditTrailCursor | null;
};

export type ProjectAuditTrailPage = {
  entries: AuditTrailEntry[];
  /** `null` once there is no further page. */
  cursor: ProjectAuditTrailCursor | null;
  availableUsers?: AuditTrailUser[];
};

export type AuditTrailResponse = {
  data?: AuditTrailEntry[];
  meta?: { count?: number; cursor?: TimelinePosition | null; availableUsers?: AuditTrailUser[] };
};

export function readAuditTrail(body: unknown): AuditTrailResponse & { data: AuditTrailEntry[] } {
  const answer = body as AuditTrailResponse | null;

  if (!Array.isArray(answer?.data)) {
    throw new UnexpectedAgentAnswerError(
      'The agent answered the audit trail with no list of entries: check its URL and any proxy in front of it.',
    );
  }

  return answer as AuditTrailResponse & { data: AuditTrailEntry[] };
}

export function isFirstPage(
  options: FirstPageOptions | { cursor: unknown },
): options is FirstPageOptions {
  return options.cursor === undefined;
}

export function cursorAlone<Cursor>(options: { cursor: Cursor }): Cursor {
  if (options.cursor === null) {
    throw new Error('The audit trail has no further page: its cursor is null');
  }

  if (Object.keys(options).some(key => key !== 'cursor')) {
    throw new Error('Pass a cursor alone: it carries the filters and page size of its first page');
  }

  return options.cursor;
}

export function firstPageFilters({
  pageSize,
  cursor,
  ...filters
}: FirstPageOptions): AuditTrailOptions {
  return filters;
}

export function auditTrailQuery(options: AuditTrailOptions = {}): Record<string, string> {
  const search = options.search?.trim();

  return {
    sort: options.sort === 'asc' ? 'timestamp' : '-timestamp',
    ...(options.userIds?.length && { userIds: options.userIds.join(',') }),
    ...(options.operations?.length && { operations: options.operations.join(',') }),
    ...(search && { search }),
    ...(options.startDate && { startDate: options.startDate }),
    ...(options.endDate && { endDate: options.endDate }),
    ...(options.timezone && { timezone: options.timezone }),
  };
}

export function isNotFound(error: unknown): boolean {
  return error instanceof AgentHttpError && error.status === NOT_FOUND;
}

async function capabilitiesExplaining(
  httpRequester: HttpRequester,
  error: unknown,
): Promise<AgentCapabilities> {
  if (!isNotFound(error)) throw error;

  return agentCapabilitiesOf(httpRequester).catch(() => {
    throw error;
  });
}

export async function throwRecordAuditTrailFailure(
  httpRequester: HttpRequester,
  error: unknown,
  recordNotFound: () => Error,
): Promise<never> {
  const { auditTrail } = await capabilitiesExplaining(httpRequester, error);

  throw auditTrail ? recordNotFound() : new AuditTrailUnavailableError();
}

export async function throwProjectAuditTrailFailure(
  httpRequester: HttpRequester,
  error: unknown,
): Promise<never> {
  const { auditTrailTimeline } = await capabilitiesExplaining(httpRequester, error);

  throw auditTrailTimeline ? error : new AuditTrailUnavailableError();
}

export async function assertTimelineSortable(
  httpRequester: HttpRequester,
  sort: AuditTrailOptions['sort'],
): Promise<void> {
  if (sort !== 'asc') return;

  const { auditTrailTimeline, auditTrailTimelineSort } = await agentCapabilitiesOf(httpRequester);

  if (!auditTrailTimeline) throw new AuditTrailUnavailableError();

  if (!auditTrailTimelineSort) {
    throw new AuditTrailUnavailableError(
      'The agent cannot sort its audit trail timeline oldest first: it serves it newest first only',
    );
  }
}
