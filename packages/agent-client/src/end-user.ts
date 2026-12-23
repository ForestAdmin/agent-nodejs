import type { IncomingMessage } from 'http';

import { EndUserRefusedError } from './errors';

export const END_USER_HEADER = 'x-forest-end-user';
export const END_USER_ID_TAG = 'endUser.id';

const END_USER_TAG_PREFIX = 'enduser.';
// Node reads header bytes as latin1, so only printable ASCII reaches the agent as it was sent; a
// comma is refused because a proxy merges a repeated header into one value with one.
const END_USER_ID_PATTERN = /^[\x20-\x2B\x2D-\x7E]{1,255}$/;

/** The `X-Forest-End-User` of one request, as `endUserHeaderOf` reads it. */
export interface EndUserHeader {
  values: readonly string[] | undefined;
  /** False when a host middleware set, replaced or deleted the header. */
  agrees: boolean;
}

/**
 * The end-user header as the request carried it, and whether `req.headers` still says the same: a
 * host middleware that sets, replaces or deletes the header must never choose the end user in
 * silence. A request injected without a socket has no `headersDistinct`, and a serverless adapter
 * builds one with no `rawHeaders`: `headers` is then all it says.
 */
export function endUserHeaderOf(
  req: Pick<IncomingMessage, 'headers'> &
    Partial<Pick<IncomingMessage, 'headersDistinct' | 'rawHeaders'>>,
): EndUserHeader {
  const parsed = req.headers[END_USER_HEADER];
  const parsedValues = parsed === undefined ? undefined : ([] as string[]).concat(parsed);

  if (!req.headersDistinct || req.rawHeaders?.length === 0) {
    return { values: parsedValues, agrees: true };
  }

  const received = req.headersDistinct[END_USER_HEADER];

  if (received === undefined && parsedValues === undefined) {
    return { values: undefined, agrees: true };
  }

  if (received !== undefined && parsedValues !== undefined) {
    // Node joins repeated lines of an unknown header with ", " in `req.headers`.
    if (parsedValues.join(', ') === received.join(', ')) return { values: received, agrees: true };
  }

  return { values: [...(received ?? []), ...(parsedValues ?? [])], agrees: false };
}

/**
 * The end user a Gateway request acts for, read from the `X-Forest-End-User` of that one request
 * (`endUserHeaderOf`). No header: `undefined`, the request is served as the identity itself. Throws
 * `EndUserRefusedError` on a header that is blank, malformed or changed by a host middleware, never
 * ignored, and on any header sent with an identity that does not accept one
 * (`acceptsEndUser: false`).
 */
export function resolveEndUser({
  acceptsEndUser,
  header,
}: {
  acceptsEndUser: boolean;
  header: EndUserHeader;
}): string | undefined {
  if (header.agrees && !header.values?.length) return undefined;
  if (!acceptsEndUser) throw new EndUserRefusedError('not-accepted');
  if (!header.agrees) throw new EndUserRefusedError('invalid');

  const values = header.values ?? [];
  const [value] = values;

  if (values.length > 1 || !END_USER_ID_PATTERN.test(value) || value.trim() === '') {
    throw new EndUserRefusedError('invalid');
  }

  return value;
}

/**
 * The tags of an agent token, acting for `endUserId` when there is one: every user tag in the
 * reserved `endUser.` namespace is dropped, whatever its case, so only the header names an end user.
 */
export function withEndUserTags(
  tags: Readonly<Record<string, string>>,
  endUserId?: string,
): Record<string, string> {
  const kept = Object.entries(tags).filter(
    ([key]) => !key.toLowerCase().startsWith(END_USER_TAG_PREFIX),
  );

  return {
    ...Object.fromEntries(kept),
    ...(endUserId !== undefined && { [END_USER_ID_TAG]: endUserId }),
  };
}
