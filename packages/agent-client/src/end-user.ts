import { EndUserRefusedError } from './errors';

export const END_USER_HEADER = 'x-forest-end-user';
export const END_USER_ID_TAG = 'endUser.id';

const END_USER_TAG_PREFIX = 'enduser.';
// Node reads header bytes as latin1, so only printable ASCII reaches the agent as it was sent; a
// comma is refused because a proxy merges a repeated header into one value with one.
const END_USER_ID_PATTERN = /^[\x20-\x2B\x2D-\x7E]{1,255}$/;

/**
 * The end user a Gateway request acts for, read from the `X-Forest-End-User` values of that one
 * request (`req.headersDistinct`). No header: `undefined`, the request is served as the identity
 * itself. Throws `EndUserRefusedError` on a blank or malformed header, never ignored, and on any
 * header sent with an identity that does not accept one (`acceptsEndUser: false`).
 */
export function resolveEndUser({
  acceptsEndUser,
  headerValues,
}: {
  acceptsEndUser: boolean;
  headerValues: readonly string[] | string | undefined;
}): string | undefined {
  const values = typeof headerValues === 'string' ? [headerValues] : headerValues ?? [];

  if (!values.length) return undefined;
  if (!acceptsEndUser) throw new EndUserRefusedError('not-accepted');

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
