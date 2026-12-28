import type { BusinessError, ColumnSchema, RecordData } from '@forestadmin/datasource-toolkit';

import { ValidationError, escapeRegExp } from '@forestadmin/datasource-toolkit';
import { HttpError } from 'koa';
import { isDeepStrictEqual } from 'util';

import { isHolder, textOf } from './held-keys';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const ID = '_id';

type Holder = Record<string, unknown>;
type Type = ColumnSchema['columnType'] | undefined;

const isNil = (value: unknown) => value === null || value === undefined;
const isObject = (value: unknown): value is Holder => typeof value === 'object' && value !== null;

const isPlainObject = (value: unknown): value is Holder => {
  const prototype = isObject(value) ? Object.getPrototypeOf(value) : undefined;

  return prototype === null || (isObject(prototype) && !Object.getPrototypeOf(prototype));
};

// An entry of a map can be named as a property every object has, `constructor` for one.
const ownOf = (holder: unknown, name: string) =>
  isObject(holder) && Object.prototype.hasOwnProperty.call(holder, name) ? holder[name] : undefined;

const idOf = (element: unknown) => (isObject(element) ? element[ID] : undefined);
const hasId = (element: unknown) => !isNil(idOf(element));

const typeIn = (type: Type, name: string): Type =>
  type === 'Json' ? type : (ownOf(type, name) as Type);
const typeOfElements = (type: Type): Type => (Array.isArray(type) ? type[0] : type);

/** The names sent at each level, the places in the lists being left out. */
type Names = Map<string, Names>;

function namesIn(value: unknown, names: Names = new Map()): Names {
  if (Array.isArray(value)) {
    value.forEach(element => namesIn(element, names));
  } else if (isPlainObject(value)) {
    Object.entries(value).forEach(([name, held]) => {
      if (!names.has(name)) names.set(name, new Map());
      namesIn(held, names.get(name));
    });
  }

  return names;
}

/**
 * The interface sends a value as the type its field declares, a large number as a text, and
 * nothing for what it cannot read as a decimal number or a date.
 */
function asInterfaceSends(value: unknown, type: Type): unknown {
  if (type === 'Number' && typeof value === 'string') {
    const number = value.includes('.') ? Number.parseFloat(value) : Number.parseInt(value, 10);
    if (Number.isSafeInteger(number)) return String(number);
    if (!value.includes('.')) return value;

    return Number.isNaN(number) ? undefined : String(number);
  }

  if (type === 'Boolean') return String(/^(true|t|1)$/i.test(String(value)));

  if (type === 'Date' || type === 'Dateonly') {
    return new Date(value as string).toJSON() ?? undefined;
  }

  return textOf(value);
}

/**
 * What tells a value from another. An id counts when the sender gives it. With the type of the
 * column, so do the other fields it does not declare, and values are compared as the interface
 * sends them, which gives an empty list or object for a missing one. With `Json`, they are
 * compared as they are. Without `sentNames`, everything counts.
 */
