import type { Caller, CompositeId } from '@forestadmin/datasource-toolkit';

export type AuditedChange = {
  /** Name of the collection whose history the change belongs to. */
  collection: string;
  /** Primary key of the record, as an array when the collection has a composite one. */
  recordId: string | number | CompositeId;
  /** State of the record before the change, `null` when the change created it. */
  before: Record<string, unknown> | null;
  /** State of the record after the change, `null` when the change deleted it. */
  after: Record<string, unknown> | null;
};

export type AuditRecorder = (caller: Caller, change: AuditedChange) => Promise<void>;
