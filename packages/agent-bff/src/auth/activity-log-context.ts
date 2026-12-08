import type { Logger } from '../ports/logger-port';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';
import type { Context } from 'koa';

import { ActivityLogSource, createActivityLogger } from '@forestadmin/forestadmin-client';

import { resolveForestServerToken, resolveRenderingId } from './forest-server-token-middleware';
import { invalidateApiKeyIdentity } from '../api-key/api-key-middleware';
import { sessionExpired } from '../http/bff-http-error';

const NO_RENDERING_MESSAGE = 'This request carries no usable rendering';

export default function activityLoggerOf(
  ctx: Context,
  forestServerUrl: string,
  logger: Logger,
): ActivityLogger {
  const renderingId = resolveRenderingId(ctx);

  if (renderingId === undefined) throw sessionExpired(NO_RENDERING_MESSAGE);

  return createActivityLogger({
    serverUrl: forestServerUrl,
    serverToken: () => resolveForestServerToken(ctx),
    renderingId,
    source: ActivityLogSource.BFF,
    logger,
    onExpiredCredential: () => invalidateApiKeyIdentity(ctx),
  });
}

export function readActivityLoggerOf(
  ctx: Context,
  forestServerUrl: string,
  logger: Logger,
): ActivityLogger | undefined {
  if (resolveRenderingId(ctx) === undefined) {
    logger('Warn', `${NO_RENDERING_MESSAGE}: the read runs without an activity log`);

    return undefined;
  }

  return activityLoggerOf(ctx, forestServerUrl, logger);
}
