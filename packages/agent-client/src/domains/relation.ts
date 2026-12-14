import type { CallOptions } from '../activity-log';
import type HttpRequester from '../http-requester';
import type { RecordId, SelectOptions } from '../types';
import type { ActivityLogEntry, ActivityLogger } from '@forestadmin/forestadmin-client';

import runLogged from '../activity-log';
import toCount from '../count-response';
import AgentHttpError, { RecordNotFoundError } from '../errors';
import QuerySerializer, { hasFilters, searchOf } from '../query-serializer';
import serializeRecordId, { deserializeRecordId } from '../record-id';

function refinementsOf(options?: SelectOptions): string {
  const refinements = [searchOf(options) && 'search', hasFilters(options) && 'filter'].filter(
    Boolean,
  );

  return refinements.length > 0 ? ` with ${refinements.join(' and ')}` : '';
}

export type RelatedRef = { id: string; type?: string };

export type RelatedRecord = {
  collection: string;
  id: string[];
  values: Record<string, unknown>;
};

const NOT_FOUND_STATUS = 404;

type RawRecordBody = {
  data?: {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: { id?: unknown; type?: unknown } | null }>;
  } | null;
} | null;

// A JSON:API linkage covers the Rails `belongs_to` DSL, forest-express references and v2 agents. A
// forest-rails `field ... reference:` has no linkage: its attribute holds the related id, or the
// whole record when its block returns the record instead of its id (captured from forest-rails).
// An empty string is the idiomatic Ruby answer for an unset association (`&.id.to_s`), and it
// would serialize to an id-less by-id URL, which agents route to the index action instead.
function relatedRefOf(record: NonNullable<RawRecordBody>['data'], name: string): RelatedRef | null {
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
  /** @deprecated Give the relation field a `displayName` in the client's schema instead. */
  activityLogLabel?: string;
};

export default class Relation {
  private readonly name: string;
  private readonly collectionName: string;
  private readonly parentId: string;
  private readonly httpRequester: HttpRequester;
  private readonly activityLogger?: ActivityLogger;
  private readonly listedCollectionName: string;
  private readonly relatedCollection?: string;
  private readonly relatedPrimaryKeys: string[];
  private readonly activityLogLabel?: string;
  private readonly displayName: string;

  constructor({
    name,
    collectionName,
    parentId,
    httpRequester,
    activityLogger,
    listedCollection,
    activityLogLabel,
    displayName,
    relatedPrimaryKeys = [],
  }: {
    name: string;
    collectionName: string;
    parentId: RecordId;
    httpRequester: HttpRequester;
    activityLogger?: ActivityLogger;
    relatedPrimaryKeys?: string[];
    displayName?: string;
  } & RelationOptions) {
    this.name = name;
    this.relatedCollection = listedCollection;
    this.relatedPrimaryKeys = relatedPrimaryKeys;
    this.listedCollectionName = listedCollection ?? name;
    this.activityLogLabel = activityLogLabel;
    this.displayName = displayName ?? name;
    this.collectionName = collectionName;
    this.httpRequester = httpRequester;
    this.parentId = serializeRecordId(parentId);
    this.activityLogger = activityLogger;
  }

  list<Data = unknown>(options?: SelectOptions, callOptions?: CallOptions): Promise<Data[]> {
    return runLogged(
      this.activityLogger,
      this.listEntryOf(options),
      () => this.fetchList<Data>(options),
      callOptions,
    );
  }

