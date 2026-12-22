import type { AuditRecord } from './types';
import type RelationScopes from '../utils/relation-scopes';
import type { Caller, RecordData } from '@forestadmin/datasource-toolkit';

import { REDACTED } from './instrument';

/** Captured values without the keys of records outside the caller's scopes. A masked one stays. */
export async function withoutHiddenKeys(
  values: RecordData[],
  scopes: RelationScopes,
  caller: Caller,
): Promise<RecordData[]> {
  const split = values.map(value => {
    const entries = Object.entries(value ?? {});
    const isMasked = ([, captured]: [string, unknown]) => captured === REDACTED;

    return {
      masked: Object.fromEntries(entries.filter(isMasked)),
      captured: Object.fromEntries(entries.filter(entry => !isMasked(entry))),
    };
  });
  await scopes.redactHeldKeys(
    split.map(({ captured }) => captured),
    caller,
  );

  return split.map(({ masked, captured }) => ({ ...captured, ...masked }));
}

/** Likewise for the rows of a history, but an action's: a submitted form and a summary. */
export default async function withholdHiddenKeys(
  rows: AuditRecord[],
  scopes: RelationScopes,
  caller: Caller,
): Promise<AuditRecord[]> {
  if (!scopes.fieldsHoldingHiddenKeys.length) return rows;

  const changes = rows.filter(({ operation }) => !['action', 'action_failed'].includes(operation));
  const values = await withoutHiddenKeys(
    changes.flatMap(({ previousValues, newValues }) => [previousValues, newValues]),
    scopes,
    caller,
  );
  const served = new Map(
    changes.map((row, index) => [
      row,
      { ...row, previousValues: values[2 * index], newValues: values[2 * index + 1] },
    ]),
  );

  return rows.map(row => served.get(row) ?? row);
}
