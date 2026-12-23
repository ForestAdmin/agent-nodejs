import type { Context } from 'koa';

import { endUserHeaderOf, resolveEndUser } from '@forestadmin/agent-client';

/** The end user the request acts for, or an `EndUserRefusedError`. */
export default function readEndUser(
  ctx: Context,
  { acceptsEndUser }: { acceptsEndUser: boolean },
): string | undefined {
  return resolveEndUser({ acceptsEndUser, header: endUserHeaderOf(ctx.req) });
}
