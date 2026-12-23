import type { BusinessError, RecordData } from '@forestadmin/datasource-toolkit';

import { escapeRegExp } from '@forestadmin/datasource-toolkit';
import { HttpError } from 'koa';
import { isDeepStrictEqual } from 'util';

import { isHolder, textOf } from './held-keys';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const ID = '_id';

type Holder = Record<string, unknown>;
type Description = { whole: string; filled: string[]; shape: string; names: Set<string> };
type Score = { index: number; at: number; weight: number; share: number; isClosest: boolean };

// A value more elements than this hold does not tell which of them one is.
const MAX_HOLDERS = 20;

// Beyond this many comparisons, two lists are matched only when few of their elements changed.
const MAX_COMPARISONS = 4e6;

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

// The database may store the properties of an object in another order than they come back in.
const stringify = (value: unknown) =>
  JSON.stringify(value, (_name, held) =>
    isPlainObject(held)
      ? Object.fromEntries(Object.entries(held).sort(([one], [other]) => (one < other ? -1 : 1)))
      : held,
  );

function groupBy<Item, Key>(items: Item[], keyOf: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();

  items.forEach(item => {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });

  return groups;
}

function describe(element: unknown): Description {
  const entries = Object.entries(isObject(element) ? element : { value: element }).filter(
    ([name, value]) => name !== ID && value !== undefined,
  );
  const textOfEntry = ([name, value]: [string, unknown]) =>
    `${JSON.stringify(name)}:${stringify(value)}`;

  return {
    whole: entries.map(textOfEntry).sort().join(),
    filled: entries
      .filter(([, value]) => !isNil(value))
      .map(textOfEntry)
      .sort(),
    shape: entries
      .map(([name, value]) => `${JSON.stringify(name)}:${isNil(value)}`)
      .sort()
      .join(),
    names: new Set(isObject(element) ? Object.keys(element) : []),
  };
}

// Sums of the same weights differ slightly with the order they are added in.
const isMore = (one: number, other: number) => one - other > 1e-9;

/**
 * How much each served element has in common with each sent one, what share of its values that is,
 * and whether no other element of either list has as much in common with one of the two. The fewer
 * served elements hold a value, the more it counts: one they all hold tells nothing.
 */
function getLikenesses(from: Description[], to: Description[]): Score[] {
  const servedCounts = new Map<string, number>();
  from.forEach(({ filled }) =>
    filled.forEach(entry => servedCounts.set(entry, (servedCounts.get(entry) ?? 0) + 1)),
  );
  const weightOf = (entry: string) =>
    from.length > 1 ? Math.max(0, Math.log(from.length / servedCounts.get(entry))) : 1;

  const holders = new Map<string, number[]>();
  to.forEach(({ filled }, at) =>
    filled.forEach(entry => {
      if (!holders.has(entry)) holders.set(entry, []);
      holders.get(entry).push(at);
    }),
  );

  const scores = from.flatMap(({ filled }, index) => {
    const counted = filled.filter(
      entry => weightOf(entry) && (holders.get(entry) ?? []).length <= MAX_HOLDERS,
    );
    const total = counted.reduce((sum, entry) => sum + weightOf(entry), 0);
    const weights = new Map<number, number>();
    counted.forEach(entry =>
      (holders.get(entry) ?? []).forEach(at =>
        weights.set(at, (weights.get(at) ?? 0) + weightOf(entry)),
      ),
    );

    return [...weights].map(([at, weight]) => ({ index, at, weight, share: weight / total }));
  });

  const closestBy = (name: 'index' | 'at') =>
    new Set(
      [...groupBy(scores, score => score[name]).values()].flatMap(group => {
        const [first, second] = [...group].sort((one, other) => other.weight - one.weight);

        return isMore(first.weight, second?.weight ?? 0) ? [first] : [];
      }),
    );
  const ofServed = closestBy('index');
  const ofSent = closestBy('at');

  return scores.map(score => ({
    ...score,
    isClosest: ofServed.has(score) && ofSent.has(score),
  }));
}

