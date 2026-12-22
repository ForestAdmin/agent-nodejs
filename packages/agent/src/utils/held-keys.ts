/**
 * The keys of other records a value holds, at the path of a `ColumnReference`: lists are crossed
 * without being named, and `*` stands for every entry of a map.
 */

type Holder = Record<string, unknown>;

const isHolder = (value: unknown): value is Holder => typeof value === 'object' && value !== null;

const namesIn = (holder: Holder, name: string) =>
  name === '*'
    ? Object.keys(holder)
    : [name].filter(own => Object.prototype.hasOwnProperty.call(holder, own));

/** Binary keys are served as data URIs inside a value, and queried in hexadecimal. */
export function asQueried(key: unknown): unknown {
  const [, data] = (typeof key === 'string' && key.match(/^data:[^,]*;base64,(.*)$/)) || [];

  return data === undefined ? key : Buffer.from(data, 'base64').toString('hex');
}

/** Keys compare once written out: a number is stored as a text by some of the records naming it. */
export function textOf(key: unknown): string {
  const queried = asQueried(key);

  return isHolder(queried) ? JSON.stringify(queried) : String(queried);
}

export function keysAt(value: unknown, path: string[]): unknown[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(element => keysAt(element, path));
  if (!path.length) return [value];
  if (!isHolder(value)) return [];

  const [name, ...rest] = path;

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
  if (!isHolder(value)) return value;

  const [name, ...rest] = path;

  return {
    ...value,
    ...Object.fromEntries(
      namesIn(value, name).map(own => [own, withoutKeys(value[own], rest, isHidden)]),
    ),
  };
}
