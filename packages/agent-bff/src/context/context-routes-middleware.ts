import type { CallerPermissionsSource } from '../permissions/resolve-caller-permissions';
import type ReadModelStore from '../read-model/read-model-store';
import type { Middleware } from 'koa';

import buildContext from './build-context';
import { resolveSchemaSnapshot } from '../http/agent-route-helpers';
import { canRoleTriggerOrApproveCustomAction } from '../permissions/can-role-perform';
import resolveCallerPermissions from '../permissions/resolve-caller-permissions';

const CONTEXT_ROUTE = '/agent/v1/context';

export interface ContextRoutesMiddlewareOptions extends CallerPermissionsSource {
  store: ReadModelStore;
  /**
   * Resolves to `undefined` rather than rejecting: the id decorates the payload, so a Forest server
   * that cannot answer must not take the whole bootstrap route down with it.
   */
  resolveEnvironmentId?: () => Promise<number | undefined>;
}

export default function createContextRoutesMiddleware({
  store,
  client,
  cache,
  logger,
  resolveEnvironmentId,
}: ContextRoutesMiddlewareOptions): Middleware {
  return async function contextRoutesMiddleware(ctx, next) {
    if (ctx.path !== CONTEXT_ROUTE || ctx.method !== 'GET') {
      await next();

      return;
    }

    const { collections, readModel, revision } = await resolveSchemaSnapshot(store);
    const { permissions, roleId } = await resolveCallerPermissions(ctx, { client, cache, logger });
    const environmentId = await resolveEnvironmentId?.();

    ctx.status = 200;
    ctx.body = buildContext(
      collections,
      readModel,
      { schemaRevision: revision, environmentId },
      (collectionName, actionName) =>
        canRoleTriggerOrApproveCustomAction({
          permissions: permissions.actionPermissions,
          roleId,
          collectionName,
          actionName,
        }),
    );
  };
}