function comparable(held: unknown, type: Type, sentNames?: Names): unknown {
  // A date, a binary or an instance of a class is served as what it gives here.
  const value = isObject(held) && typeof held.toJSON === 'function' ? held.toJSON() : held;

  if (isNil(value)) return undefined;

  const isAsStored = type === undefined || type === 'Json';

  if (Array.isArray(value)) {
    const elements = value.map(
      element => comparable(element, typeOfElements(type), sentNames) ?? null,
    );

    return elements.length || isAsStored ? elements : undefined;
  }

  if (isHolder(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter(name => {
        const isDeclared = name !== ID && typeIn(type, name) !== undefined;

        return !sentNames || isDeclared || sentNames.has(name);
      })
      .map(name => [
        name,
        comparable(
          value[name],
          typeIn(type, name),
          sentNames && (sentNames.get(name) ?? new Map()),
        ),
      ])
      .filter(([, one]) => one !== undefined);

    return entries.length || isAsStored ? Object.fromEntries(entries) : undefined;
  }

  return isAsStored ? value : asInterfaceSends(value, type);
}

function groupBy<Item, Key>(items: Item[], keyOf: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();

  items.forEach(item => {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });

  return groups;
}

/** Where each text sent is among those served, the earliest it can be, or -1 when some moved. */
function locate(from: string[], to: string[]): number[] {
  let next = 0;

  return to.map(text => {
    const index = from.indexOf(text, next);
    next = index < 0 ? from.length : index + 1;

    return index;
  });
}

/**
 * Pairs the elements of a list that have no id. One change at a time always tells which is which: an
 * element edited is at its place, and those that were not edited read the same. A save that would
 * lose a hidden key, or put it back on another element, is refused.
 */
function pairByContent(
  name: string,
  stored: unknown[],
  served: unknown[],
  sent: unknown[],
  type: Type,
): Map<number, number> {
  const sentNames = namesIn(sent);
  const textIn = (element: unknown, comparedAs: Type) =>
    String(JSON.stringify(comparable(element, comparedAs, sentNames)));
  const from = served.map(element => textIn(element, type));
  const to = sent.map(element => textIn(element, type));
  const pairs = new Map<number, number>();
  const servedByText = groupBy([...from.keys()], index => from[index]);
  const sentByText = groupBy([...to.keys()], at => to[at]);

  // Elements the interface sends alike may still differ. When all of them came back as they were
  // served, whoever sent them does not convert values, and may have moved them.
  const pairExactly = () =>
    servedByText.forEach((alike, text) => {
      const servedExactly = groupBy(alike, index => textIn(served[index], 'Json'));
      if (servedExactly.size < 2) return;

      const indexes = new Set(alike);
      const sentExactly = groupBy(
        (sentByText.get(text) ?? []).filter(at => !pairs.has(at) || indexes.has(pairs.get(at))),
        at => textIn(sent[at], 'Json'),
      );
      const isEachBack = [...servedExactly].every(
        ([exact, { length }]) => (sentExactly.get(exact)?.length ?? 0) >= length,
      );
      if (!isEachBack) return;

      sentExactly.forEach(places => places.forEach(at => pairs.delete(at)));
      servedExactly.forEach((same, exact) =>
        same.forEach((index, rank) => pairs.set(sentExactly.get(exact)[rank], index)),
      );
    });

  if (from.length === to.length && from.filter((text, index) => text !== to[index]).length <= 1) {
    from.forEach((_text, index) => pairs.set(index, index));
    pairExactly();

    return pairs;
  }

  const isOnlyRemoving = [...sentByText].every(
    ([text, places]) => places.length <= (servedByText.get(text)?.length ?? 0),
  );

  const earliest = locate(from, to);
  const latest = locate([...from].reverse(), [...to].reverse())
    .reverse()
    .map(index => from.length - 1 - index);
  const isInOrder = !earliest.includes(-1);

  // An id the user was served is not hidden, and tells nothing once it is left out.
  const storedText = (index: number) =>
    JSON.stringify(
      comparable(
        hasId(served[index]) ? { ...(stored[index] as Holder), [ID]: null } : stored[index],
        'Json',
      ),
    );

  servedByText.forEach((alike, text) => {
    const places = sentByText.get(text) ?? [];
    const pairInOrder = () =>
      places.slice(0, alike.length).forEach((at, rank) => pairs.set(at, alike[rank]));

    const isNoneLost =
      places.length >= alike.length ||
      alike.every(index => isDeepStrictEqual(stored[index], served[index]));

    if (isNoneLost) {
      pairInOrder();
    } else if (!isOnlyRemoving) {
      throw new ValidationError(
        `Your changes to "${name}" were not saved, because there are too many at once or ` +
          'someone else changed the list. Reload the page, then make one change at a time: edit, ' +
          'add or remove a row, and save before the next change.',
      );
    } else if (!places.length || new Set(alike.map(storedText)).size === 1) {
      pairInOrder();
    } else if (isInOrder && places.every(at => earliest[at] === latest[at])) {
      places.forEach(at => pairs.set(at, earliest[at]));
    } else {
      throw new ValidationError(
        `The row was not removed from "${name}", because another row looks the same to you and ` +
          'they may differ in data you cannot see. Reload the page, edit the row you want to ' +
          'remove so that it is different, save, then remove it. Or ask someone with more access ' +
          'to remove it.',
      );
    }
  });

  pairExactly();

  return pairs;
}

/** Which served element each element sent back is. One served that none matches was removed. */
function pairElements(
  name: string,
  stored: unknown[],
  served: unknown[],
  sent: unknown[],
  type: Type,
): Map<number, number> {
  const pairs = new Map<number, number>();

  const pairAmong = (from: number[], to: number[]) =>
    pairByContent(
      name,
      from.map(index => stored[index]),
      from.map(index => served[index]),
      to.map(at => sent[at]),
      type,
    ).forEach((index, at) => pairs.set(to[at], from[index]));

  const byId = (elements: unknown[]) =>
    groupBy(
      [...elements.keys()].filter(index => hasId(elements[index])),
      index => textOf(idOf(elements[index])),
    );
  const sentById = byId(sent);
  byId(served).forEach((from, id) => {
    const to = sentById.get(id) ?? [];

    // A copy of an element is another one, but several may have been stored with the same id.
    if (from.length > 1) pairAmong(from, to);
    else if (to.length) pairs.set(to[0], from[0]);
  });

  // Those stored without an id come back without one, as new ones do. When none came back with
  // one, the sender dropped them all.
  const isSentWithIds = sent.some(hasId);
  const withoutId = (elements: unknown[]) =>
    [...elements.keys()].filter(index => !isSentWithIds || !hasId(elements[index]));
  pairAmong(withoutId(served), withoutId(sent));

  return pairs;
}

function restoreInKeys(stored: unknown[], served: unknown[], sent: unknown[]): unknown[] {
  const present = new Set(sent.map(textOf));
  const kept = [...sent];
  let shown = 0;

  stored.forEach((key, index) => {
    if (shown < served.length && isDeepStrictEqual(key, served[shown])) {
      shown += 1;
    } else if (!present.has(textOf(key))) {
      kept.splice(index, 0, key);
    }
  });

  return kept;
}

/** What to store in the column `name` for the value `sent` back in place of the one `served`. */
export function restoreHiddenKeys(
  name: string,
  stored: unknown,
  served: unknown,
  sent: unknown,
  type?: Type,
): unknown {
  if (isDeepStrictEqual(stored, served)) return sent;
  if (isNil(served)) return isNil(sent) ? stored : sent;

  if (Array.isArray(stored) && Array.isArray(served)) {
    // Only a list of keys is served shorter than stored. Those left out are kept even when the list
    // is removed: nothing tells the user they are there.
    if (stored.length !== served.length) {
      return isNil(sent) || Array.isArray(sent)
        ? restoreInKeys(stored, served, (sent as unknown[]) ?? [])
        : sent;
    }

    if (!Array.isArray(sent)) return sent;

    const pairs = pairElements(name, stored, served, sent, typeOfElements(type));

    return sent.map((element, at) => {
      const index = pairs.get(at);

      return index === undefined
        ? element
        : restoreHiddenKeys(name, stored[index], served[index], element, typeOfElements(type));
    });
  }

  if (!isHolder(stored) || !isPlainObject(sent)) return sent;

  const restored = Object.entries(stored)
    .map(([property, value]) => [
      property,
      restoreHiddenKeys(
        name,
        value,
        ownOf(served, property),
        ownOf(sent, property),
        typeIn(type, property),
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
  type?: Type,
): unknown {
  if (stored.length !== served.length) {
    const list = [...served];
    list[index] = sent;

    return restoreHiddenKeys(name, stored, served, list, type);
  }

  const list = [...stored];
  list[index] = restoreHiddenKeys(name, stored[index], served[index], sent, typeOfElements(type));

  return list;
}

/** What a value writes out, the names in it included. One that holds itself is crossed once. */
function textsIn(value: unknown, crossed = new Set<unknown>()): string[] {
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
    ...(Array.isArray(value) ? [] : [name]),
    ...textsIn(held, crossed),
  ]);
}

const wordsIn = (text: string): string[] => text.match(/[\p{L}\p{N}_]+/gu) ?? [];

/**
 * Runs a save, without letting its refusal write out a key the user was not served. What the user
 * sent is not repeated either: the answer must not depend on whether it is one of these keys.
 */
export async function saveWithoutNamingHiddenKeys(
  stored: RecordData,
  served: RecordData,
  sent: RecordData,
  save: () => Promise<void>,
): Promise<void> {
  try {
    await save();
  } catch (error) {
    const shown = new Set(textsIn(served));
    const hidden = textsIn(stored).filter(text => !shown.has(text));
    const { message, data } = error as BusinessError;
    const written = [message, ...textsIn(data)].join('\n');
    const isNamed = (text: string) =>
      new RegExp(`(^|[^\\w])${escapeRegExp(text)}($|[^\\w])`).test(written);
    const writtenWords = new Set(wordsIn(written));
    const shownWords = new Set([...shown].flatMap(wordsIn));
    const repeatsSent = Object.values(sent)
      .flatMap(value => textsIn(value).flatMap(wordsIn))
      .some(word => writtenWords.has(word) && !shownWords.has(word));

    if (!hidden.length || !(repeatsSent || hidden.some(isNamed))) throw error;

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
