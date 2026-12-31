import type { AgentContext } from '../../src/context/build-context';
import type { PermissionsFetcher } from '../../src/permissions/permissions-client';
import type { SchemaFetcher } from '../../src/read-model/forest-schema-client';
import type {
  EnvironmentPermissionsV4,
  ForestSchemaCollection,
  UserPermissionV4,
} from '@forestadmin/forestadmin-client';
import type { Middleware } from 'koa';

import Koa from 'koa';
import request from 'supertest';

import schemaCoveringEveryContractShape from './fixtures';
import createApiKeyMiddleware, { BFF_KEY_HEADER } from '../../src/api-key/api-key-middleware';
import createAuthModeMiddleware from '../../src/auth/auth-mode-middleware';
import createContextRoutesMiddleware from '../../src/context/context-routes-middleware';
import createPerKeyOriginMiddleware from '../../src/cors/per-key-origin';
import createErrorMiddleware from '../../src/http/error-middleware';
import { tolerateEnvironmentIdFailure } from '../../src/oauth/environment-id';
import PermissionsCache from '../../src/permissions/permissions-cache';
import CapabilitiesCache from '../../src/read-model/capabilities-cache';
import ReadModelStore from '../../src/read-model/read-model-store';
import SchemaCache, { ONE_DAY_MS } from '../../src/read-model/schema-cache';
import { ACCESS_TOKEN_KEY, signBffAccess } from '../helpers/bff-access';
import { makeMetrics, published } from '../read-model/fixtures';

const ROUTE = '/agent/v1/context';
const AUTH_SECRET = 'context-secret';
const RAW_KEY = `fgw_${'a'.repeat(16)}_${'b'.repeat(64)}`;

const TRIGGER_ROLE = 1;
const APPROVER_ROLE = 2;
const RESTRICTED_ROLE = 3;
const TRIGGER_USER_ID = 1;
const APPROVER_USER_ID = 2;
const RESTRICTED_USER_ID = 3;
const REMOVED_USER_ID = 4;

const USERS = [
  { id: TRIGGER_USER_ID, roleId: TRIGGER_ROLE },
  { id: APPROVER_USER_ID, roleId: APPROVER_ROLE },
  { id: RESTRICTED_USER_ID, roleId: RESTRICTED_ROLE },
] as UserPermissionV4[];

const BAN_FIELDS = [
  {
    field: 'reason',
    type: 'Enum',
    isRequired: true,
    defaultValue: 'spam',
    enums: ['spam', 'abuse'],
  },
];

const NO_COLLECTION_RIGHTS = {
  browseEnabled: false,
  readEnabled: false,
  editEnabled: false,
  addEnabled: false,
  deleteEnabled: false,
  exportEnabled: false,
};

const ROLE_PERMISSIONS = {
  collections: {
    users: {
      collection: NO_COLLECTION_RIGHTS,
      actions: {
        'Ban user': {
          triggerEnabled: { roles: [TRIGGER_ROLE] },
          userApprovalEnabled: { roles: [APPROVER_ROLE] },
          approvalRequired: { roles: [] },
          selfApprovalEnabled: { roles: [] },
        },
        Archive: {
          triggerEnabled: true,
          userApprovalEnabled: { roles: [] },
          approvalRequired: { roles: [] },
          selfApprovalEnabled: { roles: [] },
        },
      },
    },
  },
} as unknown as EnvironmentPermissionsV4;

const ARCHIVE_FIELDS = [{ field: 'confirm', type: 'Boolean' }];

function actionNamed(response: request.Response, name: string) {
  const context = response.body as AgentContext;

  return context.collections
    .find(collection => collection.name === 'users')
    ?.actions.find(action => action.name === name);
}

function permissionsOf(
  environmentPermissions: EnvironmentPermissionsV4 = ROLE_PERMISSIONS,
): jest.Mocked<PermissionsFetcher> {
  return {
    fetchPermissions: jest.fn().mockResolvedValue({ environmentPermissions, users: USERS }),
  };
}

function makeStore(fetchSchema: jest.Mock, now?: () => number) {
  const fetcher: SchemaFetcher = { fetchSchema };
  const schemaCache = new SchemaCache({ fetcher, metrics: makeMetrics(), now });

  return { schemaCache, store: new ReadModelStore(schemaCache, new CapabilitiesCache({})) };
}

function signedInAs(id: number | undefined): Middleware {
  return async (ctx, next) => {
    if (id !== undefined) ctx.state.principal = { id };

    await next();
  };
}

