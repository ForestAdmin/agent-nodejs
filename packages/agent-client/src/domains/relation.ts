import type { ActivityLogCallOptions } from '../activity-log';
import type HttpRequester from '../http-requester';
import type { RecordId, SelectOptions } from '../types';
import type { ActivityLogEntry, ActivityLogger } from '@forestadmin/forestadmin-client';

import runLogged from '../activity-log';
import toCount from '../count-response';
import QuerySerializer, { hasFilters, searchOf } from '../query-serializer';
import serializeRecordId from '../record-id';

function refinementsOf(options?: SelectOptions): string {
  const refinements = [searchOf(options) && 'search', hasFilters(options) && 'filter'].filter(
    Boolean,
  );

  return refinements.length > 0 ? ` with ${refinements.join(' and ')}` : '';
}

export type RelationOptions = {
  /** The collection the relation lists, when it is not named like the relation. */
  listedCollection?: string;
  /** The name the activity log shows for the relation. */
  displayName?: string;
};

export default class Relation {
  private readonly name: string;
  private readonly collectionName: string;
  private readonly parentId: string;
  private readonly httpRequester: HttpRequester;
  private readonly activityLogger?: ActivityLogger;
  private readonly listedCollectionName: string;
  private readonly displayName: string;

  constructor({
    name,
    collectionName,
    parentId,
    httpRequester,
    activityLogger,
    listedCollection,
    displayName,
  }: {
    name: string;
    collectionName: string;
    parentId: RecordId;
    httpRequester: HttpRequester;
    activityLogger?: ActivityLogger;
  } & RelationOptions) {
    this.name = name;
    this.listedCollectionName = listedCollection ?? name;
    this.displayName = displayName ?? name;
    this.collectionName = collectionName;
    this.httpRequester = httpRequester;
    this.parentId = serializeRecordId(parentId);
    this.activityLogger = activityLogger;
  }

  list<Data = unknown>(
    options?: SelectOptions,
    activityLog?: ActivityLogCallOptions,
  ): Promise<Data[]> {
    return runLogged(
      this.activityLogger,
      this.listEntryOf(options),
      () => this.fetchList<Data>(options),
      activityLog,
    );
  }

  listAndCount<Data = unknown>(
    options?: SelectOptions,
    activityLog?: ActivityLogCallOptions,
  ): Promise<{ records: Data[]; totalCount: number | null }> {
    return runLogged(
      this.activityLogger,
      this.listEntryOf(options),
      async () => {
        const [records, totalCount] = await Promise.all([
          this.fetchList<Data>(options),
          this.count(options),
        ]);

        return { records, totalCount };
      },
      activityLog,
    );
  }

  private listEntryOf(options?: SelectOptions): ActivityLogEntry {
    return {
      action: 'listRelatedData',
      collectionName: this.collectionName,
      recordIds: [this.parentId],
      label: `list relation "${this.displayName}"${refinementsOf(options)}`,
    };
  }

  private fetchList<Data>(options?: SelectOptions): Promise<Data[]> {
    return this.httpRequester.query<Data[]>({
      method: 'get',
      path: `/forest/${this.collectionName}/${this.parentId}/relationships/${this.name}`,
      query: QuerySerializer.serialize(options, this.listedCollectionName),
    });
  }

  async count(options?: SelectOptions): Promise<number | null> {
    return toCount(
      await this.httpRequester.query({
        method: 'get',
        path: `/forest/${this.collectionName}/${this.parentId}/relationships/${this.name}/count`,
        query: QuerySerializer.serialize(options, this.listedCollectionName),
        skipDeserialization: true,
      }),
    );
  }

  async associate(targetRecordId: RecordId, activityLog?: ActivityLogCallOptions): Promise<void> {
    const targetId = serializeRecordId(targetRecordId);

    await runLogged(
      this.activityLogger,
      {
        action: 'update',
        collectionName: this.collectionName,
        recordIds: [this.parentId],
        label: `associate "${this.name}" with record ${targetId}`,
      },
      () =>
        this.httpRequester.query({
          method: 'post',
          path: `/forest/${this.collectionName}/${this.parentId}/relationships/${this.name}`,
          body: { data: [{ id: targetId, type: this.name }] },
        }),
      activityLog,
    );
  }

  async dissociate(
    targetRecordIds: RecordId[],
    activityLog?: ActivityLogCallOptions,
  ): Promise<void> {
    await runLogged(
      this.activityLogger,
      {
        action: 'update',
        collectionName: this.collectionName,
        recordIds: [this.parentId],
        label: `dissociate "${this.name}" from ${targetRecordIds.length} record(s)`,
      },
      () => this.sendDissociate(targetRecordIds),
      activityLog,
    );
  }

  private async sendDissociate(targetRecordIds: RecordId[]): Promise<void> {
    await this.httpRequester.query({
      method: 'delete',
      path: `/forest/${this.collectionName}/${this.parentId}/relationships/${this.name}`,
      body: {
        data: {
          attributes: {
            ids: targetRecordIds.map(serializeRecordId),
            collection_name: this.name,
            all_records: false,
            all_records_ids_excluded: [],
          },
          type: 'action-requests',
        },
      },
    });
  }
}
