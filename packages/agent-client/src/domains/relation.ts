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

export type RelationLinkage = { id: string; type?: string };

type RawRecordBody = {
  data?: {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: { id?: unknown; type?: unknown } | null }>;
  } | null;
} | null;

// A linkage covers the Rails `belongs_to` DSL, forest-express references and v2 agents. A
// forest-rails `field ... reference:` has no linkage: its attribute holds the related id, or the
// whole record when its block returns the record instead of its id (captured from forest-rails).
// An empty string is the idiomatic Ruby answer for an unset association (`&.id.to_s`), and it
// would serialize to an id-less by-id URL, which agents route to the index action instead.
function linkageOf(
  record: NonNullable<RawRecordBody>['data'],
  name: string,
): RelationLinkage | null {
  const linkage = record.relationships?.[name]?.data;
  const attribute = record.attributes?.[name];
  const id =
    linkage?.id ??
    (attribute && typeof attribute === 'object' ? (attribute as { id?: unknown }).id : attribute);

  if (id == null || id === '') return null;

  return linkage?.type ? { type: String(linkage.type), id: String(id) } : { id: String(id) };
}

export type RelationOptions = {
  listedCollection?: string;
  activityLogLabel?: string;
};

export default class Relation {
  private readonly name: string;
  private readonly collectionName: string;
  private readonly parentId: string;
  private readonly httpRequester: HttpRequester;
  private readonly activityLogger?: ActivityLogger;
  private readonly listedCollectionName: string;
  private readonly activityLogLabel?: string;

  constructor({
    name,
    collectionName,
    parentId,
    httpRequester,
    activityLogger,
    listedCollection,
    activityLogLabel,
  }: {
    name: string;
    collectionName: string;
    parentId: RecordId;
    httpRequester: HttpRequester;
    activityLogger?: ActivityLogger;
  } & RelationOptions) {
    this.name = name;
    this.listedCollectionName = listedCollection ?? name;
    this.activityLogLabel = activityLogLabel;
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
      label: this.activityLogLabel ?? `list relation "${this.name}"${refinementsOf(options)}`,
    };
  }

  private get relationshipPath(): string {
    return `/forest/${this.collectionName}/${encodeURIComponent(this.parentId)}/relationships/${
      this.name
    }`;
  }

  private fetchList<Data>(options?: SelectOptions): Promise<Data[]> {
    return this.httpRequester.query<Data[]>({
      method: 'get',
      path: this.relationshipPath,
      query: QuerySerializer.serialize(options, this.listedCollectionName),
    });
  }

  async count(options?: SelectOptions): Promise<number | null> {
    return toCount(
      await this.httpRequester.query({
        method: 'get',
        path: `${this.relationshipPath}/count`,
        query: QuerySerializer.serialize(options, this.listedCollectionName),
        skipDeserialization: true,
      }),
    );
  }

  async linkage(
    field: string,
    activityLog?: ActivityLogCallOptions,
  ): Promise<RelationLinkage | null | undefined> {
    return runLogged(
      this.activityLogger,
      {
        action: 'listRelatedData',
        collectionName: this.collectionName,
        recordIds: [this.parentId],
        label: this.activityLogLabel ?? `read relation "${this.name}"`,
      },
      async () => {
        // Read raw: jsonapi-serializer drops a relationship whose linkage has no `included` entry,
        // and forest-rails only compounds real ActiveRecord associations, so a smart belongs-to
        // would read as unset. The agent rejects several sub-fields of one relation in a single
        // projection, so exactly one is projected.
        const body = await this.httpRequester.query<RawRecordBody>({
          method: 'get',
          path: `/forest/${this.collectionName}/${encodeURIComponent(this.parentId)}`,
          query: QuerySerializer.serialize(
            { fields: [`${this.name}@@@${field}`] },
            this.collectionName,
          ),
          skipDeserialization: true,
        });

        return body?.data ? linkageOf(body.data, this.name) : undefined;
      },
      activityLog,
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
          path: this.relationshipPath,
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
      path: this.relationshipPath,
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