function makeRouteOnlyApp(
  fetchSchema: jest.Mock,
  {
    environmentId,
    now,
    client = permissionsOf(),
    ...caller
  }: {
    environmentId?: number;
    now?: () => number;
    client?: PermissionsFetcher;
    callerId?: number;
  } = {},
) {
  const { schemaCache, store } = makeStore(fetchSchema, now);

  const app = new Koa();
  app.use(createErrorMiddleware({ logger: () => {} }));
  app.use(signedInAs('callerId' in caller ? caller.callerId : TRIGGER_USER_ID));
  app.use(
    createContextRoutesMiddleware({
      store,
      client,
      cache: new PermissionsCache(),
      logger: () => {},
      resolveEnvironmentId: async () => environmentId,
    }),
  );

  return { app, schemaCache };
}

function apiKeyIdentity(allowedOrigins: string[], userId: number) {
  return {
    user: {
      id: userId,
      email: 'a@b.com',
      firstName: 'A',
      lastName: 'B',
      team: 'T',
      tags: [],
      permissionLevel: 'admin',
    },
    renderingId: 1,
    allowedOrigins,
  };
}

function makeFullAgentEdge(
  fetchSchema: jest.Mock,
  { allowedOrigins = [], keyUserId = TRIGGER_USER_ID } = {} as {
    allowedOrigins?: string[];
    keyUserId?: number;
  },
) {
  const { store } = makeStore(fetchSchema);
  const logger = () => undefined;

  const app = new Koa();
  app.silent = true;
  app.use(createErrorMiddleware({ logger }));
  app.use(createAuthModeMiddleware({ authSecret: AUTH_SECRET, accessTokenKey: ACCESS_TOKEN_KEY }));
  app.use(
    createApiKeyMiddleware({
      authenticator: {
        authenticate: async () => ({
          agentToken: 'agent-token',
          identity: apiKeyIdentity(allowedOrigins, keyUserId),
        }),
        invalidate: () => undefined,
      },
      logger,
    }),
  );
  app.use(createPerKeyOriginMiddleware({ logger, serverAllowedOrigins: [] }));
  app.use(
    createContextRoutesMiddleware({
      store,
      client: permissionsOf(),
      cache: new PermissionsCache(),
      logger,
    }),
  );

  return app.callback();
}

