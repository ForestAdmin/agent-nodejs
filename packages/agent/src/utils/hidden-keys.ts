import type { BusinessError, ColumnReference, RecordData } from '@forestadmin/datasource-toolkit';

import { SchemaUtils, ValidationError } from '@forestadmin/datasource-toolkit';
import { HttpError } from 'koa';
import { isDeepStrictEqual } from 'util';

import { isHolder, isPlainObject, keysAt, textOf, withoutKeys } from './held-keys';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back missing: they are put back before the save.
 */

const ID = '_id';

type Holder = Record<string, unknown>;

const isNil = (value: unknown) => value === null || value === undefined;
const isObject = (value: unknown): value is Holder => typeof value === 'object' && value !== null;

// An entry of a map can be named as a property every object has, `constructor` for one.
const ownOf = (holder: unknown, name: string) =>
  isObject(holder) && Object.prototype.hasOwnProperty.call(holder, name) ? holder[name] : undefined;

const idOf = (element: unknown) => (isObject(element) ? element[ID] : undefined);
const hasId = (element: unknown) => !isNil(idOf(element));
const isAnother = (one: unknown, other: unknown) =>
  hasId(one) && hasId(other) && textOf(idOf(one)) !== textOf(idOf(other));
const idsOf = (elements: unknown[]) =>
  elements.map(element => (hasId(element) ? textOf(idOf(element)) : undefined));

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
      name => (name === ID && !hasId(sent)) || isAsServed(ownOf(served, name), ownOf(sent, name)),
    );
  }

  return !isNil(served) && !isNil(sent) && textOf(served) === textOf(sent);
}

const holdsKeysAlone = (value: unknown, references: ColumnReference[]) =>
  !isNil(value) &&
  isEmpty(references.reduce((held, { path }) => withoutKeys(held, path, () => true), value));

/**
 * What was sent, with the keys at `references` it leaves out: the user may be served now one they
 * were not when the record was loaded, and emptying one sends null. In a map, leaving out an entry
 * removes it. Elements that no id tells apart are left as they were sent.
 */
export function withKeysLeftOut(
  served: unknown,
  sent: unknown,
  references: ColumnReference[],
): unknown {
  if (Array.isArray(served) && Array.isArray(sent)) {
    const servedIds = idsOf(served);

    return idsOf(sent).map((id, at) => {
      const element = sent[at];
      const index = id === undefined ? -1 : servedIds.indexOf(id);

      return index === -1 ? element : withKeysLeftOut(served[index], element, references);
    });
  }

  if (!isHolder(served) || !isPlainObject(sent)) return sent;
  if (isAnother(served, sent)) return sent;

  const isMap = references.some(({ path }) => path[0] === '*');
  const completed = Object.entries(served).flatMap(([name, value]) => {
    const beneath = SchemaUtils.getReferencesBeneath(references, [name]);
    const own = ownOf(sent, name);
    if (!beneath.length) return [];
    if (own !== undefined) return [[name, withKeysLeftOut(value, own, beneath)]];

    return !isMap && holdsKeysAlone(value, beneath) ? [[name, value]] : [];
  });

  return { ...sent, ...Object.fromEntries(completed) };
}

/** The first place of each id. */
function placesOf(ids: unknown[]): Map<unknown, number> {
  return new Map(ids.map((id, index): [unknown, number] => [id, index]).reverse());
}

/**
 * Which served element each element sent back is: the one with its id. Those that no id tells apart
 * have to come back as they were served when one holds a hidden key, which could otherwise be lost,
 * or put back on another. They are kept as they are stored.
 */
function pairElements(
  name: string,
  stored: unknown[],
  served: unknown[],
  sent: unknown[],
): { edited: Map<number, number>; kept: Map<number, number> } {
  const edited = new Map<number, number>();
  const kept = new Map<number, number>();
  const servedIds = idsOf(served);
  const sentIds = idsOf(sent);
  const places = placesOf(sentIds);
  const servedPlaces = placesOf(servedIds);
  const shared = new Set(servedIds.filter((id, index) => servedPlaces.get(id) !== index));
  // When none came back with an id, the sender dropped them all.
  const isSentWithIds = !sent.length || sent.some(hasId);
  const isToldApart = (id: string | undefined) =>
    isSentWithIds && id !== undefined && !shared.has(id);

  const untold: number[] = [];
  servedIds.forEach((id, index) => {
    if (!isToldApart(id)) untold.push(index);
    // A copy of an element is another one.
    else if (places.has(id)) edited.set(places.get(id), index);
  });

  if (untold.every(index => isDeepStrictEqual(stored[index], served[index]))) {
    return { edited, kept };
  }

  const rest = [...sent.keys()].filter(at => !isToldApart(sentIds[at]));
  const isUnchanged =
    rest.length === untold.length &&
    rest.every((at, rank) => isAsServed(served[untold[rank]], sent[at]));

  if (!isUnchanged) {
    if (!isSentWithIds && servedIds.some(id => id !== undefined)) {
      throw new ValidationError(
        `Your changes to "${name}" were not saved, because it holds data you cannot see, and none ` +
          'of its rows came back with its id. To replace every row, remove them all and save, then ' +
          'add the new ones.',
      );
    }

    throw new ValidationError(
      `Your changes to "${name}" were not saved, because some of its rows hold data you cannot ` +
        'see, and those rows have no id to tell them apart. You can still edit one row at a time ' +
        'from the list. To add or remove a row, ask someone with more access.',
    );
  }

  rest.forEach((at, rank) => kept.set(at, untold[rank]));

  return { edited, kept };
}

