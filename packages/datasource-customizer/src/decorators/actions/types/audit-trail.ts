import type { TCollectionName, TPartialSimpleRow, TSchema } from '../../../templates';
import type { Caller, CompositeId } from '@forestadmin/datasource-toolkit';

export type AuditedChange<
  S extends TSchema = TSchema,
  N extends TCollectionName<S> = TCollectionName<S>,
> = {
  /** Name of the collection whose history the change belongs to. */
  collection: N;
  /** Primary key of the record, as an array when the collection has a composite one. */
  recordId: string | number | CompositeId;
  /** State of the record before the change, `null` when the change created it. */
  before: TPartialSimpleRow<S, N> | null;
  /** State of the record after the change, `null` when the change deleted it. */
  after: TPartialSimpleRow<S, N> | null;
};

export type AuditRecorder = (caller: Caller, change: AuditedChange) => Promise<void>;