describe('contextRoutesMiddleware', () => {
  let schema: ForestSchemaCollection[];

  beforeEach(() => {
    schema = schemaCoveringEveryContractShape();
  });

  describe('when the route serves the contract', () => {
    it('should serve the contract with its collections and schema revision', async () => {
      const fetchSchema = jest.fn().mockResolvedValue(published(schema));
      const { app } = makeRouteOnlyApp(fetchSchema);

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(200);
      expect(response.body.collections.map((entry: { name: string }) => entry.name)).toEqual([
        'users',
        'User.address',
        'My Coll',
        'collectionWithoutFieldsNorActions',
      ]);
      expect(response.body.meta).toEqual({ schemaRevision: 1 });
    });

    it('should carry the environment id the resolver returns', async () => {
      const { app } = makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)), {
        environmentId: 42,
      });

      const response = await request(app.callback()).get(ROUTE);

      expect(response.body.meta).toEqual({ schemaRevision: 1, environmentId: 42 });
    });

    it('should omit the environment id when the resolver returns none', async () => {
      const { app } = makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)));

      const response = await request(app.callback()).get(ROUTE);

      expect(response.body.meta).toEqual({ schemaRevision: 1 });
    });

    it('should still answer the contract when the environment id cannot be resolved', async () => {
      const logs: { level: string; message: string; context?: unknown }[] = [];
      const { store } = makeStore(jest.fn().mockResolvedValue(published(schema)));

      const app = new Koa();
      app.use(createErrorMiddleware({ logger: () => {} }));
      app.use(signedInAs(TRIGGER_USER_ID));
      app.use(
        createContextRoutesMiddleware({
          store,
          client: permissionsOf(),
          cache: new PermissionsCache(),
          logger: () => {},
          resolveEnvironmentId: tolerateEnvironmentIdFailure(
            async () => {
              throw new Error('forest server unreachable');
            },
            (level, message, context) => logs.push({ level, message, context }),
          ),
        }),
      );

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(200);
      expect(response.body.meta).toEqual({ schemaRevision: 1 });
      expect(response.body.collections).toHaveLength(4);
      expect(logs).toEqual([
        {
          level: 'Warn',
          message: 'Serving the context without an environment id',
          context: { cause: 'forest server unreachable' },
        },
      ]);
    });

    it('should fetch the schema once on a cold cache and never again while it stays warm', async () => {
      const fetchSchema = jest.fn().mockResolvedValue(published(schema));
      const { app } = makeRouteOnlyApp(fetchSchema);

      const coldResponse = await request(app.callback()).get(ROUTE);
      const warmResponse = await request(app.callback()).get(ROUTE);

      expect(fetchSchema).toHaveBeenCalledTimes(1);
      expect(warmResponse.status).toBe(200);
      expect(warmResponse.body).toEqual(coldResponse.body);
    });

    it('should fetch the schema again once the cached one has outlived its ttl', async () => {
      const fetchSchema = jest.fn().mockResolvedValue(published(schema));
      let clock = 1_000_000;
      const { app } = makeRouteOnlyApp(fetchSchema, { now: () => clock });

      await request(app.callback()).get(ROUTE);
      clock += ONE_DAY_MS + 1;
      const response = await request(app.callback()).get(ROUTE);

      expect(fetchSchema).toHaveBeenCalledTimes(2);
      expect(response.body.meta.schemaRevision).toBe(2);
    });
  });

  describe('when the caller role gates an action', () => {
    const contextFor = (callerId: number, client = permissionsOf()) =>
      request(
        makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)), {
          callerId,
          client,
        }).app.callback(),
      ).get(ROUTE);

    it('should keep the name and leave out the fields when the role can neither trigger nor approve', async () => {
      const response = await contextFor(RESTRICTED_USER_ID);

      expect(response.status).toBe(200);
      expect(actionNamed(response, 'Ban user')).toEqual({
        id: 'Ban user-id',
        name: 'Ban user',
        type: 'single',
        fields: [],
      });
    });

    it('should leave the other actions of a restricted role unchanged', async () => {
      const response = await contextFor(RESTRICTED_USER_ID);

      expect(actionNamed(response, 'Archive')?.fields).toEqual(ARCHIVE_FIELDS);
    });

    it('should leave out the fields of an action the permissions do not mention', async () => {
      const response = await contextFor(TRIGGER_USER_ID);

      expect(actionNamed(response, 'Export all')).toEqual({
        id: 'Export all-id',
        name: 'Export all',
        type: 'global',
        fields: [],
      });
    });

    it('should read the rights of the collection the action belongs to when two share a name', async () => {
      const users = schema.find(collection => collection.name === 'users');
      const banUser = users?.actions.find(action => action.name === 'Ban user');
      const accounts = { name: 'accounts', fields: [], actions: [banUser] };
      schema.push(accounts as unknown as ForestSchemaCollection);

      const response = await contextFor(TRIGGER_USER_ID);
      const { collections } = response.body as AgentContext;

      expect(actionNamed(response, 'Ban user')?.fields).toEqual(BAN_FIELDS);
      expect(collections.find(({ name }) => name === 'accounts')?.actions).toEqual([
        { id: 'Ban user-id', name: 'Ban user', type: 'single', fields: [] },
      ]);
    });

    it('should keep the fields when the role can trigger the action', async () => {
      const response = await contextFor(TRIGGER_USER_ID);

      expect(actionNamed(response, 'Ban user')?.fields).toEqual(BAN_FIELDS);
    });

    it('should keep the fields when the role can only approve the action', async () => {
      const response = await contextFor(APPROVER_USER_ID);

      expect(actionNamed(response, 'Ban user')?.fields).toEqual(BAN_FIELDS);
    });

    it('should remove nothing in a development environment', async () => {
      const response = await contextFor(RESTRICTED_USER_ID, permissionsOf(true));

      expect(actionNamed(response, 'Ban user')?.fields).toEqual(BAN_FIELDS);
      expect(actionNamed(response, 'Archive')?.fields).toEqual(ARCHIVE_FIELDS);
      expect(actionNamed(response, 'Export all')?.fields).toHaveLength(5);
    });

    it('should scope each answer to its caller when they share the caches', async () => {
      const client = permissionsOf();
      const { store } = makeStore(jest.fn().mockResolvedValue(published(schema)));
      const cache = new PermissionsCache();

      const callbackFor = (callerId: number) => {
        const app = new Koa();
        app.use(signedInAs(callerId));
        app.use(createContextRoutesMiddleware({ store, client, cache, logger: () => {} }));

        return app.callback();
      };

      const restricted = await request(callbackFor(RESTRICTED_USER_ID)).get(ROUTE);
      const allowed = await request(callbackFor(TRIGGER_USER_ID)).get(ROUTE);

      expect(actionNamed(restricted, 'Ban user')?.fields).toEqual([]);
      expect(actionNamed(allowed, 'Ban user')?.fields).toEqual(BAN_FIELDS);
      expect(client.fetchPermissions).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the caller permissions cannot be resolved', () => {
    it('should answer 503 permissions_unavailable and return no action field', async () => {
      const client: PermissionsFetcher = {
        fetchPermissions: jest.fn().mockRejectedValue(new Error('SaaS down')),
      };
      const { app } = makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)), { client });

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('5');
      expect(response.body).toEqual({
        error: {
          type: 'permissions_unavailable',
          status: 503,
          message: 'Permissions are unavailable',
        },
      });
    });

    it('should keep serving a known caller from the cache when a later fetch fails', async () => {
      const client = permissionsOf();
      const { store } = makeStore(jest.fn().mockResolvedValue(published(schema)));
      const cache = new PermissionsCache();

      const contextFor = (callerId: number) => {
        const app = new Koa();
        app.use(createErrorMiddleware({ logger: () => {} }));
        app.use(signedInAs(callerId));
        app.use(createContextRoutesMiddleware({ store, client, cache, logger: () => {} }));

        return request(app.callback()).get(ROUTE);
      };

      await contextFor(TRIGGER_USER_ID);
      client.fetchPermissions.mockRejectedValue(new Error('SaaS down'));
      const unknown = await contextFor(REMOVED_USER_ID);
      const known = await contextFor(TRIGGER_USER_ID);

      expect(unknown.status).toBe(403);
      expect(known.status).toBe(200);
      expect(actionNamed(known, 'Ban user')?.fields).toEqual(BAN_FIELDS);
    });

    it('should answer 403 forest_identity_not_allowed for a user the project no longer has', async () => {
      const { app } = makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)), {
        callerId: REMOVED_USER_ID,
      });

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(403);
      expect(response.body.error.type).toBe('forest_identity_not_allowed');
    });

    it('should answer 401 unauthorized when the request carries no caller identity', async () => {
      const { app } = makeRouteOnlyApp(jest.fn().mockResolvedValue(published(schema)), {
        callerId: undefined,
      });

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(401);
      expect(response.body.error.type).toBe('unauthorized');
    });
  });

  describe('when the schema cannot be read', () => {
    it('should answer 503 schema_unavailable rather than an empty contract', async () => {
      const fetchSchema = jest.fn().mockRejectedValue(new Error('agent down'));
      const { app } = makeRouteOnlyApp(fetchSchema);

      const response = await request(app.callback()).get(ROUTE);

      expect(response.status).toBe(503);
      expect(response.body.error).toMatchObject({ type: 'schema_unavailable', status: 503 });
    });
  });

  describe('when the caller authenticated with an API key through the full edge', () => {
    it('should serve the same contract an OAuth session of the same user gets', async () => {
      const sessionToken = signBffAccess({
        sid: 's1',
        id: TRIGGER_USER_ID,
        rendering_id: '1',
        tags: {},
      });

      const keyResponse = await request(
        makeFullAgentEdge(jest.fn().mockResolvedValue(published(schema))),
      )
        .get(ROUTE)
        .set(BFF_KEY_HEADER, RAW_KEY);
      const sessionResponse = await request(
        makeFullAgentEdge(jest.fn().mockResolvedValue(published(schema))),
      )
        .get(ROUTE)
        .set('Authorization', `Bearer ${sessionToken}`);

      expect(keyResponse.status).toBe(200);
      expect(keyResponse.body.collections).toHaveLength(4);
      expect(keyResponse.body).toEqual(sessionResponse.body);
    });

    it('should leave out the fields the role of the key user cannot use', async () => {
      const response = await request(
        makeFullAgentEdge(jest.fn().mockResolvedValue(published(schema)), {
          keyUserId: RESTRICTED_USER_ID,
        }),
      )
        .get(ROUTE)
        .set(BFF_KEY_HEADER, RAW_KEY);

      expect(response.status).toBe(200);
      expect(actionNamed(response, 'Ban user')).toEqual({
        id: 'Ban user-id',
        name: 'Ban user',
        type: 'single',
        fields: [],
      });
      expect(actionNamed(response, 'Archive')?.fields).toEqual(ARCHIVE_FIELDS);
    });

    it('should refuse with 403 origin_not_allowed when the key does not allow the request origin', async () => {
      const response = await request(
        makeFullAgentEdge(jest.fn().mockResolvedValue(published(schema)), {
          allowedOrigins: ['https://ok.com'],
        }),
      )
        .get(ROUTE)
        .set(BFF_KEY_HEADER, RAW_KEY)
        .set('Origin', 'https://evil.com');

      expect(response.status).toBe(403);
      expect(response.body.error).toMatchObject({ type: 'origin_not_allowed', status: 403 });
    });
  });

  describe('when the path or method does not match', () => {
    it('should pass through to the next middleware', async () => {
      const fetchSchema = jest.fn().mockResolvedValue(published(schema));
      const { app } = makeRouteOnlyApp(fetchSchema);
      app.use(async ctx => {
        ctx.status = 418;
      });

      await expect(request(app.callback()).post(ROUTE)).resolves.toMatchObject({ status: 418 });
      await expect(request(app.callback()).get('/agent/v1/permissions')).resolves.toMatchObject({
        status: 418,
      });
    });
  });
});