function restoreInKeys(stored: unknown[], served: unknown[], sent: unknown[]): unknown[] {
  const present = new Set(sent.map(textOf));
  const restored: unknown[] = [];
  let shown = 0;
  let taken = 0;

  stored.forEach((key, index) => {
    if (shown < served.length && isDeepStrictEqual(key, served[shown])) {
      shown += 1;
    } else if (!present.has(textOf(key))) {
      while (restored.length < index && taken < sent.length) {
        restored.push(sent[taken]);
        taken += 1;
      }

      restored.push(key);
    }
  });

  return restored.concat(sent.slice(taken));
}

/**
 * The property telling the kind of an object that hides a key others of its kinds do not have, when
 * it was changed: a datasource drops the key then, without a word.
 */
function changedKindOf(
  stored: unknown,
  served: unknown,
  sent: unknown,
  references: ColumnReference[],
): string | undefined {
  return references
    .filter(({ path }) => keysAt(stored, path).length > keysAt(served, path).length)
    .flatMap(({ path, kindFields = [] }) => {
      // `**` may stand for no name.
      const depths = [path.length, ...(path[0] === '**' ? [path.length - 1] : [])];

      return kindFields.filter(({ depth }) => depths.includes(depth)).map(({ name }) => name);
    })
    .find(
      name => !isNil(ownOf(stored, name)) && !isAsServed(ownOf(stored, name), ownOf(sent, name)),
    );
}

/**
 * What to store in the column `name` for the value `sent` back in place of the one `served`, which
 * holds keys at `references`.
 */
export function restoreHiddenKeys(
  name: string,
  stored: unknown,
  served: unknown,
  sent: unknown,
  references: ColumnReference[] = [],
): unknown {
  if (isDeepStrictEqual(stored, served)) return sent;
  if (isEmpty(served) && isEmpty(sent)) return stored;
  if (isNil(served)) return sent;

  if (Array.isArray(stored) && Array.isArray(served)) {
    if (!isNil(sent) && !Array.isArray(sent)) {
      throw new ValidationError(
        `Your changes to "${name}" were not saved, because it holds data you cannot see, and what ` +
          'was sent in its place is not a list.',
      );
    }

    // Only a list of keys is served shorter than stored. Those left out are kept even when the list
    // is removed: nothing tells the user they are there.
    if (stored.length !== served.length) {
      return restoreInKeys(stored, served, (sent as unknown[]) ?? []);
    }

    // Removing the list removes its elements.
    const { edited, kept } = pairElements(name, stored, served, (sent as unknown[]) ?? []);
    if (isNil(sent)) return sent;

    return (sent as unknown[]).map((element, at) => {
      if (kept.has(at)) return stored[kept.get(at)];
      const index = edited.get(at);

      return index === undefined
        ? element
        : restoreHiddenKeys(name, stored[index], served[index], element, references);
    });
  }

  // A map whose every entry was removed may be sent as an empty list.
  if (isHolder(stored) && Array.isArray(sent) && !sent.length) {
    return restoreHiddenKeys(name, stored, served, {}, references);
  }

  if (!isHolder(stored) || !isPlainObject(sent)) return sent;

  // An entry of a map can be named as an id.
  if (!references.some(({ path }) => path[0] === '*') && isAnother(served, sent)) {
    throw new ValidationError(
      `Your changes to "${name}" were not saved, because an object in it came back with another ` +
        '"_id", and it holds data you cannot see, which would be lost. Reload the record, then ' +
        'edit it again. To replace the object, empty it and save first.',
    );
  }

  const changed = changedKindOf(stored, served, sent, references);

  if (changed) {
    throw new ValidationError(
      `Your changes to "${name}" were not saved, because you changed "${changed}" where it holds ` +
        `data you cannot see, which would be lost. Put "${changed}" back to what it was, or ask ` +
        'someone with more access.',
    );
  }

  const restored = Object.entries(stored)
    .map(([property, value]) => [
      property,
      restoreHiddenKeys(
        name,
        value,
        ownOf(served, property),
        ownOf(sent, property),
        SchemaUtils.getReferencesBeneath(references, [property]),
      ),
    ])
    .filter(([, value]) => value !== undefined);

  return { ...sent, ...Object.fromEntries(restored) };
}

