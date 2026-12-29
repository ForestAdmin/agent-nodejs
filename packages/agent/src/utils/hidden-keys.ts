import type { RecordData } from '@forestadmin/datasource-toolkit';

import { ValidationError } from '@forestadmin/datasource-toolkit';
import { isDeepStrictEqual } from 'util';

import { isHolder, isPlainObject, textOf } from './held-keys';

/*
 * An embedded object or a list is saved whole, as it was served. One holding keys the user was not
 * served cannot be edited: saving it would lose them.
 */

const ID = '_id';

const isNil = (value: unknown) => value === null || value === undefined;

/** Nothing at all, or lists and objects holding nothing: the interface sends one for the other. */
export const isEmpty = (value: unknown): boolean =>
  isNil(value) ||
  (Array.isArray(value) && !value.length) ||
  (isPlainObject(value) && Object.values(value).every(isEmpty));

/** Whether a value came back as it was served, but for the ids and the empty fields left out. */
function isAsServed(served: unknown, sent: unknown): boolean {
  if (isEmpty(served) && isEmpty(sent)) return true;

  if (Array.isArray(served) && Array.isArray(sent)) {
    return (
      served.length === sent.length &&
      served.every((element, index) => isAsServed(element, sent[index]))
    );
  }

  if (isHolder(served) && isPlainObject(sent)) {
    return [...new Set([...Object.keys(served), ...Object.keys(sent)])].every(
      name => (name === ID && isNil(sent[ID])) || isAsServed(served[name], sent[name]),
    );
  }

  return !isNil(served) && !isNil(sent) && textOf(served) === textOf(sent);
}

// A key that is the whole value can be replaced: nothing else is lost with it.
const holdsHiddenKeys = (stored: unknown, served: unknown) =>
  isHolder(stored) && !isDeepStrictEqual(stored, served);

export function assertHoldsNoHiddenKey(name: string, stored: unknown, served: unknown): void {
  if (holdsHiddenKeys(stored, served)) {
    throw new ValidationError(
      `Your changes were not saved, because "${name}" holds data you cannot see or that no longer ` +
        'exists, so you cannot edit it. Ask someone with more access.',
    );
  }
}

/**
 * What to save of a patch. A column holding keys the user was not served is refused when it was
 * edited, and left as it is stored when it came back as it was served.
 */
export function withoutUnchangedHolders(
  patch: RecordData,
  stored: RecordData,
  served: RecordData,
): RecordData {
  const edited = Object.entries(patch).filter(
    ([name, sent]) =>
      isDeepStrictEqual(stored[name], served[name]) || !isAsServed(served[name], sent),
  );
  edited.forEach(([name]) => assertHoldsNoHiddenKey(name, stored[name], served[name]));

  return Object.fromEntries(edited);
}
