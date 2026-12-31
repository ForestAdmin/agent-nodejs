import { allOperators } from '@forestadmin/datasource-toolkit';

import { MAX_PAGE_LIMIT } from '../../src/data/request-schemas';
import {
  DOCUMENT_PATH,
  OPENAPI_VERSION,
  ROUTE_PREFIX,
  generateOpenApiDocument,
  serializeOpenApi,
} from '../../src/openapi/openapi-document';
import { OPENAPI_PATH } from '../../src/openapi/openapi-routes';
import { DISPLAY_HINT_FINALITY } from '../../src/permissions/build-permission-hints';

const document = generateOpenApiDocument('9.9.9', { hasAiQueryRoute: true });
const schemas = document.components?.schemas as Record<string, Record<string, unknown>>;

it('should title the document Forest Gateway API', () => {
  expect(document.info.title).toBe('Forest Gateway API');
});

it('should describe the security schemes as Gateway API credentials', () => {
  const schemes = document.components?.securitySchemes as Record<string, { description: string }>;

  expect(schemes.bffSession.description).toContain('the Gateway API session token');
  expect(schemes.bffApiKey.description).toContain('a Gateway API key');
  expect(schemes.bffSession.description).not.toContain('BFF');
  expect(schemes.bffApiKey.description).not.toContain('BFF');
});

it('should leave no product-noun BFF in the document outside env-var key names', () => {
  const withoutEnvKeys = JSON.stringify(document).replace(/BFF_[A-Z_]+/g, '');

  expect(withoutEnvKeys).not.toMatch(/\bBFF\b/);
});

type ResolvedResponse = {
  description: string;
  headers?: Record<string, unknown>;
  content?: Record<string, { schema: Record<string, unknown> }>;
};

const responseComponents = (document.components?.responses ?? {}) as unknown as Record<
  string,
  ResolvedResponse
>;

function responsesOf(
  path: string,
  method?: 'get' | 'post' | 'head',
): Record<string, ResolvedResponse> {
  const item = document.paths?.[path] as {
    post?: { responses: Record<string, unknown> };
    get?: { responses: Record<string, unknown> };
    head?: { responses: Record<string, unknown> };
  };
  const { responses } = (method ? item[method] : item.post ?? item.get) as {
    responses: Record<string, unknown>;
  };

  return Object.fromEntries(
    Object.entries(responses).map(([status, response]) => {
      const ref = (response as { $ref?: string }).$ref;
      const resolved = ref
        ? responseComponents[ref.replace('#/components/responses/', '')]
        : (response as ResolvedResponse);

      return [status, resolved];
    }),
  );
}

function listResponses(): Record<string, ResolvedResponse> {
  return responsesOf(`${ROUTE_PREFIX}/{collection}/list`);
}

const AI_QUERY_PATH = `${ROUTE_PREFIX}/ai/query`;

function permissionsParameters(): unknown[] {
  const permissions = document.paths?.[`${ROUTE_PREFIX}/permissions`] as {
    get: { parameters: unknown[] };
  };

  return permissions.get.parameters;
}

function dataOperations(): { security: unknown; responses: Record<string, unknown> }[] {
  return Object.entries(document.paths ?? {})
    .filter(([path]) => path !== AI_QUERY_PATH)
    .map(
      ([, path]) =>
        (path as { post?: { security: unknown; responses: Record<string, unknown> } }).post,
    )
    .filter(operation => operation !== undefined);
}

function leafOperators(): string[] {
  const leaf = schemas.ConditionTreeLeaf as {
    properties: { operator: { enum: string[] } };
  };

  return leaf.properties.operator.enum;
}