/** Likewise for a list of which the element at `index`, as served, is replaced. */
export function restoreHiddenKeysAt(
  name: string,
  stored: unknown[],
  served: unknown[],
  index: number,
  sent: unknown,
  references: ColumnReference[] = [],
): unknown {
  if (stored.length !== served.length) {
    const list = [...served];
    list[index] = sent;

    return restoreHiddenKeys(name, stored, served, list, references);
  }

  if (isAnother(sent, served[index]) && !isDeepStrictEqual(stored, served)) {
    throw new ValidationError(
      `Your changes to "${name}" were not saved, because another row is now at this place. Reload ` +
        'the record, then edit the row again.',
    );
  }

  const list = [...stored];
  list[index] = restoreHiddenKeys(name, stored[index], served[index], sent, references);

  return list;
}

/** Whether names there are data, as those of the entries of a map, and not properties declared. */
const holdsNames = (references: ColumnReference[]) =>
  references.some(({ path }) => !path.length || path[path[0] === '**' ? 1 : 0] === '*');

/**
 * What a value writes out, the names in it included, but for the properties declared to hold what
 * is at `references` when they are given. One that holds itself is crossed once.
 */
function textsIn(
  value: unknown,
  references?: ColumnReference[],
  crossed = new Set<unknown>(),
): string[] {
  if (isNil(value) || crossed.has(value)) return [];
  // A binary is written out as a data URI or in hexadecimal.
  if (Buffer.isBuffer(value)) return [String(value), textOf(value), value.toString('base64')];
  // An error quoting the value sent may write it as JSON.
  if (typeof value === 'string') return [value, textOf(value), JSON.stringify(value).slice(1, -1)];
  if (!isObject(value)) return [String(value), textOf(value)];

  if (value instanceof Date) {
    const iso = String(value.toJSON());

    // PostgreSQL writes a space for the `T`, and only the decimals there are.
    return [String(value), iso, iso.slice(0, 19).replace('T', ' ')];
  }

  crossed.add(value);

  return Object.entries(value).flatMap(([name, held]) => [
    ...(Array.isArray(value) || (references && !holdsNames(references)) ? [] : [name]),
    ...textsIn(held, references && SchemaUtils.getReferencesBeneath(references, [name]), crossed),
  ]);
}

/**
 * Runs a save, without letting its refusal write out a key the user was not served. The properties
 * declared to hold keys can be named, even where they were left out.
 */
export async function saveWithoutNamingHiddenKeys(
  stored: RecordData,
  served: RecordData,
  referencesOf: (column: string) => ColumnReference[],
  save: () => Promise<void>,
): Promise<void> {
  try {
    await save();
  } catch (error) {
    const shown = new Set(textsIn(served));
    const { message, data } = error as BusinessError;
    const written = [message, ...textsIn(data)].join('\n');
    // Digits are part of many a number that is not the key.
    const isNamed = (text: string) =>
      written.includes(text) &&
      !shown.has(text) &&
      (!/^\d+$/.test(text) || new RegExp(`(^|\\D)${text}($|\\D)`).test(written));

    const isAnyNamed = Object.entries(stored).some(([column, value]) =>
      textsIn(value, referencesOf(column)).some(isNamed),
    );

    if (!isAnyNamed) throw error;

    // An error served with its message keeps its type, so its status, without what else it carries.
    // Any other is a failure. The stack and the cause are for the logs only.
    const { name, status, stack, isBusinessError, baseBusinessErrorName } = error;
    const isServed = isBusinessError || error instanceof HttpError;
    const own = {
      message:
        'Your changes could not be saved. The reason is not shown, because it may name data you ' +
        'cannot see.',
      cause: error,
      stack,
      data: undefined,
      ...(isServed && { name, status, isBusinessError, baseBusinessErrorName }),
    };

    throw Object.create(
      isServed ? Object.getPrototypeOf(error) : Error.prototype,
      Object.fromEntries(
        Object.entries(own).map(([key, value]) => [
          key,
          { value, configurable: true, enumerable: false, writable: true },
        ]),
      ),
    );
  }
}