/**
 * The ranks of the longest sequence of texts two lists have in common, in order. Undefined when it
 * takes too many comparisons.
 */
function getLongestCommon(texts: string[], others: string[]): Array<[number, number]> | undefined {
  const known = new Set(texts);
  const otherKnown = new Set(others);
  const rows = [...texts.keys()].filter(rank => otherKnown.has(texts[rank]));
  const columns = [...others.keys()].filter(rank => known.has(others[rank]));
  if (rows.length * columns.length > MAX_COMPARISONS) return undefined;

  const isSame = (row: number, column: number) => texts[rows[row]] === others[columns[column]];
  // The length of the longest one from each pair of ranks on.
  const lengths = Array.from(
    { length: rows.length + 1 },
    () => new Uint32Array(columns.length + 1),
  );

  for (let row = rows.length - 1; row >= 0; row -= 1) {
    for (let column = columns.length - 1; column >= 0; column -= 1) {
      lengths[row][column] = isSame(row, column)
        ? lengths[row + 1][column + 1] + 1
        : Math.max(lengths[row + 1][column], lengths[row][column + 1]);
    }
  }

  const common: Array<[number, number]> = [];
  let row = 0;
  let column = 0;

  while (row < rows.length && column < columns.length) {
    if (isSame(row, column)) {
      common.push([rows[row], columns[column]]);
      row += 1;
      column += 1;
    } else if (lengths[row + 1][column] >= lengths[row][column + 1]) {
      row += 1;
    } else {
      column += 1;
    }
  }

  return common;
}

/**
 * The same, whatever the length of the lists as long as few of their texts differ, by the algorithm
 * of Myers: how far the paths of each number of changes go, then the shortest one followed back.
 * Undefined past the number of changes that takes as many comparisons.
 */
function getCommonOfClose(texts: string[], others: string[]): Array<[number, number]> | undefined {
  const most = Math.min(Math.sqrt(MAX_COMPARISONS), texts.length + others.length);
  // For each diagonal, a rank in the first list less the one in the other, the furthest rank.
  const furthest = new Int32Array(2 * most + 3);
  const middle = most + 1;
  const steps: Int32Array[] = [];

  const previousOf = (reached: Int32Array, center: number, diagonal: number, changes: number) => {
    const isAdded =
      diagonal === -changes ||
      (diagonal !== changes && reached[center + diagonal - 1] < reached[center + diagonal + 1]);

    return isAdded ? diagonal + 1 : diagonal - 1;
  };

  const follow = (last: number) => {
    const common: Array<[number, number]> = [];
    let rank = texts.length;
    let other = others.length;

    for (let changes = last; changes >= 0; changes -= 1) {
      const reached = steps[changes];
      const previous = previousOf(reached, changes + 1, rank - other, changes);
      const start = reached[changes + 1 + previous];

      while (rank > start && other > start - previous) {
        rank -= 1;
        other -= 1;
        common.push([rank, other]);
      }

      rank = start;
      other = start - previous;
    }

    return common.reverse();
  };

  for (let changes = 0; changes <= most; changes += 1) {
    steps.push(furthest.slice(middle - changes - 1, middle + changes + 2));

    for (let diagonal = -changes; diagonal <= changes; diagonal += 2) {
      const previous = previousOf(furthest, middle, diagonal, changes);
      let rank = furthest[middle + previous] + (previous < diagonal ? 1 : 0);

      while (
        rank < texts.length &&
        rank - diagonal < others.length &&
        texts[rank] === others[rank - diagonal]
      ) {
        rank += 1;
      }

      furthest[middle + diagonal] = rank;
      if (rank >= texts.length && rank - diagonal >= others.length) return follow(changes);
    }
  }

  return undefined;
}

/** The ranks of the texts two lists start and end with. */
function getCommonEnds(texts: string[], others: string[]): Array<[number, number]> {
  const length = Math.min(texts.length, others.length);
  let start = 0;
  while (start < length && texts[start] === others[start]) start += 1;
  let end = 0;
  while (end < length - start && texts.at(-1 - end) === others.at(-1 - end)) end += 1;

  return [
    ...Array.from({ length: start }, (_, rank): [number, number] => [rank, rank]),
    ...Array.from({ length: end }, (_, rank): [number, number] => [
      texts.length - 1 - rank,
      others.length - 1 - rank,
    ]),
  ];
}

