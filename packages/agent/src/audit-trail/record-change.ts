import type { PendingAuditRecord } from './types';
import type { AuditTrailRuntime } from '../types';
import type { AuditRecorder, AuditedChange } from '@forestadmin/datasource-customizer';
import type { CollectionSchema, Logger } from '@forestadmin/datasource-toolkit';

import { SchemaUtils } from '@forestadmin/datasource-toolkit';
import { inspect } from 'node:util';

import { buildPendingRecord, changedValues, pickColumns } from './instrument';

const PREFIX = '[ForestAdmin] Audit trail: context.auditTrail.record()';

type ChangeEntry = Pick<
  PendingAuditRecord,
  'operation' | 'recordId' | 'previousValues' | 'newValues'
>;

const suppliedFields = (record: Record<string, unknown> | null): string[] =>
  Object.keys(record ?? {}).filter(name => record[name] !== undefined);

// An ObjectId is an object which serializes to its key, unlike a whole record given by mistake.
const toKey = (value: unknown): unknown =>
  (value as { toJSON?: () => unknown }).toJSON?.() ?? value;

/** Records the changes a smart action declares, since no hook can see a write made outside Forest. */
export default function buildChangeRecorder(
  auditTrail: AuditTrailRuntime | null,
  /** The schema of a collection under the names the hooks read, without its removed fields. */
  schemaOf: (collection: string) => CollectionSchema | undefined,
  logger: Logger,
): AuditRecorder {
  const alreadyWarned = new Set<string>();

  const warnOnce = (message: string): void => {
    if (alreadyWarned.has(message)) return;

    alreadyWarned.add(message);
    logger('Warn', `${PREFIX} ${message}`);
  };

  if (!auditTrail) {
    return async () => warnOnce('is ignored: the "auditTrail" option of the agent is not set.');
  }

  const { store, redact } = auditTrail;

  const getSchema = (name: string) => {
    const schema = schemaOf(name);
    if (!schema) warnOnce(`received the collection "${name}", which this agent does not expose.`);

    return schema;
  };

  const packRecordId = (
    { collection, recordId }: AuditedChange,
    schema: ReturnType<typeof getSchema>,
  ): string => {
    const values = Array.isArray(recordId) ? recordId : [recordId];

    if (
      !values.length ||
      values.some(value => value === undefined || value === null || value === '')
    ) {
      throw new Error(`missing record id for "${collection}"`);
    }

    const keys = values.map(toKey);

    if (!keys.every(key => ['string', 'number', 'bigint', 'boolean'].includes(typeof key))) {
      throw new Error(`the record id for "${collection}" is not a key value`);
    }

    const packedId = keys.map(String).join('|');
    const keyCount = schema ? SchemaUtils.getPrimaryKeys(schema).length : null;

    if (keyCount !== null && packedId.split('|').length !== keyCount) {
      throw new Error(`expected ${keyCount} primary key value(s) for "${collection}"`);
    }

    return packedId;
  };

  const toEntry = (change: AuditedChange): ChangeEntry | null => {
    if (!change) throw new Error('no change was given');

    const { collection, before, after } = change;

    // `undefined` is more likely an API which returned nothing than a record created or deleted.
    if (before === undefined || after === undefined) {
      throw new Error(`"before" and "after" must be given, as null when the record does not exist`);
    }

    if (!before && !after) throw new Error(`"before" and "after" are both empty`);

    const schema = getSchema(collection);
    const recordId = packRecordId(change, schema);

    const keepColumns = (names: string[]): string[] => {
      const ignored = names.filter(name => schema && schema.fields[name]?.type !== 'Column');

      if (ignored.length) {
        warnOnce(`ignored fields which are not columns of "${collection}": ${ignored.join(', ')}.`);
      }

      return names.filter(name => !ignored.includes(name));
    };

    const beforeColumns = keepColumns(suppliedFields(before));
    const afterColumns = keepColumns(suppliedFields(after));

    if (!before) {
      return {
        operation: 'create',
        recordId,
        previousValues: {},
        newValues: pickColumns(after, afterColumns),
      };
    }

    if (!after) {
      return {
        operation: 'delete',
        recordId,
        previousValues: pickColumns(before, beforeColumns),
        newValues: {},
      };
    }

    // A field given on one side only can't be told apart from one really added or removed: storing
    // it would write a change which may never have happened.
    const compared = beforeColumns.filter(name => afterColumns.includes(name));
    const oneSided = [...new Set([...beforeColumns, ...afterColumns])].filter(
      name => !compared.includes(name),
    );

    if (oneSided.length) {
      warnOnce(
        `ignored fields of "${collection}" missing from "before" or "after": ${oneSided.join(
          ', ',
        )}.`,
      );
    }

    const changes = changedValues(before, after, compared);
    const hasChanged = [changes.previousValues, changes.newValues].some(
      values => Object.keys(values).length > 0,
    );

    return hasChanged ? { operation: 'update', recordId, ...changes } : null;
  };

  return async (caller, change) => {
    try {
      const entry = toEntry(change);
      if (!entry) return;

      const redactedFields = redact?.[change.collection] ?? [];
      const record = buildPendingRecord(caller, change.collection, redactedFields, entry);

      const [id] = await store.insertPendingBatch([record]);
      await store.confirm(id, record);
    } catch (error) {
      // The change already happened: the action goes on without its entry, even when `critical`.
      // The depth keeps the values of an object given as id out of the logs.
      const recordId = inspect(change?.recordId, {
        depth: Array.isArray(change?.recordId) ? 0 : -1,
      });
      const collection = inspect(change?.collection, { depth: -1 });
      logger(
        'Error',
        `${PREFIX} failed, the change of record ${recordId} of ${collection} (request ${caller.requestId}) may be missing from the audit trail: ${error}`,
      );
    }
  };
}
