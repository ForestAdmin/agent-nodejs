import type {
  ProjectAuditTrailCursor,
  ProjectAuditTrailOptions,
  ProjectAuditTrailPage,
} from './audit-trail';
import type { CallLogger } from '../activity-log';
import type HttpRequester from '../http-requester';

import {
  assertTimelineSortable,
  auditTrailQuery,
  cursorAlone,
  firstPageFilters,
  isFirstPage,
  readAuditTrail,
  throwProjectAuditTrailFailure,
} from './audit-trail';
import runLogged from '../activity-log';

export default class ProjectAuditTrail {
  private readonly httpRequester: HttpRequester;
  private readonly activityLogger?: CallLogger;

  constructor({
    httpRequester,
    activityLogger,
  }: {
    httpRequester: HttpRequester;
    activityLogger?: CallLogger;
  }) {
    this.httpRequester = httpRequester;
    this.activityLogger = activityLogger;
  }

  /** One page of the timeline. Every page read logs `openProjectHistory`. */
  async list(options: ProjectAuditTrailOptions = {}): Promise<ProjectAuditTrailPage> {
    const cursor: ProjectAuditTrailCursor = isFirstPage(options)
      ? { position: {}, pageSize: options.pageSize, filters: firstPageFilters(options) }
      : cursorAlone(options);

    await assertTimelineSortable(this.httpRequester, cursor.filters.sort);

    return runLogged(this.activityLogger, { action: 'openProjectHistory' }, () =>
      this.readPage(cursor),
    );
  }

  private async readPage({
    position,
    pageSize,
    filters,
  }: ProjectAuditTrailCursor): Promise<ProjectAuditTrailPage> {
    const answer = await this.httpRequester
      .query<unknown>({
        method: 'get',
        path: '/forest/_audit-trail',
        query: {
          ...auditTrailQuery(filters),
          ...(pageSize && { 'page[size]': pageSize }),
          ...(position.after && { after: position.after }),
          ...(position.before && { before: position.before }),
          ...(position.excludeIds?.length && { excludeIds: position.excludeIds.join(',') }),
        },
        skipDeserialization: true,
      })
      .catch(error => throwProjectAuditTrailFailure(this.httpRequester, error));
    const { data, meta } = readAuditTrail(answer);

    return {
      entries: data,
      cursor: meta?.cursor ? { position: meta.cursor, pageSize, filters } : null,
      ...(meta?.availableUsers && { availableUsers: meta.availableUsers }),
    };
  }
}