/**
 * Pairs the elements of a list that have no id. In this order, an element sent is:
 * 1. one unchanged, at the same place first, or in the same order when the length changed;
 * 2. the one most of whose values it shares, when no other comes as close;
 * 3. one edited in place, when as many were sent as served between two paired ones;
 * 4. the only one there with the same fields filled, when it is not closer to another.
 * In a list too long and too changed to compare, elements alike are paired only before and after all that changed.
 * Any other is left unpaired: a key is not put back where the request does not tell whose it is.
 */
function pairByContent(stored: unknown[], served: unknown[], sent: unknown[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const from = served.map(describe);
  const to = sent.map(describe);
  const left = new Set(from.keys());
  const free = new Set(to.keys());
  // An edited element comes back with the fields emptied when it was served; a new one may not.
  // An id may be left out, as long as another field tells.
  const emptied = served.map((element, index) => {
    const names = Object.entries(isObject(element) ? element : {})
      .filter(([name, value]) => isNil(value) && !isNil(stored[index]?.[name]))
      .map(([name]) => name);

    return names.length > 1 ? names.filter(name => name !== ID) : names;
  });

  const pair = (index: number, at: number) => {
    if (!left.has(index) || !free.has(at)) return;
    pairs.set(at, index);
    left.delete(index);
    free.delete(at);
  };

  const pairEdited = (index: number, at: number) => {
    if (emptied[index].every(name => to[at].names.has(name))) pair(index, at);
  };

  // False once a list is too long to tell which of the elements alike is which.
  let isOrderKnown = true;

  const pairSame = (textIn: (description: Description) => string) => {
    if (from.length === to.length) {
      from.forEach((element, index) => {
        if (textIn(element) === textIn(to[index])) pair(index, index);
      });
    } else if (isOrderKnown) {
      const ones = [...left];
      const others = [...free];
      const texts = ones.map(index => textIn(from[index]));
      const otherTexts = others.map(at => textIn(to[at]));
      const common = getLongestCommon(texts, otherTexts) ?? getCommonOfClose(texts, otherTexts);
      (common ?? getCommonEnds(texts, otherTexts)).forEach(([rank, otherRank]) =>
        pair(ones[rank], others[otherRank]),
      );
      isOrderKnown = Boolean(common);
    }

    const places = groupBy([...free], at => textIn(to[at]));
    groupBy([...left], index => textIn(from[index])).forEach((indexes, text) => {
      const alike = places.get(text) ?? [];
      if (!isOrderKnown && (indexes.length > 1 || alike.length > 1)) return;

      indexes.slice(0, alike.length).forEach((index, rank) => pair(index, alike[rank]));
    });
  };

  pairSame(({ whole }) => whole);
  pairSame(({ filled }) => filled.join());
  if (!left.size || !free.size) return pairs;

  const scores = getLikenesses(from, to);
  scores
    .filter(({ share, isClosest }) => isMore(share, 1 / 2) && isClosest)
    .forEach(({ index, at }) => pairEdited(index, at));

  if (!isOrderKnown) return pairs;

  // What follows the same paired element on both sides is in the same gap.
  const gapsOf = (length: number, pairedWith: (place: number) => number | undefined) => {
    let last = -1;

    return Array.from({ length }, (_, place) => {
      last = pairedWith(place) ?? last;

      return last;
    });
  };

  const servedGaps = gapsOf(from.length, index => (left.has(index) ? undefined : index));
  const sentGaps = gapsOf(to.length, at => pairs.get(at));
  const freeByGap = groupBy([...free], at => sentGaps[at]);
  const scoresBySent = groupBy(scores, ({ at }) => at);

  groupBy([...left], index => servedGaps[index]).forEach((indexes, gap) => {
    const places = freeByGap.get(gap) ?? [];

    if (indexes.length === places.length) {
      indexes.forEach((index, rank) => pairEdited(index, places[rank]));

      return;
    }

    const sentByShape = groupBy(places, at => to[at].shape);
    groupBy(indexes, index => from[index].shape).forEach((alike, shape) => {
      const alikeSent = sentByShape.get(shape) ?? [];
      if (alike.length !== 1 || alikeSent.length !== 1) return;

      const [index] = alike;
      const [at] = alikeSent;
      const candidates = scoresBySent.get(at) ?? [];
      const own = candidates.find(score => score.index === index)?.weight ?? 0;
      const others = candidates.filter(score => score.index !== index).map(({ weight }) => weight);

      if (!others.length || isMore(own, Math.max(...others))) pairEdited(index, at);
    });
  });

  return pairs;
}

/** Which served element each element sent back is. One served that none matches was removed. */
function pairElements(stored: unknown[], served: unknown[], sent: unknown[]): Map<number, number> {
  const pairs = new Map<number, number>();
  const pairAmong = (from: number[], to: number[]) =>
    pairByContent(
      from.map(index => stored[index]),
      from.map(index => served[index]),
      to.map(at => sent[at]),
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

/** What to store for the value `sent` back in place of the one `served`. */
export function restoreHiddenKeys(stored: unknown, served: unknown, sent: unknown): unknown {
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

    const pairs = pairElements(stored, served, sent);

    return sent.map((element, at) => {
      const index = pairs.get(at);

      return index === undefined
        ? element
        : restoreHiddenKeys(stored[index], served[index], element);
    });
  }

  if (!isHolder(stored) || !isPlainObject(sent)) return sent;

  const restored = Object.entries(stored)
    .map(([name, value]) => [
      name,
      restoreHiddenKeys(value, ownOf(served, name), ownOf(sent, name)),
    ])
    .filter(([, value]) => value !== undefined);

  return { ...sent, ...Object.fromEntries(restored) };
}

/** Likewise for a list of which the element at `index`, as served, is replaced. */
export function restoreHiddenKeysAt(
  stored: unknown[],
  served: unknown[],
  index: number,
  sent: unknown,
): unknown {
  if (stored.length !== served.length) {
    const list = [...served];
    list[index] = sent;

    return restoreHiddenKeys(stored, served, list);
  }

  const list = [...stored];
  list[index] = restoreHiddenKeys(stored[index], served[index], sent);

  return list;
}

/** What a value writes out, the names in it included. One that holds itself is crossed once. */
function textsIn(value: unknown, crossed = new Set<unknown>()): string[] {
  if (isNil(value) || crossed.has(value)) return [];
  // A binary is written out as a data URI or in hexadecimal.
  if (!isObject(value) || Buffer.isBuffer(value)) return [String(value), textOf(value)];

  if (value instanceof Date) return [String(value), String(value.toJSON())];

  crossed.add(value);

  return Object.entries(value).flatMap(([name, held]) => [
    ...(Array.isArray(value) ? [] : [name]),
    ...textsIn(held, crossed),
  ]);
}

/** Runs a save, without letting its refusal write out a key the user was not served. */
export async function saveWithoutNamingHiddenKeys(
  stored: RecordData,
  served: RecordData,
  save: () => Promise<void>,
): Promise<void> {
  try {
    await save();
  } catch (error) {
    const shown = new Set(textsIn(served));
    const { message, data } = error as BusinessError;
    const written = [message, ...textsIn(data)].join('\n');
    const isNamed = (text: string) =>
      !shown.has(text) && new RegExp(`(^|[^\\w])${escapeRegExp(text)}($|[^\\w])`).test(written);
    const names = Object.keys(stored).filter(name => textsIn(stored[name]).some(isNamed));

    if (!names.length) throw error;

    // An error served with its message keeps its type, so its status, without what else it carries.
    // Any other is a failure. The stack and the cause are for the logs only.
    const { name, status, stack, isBusinessError, baseBusinessErrorName } = error;
    const isServed = isBusinessError || error instanceof HttpError;
    const own = {
      message: `The value of "${names.join(', ')}" could not be saved.`,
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
