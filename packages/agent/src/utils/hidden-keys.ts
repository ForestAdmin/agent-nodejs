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

/** Among pairs of places, those of the longest sequence that is in the same order in both lists. */
function getInOrder(pairs: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...pairs].sort(([one], [other]) => one - other);
  // By length, the rank of the pair ending the sequence of that length that ends the earliest.
  const ends: number[] = [];
  const previous = sorted.map(([, at], rank) => {
    let [low, high] = [0, ends.length];

    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (sorted[ends[middle]][1] < at) low = middle + 1;
      else high = middle;
    }

    ends[low] = rank;

    return ends[low - 1];
  });

  const inOrder: Array<[number, number]> = [];

  for (let rank = ends.at(-1); rank !== undefined; rank = previous[rank]) {
    inOrder.push(sorted[rank]);
  }

  return inOrder.reverse();
}

/**
 * Pairs the elements of a list that have no id. Where at most one of as many changed, each is the
 * one at its place. Otherwise, in this order, an element sent is:
 * 1. one unchanged that no other is alike, or those alike: as many between two of those, or any
 *    when all are stored alike. When every element served came back, the list only gained or moved
 *    some: those alike are then paired wherever they are, the first ones when more were sent. Else
 *    one may have been edited to read as another;
 * 2. the one most of whose values it shares, when no other comes as close;
 * 3. one edited in place, when as many were sent as served between two paired ones;
 * 4. the only one there with the same fields filled, when it is not closer to another.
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

  // The elements between the same two paired ones on both sides are in the same gap.
  const gapsBetweenPaired = () => {
    const inOrder = getInOrder([...pairs].map(([at, index]) => [index, at]));

    const gapsOf = (length: number, side: 0 | 1) => {
      let gap = 0;

      return Array.from({ length }, (_, place) => {
        if (inOrder[gap]?.[side] === place) gap += 1;

        return gap;
      });
    };

    return { served: gapsOf(from.length, 0), sent: gapsOf(to.length, 1) };
  };

  // One stored with an id and sent without any may be new: it has to share a value with it.
  const pairInPlace = (index: number, at: number) => {
    const isIdDropped = hasId(served[index]) && !hasId(sent[at]);
    const isSharing = from[index].filled.some(entry => to[at].filled.includes(entry));
    if (!isIdDropped || isSharing) pairEdited(index, at);
  };

  if (from.length === to.length) {
    const [changed, ...others] = [...from.keys()].filter(
      index => !isDeepStrictEqual(from[index].filled, to[index].filled),
    );

    if (!others.length) {
      from.forEach((_element, index) => index !== changed && pair(index, index));
      // The others lost their ids too: the request leaves them out.
      if (from.length > 1 && changed !== undefined) pairEdited(changed, changed);
      else if (changed !== undefined) pairInPlace(changed, changed);

      return pairs;
    }
  }

  const pairSame = (textIn: (description: Description) => string) => {
    const texts = from.map(textIn);
    const sentTexts = to.map(textIn);
    const places = groupBy([...to.keys()], at => sentTexts[at]);
    const servedByText = groupBy([...from.keys()], index => texts[index]);
    const isAllBack = [...servedByText].every(
      ([text, alike]) => alike.length <= (places.get(text)?.length ?? 0),
    );
    servedByText.forEach(([index, ...others], text) => {
      const [at, ...othersAt] = places.get(text) ?? [];
      if (at !== undefined && !others.length && !othersAt.length) pair(index, at);
    });

    const pairInOrder = (alike: number[], alikeSent: number[]) =>
      alikeSent.slice(0, alike.length).forEach((at, rank) => pair(alike[rank], at));
    const isSameStored = (alike: number[]) =>
      new Set(alike.map(index => stringify(stored[index]))).size === 1;
    const isSameSent = (alikeSent: number[]) =>
      new Set(alikeSent.map(at => to[at].whole)).size === 1;

    // Elements alike are told apart by the ones they are between.
    const gaps = gapsBetweenPaired();

    const sentByText = groupBy([...free], at => sentTexts[at]);
    groupBy([...left], index => texts[index]).forEach((alike, text) => {
      const alikeSent = sentByText.get(text) ?? [];
      const sentGroups = groupBy(alikeSent, at => gaps.sent[at]);
      const groups = [...groupBy(alike, index => gaps.served[index])].map(([gap, inGap]) => ({
        inGap,
        sentInGap: sentGroups.get(gap) ?? [],
      }));
      const isNoneMoved = groups.every(({ inGap, sentInGap }) => inGap.length <= sentInGap.length);

      groups.forEach(({ inGap, sentInGap }) => {
        const isTold =
          inGap.length > sentInGap.length
            ? isSameStored(inGap)
            : isAllBack && isNoneMoved && isSameSent(sentInGap);
        if (inGap.length === sentInGap.length || isTold) pairInOrder(inGap, sentInGap);
      });

      const isAsMany = alikeSent.length === alike.length;

      if (
        isAllBack &&
        isSameStored(servedByText.get(text)) &&
        (isAsMany || isSameSent(alikeSent))
      ) {
        pairInOrder(
          alike.filter(index => left.has(index)),
          alikeSent.filter(at => free.has(at)),
        );
      }
    });
  };

  pairSame(({ whole }) => whole);
  // One sent with every value served is the same: not every client sends the empty fields back.
  pairSame(({ filled }) => filled.join());
  if (!left.size || !free.size) return pairs;

  const scores = getLikenesses(from, to);
  scores
    .filter(({ share, isClosest }) => isMore(share, 1 / 2) && isClosest)
    .forEach(({ index, at }) => pairEdited(index, at));

  const gaps = gapsBetweenPaired();
  const freeByGap = groupBy([...free], at => gaps.sent[at]);
  const scoresBySent = groupBy(scores, ({ at }) => at);

  groupBy([...left], index => gaps.served[index]).forEach((indexes, gap) => {
    const places = freeByGap.get(gap) ?? [];

    if (indexes.length === places.length) {
      indexes.forEach((index, rank) => pairInPlace(index, places[rank]));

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

      if (!others.length || isMore(own, Math.max(...others))) pairInPlace(index, at);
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
