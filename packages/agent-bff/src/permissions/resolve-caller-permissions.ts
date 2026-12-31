import type PermissionsCache from './permissions-cache';
import type { EvaluatedPermissions } from './permissions-cache';
import type { EnvironmentAndUserPermissions, PermissionsFetcher } from './permissions-client';
import type { ResolvedApiKeyIdentity } from '../api-key/api-key-client';
import type { BffAccessTokenPayload } from '../oauth/bff-token';
import type { Logger } from '../ports/logger-port';
import type { UserPermissionV4 } from '@forestadmin/forestadmin-client';
import type { Context } from 'koa';

import { generateActionsFromPermissions } from '@forestadmin/forestadmin-client';

import { unauthorized } from '../http/bff-http-error';
import { forestIdentityNotAllowed, permissionsUnavailable } from '../http/bff-local-errors';

const UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

export interface CallerPermissionsSource {
  client: PermissionsFetcher;
  cache: PermissionsCache;
  logger: Logger;
}

export interface CallerPermissions {
  permissions: EvaluatedPermissions;
  roleId: number;
}

interface Caller {
  userId: number;
}

function resolveCaller(ctx: Context): Caller {
  const principal = ctx.state.principal as BffAccessTokenPayload | undefined;

  if (principal) return { userId: principal.id };

  const identity = ctx.state.apiKeyIdentity as ResolvedApiKeyIdentity | undefined;

  if (identity) return { userId: identity.user.id };

  throw unauthorized('No caller identity for this request');
}

function findCallerRoleId(users: UserPermissionV4[], userId: number): number | undefined {
  return users.find(user => user.id === userId)?.roleId;
}

async function resolvePermissions({ cache, client, logger }: CallerPermissionsSource): Promise<{
  permissions: EvaluatedPermissions;
  fromFreshFetch: boolean;
}> {
  let resolved: EnvironmentAndUserPermissions;
  const { generation } = cache;

  try {
    resolved = await client.fetchPermissions();
  } catch (error) {
    logger('Warn', 'Permission resolution failed', {
      cause: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });

    const stillFresh = cache.getFresh();

    if (stillFresh) return { permissions: stillFresh, fromFreshFetch: false };

    throw permissionsUnavailable(UNAVAILABLE_RETRY_AFTER_SECONDS);
  }

  const permissions: EvaluatedPermissions = {
    actionPermissions: generateActionsFromPermissions(resolved.environmentPermissions),
    users: resolved.users,
  };

  cache.set(permissions, generation);

  return { permissions, fromFreshFetch: true };
}

export default async function resolveCallerPermissions(
  ctx: Context,
  { cache, client, logger }: CallerPermissionsSource,
): Promise<CallerPermissions> {
  const caller = resolveCaller(ctx);
  const cached = cache.getFresh();
  const cachedRoleId = cached && findCallerRoleId(cached.users, caller.userId);

  if (cached && cachedRoleId !== undefined) {
    return { permissions: cached, roleId: cachedRoleId };
  }

  if (cache.wasRejectedByLatestFetch(caller.userId)) throw forestIdentityNotAllowed();

  const { permissions, fromFreshFetch } = await resolvePermissions({ cache, client, logger });
  const roleId = findCallerRoleId(permissions.users, caller.userId);

  if (roleId === undefined) {
    if (fromFreshFetch) cache.rememberRejected(caller.userId);

    throw forestIdentityNotAllowed();
  }

  return { permissions, roleId };
}