describe('generateOpenApiDocument', () => {
  describe('servers', () => {
    it('should publish the configured public URL as an absolute base URL', () => {
      expect(
        generateOpenApiDocument('9.9.9', { publicUrl: 'https://bff.example.com' }).servers,
      ).toEqual([
        { url: 'https://bff.example.com', description: expect.stringContaining('public base URL') },
      ]);
    });

    it('should fall back to a root-relative url with no template variable, which a generator cannot resolve', () => {
      const [server] = generateOpenApiDocument('9.9.9').servers ?? [];

      expect(server.url).toBe('/');
      expect(server.description).toContain('BFF_PUBLIC_URL');
      expect(server.variables).toBeUndefined();
    });

    it('should carry the mount prefix, so a generated client targets the right base url', () => {
      const [server] = generateOpenApiDocument('9.9.9', { basePath: '/bff' }).servers ?? [];

      expect(server.url).toBe('/bff');
    });

    it('should prefer the configured public URL over the mount prefix', () => {
      const [server] =
        generateOpenApiDocument('9.9.9', {
          publicUrl: 'https://bff.example.com',
          basePath: '/bff',
        }).servers ?? [];

      expect(server.url).toBe('https://bff.example.com');
    });

    it('should carry the public URL into the unfolded document too', () => {
      const unfolded = generateOpenApiDocument('9.9.9', {
        unfolding: { collections: [] },
        publicUrl: 'https://bff.example.com',
      });

      expect(unfolded.servers?.[0].url).toBe('https://bff.example.com');
    });
  });

  it('should emit OpenAPI 3.1.0 with the package version', () => {
    expect(document.openapi).toBe(OPENAPI_VERSION);
    expect(document.info.version).toBe('9.9.9');
  });

  it('should serve every path under the /agent prefix, which is what the auth chain covers', () => {
    const paths = Object.keys(document.paths ?? {});

    expect(paths).toHaveLength(10);
    expect(paths.every(path => path.startsWith('/agent/'))).toBe(true);
  });

  it('should document the served path of this very document, not a stale copy of it', () => {
    expect(DOCUMENT_PATH).toBe(OPENAPI_PATH);
  });

  it('should expose the six generic runtime routes plus the context, permissions, document and ai paths', () => {
    expect(Object.keys(document.paths ?? {}).sort()).toEqual([
      DOCUMENT_PATH,
      `${ROUTE_PREFIX}/ai/query`,
      `${ROUTE_PREFIX}/context`,
      `${ROUTE_PREFIX}/permissions`,
      `${ROUTE_PREFIX}/{collection}/actions/{action}/execute`,
      `${ROUTE_PREFIX}/{collection}/actions/{action}/form`,
      `${ROUTE_PREFIX}/{collection}/count`,
      `${ROUTE_PREFIX}/{collection}/list`,
      `${ROUTE_PREFIX}/{collection}/relations/{relation}/count`,
      `${ROUTE_PREFIX}/{collection}/relations/{relation}/list`,
    ]);
  });

  it('should declare every filter operator in PascalCase', () => {
    expect(leafOperators()).toEqual([...allOperators]);
  });

  it('should declare no snake_case operator, since a request in that casing is rejected', () => {
    expect(leafOperators().filter(operator => operator.includes('_'))).toEqual([]);
  });

  it('should require both field and operator on a filter leaf', () => {
    expect(schemas.ConditionTreeLeaf.required).toEqual(['field', 'operator']);
  });

  it('should make sort direction optional, since omitting it sorts ascending', () => {
    expect(schemas.SortClause.required).toEqual(['field']);
  });

  it('should publish the page.limit maximum the runtime enforces', () => {
    const page = schemas.Page as { properties?: Record<string, { maximum?: number }> };

    expect(page.properties?.limit?.maximum).toBe(MAX_PAGE_LIMIT);
  });

  it('should accept a parent id as a non-blank string or a number', () => {
    expect(schemas.ParentId.anyOf).toEqual([
      { type: 'string', pattern: '\\S' },
      { type: 'number' },
    ]);
  });

  it('should require the aggregator on a branch, since the agent 400s without it', () => {
    const tree = schemas.ConditionTree as { anyOf: Record<string, unknown>[] };
    const branch = tree.anyOf[1] as { required: string[] };

    expect(branch.required.sort()).toEqual(['aggregator', 'conditions']);
  });

  it('should describe the filter as a tree that nests itself', () => {
    const tree = schemas.ConditionTree as { anyOf: Record<string, unknown>[] };
    const branch = tree.anyOf[1] as {
      properties: { conditions: { items: { $ref: string } } };
    };

    expect(tree.anyOf[0]).toEqual({ $ref: '#/components/schemas/ConditionTreeLeaf' });
    expect(branch.properties.conditions.items.$ref).toBe('#/components/schemas/ConditionTree');
  });

  it('should pair a count with available and a null with deactivated, never the reverse', () => {
    const count = schemas.CountResponse as {
      anyOf: { properties: { count: unknown; countStatus: { enum: string[] } } }[];
    };

    expect(count.anyOf).toHaveLength(2);
    expect(count.anyOf[0].properties).toEqual({
      count: { type: 'number' },
      countStatus: { type: 'string', enum: ['available'] },
    });
    expect(count.anyOf[1].properties).toEqual({
      count: { type: 'null' },
      countStatus: { type: 'string', enum: ['deactivated'] },
    });
  });

  it('should pin the list count status to not_requested, since a list never carries a total', () => {
    const list = schemas.ListResponse as {
      properties: { meta: { properties: { countStatus: { enum: string[] } } } };
    };

    expect(list.properties.meta.properties.countStatus.enum).toEqual(['not_requested']);
  });

  it('should still define the session scheme, since OAuth authenticates the doc route itself', () => {
    expect(document.components?.securitySchemes).toEqual({
      bffSession: expect.objectContaining({ type: 'http', scheme: 'bearer' }),
      bffApiKey: expect.objectContaining({
        type: 'apiKey',
        in: 'header',
        name: 'X-Forest-Gateway-Key',
      }),
    });
  });

  it('should tell api-key callers the legacy X-Forest-Bff-Key header is still accepted', () => {
    const apiKeyScheme = document.components?.securitySchemes?.bffApiKey as {
      description?: string;
    };

    expect(apiKeyScheme.description).toContain('X-Forest-Bff-Key is still accepted');
  });

  it('should let both auth modes reach every data and action operation, as mode 1 mints an agent token', () => {
    const operations = dataOperations();

    expect(operations).toHaveLength(6);
    operations.forEach(operation => {
      expect(operation.security).toEqual([{ bffSession: [] }, { bffApiKey: [] }]);
    });
  });

  it('should keep the ai query relay on the session alone, the only credential it can forward', () => {
    const ai = (document.paths ?? {})[AI_QUERY_PATH] as { post: { security: unknown } };

    expect(ai.post.security).toEqual([{ bffSession: [] }]);
  });

  it('should let both auth modes reach the context contract, which is not caller-scoped', () => {
    const context = (document.paths ?? {})[`${ROUTE_PREFIX}/context`] as {
      get: { security: unknown };
    };

    expect(context.get.security).toEqual([{ bffSession: [] }, { bffApiKey: [] }]);
  });

  it('should say in the session scheme which routes accept it', () => {
    const session = (
      document.components?.securitySchemes as Record<string, { description: string }>
    ).bffSession;

    expect(session.description).toContain('Accepted on the context contract');
    expect(session.description).toContain('every data and action route');
  });

  it('should say in the api key scheme that allowedOrigins gates browsers only', () => {
    const apiKey = (document.components?.securitySchemes as Record<string, { description: string }>)
      .bffApiKey;

    expect(apiKey.description).toContain('restricts browser callers only');
    expect(apiKey.description).toContain('a request with no Origin at all');
    expect(apiKey.description).toContain('an empty Origin header counting as none');
    expect(apiKey.description).toContain('opaque Origin null is a present origin and is rejected');
  });

  it('should require a body where parentId or recordIds is mandatory', () => {
    const requiredByPath = Object.fromEntries(
      Object.entries(document.paths ?? {})
        .filter(([path]) => path !== AI_QUERY_PATH)
        .filter(([, item]) => (item as { post?: unknown }).post !== undefined)
        .map(([path, item]) => [
          path,
          (item as { post: { requestBody: { required?: boolean } } }).post.requestBody.required ===
            true,
        ]),
    );

    expect(requiredByPath).toEqual({
      [`${ROUTE_PREFIX}/{collection}/list`]: false,
      [`${ROUTE_PREFIX}/{collection}/count`]: false,
      [`${ROUTE_PREFIX}/{collection}/relations/{relation}/list`]: true,
      [`${ROUTE_PREFIX}/{collection}/relations/{relation}/count`]: true,
      [`${ROUTE_PREFIX}/{collection}/actions/{action}/form`]: true,
      [`${ROUTE_PREFIX}/{collection}/actions/{action}/execute`]: true,
    });
  });

  it('should document every error status a data route can return', () => {
    const list = document.paths?.[`${ROUTE_PREFIX}/{collection}/list`] as {
      post: { responses: Record<string, unknown> };
    };

    expect(Object.keys(list.post.responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '413',
      '415',
      '422',
      '429',
      '500',
      '501',
      '502',
      '503',
      '504',
    ]);
  });

  it('should document 502, which any agent transport failure returns', () => {
    dataOperations().forEach(operation => {
      expect(Object.keys(operation.responses)).toContain('502');
    });
  });

  it('should document 413, since the BFF caps the body at 16kb', () => {
    dataOperations().forEach(operation => {
      expect(Object.keys(operation.responses)).toContain('413');
    });
  });

  it('should declare 501 everywhere, since the agent stub returns it on every route', () => {
    dataOperations().forEach(operation => {
      expect(Object.keys(operation.responses)).toContain('501');
    });
  });

  it('should allow a messageless 501 body on execute, which the result mapper returns', () => {
    const execute = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/execute`);

    expect(execute['501'].content?.['application/json'].schema.anyOf).toEqual([
      { $ref: '#/components/schemas/ErrorResponse' },
      { $ref: '#/components/schemas/MessagelessErrorResponse' },
    ]);

    const messageless = schemas.MessagelessErrorResponse as {
      properties: { error: { required: string[] } };
    };

    expect(messageless.properties.error.required).toEqual(['type', 'status']);
  });

  it('should pin the error type on the openapi-disabled 404, which has a single cause', () => {
    const disabled = responseComponents.Error404OpenapiDisabled;

    expect(disabled.content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/OpenapiDisabledErrorResponse',
    });

    const schema = schemas.OpenapiDisabledErrorResponse as {
      properties: { error: { properties: Record<string, unknown>; required: string[] } };
    };

    expect(schema.properties.error.properties.type).toEqual({
      type: 'string',
      enum: ['openapi_disabled'],
    });
    expect(schema.properties.error.properties.status).toEqual({ type: 'number', enum: [404] });
    expect(schema.properties.error.required).toEqual(['type', 'status', 'message']);
    expect(Object.keys(schema.properties.error.properties)).toEqual(['type', 'status', 'message']);
  });

  it('should keep a plain error body for the 501 the agent stub returns on other routes', () => {
    expect(listResponses()['501'].content?.['application/json'].schema.$ref).toBe(
      '#/components/schemas/ErrorResponse',
    );
  });

  it('should share one response component per error status instead of inlining it per path', () => {
    const errors = dataOperations().flatMap(operation =>
      Object.entries(operation.responses).filter(([status]) => !status.startsWith('2')),
    );

    expect(errors).toHaveLength(78);
    errors.forEach(([, response]) => {
      expect(response).toEqual({ $ref: expect.stringContaining('#/components/responses/') });
    });
    expect(Object.keys(responseComponents).sort()).toEqual([
      'ApprovalRequested',
      'Error400',
      'Error400AiQuery',
      'Error401',
      'Error401AiQuery',
      'Error403',
      'Error403AiQuery',
      'Error404',
      'Error404OpenapiDisabled',
      'Error413',
      'Error413AiQuery',
      'Error415',
      'Error415AiQuery',
      'Error422',
      'Error429',
      'Error429AiQuery',
      'Error500',
      'Error500AiQuery',
      'Error501',
      'Error502',
      'Error502AiQuery',
      'Error503',
      'Error503AiQuery',
      'Error504',
      'Error504AiQuery',
      'ErrorDefaultAiQuery',
      'UnsupportedActionResult',
    ]);
  });

  it('should document 504 on every data route, since an agent timeout is not a network error', () => {
    dataOperations().forEach(operation => {
      expect((operation.responses as Record<string, { $ref: string }>)['504'].$ref).toBe(
        '#/components/responses/Error504',
      );
    });
  });

  it('should keep the ai query body limit and timeout components out of every data route', () => {
    const refs = dataOperations().flatMap(operation =>
      Object.values(operation.responses as Record<string, { $ref?: string }>).map(
        response => response.$ref,
      ),
    );
    const aiOperation = (document.paths ?? {})[AI_QUERY_PATH] as {
      post: { responses: Record<string, { $ref: string }> };
    };

    expect(refs).not.toContain('#/components/responses/Error504AiQuery');
    expect(refs).not.toContain('#/components/responses/Error413AiQuery');
    expect(aiOperation.post.responses['413'].$ref).toContain('Error413AiQuery');
    expect(aiOperation.post.responses['504'].$ref).toContain('Error504AiQuery');
  });

  it('should leave every ai query status below 500 free-form, since the upstream body is relayed unchanged', () => {
    const responses = responsesOf(AI_QUERY_PATH);

    ['400', '401', '403', '413', '415', '429'].forEach(status => {
      expect(responses[status].content?.['application/json'].schema).toEqual({});
    });
  });

  it('should pin every ai query status of 500 and above to the bff error envelope', () => {
    const responses = responsesOf(AI_QUERY_PATH);

    ['500', '502', '503', '504'].forEach(status => {
      expect(responses[status].content?.['application/json'].schema).toEqual({
        $ref: '#/components/schemas/ErrorResponse',
      });
    });
  });

  it('should document a default ai query response, since the upstream can answer an undocumented status', () => {
    const { default: fallback } = responsesOf(AI_QUERY_PATH);

    expect(fallback.content?.['application/json'].schema).toEqual({});
    expect(fallback.description).toContain('relayed unchanged when it was JSON');
    expect(fallback.description).toContain('replaced by the Gateway API');
    expect(fallback.description).toContain(
      'below 400 that carries no JSON body is reported as 502',
    );
  });

  it('should never describe the agent on the ai query path, which never reaches an agent', () => {
    const descriptions = Object.values(responsesOf(AI_QUERY_PATH)).map(
      response => response.description,
    );

    expect(descriptions.filter(description => description.includes('the agent'))).toEqual([]);
  });

  it('should declare the timezone header as a parameter, not only in prose', () => {
    const header = (
      document.components?.parameters as Record<
        string,
        { name: string; in: string; required?: boolean }
      >
    ).XForestTimezone;

    expect(header).toEqual(
      expect.objectContaining({ name: 'X-Forest-Timezone', in: 'header', required: false }),
    );
  });

  it('should share the timezone header as one parameter component instead of per path', () => {
    const parameters = Object.values(document.paths ?? {}).flatMap(
      path => (path as { post?: { parameters: unknown[] } }).post?.parameters ?? [],
    );

    expect(parameters).toContainEqual({ $ref: '#/components/parameters/XForestTimezone' });
  });

  it('should declare the end-user header on every route but the AI relay, which refuses a key', () => {
    const reference = { $ref: '#/components/parameters/XForestEndUser' };
    const operations = Object.entries(document.paths ?? {}).flatMap(([path, methods]) =>
      Object.entries(methods as Record<string, { parameters?: unknown[] }>).map(
        ([method, { parameters = [] }]) => ({
          name: `${method} ${path}`,
          declared: parameters.some(
            parameter => JSON.stringify(parameter) === JSON.stringify(reference),
          ),
        }),
      ),
    );

    expect(document.components?.parameters).toMatchObject({
      XForestEndUser: { name: 'X-Forest-End-User', in: 'header', required: false },
    });
    expect(operations.filter(({ declared }) => !declared).map(({ name }) => name)).toEqual([
      `post ${AI_QUERY_PATH}`,
    ]);
  });

  it('should describe an invalid filter operator under 400, the status it actually returns', () => {
    const list = listResponses();

    expect(list['400'].description).toContain('invalid filter operator');
    expect(list['422'].description).not.toContain('operator');
  });

  it('should reject every non-JSON body with 415, form-urlencoded included', () => {
    const list = listResponses();

    expect(list['415'].description).toContain('form-urlencoded');
    expect(list['415'].description).toContain('415');
    expect(document.info.description).toContain('415');
    expect(document.info.description).not.toContain('silently');
  });

  it('should name the 403s the BFF itself emits, not only the agent passthrough', () => {
    const list = listResponses();

    expect(list['403'].description).toContain('Forest identity');
    expect(list['403'].description).toContain('plan_feature_missing');
  });

  it('should warn that a missing timezone is a 400 when no default is configured', () => {
    expect(listResponses()['400'].description).toContain('missing or invalid timezone');
    expect(document.info.description).toContain('missing_timezone');
  });

  it('should accept a timezone on an action body, which the middleware reads there too', () => {
    expect(Object.keys(schemas.ActionRequest.properties as object)).toContain('timezone');
  });

  it('should name both 429 causes, since a saturation 429 blames a caller that exceeded nothing', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);

    expect(list['429'].description).toContain('exceeded its per-window budget');
    expect(list['429'].description).toContain('the limiter is saturated');
  });

  it('should distinguish the two 429 causes through details.cause, not message text', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);

    expect(list['429'].description).toContain('`details.cause`');
    expect(list['429'].description).toContain('`limit_exceeded`');
    expect(list['429'].description).toContain('`limiter_saturated`');
    expect(list['429'].description).not.toContain('message distinguishes');
  });

  it('should warn that a relayed agent 429 carries neither cause nor Retry-After', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);

    expect(list['429'].description).toContain('carries neither `cause` nor Retry-After');
  });

  it('should call the saturation Retry-After a lower bound, not the caller own window', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);
    const header = list['429'].headers?.['Retry-After'] as { description: string };

    expect(header.description).toContain('lower bound');
    expect(header.description).toContain('earliest reset among the identities');
  });

  it('should publish the blank-timezone rejection in the schema, not only at runtime', () => {
    expect(schemas.Timezone).toEqual(expect.objectContaining({ type: 'string', pattern: '\\S' }));
  });

  it('should declare Retry-After on 503 and on 429, the two statuses that set it', () => {
    const list = listResponses();

    expect(Object.keys(list['503'].headers ?? {})).toEqual(['Retry-After']);
    expect(Object.keys(list['429'].headers ?? {})).toEqual(['Retry-After']);
  });

  it('should describe the Retry-After on 429 as the BFF rate-limit window reset', () => {
    const list = listResponses();
    const header = (list['429'].headers ?? {}) as {
      'Retry-After'?: { description?: string };
    };

    expect(header['Retry-After']?.description).toContain('rate-limit');
    expect(header['Retry-After']?.description).not.toContain('could not be resolved');
  });

  it('should credit the Gateway API itself with the 429, not only the agent', () => {
    expect(listResponses()['429'].description).toContain('Gateway API rate-limited');
  });

  it('should declare the 429 on the context route, which the same limiter answers', () => {
    const context = responsesOf(`${ROUTE_PREFIX}/context`);

    expect(context['429'].description).toContain('Gateway API rate-limited');
    expect(Object.keys(context['429'].headers ?? {})).toEqual(['Retry-After']);
  });

  it('should also set Retry-After on the AI query 429, which the same limiter answers', () => {
    const ai = responsesOf(`${ROUTE_PREFIX}/ai/query`);
    const header = (ai['429'].headers ?? {}) as {
      'Retry-After'?: { description?: string };
    };

    expect(Object.keys(ai['429'].headers ?? {})).toEqual(['Retry-After']);
    expect(ai['429'].description).toContain('Gateway API rate-limited');
    expect(header['Retry-After']?.description).toContain('rate-limit');
  });

  it('should give every response a description, which the OpenAPI struct rule requires', () => {
    const responses = Object.keys(document.paths ?? {}).flatMap(path =>
      Object.values(responsesOf(path)),
    );

    expect(responses.length).toBeGreaterThan(0);
    responses.forEach(response => expect(typeof response.description).toBe('string'));
  });

  it('should require recordIds on an action, since the middleware rejects a missing array', () => {
    expect(schemas.ActionRequest.required).toEqual(['recordIds']);
  });

  it('should close the action body, since the middleware rejects an unknown key', () => {
    expect(schemas.ActionRequest.additionalProperties).toBe(false);
  });

  it('should type a primary key value as a string or a number, matching the record mapper', () => {
    const meta = schemas.ForestRecordMeta as {
      properties: { primaryKey: { additionalProperties: { anyOf: unknown[] } } };
    };

    expect(meta.properties.primaryKey.additionalProperties.anyOf).toEqual([
      { type: 'string' },
      { type: 'number' },
    ]);
  });

  it('should document the permission hints path, which a client needs to gray out its buttons', () => {
    const permissions = (document.paths ?? {})[`${ROUTE_PREFIX}/permissions`] as {
      get: {
        security: unknown;
        parameters: unknown[];
        responses: Record<string, { content: Record<string, { schema: { $ref: string } }> }>;
      };
    };

    expect(permissions.get.security).toEqual([{ bffSession: [] }, { bffApiKey: [] }]);
    expect(permissions.get.responses['200'].content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/PermissionHints',
    });
  });

  it('should say the agent enforces first by default, and when its event stream is cut it does not', () => {
    const { description } = (
      document.paths?.[`${ROUTE_PREFIX}/permissions`] as { get: { description: string } }
    ).get;

    expect(description).toContain('`instantCacheRefresh` by default');
    expect(description).toContain('enforces the new permission while these hints are still stale');
    expect(description).toContain('freshness rides on the Forest event stream');
    expect(description).toContain('the hints are then the fresher of the two');
    expect(description).toContain('`permissionsCacheDurationInSeconds`');
    expect(description).toContain('60-second floor');
    expect(description).toContain('only a REVOKED one lingers agent-side');
    expect(description).toContain('the AI-query relay where it is published');
    expect(description).not.toContain('Like every route under');
  });

  it('should warn that a development environment reports every crud right true', () => {
    const crud = schemas.CrudHints as { description: string };

    expect(crud.description).toContain('development environment all six are true');
  });

  it('should promise Retry-After on exactly two of the three 503 types the hints route answers', () => {
    const { description } = (
      document.paths?.[`${ROUTE_PREFIX}/permissions`] as { get: { description: string } }
    ).get;

    expect(description).toContain(
      '`permissions_unavailable` or `key_resolution_unavailable`, which always carry Retry-After',
    );
    expect(description).toContain('`schema_unavailable`, which does not');
  });

  it('should declare the collections query filter, the only way to narrow the hints', () => {
    const parameters = permissionsParameters();
    const collections = parameters.find(
      parameter => (parameter as { name?: string }).name === 'collections',
    ) as { in: string; required?: boolean; description: string; schema: { anyOf?: unknown[] } };

    expect(collections.in).toBe('query');
    expect(collections.required).toBeFalsy();
    expect(collections.description).toContain('Comma-separated');
    expect(collections.description).toContain('repeatable');
    expect(collections.schema.anyOf).toEqual([
      { type: 'string' },
      { type: 'array', items: { type: 'string' } },
    ]);
    expect(collections.description).toContain('dropped silently');
  });

  it('should declare the timezone header on the hints path, which 400s without it on some deployments', () => {
    expect(permissionsParameters()).toContainEqual({
      $ref: '#/components/parameters/XForestTimezone',
    });
  });

  it('should say the hints are display advice, never an authorization decision', () => {
    const hints = schemas.PermissionHints as { description: string };

    expect(hints.description).toContain('display hints only');
    expect(hints.description).toContain('Never an authorization decision');
  });

  it('should pin the action finality to display_hint, the value the builder always sets', () => {
    const action = schemas.ActionHints as {
      properties: { finality: { enum: string[] } };
    };

    expect(action.properties.finality.enum).toEqual([DISPLAY_HINT_FINALITY]);
  });

  it('should document the permissions 503 as retryable, since it carries Retry-After', () => {
    const responses = responsesOf(`${ROUTE_PREFIX}/permissions`);

    expect(Object.keys(responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '429',
      '500',
      '501',
      '503',
    ]);
    expect(responses['503'].headers).toEqual(
      expect.objectContaining({ 'Retry-After': expect.anything() }),
    );
    expect(responses['429'].headers).toEqual(
      expect.objectContaining({ 'Retry-After': expect.anything() }),
    );
  });

  it('should self-document the document path, so a consumer can re-fetch the contract', () => {
    const responses = responsesOf(DOCUMENT_PATH);

    expect(Object.keys(responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ]);
    expect(responses['404'].description).toContain('openapi_disabled');
    expect(responses['404'].description).not.toContain('Unknown collection');
  });

  it('should keep the document path behind both credentials, like the schema it describes', () => {
    const path = (document.paths ?? {})[DOCUMENT_PATH] as {
      get: { security: unknown; description: string };
    };

    expect(path.get.security).toEqual([{ bffSession: [] }, { bffApiKey: [] }]);
    expect(path.get.description).toContain('`HEAD` is served identically');
  });

  it('should name the AI-query relay as the one route an API key cannot reach', () => {
    const path = (document.paths ?? {})[DOCUMENT_PATH] as { get: { description: string } };
    const ai = (document.paths ?? {})[AI_QUERY_PATH] as { post: { security: unknown } };

    expect(ai.post.security).toEqual([{ bffSession: [] }]);
    expect(path.get.description).toContain(
      'the AI-query relay, where it is published, is the one exception',
    );
    expect(path.get.description).not.toContain('the same credentials as every other');
  });

  it('should document HEAD on the document path, so a generated client can probe before fetching', () => {
    const path = (document.paths ?? {})[DOCUMENT_PATH] as {
      head: {
        operationId: string;
        security: unknown;
        responses: Record<string, { $ref?: string; description?: string; content?: unknown }>;
      };
    };

    expect(path.head.operationId).toBe('headOpenApiDocument');
    expect(path.head.security).toEqual([{ bffSession: [] }, { bffApiKey: [] }]);
    expect(Object.keys(path.head.responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '404',
      '429',
      '500',
      '503',
    ]);
    expect(path.head.responses['200'].content).toBeUndefined();
    expect(path.head.responses['200'].description).toContain('no body');
  });

  it('should answer HEAD with the same statuses, wording and headers as GET, minus the bodies', () => {
    const head = responsesOf(DOCUMENT_PATH, 'head');
    const get = responsesOf(DOCUMENT_PATH);

    ['400', '401', '403', '429', '500', '503'].forEach(status => {
      expect(head[status].content).toBeUndefined();
      expect(head[status].description).toBe(get[status].description);
      expect(head[status].headers).toEqual(get[status].headers);
    });

    expect(head['404'].content).toBeUndefined();
    expect(head['404'].description).toContain('`BFF_OPENAPI_ENABLED=false`');
    expect(head['404'].description).not.toContain('typed `openapi_disabled`');
  });

  it('should tell a HEAD caller to read the status rather than the type it cannot see', () => {
    const path = (document.paths ?? {})[DOCUMENT_PATH] as { head: { description: string } };

    expect(path.head.description).toContain('The six error statuses below reuse the GET wording');
    expect(path.head.description).toContain('read the status, not the type');
    expect(path.head.description).toContain('The 200 and the 404 carry their own');
    expect(path.head.description).not.toContain('Every status below reuses');
  });

  it('should say which live routes it deliberately leaves out, since a consumer cannot guess', () => {
    expect(Object.keys(document.paths ?? {})).not.toContain('/health');
    expect(document.info.description).toContain('deliberately absent');
    expect(document.info.description).toContain('`/health` probe (`GET` and `HEAD`)');
    expect(document.info.description).toContain('/oauth/*');
    expect(document.info.description).toContain('`/docs` viewer');
    expect(document.info.description).toContain('`redoc.standalone.js` bundle');
    expect(document.info.description).toContain('The package README documents all three');
  });

  it('should carry the package license, which the OpenAPI recommended ruleset requires', () => {
    expect(document.info.license).toEqual({
      name: 'Apache-2.0',
      url: 'https://www.apache.org/licenses/LICENSE-2.0.html',
    });
  });
});

describe('the closed request bodies', () => {
  it.each([
    ['ListRequest'],
    ['CountRequest'],
    ['RelationListRequest'],
    ['RelationCountRequest'],
    ['SortClause'],
    ['Page'],
  ])('should forbid an undeclared key on %s', name => {
    expect(schemas[name].additionalProperties).toBe(false);
  });

  it('should forbid an undeclared key on both shapes of a condition tree node', () => {
    const { anyOf } = schemas.ConditionTree as unknown as { anyOf: unknown[] };
    const [leaf, branch] = anyOf;

    expect(leaf).toEqual({ $ref: '#/components/schemas/ConditionTreeLeaf' });
    expect(branch).toEqual(expect.objectContaining({ additionalProperties: false }));
    expect(schemas.ConditionTreeLeaf.additionalProperties).toBe(false);
  });

  it('should publish the empty filter the runtime accepts, so a client can send it', () => {
    const { anyOf } = schemas.ConditionTree as unknown as { anyOf: Record<string, unknown>[] };

    expect(anyOf).toContainEqual(
      expect.objectContaining({ type: 'object', additionalProperties: false, properties: {} }),
    );
  });

  it.each([['RelationListRequest'], ['RelationCountRequest']])(
    'should publish %s flat rather than as an allOf of a closed base',
    name => {
      expect(schemas[name].allOf).toBeUndefined();
      expect(
        (schemas[name] as { properties: Record<string, unknown> }).properties.parentId,
      ).toEqual({ $ref: '#/components/schemas/ParentId' });
    },
  );
});

describe('the documented ai query path', () => {
  it('should say a non-json body is rejected here, matching the 415 the guard raises', () => {
    const { description } = document.paths[`${ROUTE_PREFIX}/ai/query`].post as {
      description: string;
    };

    expect(description).toContain('rejected with 415 before the relay');
    expect(description).not.toContain('relayed as {}');
  });
});

describe('the documented action responses', () => {
  it('should type the form 200 response rather than leave it free-form', () => {
    const form = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/form`);

    expect(form['200'].content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ActionFormResponse',
    });
  });

  it('should type the execute 200 response as the discriminated result union', () => {
    const execute = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/execute`);

    expect(execute['200'].content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ActionResult',
    });
  });

  it('should carry a field type that is a string or the one-element list form, verbatim from the agent', () => {
    const field = schemas.ActionFormResponseField as unknown as {
      properties: { type: { anyOf: unknown[] } };
    };

    expect(field.properties.type.anyOf).toEqual([
      { type: 'string' },
      { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1 },
    ]);
  });

  it('should require exactly the keys the form mappers always assign', () => {
    const field = schemas.ActionFormResponseField as { required: string[] };
    const form = schemas.ActionFormResponse as { required: string[] };

    expect([...field.required].sort()).toEqual(['isRequired', 'name', 'type']);
    expect([...form.required].sort()).toEqual([
      'canExecute',
      'fields',
      'invalidValues',
      'layout',
      'requiredFields',
      'skippedFields',
    ]);
  });

  it('should leave value unconstrained, since an unresolved one is absent from the body', () => {
    const field = schemas.ActionFormResponseField as unknown as { properties: { value: unknown } };

    expect(field.properties.value).toEqual({});
  });

  it('should type enumValues as a string list or null, null when the agent declares none', () => {
    const field = schemas.ActionFormResponseField as unknown as {
      properties: { enumValues: { anyOf: unknown[] } };
    };

    expect(field.properties.enumValues.anyOf).toEqual([
      { type: 'array', items: { type: 'string' } },
      { type: 'null' },
    ]);
  });

  it('should say enumValues also lists the option values of a static String dropdown', () => {
    const field = schemas.ActionFormResponseField as { description: string };

    expect(field.description).toContain('String field with a dropdown widget of static options');
  });

  it('should say the static dropdown choices are advisory and leave out a null option', () => {
    const field = schemas.ActionFormResponseField as { description: string };

    expect(field.description).toContain('The Gateway does not reject another value there');
    expect(field.description).toContain('An option whose value is null is left out');
  });

  it('should type enumLabels as an optional string list', () => {
    const field = schemas.ActionFormResponseField as unknown as {
      properties: { enumLabels: unknown };
      required: string[];
    };

    expect(field.properties.enumLabels).toEqual({ type: 'array', items: { type: 'string' } });
    expect(field.required).not.toContain('enumLabels');
  });

  it('should type the file picker limits as optional properties', () => {
    const field = schemas.ActionFormResponseField as unknown as {
      properties: Record<string, unknown>;
      required: string[];
    };

    expect(field.properties).toMatchObject({
      maxSizeMb: { type: 'number' },
      extensions: { type: 'array', items: { type: 'string' } },
      maxCount: { type: 'number' },
    });
    ['maxSizeMb', 'extensions', 'maxCount'].forEach(limit => {
      expect(field.required).not.toContain(limit);
    });
  });

  it('should say a file is submitted as a data URI', () => {
    const field = schemas.ActionFormResponseField as { description: string };

    expect(field.description).toContain('The value to submit on a `File` field is a data URI');
  });

  it('should say a v1 file input is a File in the form and a String in the context', () => {
    const field = schemas.ActionFormResponseField as { description: string };

    expect(field.description).toContain('A v1 agent declares its file inputs as `String`');
    expect(field.description).toContain('`/agent/v1/context` keeps the declared type');
  });

  it('should say invalidated names relations, not collections', () => {
    const success = schemas.ActionResultSuccess as { description: string };

    expect(success.description).toContain('names the relations of the acted-on collection');
    expect(success.description).not.toContain('lists the collections');
  });

  it('should say a null value counts as missing for canExecute, like an absent one', () => {
    const form = schemas.ActionFormResponse as { description: string };

    expect(form.description).toContain('a null or absent value counts as missing');
  });

  it('should say a null success message means the agent omitted success entirely', () => {
    const success = schemas.ActionResultSuccess as { description: string };

    expect(success.description).toContain('an agent-nodejs success with no message serializes');
    expect(success.description).toContain('null means the agent omitted `success` entirely');
  });

  it('should warn that the action_error details html is untrusted, like the success html', () => {
    const error = schemas.ErrorResponse as { description: string };

    expect(error.description).toContain('`{ html }` on action_error');
    expect(error.description).toContain('sanitize it before rendering');
  });

  it('should say the action_error details are conditional on the agent supplying them', () => {
    const error = schemas.ErrorResponse as { description: string };

    expect(error.description).toContain('when the agent supplies it, `{ html }` on action_error');
    expect(error.description).not.toContain('action_requires_approval');
  });

  it('should answer 202 with the filed approval request when the action needs an approval', () => {
    const execute = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/execute`);

    expect(execute['202'].content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ActionApprovalRequested',
    });
    expect(schemas.ActionApprovalRequested).toMatchObject({
      properties: {
        type: { type: 'string', enum: ['approval_requested'] },
        approvalRequest: { properties: { id: { type: 'string' } }, required: ['id'] },
      },
      required: ['type', 'approvalRequest'],
    });
  });

  it('should leave 202 off the form, which never files an approval request', () => {
    const form = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/form`);

    expect(Object.keys(form)).not.toContain('202');
  });

  it('should accept the approval request message as an optional string in the action body', () => {
    const properties = schemas.ActionRequest.properties as Record<string, unknown>;

    expect(properties.approvalRequestMessage).toEqual({ type: 'string' });
    expect(schemas.ActionRequest.required).toEqual(['recordIds']);
    expect(schemas.ActionRequest.description).toContain(
      '`approvalRequestMessage` becomes the comment',
    );
  });

  it('should name the approval request that could not be filed among the 503 causes', () => {
    const execute = responsesOf(`${ROUTE_PREFIX}/{collection}/actions/{action}/execute`);

    expect(execute['503'].description).toContain('(type approval_request_failed)');
    expect(execute['503'].description).toContain('filed but came back without its id');
  });

  it('should splice the untrusted-html note into a well-formed sentence', () => {
    const error = schemas.ErrorResponse as { description: string };

    expect(error.description).toContain(
      '(stored/reflected XSS risk), exactly like the execute success html',
    );
  });

  it('should discriminate the result union on type with exactly the three 200 branches', () => {
    const result = schemas.ActionResult as unknown as {
      oneOf: { $ref: string }[];
      discriminator: { propertyName: string; mapping: Record<string, string> };
    };

    expect(result.oneOf).toEqual([
      { $ref: '#/components/schemas/ActionResultSuccess' },
      { $ref: '#/components/schemas/ActionResultWebhook' },
      { $ref: '#/components/schemas/ActionResultRedirect' },
    ]);
    expect(result.discriminator.propertyName).toBe('type');
    expect(result.discriminator.mapping).toEqual({
      success: '#/components/schemas/ActionResultSuccess',
      webhook: '#/components/schemas/ActionResultWebhook',
      redirect: '#/components/schemas/ActionResultRedirect',
    });
  });

  it('should require the nullable message and html on success, which the mapper always assigns', () => {
    const success = schemas.ActionResultSuccess as unknown as {
      properties: { message: { anyOf: unknown[] }; html: { anyOf: unknown[] } };
      required: string[];
    };

    expect(success.properties.message.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
    expect(success.properties.html.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
    expect([...success.required].sort()).toEqual(['html', 'invalidated', 'message', 'type']);
  });

  it('should mark the webhook headers and body optional, which the agent payload can omit', () => {
    const webhook = schemas.ActionResultWebhook as unknown as {
      properties: { headers: unknown; body: unknown };
      required: string[];
    };

    expect(webhook.properties.headers).toEqual({});
    expect(webhook.properties.body).toEqual({});
    expect([...webhook.required].sort()).toEqual(['method', 'type', 'url']);
  });

  it('should require the redirect path', () => {
    const redirect = schemas.ActionResultRedirect as { required: string[] };

    expect([...redirect.required].sort()).toEqual(['path', 'type']);
  });

  it('should carry the untrusted-html warning on success.html (PRD-1095)', () => {
    const success = schemas.ActionResultSuccess as unknown as {
      properties: { html: { description: string } };
    };

    expect(success.properties.html.description).toContain('Untrusted HTML');
    expect(success.properties.html.description).toContain('sanitize');
  });
});

describe('the documented search inputs', () => {
  function propertiesOf(name: string): Record<string, { $ref?: string }> {
    return (schemas[name] as { properties: Record<string, { $ref?: string }> }).properties;
  }

  // Walks a schema's `allOf` refs into the components it points at, so a relation body is checked
  // on the properties a client actually resolves rather than on the fact that zod extended it.
  function resolvedPropertiesOf(name: string): Record<string, { $ref?: string }> {
    const schema = schemas[name] as {
      properties?: Record<string, { $ref?: string }>;
      allOf?: Array<{ $ref?: string; properties?: Record<string, { $ref?: string }> }>;
    };

    let resolved: Record<string, { $ref?: string }> = { ...(schema.properties ?? {}) };

    for (const entry of schema.allOf ?? []) {
      const inherited = entry.$ref
        ? resolvedPropertiesOf(entry.$ref.replace('#/components/schemas/', ''))
        : entry.properties ?? {};

      resolved = { ...resolved, ...inherited };
    }

    return resolved;
  }

  it.each([['ListRequest'], ['CountRequest']])('should expose search on %s', name => {
    expect(propertiesOf(name).search).toEqual({ $ref: '#/components/schemas/Search' });
    expect(propertiesOf(name).searchExtended).toEqual({
      $ref: '#/components/schemas/SearchExtended',
    });
  });

  it.each([['RelationListRequest'], ['RelationCountRequest']])(
    'should resolve the search inputs on %s, which shares the parsers and builders',
    name => {
      expect(resolvedPropertiesOf(name).search).toEqual({ $ref: '#/components/schemas/Search' });
      expect(resolvedPropertiesOf(name).searchExtended).toEqual({
        $ref: '#/components/schemas/SearchExtended',
      });
    },
  );

  it('should say a blank search is treated as absent rather than rejected', () => {
    expect(schemas.Search.description).toContain('treated as absent');
  });

  it('should say a non-searchable collection is answered by the agent, not the BFF', () => {
    expect(schemas.Search.description).toContain('Collection is not searchable');
  });

  it('should say searchExtended alone changes nothing', () => {
    expect(schemas.SearchExtended.description).toContain('without `search` it is ignored');
  });

  it('should document that a search query reaches a relation without searchExtended', () => {
    expect(schemas.Search.description).toContain('`relation.column:value`');
    expect(schemas.Search.description).toContain('with no `searchExtended`');
  });

  it('should warn that a search query escapes the relation-path rejection', () => {
    expect(schemas.Search.description).toContain('relation_field_not_supported');
  });

  it('should warn that a search query can filter on a collection the BFF does not expose', () => {
    expect(schemas.Search.description).toContain('does not expose');
  });
});

describe('the documented pagination inputs', () => {
  it('should publish the default page applied when page is absent', () => {
    expect(schemas.Page.description).toContain('the object itself is optional');
    expect(schemas.Page.description).toContain('the first page (offset 0)');
    expect(schemas.Page.description).toContain('a limit of 15 records on the Node agent');
    expect(schemas.Page.description).toContain('silently missing');
  });

  it('should require both limit and offset once page is sent', () => {
    expect(schemas.Page.required).toEqual(['limit', 'offset']);
  });

  it('should warn on the response that a page-less list is one page, not the collection', () => {
    expect(schemas.ListResponse.description).toContain('not guaranteed to be the whole collection');
    expect(schemas.ListResponse.description).toContain('up to 15 records from the start');
    expect(schemas.ListResponse.description).toContain('probably truncated');
  });
});

describe('the documented transport failures', () => {
  it('should split 502 and 504 by cause, since they mean different failures', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);

    expect(list['502'].description).toContain('refused the connection');
    expect(list['502'].description).toContain('rather than running out of time');
    expect(list['502'].description).toContain('connection reset mid-flight');
  });

  it('should say the 504 deadline starts with the request, and where that stops holding', () => {
    const list = responsesOf(`${ROUTE_PREFIX}/{collection}/list`);

    expect(list['504'].description).toContain('BFF_AGENT_TIMEOUT_MS');
    expect(list['504'].description).toContain('armed when the request starts');
    expect(list['504'].description).toContain('past the OS connect timeout and that case reverts');
  });
});

describe('serializeOpenApi', () => {
  it('should produce indented JSON that parses back to the same document', () => {
    const serialized = serializeOpenApi(document);

    expect(serialized).toContain('\n  ');
    expect(JSON.parse(serialized)).toEqual(JSON.parse(JSON.stringify(document)));
  });
});