  listAndCount<Data = unknown>(
    options?: SelectOptions,
    callOptions?: CallOptions,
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
      callOptions,
    );
  }

  private listEntryOf(options?: SelectOptions): ActivityLogEntry {
    return {
      action: 'listRelatedData',
      collectionName: this.collectionName,
      recordIds: [this.parentId],
      label:
        this.activityLogLabel ?? `list relation "${this.displayName}"${refinementsOf(options)}`,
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

  async target(field = 'id', callOptions?: CallOptions): Promise<RelatedRef | null> {
    return runLogged(this.activityLogger, this.readEntry, () => this.readRef(field), callOptions);
  }

  async get(
    { fields }: { fields?: string[] } = {},
    callOptions?: CallOptions,
  ): Promise<RelatedRecord | null> {
    const collection = this.relatedCollection;
    const keys = this.relatedPrimaryKeys;

    if (!collection || keys.length === 0) {
      throw new Error(
        `Relation "${this.name}" of "${this.collectionName}" cannot be read: name its collection with listedCollection and give the client its schema`,
      );
    }

    return runLogged(
      this.activityLogger,
      this.readEntry,
      async () => {
        const [firstKey] = keys;
        const ref = await this.readRef(fields?.[0] ?? firstKey);
        if (!ref) return null;

        // A pipe in a single-key value is data, not packing.
        const id = keys.length > 1 ? deserializeRecordId(ref.id) : [ref.id];
        // Read even when no field is asked, so whether a related record exists never turns on the
        // projection, only on whether the caller can read it.
        const values = await this.readRelated(collection, id, fields?.length ? fields : [firstKey]);

        return values && { collection, id, values };
      },
      callOptions,
    );
  }

  private get readEntry(): ActivityLogEntry {
    return {
      action: 'listRelatedData',
      collectionName: this.collectionName,
      recordIds: [this.parentId],
      label: this.activityLogLabel ?? `list relation "${this.displayName}"`,
    };
  }

  private async readRef(field: string): Promise<RelatedRef | null> {
    let body: RawRecordBody;

    try {
      // Read raw: jsonapi-serializer drops a relationship whose linkage has no `included` entry,
      // and forest-rails only compounds real ActiveRecord associations, so a smart belongs-to
      // would read as unset. The agent rejects several sub-fields of one relation in a single
      // projection, so exactly one is projected.
      body = await this.httpRequester.query<RawRecordBody>({
        method: 'get',
        path: `/forest/${this.collectionName}/${encodeURIComponent(this.parentId)}`,
        query: QuerySerializer.serialize(
          { fields: [`${this.name}@@@${field}`] },
          this.collectionName,
        ),
        skipDeserialization: true,
      });
    } catch (error) {
      if (error instanceof AgentHttpError && error.status === NOT_FOUND_STATUS) {
        throw new RecordNotFoundError(this.collectionName, this.parentId);
      }

      throw error;
    }

    // Some agents answer a missing composite-key record with a 200 and no record.
    if (!body?.data) throw new RecordNotFoundError(this.collectionName, this.parentId);

    return relatedRefOf(body.data, this.name);
  }

  // A related record the caller cannot read through its by-id route reads as no related record.
  private async readRelated(
    collection: string,
    id: string[],
    fields: string[],
  ): Promise<Record<string, unknown> | null> {
    const serializedId = serializeRecordId(id);

    try {
      const record = await this.httpRequester.query<Record<string, unknown> | null>({
        method: 'get',
        path: `/forest/${collection}/${encodeURIComponent(serializedId)}`,
        query: QuerySerializer.serialize({ fields }, collection),
      });

      return record && Object.keys(record).length > 0 ? record : null;
    } catch (error) {
      if (error instanceof AgentHttpError && error.status === NOT_FOUND_STATUS) return null;

      throw error;
    }
  }

  async associate(targetRecordId: RecordId, callOptions?: CallOptions): Promise<void> {
    const targetId = serializeRecordId(targetRecordId);

    await runLogged(
      this.activityLogger,
      {
        action: 'update',
        collectionName: this.collectionName,
        recordIds: [this.parentId],
        label: `associate "${this.displayName}" with record ${targetId}`,
      },
      () =>
        this.httpRequester.query({
          method: 'post',
          path: this.relationshipPath,
          body: { data: [{ id: targetId, type: this.name }] },
        }),
      callOptions,
    );
  }

  async dissociate(targetRecordIds: RecordId[], callOptions?: CallOptions): Promise<void> {
    await runLogged(
      this.activityLogger,
      {
        action: 'update',
        collectionName: this.collectionName,
        recordIds: [this.parentId],
        label: `dissociate "${this.displayName}" from ${targetRecordIds.length} record(s)`,
      },
      () => this.sendDissociate(targetRecordIds),
      callOptions,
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
