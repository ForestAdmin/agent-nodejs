/**
 * The keys of other records a value holds, at the path of a `ColumnReference`: lists are crossed
 * without being named, `*` stands for every entry of a map, and `**` for any number of names. An
 * object named with numbers may be a list by place, as a change in the audit trail or as MongoDB
 * creates one, and is crossed as a list too. One in the place of a key is a list of keys in a
 * change of the audit trail only, which `isChange` tells.
 */

type Holder = Record<string, unknown>;

/** Dates and binaries are values of their own. An instance of any other class may hold keys. */
export const isHolder = (value: unknown): value is Holder =>
  typeof value === 'object' &&
  value !== null &&
  !(value instanceof Date) &&
  !Buffer.isBuffer(value);

export const isPlainObject = (value: unknown): value is Holder => {
  const prototype = isHolder(value) ? Object.getPrototypeOf(value) : undefined;

  return prototype === null || (isHolder(prototype) && !Object.getPrototypeOf(prototype));
};

const isList = (value: unknown): value is Holder => {
  const names = isHolder(value) ? Object.keys(value) : [];

  return names.length > 0 && names.every(name => /^\d+$/.test(name));
};

function namesIn(holder: Holder, [name, ...rest]: string[]): string[] {
  if (name !== '*') {
    return [name].filter(own => Object.prototype.hasOwnProperty.call(holder, own));
  }

  // An object is no key: in what may be a list, it is an element, crossed as one.
  const mayBeList = !rest.length && isList(holder);
  const isElement = (own: string) =>
    mayBeList && isHolder(holder[own]) && !Array.isArray(holder[own]);

  return Object.keys(holder).filter(own => !isElement(own));
}

/** Binary keys are served as data URIs inside a value, or raw. Every binary column takes a buffer. */
export function asQueried(key: unknown): unknown {
  const [, data] = (typeof key === 'string' && key.match(/^data:[^,]*;base64,(.*)$/)) || [];

  return data === undefined ? key : Buffer.from(data, 'base64');
}

/**
 * Keys compare once written out: a number is stored as a text by some of the records naming it. A
 * collection of texts could hold the data URI and the hexadecimal of the same bytes as two keys,
 * read as one here: whoever creates the second must already know the first.
 */
export function textOf(key: unknown): string {
  const queried = asQueried(key);

  // The key it is compared with is served in hexadecimal, or as a data URI too.
  if (Buffer.isBuffer(queried)) return queried.toString('hex');
  // As it is sent back.
  if (queried instanceof Date) return String(queried.toJSON());

  return typeof queried === 'object' && queried !== null
    ? JSON.stringify(queried)
    : String(queried);
}

export function keysAt(value: unknown, path: string[], isChange = false): unknown[] {
  const within = (held: unknown, from: string[]) => keysAt(held, from, isChange);

  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(element => within(element, path));

  const [name, ...rest] = path;

  if (name === '**') {
    const beneath = isHolder(value) ? Object.values(value) : [];

    // What is held is itself a key when any depth leads to one.
    return [
      ...(rest.length || !isHolder(value) ? within(value, rest) : []),
      ...beneath.flatMap(own => within(own, path)),
    ];
  }

  // Also read as a map below: nothing tells the places of a list from entries named with numbers.
  const inPlaces = isList(value) ? Object.values(value).flatMap(own => within(own, path)) : [];

  if (!path.length) return isChange && isList(value) ? inPlaces : [value];
  if (!isHolder(value)) return [];

  return [...inPlaces, ...namesIn(value, path).flatMap(own => within(value[own], rest))];
}

/** The value itself when each part of it was left as it is, whatever its class. */
const unlessSame = <T extends Holder | unknown[]>(value: T, changed: T): T => {
  const [before, after] = [Object.values(value), Object.values(changed)];

  return before.length === after.length && before.every((held, at) => Object.is(held, after[at]))
    ? value
    : changed;
};

/**
 * The value without the hidden keys: left out of the object, the map or the list they were in, and
 * null in place of the value itself. One left out is not sent back, so it cannot be taken for one
 * the user emptied. A change of the audit trail shows null, which tells there was one.
 */
export function withoutKeys(
  value: unknown,
  path: string[],
  isHidden: (key: unknown) => boolean,
  isChange = false,
): unknown {
  const within = (held: unknown, from: string[]) => withoutKeys(held, from, isHidden, isChange);

  if (value === null || value === undefined) return value;

  const leaveOut = (before: Holder, after: Holder) =>
    isChange
      ? after
      : Object.fromEntries(
          Object.entries(after).filter(([own, held]) => held !== null || before[own] === null),
        );

  const isHiddenKey = (element: unknown) =>
    !path.length &&
    !Array.isArray(element) &&
    !(isChange && isList(element)) &&
    keysAt(element, path, isChange).some(isHidden);

  if (Array.isArray(value)) {
    return unlessSame(
      value,
      value.filter(element => !isHiddenKey(element)).map(element => within(element, path)),
    );
  }

  const [name, ...rest] = path;

  if (name === '**') {
    if (!isHolder(value)) return within(value, rest);

    return unlessSame(
      value,
      leaveOut(
        value,
        Object.fromEntries(
          Object.entries(rest.length ? within(value, rest) : value).map(([own, held]) => [
            own,
            within(held, path),
          ]),
        ),
      ),
    );
  }

  if (!path.length && !(isChange && isList(value))) return isHidden(value) ? null : value;

  const places = isList(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, element]) => !isHiddenKey(element))
          .map(([place, element]) => [place, within(element, path)]),
      )
    : value;

  if (!path.length || !isHolder(places)) return places;

  return unlessSame(
    value as Holder,
    leaveOut(places, {
      ...places,
      ...Object.fromEntries(namesIn(places, path).map(own => [own, within(places[own], rest)])),
    }),
  );
}
