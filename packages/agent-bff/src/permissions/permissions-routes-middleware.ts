import type { CallerPermissionsSource } from './resolve-caller-permissions';
import type ReadModel from '../read-model/read-model';
import type ReadModelStore from '../read-model/read-model-store';
import type { Context, Middleware } from 'koa';

import buildPermissionHints from './build-permission-hints';
import resolveCallerPermissions from './resolve-caller-permissions';
import { resolveReadModel } from '../http/agent-route-helpers';

const PERMISSIONS_ROUTE = '/agent/v1/permissions';

export interface PermissionsRoutesMiddlewareOptions extends CallerPermissionsSource {
  store: ReadModelStore;
}

function resolveRequestedCollections(ctx: Context, readModel: ReadModel): string[] {
  const raw = ctx.query.collections;

  if (raw === undefined) return readModel.getAllowedCollections();

  const value = Array.isArray(raw) ? raw.join(',') : raw;
  const requested = value
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '');

  return [...new Set(requested.filter(name => readModel.isCollectionAllowed(name)))];
}

export default function createPermissionsRoutesMiddleware({
  store,
  client,
  cache,
  logger,
}: PermissionsRoutesMiddlewareOptions): Middleware {
  return async function permissionsRoutesMiddleware(ctx, next) {
    if (ctx.path !== PERMISSIONS_ROUTE || ctx.method !== 'GET') {
      await next();

      return;
    }

    const { permissions, roleId } = await resolveCallerPermissions(ctx, { cache, client, logger });

    const readModel = await resolveReadModel(store);
    const collections = resolveRequestedCollections(ctx, readModel);

    ctx.status = 200;
    ctx.body = buildPermissionHints({
      actionPermissions: permissions.actionPermissions,
      roleId,
      readModel,
      collections,
    });
  };
}
