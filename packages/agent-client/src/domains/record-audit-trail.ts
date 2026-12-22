import type {
  RecordAuditTrailCursor,
  RecordAuditTrailOptions,
  RecordAuditTrailPage,
} from './audit-trail';
import type { CallLogger } from '../activity-log';
import type HttpRequester from '../http-requester';
import type { RecordId } from '../types';

import {
  auditTrailQuery,
  cursorAlone,
  firstPageFilters,
  isFirstPage,
  readAuditTrail,
  throwRecordAuditTrailFailure,
} from './audit-trail';
import runLogged from '../activity-log';
import { RecordNotFoundError } from '../errors';
import serializeRecordId from '../record-id';

// The agent sends the authors only on a request that names no page.
const FIRST_PAGE = 1;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

function pageSizeOf(asked = DEFAULT_PAGE_SIZE): number {
  return Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
}

export default class RecordAuditTrail {
  private readonly collectionName: string;
  private readonly recordId: string;
  private readonly httpRequester: HttpRequester;
  private readonly activityLogger?: CallLogger;

  constructor({
    collectionName,
    recordId,
    httpRequester,
    activityLogger,
  }: {
    collectionName: string;
    recordId: RecordId;
    httpRequester: HttpRequester;
    activityLogger?: CallLogger;
  }) {
    this.collectionName = collectionName;
    this.recordId = serializeRecordId(recordId);
    this.httpRequester = httpRequester;
    this.activityLogger = activityLogger;
  }

  /** One page of the trail. Every page read logs `openRecordHistory` on the record. */
  async list(options: RecordAuditTrailOptions = {}): Promise<RecordAuditTrailPage> {
    const cursor: RecordAuditTrailCursor = isFirstPage(options)
      ? {
          collection: this.collectionName,
          recordId: this.recordId,
          pageNumber: FIRST_PAGE,
          pageSize: pageSizeOf(options.pageSize),
          filters: firstPageFilters(options),
        }
      : cursorAlone(options);

    if (cursor.collection !== this.collectionName || cursor.recordId !== this.recordId) {
      throw new Error('This cursor belongs to another record: read that record with it');
    }

    return runLogged(
      this.activityLogger,
      {
        action: 'openRecordHistory',
        collectionName: this.collectionName,
        recordIds: [this.recordId],
      },
      () => this.readPage(cursor),
    );
  }

  private get path(): string {
    return `/forest/_audit-trail/${this.collectionName}/${encodeURIComponent(this.recordId)}`;
  }

  private async readPage(cursor: RecordAuditTrailCursor): Promise<RecordAuditTrailPage> {
    const { pageNumber, pageSize, filters } = cursor;
    const answer = await this.httpRequester
      .query<unknown>({
        method: 'get',
        path: this.path,
        query: {
          ...auditTrailQuery(filters),
          'page[size]': pageSize,
          ...(pageNumber > FIRST_PAGE && { 'page[number]': pageNumber }),
        },
        skipDeserialization: true,
      })
      .catch(error =>
        throwRecordAuditTrailFailure(
          this.httpRequester,
          error,
          () => new RecordNotFoundError(this.collectionName, this.recordId),
        ),
      );
    const { data, meta } = readAuditTrail(answer);
    const read = (pageNumber - FIRST_PAGE) * pageSize + data.length;
    const hasNextPage = meta?.count === undefined ? data.length === pageSize : read < meta.count;

    return {
      entries: data,
      ...(meta?.count !== undefined && { count: meta.count }),
      ...(meta?.availableUsers && { availableUsers: meta.availableUsers }),
      cursor: hasNextPage ? { ...cursor, pageNumber: pageNumber + 1 } : null,
    };
  }
}
