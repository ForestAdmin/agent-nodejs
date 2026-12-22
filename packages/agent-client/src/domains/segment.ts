import type { CallLogger, CallOptions } from '../activity-log';
import type HttpRequester from '../http-requester';
import type { ExportOptions, LiveQueryOptions, SelectOptions } from '../types';
import type { WriteStream } from 'node:fs';

import runLogged, { listActionOf, runLoggedExport } from '../activity-log';
import QuerySerializer from '../query-serializer';

export default class Segment {
  private readonly name?: string;
  private readonly collectionName: string;
  private readonly httpRequester: HttpRequester;
  private readonly liveQuerySegment?: LiveQueryOptions;
  private readonly activityLogger?: CallLogger;

  constructor(
    name: string | undefined,
    collectionName: string,
    httpRequester: HttpRequester,
    liveQuerySegment?: LiveQueryOptions,
    activityLogger?: CallLogger,
  ) {
    this.name = name;
    this.collectionName = collectionName;
    this.httpRequester = httpRequester;
    this.liveQuerySegment = liveQuerySegment;
    this.activityLogger = activityLogger;
  }

  async list<Data = unknown>(options?: SelectOptions, callOptions?: CallOptions): Promise<Data[]> {
    return runLogged(
      this.activityLogger,
      { action: listActionOf(options), collectionName: this.collectionName },
      () =>
        this.httpRequester.query<Data[]>({
          method: 'get',
          path: `/forest/${this.collectionName}`,
          query: this.serializeQuery(options),
        }),
      callOptions,
    );
  }

  async exportCsv(stream: WriteStream, options?: ExportOptions): Promise<void> {
    return runLoggedExport(this.activityLogger, this.collectionName, stream, () =>
      this.streamCsv(stream, options),
    );
  }

  private async streamCsv(stream: WriteStream, options?: ExportOptions): Promise<void> {
    await this.httpRequester.stream({
      path: `/forest/${this.collectionName}.csv`,
      contentType: 'text/csv',
      query: {
        ...this.serializeQuery(options),
        ...{ header: JSON.stringify(options?.fields) },
      },
      maxTimeAllowed: options?.maxTimeAllowed,
      stream,
    });
  }

  private serializeQuery(options?: SelectOptions): Record<string, unknown> {
    if (this.liveQuerySegment) {
      return QuerySerializer.serialize(
        {
          ...(options ?? {}),
          ...{
            segmentQuery: this.liveQuerySegment.query,
            connectionName: this.liveQuerySegment.connectionName,
          },
        },
        this.collectionName,
      );
    }

    return {
      ...QuerySerializer.serialize(options, this.collectionName),
      segment: this.name,
    };
  }
}
