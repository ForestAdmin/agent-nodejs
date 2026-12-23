import type { Context } from 'koa';

import { EndUserRefusedError, endUserHeaderOf, resolveEndUser } from '@forestadmin/agent-client';

/** The end user the request acts for, or an `EndUserRefusedError`. */
export default function readEndUser(
  ctx: Context,
  { acceptsEndUser }: { acceptsEndUser: boolean },
): string | undefined {
  const { values, agrees } = endUserHeaderOf(ctx.req);
  const endUserId = resolveEndUser({ acceptsEndUser, headerValues: values });

  if (!agrees) throw new EndUserRefusedError('invalid');

  return endUserId;
}
