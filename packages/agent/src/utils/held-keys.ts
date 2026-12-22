/**
 * The keys of other records a value holds, at the path of a `ColumnReference`: lists are crossed
 * without being named, `*` stands for every entry of a map, and `**` for any number of names.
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
  if (!path.length) return [value];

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

  return namesIn(value, name).flatMap(own => keysAt(value[own], rest));
}

/** A copy of the value where a hidden key is null, or missing from the list of keys it was in. */
export function withoutKeys(
  value: unknown,
  path: string[],
  isHidden: (key: unknown) => boolean,
): unknown {
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    const isHiddenKey = (element: unknown) =>
      !path.length && !Array.isArray(element) && keysAt(element, path).some(isHidden);

    return value
      .filter(element => !isHiddenKey(element))
      .map(element => withoutKeys(element, path, isHidden));
  }

  if (!path.length) return isHidden(value) ? null : value;

  const [name, ...rest] = path;

  if (!isHolder(value)) return name === '**' ? withoutKeys(value, rest, isHidden) : value;

  if (name === '**') {
    // Most of what any depth leads to holds no key: it is served as it is, whatever its class.
    if (!keysAt(value, path).some(isHidden)) return value;

    return Object.fromEntries(
      Object.entries(rest.length ? withoutKeys(value, rest, isHidden) : value).map(
        ([own, held]) => [own, withoutKeys(held, path, isHidden)],
      ),
    );
  }

  return {
    ...value,
    ...Object.fromEntries(
      namesIn(value, name).map(own => [own, withoutKeys(value[own], rest, isHidden)]),
    ),
  };
}
