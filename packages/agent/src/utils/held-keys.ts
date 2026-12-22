/**
 * The keys of other records a value holds, at the path of a `ColumnReference`: lists are crossed
 * without being named, `*` stands for every entry of a map, and `**` for any number of names. A
 * change captured in a list is an object of the places that changed, crossed as the list is.
 */

type Holder = Record<string, unknown>;

/** Dates and binaries are values of their own. An instance of any other class may hold keys. */
export const isHolder = (value: unknown): value is Holder =>
  typeof value === 'object' &&
  value !== null &&
  !(value instanceof Date) &&
  !Buffer.isBuffer(value);

const namesIn = (holder: Holder, name: string) =>
  name === '*'
    ? Object.keys(holder)
    : [name].filter(own => Object.prototype.hasOwnProperty.call(holder, own));

const isListChange = (value: unknown): value is Holder =>
  isHolder(value) &&
  Object.keys(value).length > 0 &&
  Object.keys(value).every(name => /^\d+$/.test(name));

/** Binary keys are served as data URIs inside a value, or raw. Every binary column takes a buffer. */
export function asQueried(key: unknown): unknown {
  const [, data] = (typeof key === 'string' && key.match(/^data:[^,]*;base64,(.*)$/)) || [];

  return data === undefined ? key : Buffer.from(data, 'base64');
}

/** Keys compare once written out: a number is stored as a text by some of the records naming it. */
export function textOf(key: unknown): string {
  const queried = asQueried(key);

  // The key it is compared with is served in hexadecimal, or as a data URI too.
  if (Buffer.isBuffer(queried)) return queried.toString('hex');

  return typeof queried === 'object' && queried !== null
    ? JSON.stringify(queried)
    : String(queried);
}

export function keysAt(value: unknown, path: string[]): unknown[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(element => keysAt(element, path));

  // Also read as a map below: nothing tells the places of a list from entries named with numbers.
  const inPlaces = isListChange(value) ? keysAt(Object.values(value), path) : [];

  if (!path.length) return isListChange(value) ? inPlaces : [value];

  const [name, ...rest] = path;

  if (name === '**') {
    const beneath = isHolder(value) ? Object.values(value) : [];

    // What is held is itself a key when any depth leads to one.
    return [
      ...(rest.length || !isHolder(value) ? keysAt(value, rest) : []),
      ...beneath.flatMap(own => keysAt(own, path)),
    ];
  }

  if (!isHolder(value)) return [];

  return [...inPlaces, ...namesIn(value, name).flatMap(own => keysAt(value[own], rest))];
}

/** A copy of the value where a hidden key is null, or missing from the list of keys it was in. */
export function withoutKeys(
  value: unknown,
  path: string[],
  isHidden: (key: unknown) => boolean,
): unknown {
  if (value === null || value === undefined) return value;

  const isHiddenKey = (element: unknown) =>
    !path.length && !Array.isArray(element) && keysAt(element, path).some(isHidden);

  if (Array.isArray(value)) {
    return value
      .filter(element => !isHiddenKey(element))
      .map(element => withoutKeys(element, path, isHidden));
  }

  const places = isListChange(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, element]) => !isHiddenKey(element))
          .map(([place, element]) => [place, withoutKeys(element, path, isHidden)]),
      )
    : value;

  if (!path.length) return !isListChange(value) && isHidden(value) ? null : places;

  const [name, ...rest] = path;

  if (!isHolder(places)) return name === '**' ? withoutKeys(places, rest, isHidden) : places;

  if (name === '**') {
    // Most of what any depth leads to holds no key: it is served as it is, whatever its class.
    if (!keysAt(value, path).some(isHidden)) return value;

    return Object.fromEntries(
      Object.entries(rest.length ? withoutKeys(places, rest, isHidden) : places).map(
        ([own, held]) => [own, withoutKeys(held, path, isHidden)],
      ),
    );
  }

  return {
    ...places,
    ...Object.fromEntries(
      namesIn(places, name).map(own => [own, withoutKeys(places[own], rest, isHidden)]),
    ),
  };
}
