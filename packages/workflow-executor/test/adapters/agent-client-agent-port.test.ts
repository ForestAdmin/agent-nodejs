/* eslint-disable max-classes-per-file */
import type { StepUser } from '../../src/types/execution-context';

import {
  AgentHttpError,
  ActionRequiresApprovalError as ClientApprovalError,
  ApprovalRequestCreationError as ClientApprovalRequestCreationError,
  ActionFormValidationError as ClientFormValidationError,
  UnknownActionFieldError as ClientUnknownActionFieldError,
  createRemoteAgentClient,
} from '@forestadmin/agent-client';
import describeActionForm from '@forestadmin/agent-client/dist/action-fields/form-description';
import { ActivityLogBlockedError } from '@forestadmin/forestadmin-client';
import jsonwebtoken from 'jsonwebtoken';

import AgentClientAgentPort from '../../src/adapters/agent-client-agent-port';
import {
  ActionFormValidationError,
  ActionMayHaveRunError,
  ActionRequiresApprovalError,
  ActivityLogCreationError,
  AgentPortError,
  AgentProbeError,
  ApprovalRequestCreationError,
  RecordIdSerializationError,
  RecordNotFoundError,
} from '../../src/errors';
import SchemaCache from '../../src/schema-cache';

jest.mock('@forestadmin/agent-client', () => {
  // Semantic action errors agent-client throws from execute(); real classes so the adapter's
  // `instanceof` checks match errors built by these tests.
  class MockActionRequiresApprovalError extends Error {
    constructor(message: string, public readonly roleIdsAllowedToApprove?: number[]) {
      super(message);
      this.name = 'ActionRequiresApprovalError';
    }
  }

  class MockUnknownActionFieldError extends Error {
    constructor(fieldName: string) {
      super(`Field "${fieldName}" does not exist in this form`);
      this.name = 'UnknownActionFieldError';
    }
  }

  class MockApprovalRequestCreationError extends Error {
    constructor(public readonly cause?: unknown) {
      super('The approval request could not be created.');
      this.name = 'ApprovalRequestCreationError';
    }
  }

  return {
    AgentCallError: jest.requireActual('@forestadmin/agent-client').AgentCallError,
    AgentHttpError: jest.requireActual('@forestadmin/agent-client').AgentHttpError,
    RecordNotFoundError: jest.requireActual('@forestadmin/agent-client').RecordNotFoundError,
    ActionOutcomeUnknownError: jest.requireActual('@forestadmin/agent-client')
      .ActionOutcomeUnknownError,
    ActionRequiresApprovalError: MockActionRequiresApprovalError,
    ActionFormValidationError: jest.requireActual('@forestadmin/agent-client')
      .ActionFormValidationError,
    ActionValuesNotExecutableError: jest.requireActual('@forestadmin/agent-client')
      .ActionValuesNotExecutableError,
    ApprovalRequestCreationError: MockApprovalRequestCreationError,
    UnknownActionFieldError: MockUnknownActionFieldError,
    createRemoteAgentClient: jest.fn(),
    toAgentTokenClaims: jest.requireActual('@forestadmin/agent-client').toAgentTokenClaims,
    isApprovalRequested: jest.requireActual('@forestadmin/agent-client').isApprovalRequested,
    schemaHelpers: jest.requireActual('@forestadmin/agent-client').schemaHelpers,
    serializeRecordId: jest.requireActual('@forestadmin/agent-client').serializeRecordId,
    deserializeRecordId: jest.requireActual('@forestadmin/agent-client').deserializeRecordId,
  };
});

const mockedCreateRemoteAgentClient = createRemoteAgentClient as jest.MockedFunction<
  typeof createRemoteAgentClient
>;

function createMockClient() {
  const mockAction = {
    execute: jest.fn(),
    getFields: jest.fn().mockReturnValue([]),
    setFields: jest.fn().mockResolvedValue(undefined),
    tryToSetFields: jest.fn().mockResolvedValue([]),
    getEnumField: jest.fn(),
    describeForm: (overrides?: Record<string, unknown>) =>
      describeActionForm(mockAction as never, overrides),
  };
  const mockRelation = { list: jest.fn(), target: jest.fn(), get: jest.fn() };
  const mockCollection = {
    list: jest.fn(),
    getOne: jest.fn(),
    update: jest.fn(),
    relation: jest.fn().mockReturnValue(mockRelation),
    action: jest.fn(),
  };
  const mockLoad = jest.fn().mockResolvedValue(mockAction);
  mockCollection.action.mockImplementation(() => mockLoad());

  const client = {
    collection: jest.fn().mockReturnValue(mockCollection),
  };

  return { client, mockCollection, mockRelation, mockAction, mockLoad };
}

describe('AgentClientAgentPort', () => {
  let mockCollection: ReturnType<typeof createMockClient>['mockCollection'];
  let mockRelation: ReturnType<typeof createMockClient>['mockRelation'];
  let mockAction: ReturnType<typeof createMockClient>['mockAction'];
  let mockLoad: ReturnType<typeof createMockClient>['mockLoad'];
  let mockClient: ReturnType<typeof createMockClient>['client'];
  let user: StepUser;
  let port: AgentClientAgentPort;

  beforeEach(() => {
    jest.clearAllMocks();

    const mocks = createMockClient();
    ({ mockCollection, mockRelation, mockAction, mockLoad, client: mockClient } = mocks);
    mockedCreateRemoteAgentClient.mockReturnValue(mocks.client as any);

    const schemaCache = new SchemaCache();
    schemaCache.set(1, 'users', {
      collectionName: 'users',
      collectionId: 'col-users',
      collectionDisplayName: 'Users',
      primaryKeyFields: ['id'],
      fields: [
        { fieldName: 'id', displayName: 'id', isRelationship: false },
        { fieldName: 'name', displayName: 'name', isRelationship: false },
      ],
      actions: [
        { name: 'sendEmail', displayName: 'Send Email', endpoint: '/forest/actions/sendEmail' },
        { name: 'archive', displayName: 'Archive', endpoint: '/forest/actions/archive' },
      ],
    });
    schemaCache.set(1, 'orders', {
      collectionName: 'orders',
      collectionId: 'col-orders',
      collectionDisplayName: 'Orders',
      primaryKeyFields: ['tenantId', 'orderId'],
      fields: [
        { fieldName: 'tenantId', displayName: 'Tenant', isRelationship: false },
        { fieldName: 'orderId', displayName: 'Order', isRelationship: false },
      ],
      actions: [],
    });
    schemaCache.set(1, 'posts', {
      collectionName: 'posts',
      collectionId: 'col-posts',
      collectionDisplayName: 'Posts',
      primaryKeyFields: ['id'],
      fields: [
        { fieldName: 'id', displayName: 'id', isRelationship: false },
        { fieldName: 'title', displayName: 'title', isRelationship: false },
      ],
      actions: [],
    });

    user = {
      id: 1,
      email: 'test@example.com',
      firstName: 'Test',
      lastName: 'User',
      team: 'admin',
      renderingId: 1,
      role: 'admin',
      permissionLevel: 'admin',
      tags: {},
    };

    port = new AgentClientAgentPort({
      agentUrl: 'http://localhost:3310',
      authSecret: 'test-secret',
      schemaCache,
    });
  });

  describe('getRecord', () => {
    it('should return a RecordData for a simple PK', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42, name: 'Alice' });

      const result = await port.getRecord({ collection: 'users', id: [42] }, user);

      expect(mockCollection.getOne).toHaveBeenCalledWith([42], {});
      expect(result).toEqual({
        collectionName: 'users',
        recordId: [42],
        values: { id: 42, name: 'Alice' },
      });
    });

    it('should pass the composite id opaquely (no primary-key ordering assumption)', async () => {
      mockCollection.getOne.mockResolvedValue({ tenantId: 1, orderId: 2 });

      await port.getRecord({ collection: 'orders', id: [1, 2] }, user);

      // The id is forwarded as-is; the agent resolves the primary key column order.
      expect(mockCollection.getOne).toHaveBeenCalledWith([1, 2], {});
    });

    it('should throw a RecordNotFoundError when no record is found', async () => {
      mockCollection.getOne.mockResolvedValue(null);

      await expect(port.getRecord({ collection: 'users', id: [999] }, user)).rejects.toThrow(
        RecordNotFoundError,
      );
    });

    it('maps a 404 from the agent to RecordNotFoundError', async () => {
      mockCollection.getOne.mockRejectedValue(new AgentHttpError(404, {}, ''));

      await expect(port.getRecord({ collection: 'users', id: [999] }, user)).rejects.toThrow(
        RecordNotFoundError,
      );
    });

    it('rethrows non-404 errors instead of masking them as RecordNotFoundError', async () => {
      // A 500 / auth / network failure must surface as a real error, not "record not found".
      mockCollection.getOne.mockRejectedValue(new Error('boom'));

      await expect(port.getRecord({ collection: 'users', id: [1] }, user)).rejects.toThrow(
        AgentPortError,
      );
    });

    it('treats a 200 with an empty body as RecordNotFoundError (missing composite record)', async () => {
      mockCollection.getOne.mockResolvedValue({});

      await expect(port.getRecord({ collection: 'orders', id: [1, 2] }, user)).rejects.toThrow(
        RecordNotFoundError,
      );
    });

    it('should pass fields to getOne when fields is provided', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42, name: 'Alice' });

      await port.getRecord({ collection: 'users', id: [42], fields: ['id', 'name'] }, user);

      expect(mockCollection.getOne).toHaveBeenCalledWith([42], { fields: ['id', 'name'] });
    });

    it('should not pass fields to getOne when fields is an empty array', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42, name: 'Alice' });

      await port.getRecord({ collection: 'users', id: [42], fields: [] }, user);

      expect(mockCollection.getOne).toHaveBeenCalledWith([42], {});
    });

    it('should restore snake_case field names when agent returns camelCase keys', async () => {
      // The agent-client HTTP layer deserializes JSON:API responses with camelCase keys.
      // restoreFieldNames must map them back to the original snake_case names.
      mockCollection.getOne.mockResolvedValue({ cardNumber: '4111', isActive: true });

      const result = await port.getRecord(
        { collection: 'users', id: [42], fields: ['card_number', 'is_active'] },
        user,
      );

      expect(result.values).toEqual({ card_number: '4111', is_active: true });
    });

    it('should not pass fields to getOne when fields is undefined', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42, name: 'Alice' });

      await port.getRecord({ collection: 'users', id: [42] }, user);

      expect(mockCollection.getOne).toHaveBeenCalledWith([42], {});
    });

    it('works without a cached schema (no primary-key lookup needed)', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 1 });

      const result = await port.getRecord({ collection: 'unknown', id: [1] }, user);

      expect(mockCollection.getOne).toHaveBeenCalledWith([1], {});
      expect(result.collectionName).toBe('unknown');
    });
  });

  describe('client of a step', () => {
    const activityLogger = { run: jest.fn((_entry, operation) => operation()) } as never;

    it('builds one client for every logged call of the step', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42 });

      await port.getRecord({ collection: 'users', id: [42] }, user, { activityLogger });
      await port.getRecord({ collection: 'users', id: [43] }, user, { activityLogger });

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledTimes(1);
    });

    it('builds one client for every unlogged call of the step user', async () => {
      mockAction.getFields.mockReturnValue([]);

      await port.getActionFormInfo({ collection: 'users', action: 'sendEmail', id: [1] }, user);
      await port.getActionFormInfo({ collection: 'users', action: 'archive', id: [1] }, user);

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledTimes(1);
    });

    it('hands every client of a rendering the same schema, so agent-client derives it once', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42 });

      await port.getRecord({ collection: 'users', id: [42] }, user, { activityLogger });
      await port.getRecord({ collection: 'users', id: [42] }, { ...user });

      const [first, second] = mockedCreateRemoteAgentClient.mock.calls.map(
        ([options]) => options.schema,
      );
      expect(second).toBe(first);
    });

    it('rebuilds the client once the step resolved a collection its schema lacked', async () => {
      const schemaCache = new SchemaCache();
      const stepPort = new AgentClientAgentPort({
        agentUrl: 'http://localhost:3310',
        authSecret: 'test-secret',
        schemaCache,
      });
      mockAction.execute.mockResolvedValue({ success: 'done' });

      await stepPort.getActionFormInfo({ collection: 'users', action: 'sendEmail', id: [1] }, user);
      schemaCache.set(1, 'invoices', {
        collectionName: 'invoices',
        collectionId: 'col-invoices',
        collectionDisplayName: 'Invoices',
        primaryKeyFields: ['id'],
        fields: [],
        actions: [{ name: 'refund', displayName: 'Refund', endpoint: '/forest/actions/refund' }],
      });
      await stepPort.getActionFormInfo({ collection: 'invoices', action: 'refund', id: [1] }, user);

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledTimes(2);
      expect(mockedCreateRemoteAgentClient.mock.calls[1][0].schema).toEqual([
        expect.objectContaining({ name: 'invoices' }),
      ]);
    });

    it('mints a token for each request, so a step outlasting one token keeps reaching the agent', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42 });
      await port.getRecord({ collection: 'users', id: [42] }, user, { activityLogger });
      const { token } = mockedCreateRemoteAgentClient.mock.calls[0][0];
      const now = jest.spyOn(Date, 'now');

      now.mockReturnValue(1_000_000);
      const first = (token as () => string)();
      now.mockReturnValue(2_000_000);
      const second = (token as () => string)();
      now.mockRestore();

      expect(second).not.toBe(first);
    });
  });

  describe('agent JWT', () => {
    it('signs both camelCase and snake_case identity claims for cross-runtime agents', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42 });

      await port.getRecord(
        { collection: 'users', id: [42] },
        { ...user, tags: { department: 'sales' } },
      );

      const { token } = mockedCreateRemoteAgentClient.mock.calls[0][0];
      const payload = jsonwebtoken.verify((token as () => string)(), 'test-secret') as Record<
        string,
        unknown
      >;

      expect(payload).toMatchObject({
        firstName: 'Test',
        lastName: 'User',
        renderingId: 1,
        permissionLevel: 'admin',
        first_name: 'Test',
        last_name: 'User',
        rendering_id: '1',
        permission_level: 'admin',
        tags: [{ key: 'department', value: 'sales' }],
        scope: 'step-execution',
      });
    });
  });

  describe('updateRecord', () => {
    it('should forward the RecordId array to agent-client and return a RecordData', async () => {
      mockCollection.update.mockResolvedValue({ id: 42, name: 'Bob' });

      const result = await port.updateRecord(
        {
          collection: 'users',
          id: [42],
          values: { name: 'Bob' },
        },
        user,
      );

      expect(mockCollection.update).toHaveBeenCalledWith([42], { name: 'Bob' }, undefined);
      expect(result).toEqual({
        collectionName: 'users',
        recordId: [42],
        values: { id: 42, name: 'Bob' },
      });
    });

    it("should hand agent-client the step's logger and its write-ahead hook", async () => {
      mockCollection.update.mockResolvedValue({ id: 42 });
      const audit = { activityLogger: {} as never, beforeCall: jest.fn() };

      await port.updateRecord(
        { collection: 'users', id: [42], values: { name: 'Bob' } },
        user,
        audit,
      );

      expect(mockCollection.update).toHaveBeenCalledWith([42], { name: 'Bob' }, audit);
    });

    it('should forward composite PKs as arrays (agent-client handles pipe encoding)', async () => {
      mockCollection.update.mockResolvedValue({ tenantId: 1, orderId: 2 });

      await port.updateRecord(
        { collection: 'orders', id: [1, 2], values: { status: 'done' } },
        user,
      );

      expect(mockCollection.update).toHaveBeenCalledWith([1, 2], { status: 'done' }, undefined);
    });

    it('should restore snake_case field names when agent returns camelCase keys', async () => {
      mockCollection.update.mockResolvedValue({ cardNumber: '4111', isActive: true });

      const result = await port.updateRecord(
        { collection: 'users', id: [42], values: { card_number: '4111', is_active: true } },
        user,
      );

      expect(result.values).toEqual({ card_number: '4111', is_active: true });
    });
  });

  describe('getRelatedData', () => {
    const postsSchema = {
      collectionName: 'posts',
      collectionId: 'col-posts',
      collectionDisplayName: 'Posts',
      primaryKeyFields: ['id'],
      fields: [
        { fieldName: 'id', displayName: 'id', isRelationship: false, type: 'Number' as const },
        {
          fieldName: 'title',
          displayName: 'title',
          isRelationship: false,
          type: 'String' as const,
        },
      ],
      actions: [],
    };

    it('maps raw rows to RecordData using the supplied related schema', async () => {
      mockRelation.list.mockResolvedValue([
        { id: 10, title: 'Post A' },
        { id: 11, title: 'Post B' },
      ]);

      const result = await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockCollection.relation).toHaveBeenCalledWith('posts', [42], {
        listedCollection: 'posts',
      });
      expect(result).toEqual([
        { collectionName: 'posts', recordId: [10], values: { id: 10, title: 'Post A' } },
        { collectionName: 'posts', recordId: [11], values: { id: 11, title: 'Post B' } },
      ]);
    });

    it('names the listed collection, which the agent keys the projection on', async () => {
      mockRelation.list.mockResolvedValue([]);

      await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'articles',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockCollection.relation).toHaveBeenCalledWith('articles', [42], {
        listedCollection: 'posts',
      });
    });

    it('keeps a primary key that is also a relation a primary key', async () => {
      const schemaCache = new SchemaCache();
      schemaCache.set(1, 'profiles', {
        collectionName: 'profiles',
        collectionId: 'col-profiles',
        collectionDisplayName: 'Profiles',
        primaryKeyFields: ['user'],
        fields: [
          { fieldName: 'user', displayName: 'User', isRelationship: true },
          { fieldName: 'avatar', displayName: 'Avatar', isRelationship: true },
        ],
        actions: [],
      });
      const customPort = new AgentClientAgentPort({
        agentUrl: 'http://localhost:3310',
        authSecret: 'secret',
        schemaCache,
      });
      mockRelation.list.mockResolvedValue([]);

      await customPort.getRelatedData(
        {
          collection: 'profiles',
          id: [1],
          relation: 'avatar',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({
          schema: [
            {
              name: 'profiles',
              fields: [
                { field: 'user', isPrimaryKey: true },
                { field: 'avatar', displayName: 'Avatar' },
              ],
              actions: [],
            },
          ],
        }),
      );
    });

    it('gives agent-client the display name of each relation, which names it in the log', async () => {
      const schemaCache = new SchemaCache();
      schemaCache.set(1, 'users', {
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [
          { fieldName: 'id', displayName: 'id', isRelationship: false },
          {
            fieldName: 'articles',
            displayName: 'Articles',
            isRelationship: true,
            relatedCollectionName: 'posts',
          },
        ],
        actions: [],
      });
      const customPort = new AgentClientAgentPort({
        agentUrl: 'http://localhost:3310',
        authSecret: 'secret',
        schemaCache,
      });
      mockRelation.list.mockResolvedValue([]);

      await customPort.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'articles',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({
          schema: [
            {
              name: 'users',
              fields: [
                { field: 'id', isPrimaryKey: true },
                { field: 'articles', displayName: 'Articles' },
              ],
              actions: [],
            },
          ],
        }),
      );
      expect(mockCollection.relation).toHaveBeenCalledWith('articles', [42], {
        listedCollection: 'posts',
      });
    });

    it('restores snake_case field names from camelCase deserialized rows', async () => {
      const snakeSchema = {
        ...postsSchema,
        primaryKeyFields: ['post_id'],
        fields: [
          {
            fieldName: 'post_id',
            displayName: 'Post id',
            isRelationship: false,
            type: 'Number' as const,
          },
          {
            fieldName: 'created_at',
            displayName: 'Created at',
            isRelationship: false,
            type: 'Date' as const,
          },
        ],
      };
      mockRelation.list.mockResolvedValue([{ postId: 99, createdAt: '2024-01-01' }]);

      const result = await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: snakeSchema,
          limit: null,
        },
        user,
      );

      expect(result).toEqual([
        {
          collectionName: 'posts',
          recordId: [99],
          values: { post_id: 99, created_at: '2024-01-01' },
        },
      ]);
    });

    // A PascalCase PK that isn't restored yields recordId [undefined] — a corrupt id that later
    // steps resolve against, unlike the null an unresolved xToOne relation returns.
    it('restores PascalCase field names, keeping the single PK resolvable', async () => {
      const pascalSchema = {
        ...postsSchema,
        primaryKeyFields: ['Id'],
        fields: [
          { fieldName: 'Id', displayName: 'Id', isRelationship: false, type: 'Number' as const },
          {
            fieldName: 'CreatedAt',
            displayName: 'Created at',
            isRelationship: false,
            type: 'Date' as const,
          },
        ],
      };
      mockRelation.list.mockResolvedValue([{ id: 99, createdAt: '2024-01-01' }]);

      const result = await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: pascalSchema,
          limit: null,
        },
        user,
      );

      expect(result).toEqual([
        {
          collectionName: 'posts',
          recordId: [99],
          values: { Id: 99, CreatedAt: '2024-01-01' },
        },
      ]);
    });

    it('uses the agent opaque record id for composite PKs (no schema-order assumption)', async () => {
      const compositeSchema = {
        ...postsSchema,
        primaryKeyFields: ['tenantId', 'postId'],
        fields: [
          {
            fieldName: 'tenantId',
            displayName: 'Tenant',
            isRelationship: false,
            type: 'String' as const,
          },
          {
            fieldName: 'postId',
            displayName: 'Post',
            isRelationship: false,
            type: 'Number' as const,
          },
        ],
      };
      // The agent serializes the (composite) record id; we reuse it rather than rebuilding it
      // from primaryKeyFields, so the column order is the agent's, not the schema's alphabetical one.
      mockRelation.list.mockResolvedValue([{ id: 'acme|7', tenantId: 'acme', postId: 7 }]);

      const result = await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: compositeSchema,
          limit: null,
        },
        user,
      );

      expect(result[0].recordId).toEqual(['acme', '7']);
    });

    it('applies pagination when limit is a number', async () => {
      mockRelation.list.mockResolvedValue([{ id: 10, title: 'Post A' }]);

      await port.getRelatedData(
        { collection: 'users', id: [42], relation: 'posts', relatedSchema: postsSchema, limit: 5 },
        user,
      );

      expect(mockRelation.list).toHaveBeenCalledWith(
        expect.objectContaining({ pagination: { size: 5, number: 1 } }),
        undefined,
      );
    });

    it('does not apply pagination when limit is null', async () => {
      mockRelation.list.mockResolvedValue([]);

      await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockRelation.list).toHaveBeenCalledWith({}, undefined);
    });

    it('returns an empty array when no related data exists', async () => {
      mockRelation.list.mockResolvedValue([]);

      expect(
        await port.getRelatedData(
          {
            collection: 'users',
            id: [42],
            relation: 'posts',
            relatedSchema: postsSchema,
            limit: null,
          },
          user,
        ),
      ).toEqual([]);
    });

    it('forwards fields to the list call when provided', async () => {
      mockRelation.list.mockResolvedValue([{ id: 10, title: 'Post A' }]);

      await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: postsSchema,
          limit: null,
          fields: ['title'],
        },
        user,
      );

      expect(mockRelation.list).toHaveBeenCalledWith(
        expect.objectContaining({ fields: ['title'] }),
        undefined,
      );
    });

    it('omits fields from the list call when not provided', async () => {
      mockRelation.list.mockResolvedValue([{ id: 10 }]);

      await port.getRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'posts',
          relatedSchema: postsSchema,
          limit: null,
        },
        user,
      );

      expect(mockRelation.list).toHaveBeenCalledWith(
        expect.not.objectContaining({ fields: expect.anything() }),
        undefined,
      );
    });
  });

  describe('getSingleRelatedData', () => {
    const cardsSchema = {
      collectionName: 'cards',
      collectionId: 'col-cards',
      collectionDisplayName: 'Cards',
      primaryKeyFields: ['id'],
      fields: [
        { fieldName: 'id', displayName: 'id', isRelationship: false, type: 'Number' as const },
        {
          fieldName: 'card_reference',
          displayName: 'Reference',
          isRelationship: false,
          type: 'String' as const,
        },
      ],
      actions: [],
    };

    it('reads the related record through agent-client, naming its collection and key', async () => {
      mockRelation.get.mockResolvedValueOnce({
        collection: 'cards',
        id: ['uuid-1'],
        values: { cardReference: 'CARD-1' },
      });

      const result = await port.getSingleRelatedData(
        {
          collection: 'claims',
          id: [42],
          relation: 'card',
          relatedSchema: cardsSchema,
          fields: ['card_reference'],
        },
        user,
      );

      expect(mockClient.collection).toHaveBeenCalledWith('claims');
      expect(mockCollection.relation).toHaveBeenCalledWith('card', [42], {
        listedCollection: 'cards',
      });
      expect(mockRelation.get).toHaveBeenCalledWith({ fields: ['card_reference'] });
      expect(result).toEqual({
        collectionName: 'cards',
        recordId: ['uuid-1'],
        values: { card_reference: 'CARD-1' },
      });
    });

    it('projects the first primary key and restores its name when no field is asked', async () => {
      mockRelation.get.mockResolvedValueOnce({
        collection: 'orders',
        id: ['7'],
        values: { orderId: '7' },
      });

      const result = await port.getSingleRelatedData(
        {
          collection: 'users',
          id: [42],
          relation: 'order',
          relatedSchema: {
            ...cardsSchema,
            collectionName: 'orders',
            primaryKeyFields: ['order_id'],
          },
        },
        user,
      );

      expect(mockRelation.get).toHaveBeenCalledWith({ fields: ['order_id'] });
      expect(result?.values).toEqual({ order_id: '7' });
    });

    it('returns null when agent-client finds no related record', async () => {
      mockRelation.get.mockResolvedValueOnce(null);

      await expect(
        port.getSingleRelatedData(
          { collection: 'claims', id: [42], relation: 'card', relatedSchema: cardsSchema },
          user,
        ),
      ).resolves.toBeNull();
    });

    it('throws RecordNotFoundError when the parent is gone', async () => {
      const { RecordNotFoundError: ClientRecordNotFoundError } = jest.requireActual(
        '@forestadmin/agent-client',
      );
      mockRelation.get.mockRejectedValueOnce(new ClientRecordNotFoundError('claims', '42'));

      await expect(
        port.getSingleRelatedData(
          { collection: 'claims', id: [42], relation: 'card', relatedSchema: cardsSchema },
          user,
        ),
      ).rejects.toThrow(new RecordNotFoundError('claims', [42]));
    });

    it('wraps any other failure in AgentPortError', async () => {
      mockRelation.get.mockRejectedValueOnce(new Error('boom'));

      await expect(
        port.getSingleRelatedData(
          { collection: 'claims', id: [42], relation: 'card', relatedSchema: cardsSchema },
          user,
        ),
      ).rejects.toThrow(AgentPortError);
    });

    it('hands agent-client the primary keys of every collection, in their order', async () => {
      mockRelation.get.mockResolvedValueOnce(null);

      await port.getSingleRelatedData(
        { collection: 'users', id: [42], relation: 'order', relatedSchema: cardsSchema },
        user,
      );

      const [{ schema }] = mockedCreateRemoteAgentClient.mock.calls[0];
      const agentSchema = jest
        .requireActual('@forestadmin/agent-client')
        .schemaHelpers.agentSchemaOf(schema);
      expect(agentSchema.collection('orders').primaryKeys).toEqual(['tenantId', 'orderId']);
      expect(agentSchema.collection('users').primaryKeys).toEqual(['id']);
    });

    it('hands agent-client the keys of the related collection when the cache no longer holds it', async () => {
      mockRelation.get.mockResolvedValueOnce(null);

      await port.getSingleRelatedData(
        { collection: 'claims', id: [42], relation: 'card', relatedSchema: cardsSchema },
        user,
      );

      const [{ schema }] = mockedCreateRemoteAgentClient.mock.calls[0];
      const agentSchema = jest
        .requireActual('@forestadmin/agent-client')
        .schemaHelpers.agentSchemaOf(schema);
      expect(agentSchema.collection('cards').primaryKeys).toEqual(['id']);
    });

    it('refuses a parent id the agent would misread before any call', async () => {
      await expect(
        port.getSingleRelatedData(
          {
            collection: 'claims',
            id: ['acme|corp', 1],
            relation: 'card',
            relatedSchema: cardsSchema,
          },
          user,
        ),
      ).rejects.toThrow(RecordIdSerializationError);
      expect(mockedCreateRemoteAgentClient).not.toHaveBeenCalled();
    });
  });

  describe('getRelatedRecordId', () => {
    const customersSchema = {
      collectionName: 'customers',
      collectionId: 'col-customers',
      collectionDisplayName: 'Customers',
      primaryKeyFields: ['id'],
      fields: [{ fieldName: 'id', displayName: 'id', isRelationship: false }],
      actions: [],
    };

    const query = {
      collection: 'claims',
      id: [3],
      relation: 'customer',
      relatedSchema: customersSchema,
    };

    it('reads only what the relation points to through agent-client, on the related key', async () => {
      mockRelation.target.mockResolvedValueOnce({ id: '12' });

      const result = await port.getRelatedRecordId(query, user);

      expect(result).toEqual(['12']);
      expect(mockClient.collection).toHaveBeenCalledWith('claims');
      expect(mockCollection.relation).toHaveBeenCalledWith('customer', [3], {
        listedCollection: 'customers',
      });
      expect(mockRelation.target).toHaveBeenCalledWith('id');
      expect(mockRelation.get).not.toHaveBeenCalled();
    });

    it('splits a composite related key', async () => {
      mockRelation.target.mockResolvedValueOnce({ id: '1|2' });

      await expect(
        port.getRelatedRecordId(
          { ...query, relatedSchema: { ...customersSchema, primaryKeyFields: ['a', 'b'] } },
          user,
        ),
      ).resolves.toEqual(['1', '2']);
      expect(mockRelation.target).toHaveBeenCalledWith('a');
    });

    it('keeps a pipe in a single-key value as part of the id', async () => {
      mockRelation.target.mockResolvedValueOnce({ id: 'acme|corp' });

      await expect(port.getRelatedRecordId(query, user)).resolves.toEqual(['acme|corp']);
    });

    it('returns null when the relation is unset', async () => {
      mockRelation.target.mockResolvedValueOnce(null);

      await expect(port.getRelatedRecordId(query, user)).resolves.toBeNull();
    });

    it('throws RecordNotFoundError when the parent is gone', async () => {
      const { RecordNotFoundError: ClientRecordNotFoundError } = jest.requireActual(
        '@forestadmin/agent-client',
      );
      mockRelation.target.mockRejectedValueOnce(new ClientRecordNotFoundError('claims', '3'));

      await expect(port.getRelatedRecordId(query, user)).rejects.toThrow(
        new RecordNotFoundError('claims', [3]),
      );
    });

    it('carries the status of a refused read on the agent error', async () => {
      mockRelation.target.mockRejectedValueOnce(new AgentHttpError(403, {}, ''));

      const error = await port.getRelatedRecordId(query, user).catch(caught => caught);

      expect(error).toBeInstanceOf(AgentPortError);
      expect(error.httpStatus).toBe(403);
    });

    it('carries a token refusal as a 401 that is not worth retrying', async () => {
      mockRelation.target.mockRejectedValueOnce(new AgentHttpError(401, {}, ''));

      const error = await port.getRelatedRecordId(query, user).catch(caught => caught);

      expect(error).toBeInstanceOf(AgentPortError);
      expect(error.httpStatus).toBe(401);
      expect(error.userMessage).toBe('An error occurred while accessing your data.');
    });

    it('hands agent-client the step activity logger, which logs the read', async () => {
      mockRelation.target.mockResolvedValueOnce({ id: '12' });
      const activityLogger = { run: jest.fn() };

      await port.getRelatedRecordId(query, user, { activityLogger: activityLogger as never });

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({ activityLogger }),
      );
    });

    it('refuses a parent id the agent would misread before any call', async () => {
      await expect(
        port.getRelatedRecordId({ ...query, id: ['acme|corp', 1] }, user),
      ).rejects.toThrow(RecordIdSerializationError);
      expect(mockedCreateRemoteAgentClient).not.toHaveBeenCalled();
    });
  });

  describe('executeAction', () => {
    it('should forward the RecordId array to agent-client and normalize the executed result', async () => {
      mockAction.execute.mockResolvedValue({ success: 'done' });

      const result = await port.executeAction(
        {
          collection: 'users',
          action: 'sendEmail',
          id: [1],
        },
        user,
      );

      expect(mockCollection.action).toHaveBeenCalledWith('sendEmail', { recordIds: [[1]] });
      // The opaque executed result is wrapped under `result` (port contract).
      expect(result).toEqual({ result: { success: 'done' } });
    });

    it('runs the action once on several records when given their ids', async () => {
      mockAction.execute.mockResolvedValue({ success: 'done' });

      await port.executeAction({ collection: 'users', action: 'sendEmail', ids: [[1], [2]] }, user);

      expect(mockCollection.action).toHaveBeenCalledWith('sendEmail', { recordIds: [[1], [2]] });
    });

    it('normalizes an approval-gated submit into approvalRequested + the approval id', async () => {
      mockAction.execute.mockResolvedValue({
        approvalRequested: true,
        approvalRequest: { id: 'req_42' },
      });

      const result = await port.executeAction(
        { collection: 'users', action: 'sendEmail', id: [1] },
        user,
      );

      expect(result).toEqual({ approvalRequested: true, approvalRequest: { id: 'req_42' } });
    });

    it('forwards the approvalMessage to execute so it reaches the approval request', async () => {
      mockAction.execute.mockResolvedValue({ approvalRequested: true });

      await port.executeAction(
        {
          collection: 'users',
          action: 'sendEmail',
          id: [1],
          approvalMessage: 'AI reasoning: resend requested by the workflow',
        },
        user,
      );

      expect(mockAction.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          approvalRequestMessage: 'AI reasoning: resend requested by the workflow',
        }),
        expect.anything(),
      );
    });

    it('asks agent-client not to file the approval request when the query skips it', async () => {
      mockAction.execute.mockResolvedValue({ success: 'done' });

      await port.executeAction(
        {
          collection: 'users',
          action: 'sendEmail',
          id: [1],
          approvalMessage: 'AI reasoning',
          skipApprovalRequest: true,
        },
        user,
      );

      expect(mockCollection.action).toHaveBeenCalledWith('sendEmail', { recordIds: [[1]] });
      expect(mockAction.execute).toHaveBeenCalledWith(
        { approvalRequestMessage: 'AI reasoning', skipApprovalRequest: true },
        expect.anything(),
      );
    });

    it("builds the client with the step's activity logger, which approvals are filed with", async () => {
      const activityLogger = { run: jest.fn((_entry, operation) => operation()) };
      mockAction.execute.mockResolvedValue({ success: 'done' });

      await port.executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user, {
        activityLogger: activityLogger as never,
      });

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({ activityLogger }),
      );
    });

    it('maps an approval-request creation failure to ApprovalRequestCreationError', async () => {
      mockAction.execute.mockRejectedValue(
        new ClientApprovalRequestCreationError(new Error('forest server down')),
      );

      await expect(
        port.executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user),
      ).rejects.toBeInstanceOf(ApprovalRequestCreationError);
    });

    it('should call execute with empty recordIds when ids is not provided', async () => {
      mockAction.execute.mockResolvedValue(undefined);

      await port.executeAction({ collection: 'users', action: 'archive' }, user);

      expect(mockCollection.action).toHaveBeenCalledWith('archive', { recordIds: [] });
      expect(mockAction.execute).toHaveBeenCalled();
    });

    it('should propagate errors from action execution', async () => {
      mockAction.execute.mockRejectedValue(new Error('Action failed'));

      await expect(
        port.executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user),
      ).rejects.toThrow('Action failed');
    });

    it('reports a form agent-client refuses to execute as a form validation error', async () => {
      const { ActionValuesNotExecutableError: ClientActionValuesNotExecutableError } =
        jest.requireActual('@forestadmin/agent-client');
      mockAction.execute.mockRejectedValueOnce(
        new ClientActionValuesNotExecutableError(['reason'], []),
      );

      const error = await port
        .executeAction({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch(caught => caught);

      expect(error).toBeInstanceOf(ActionFormValidationError);
      expect(error.message).toContain('required fields left empty: reason');
    });

    it('tells an action that got no answer may have run, without asking to try again', async () => {
      const { ActionOutcomeUnknownError: ClientActionOutcomeUnknownError, AgentTimeoutError } =
        jest.requireActual('@forestadmin/agent-client');
      const noAnswer = new AgentTimeoutError('Timeout of 30000ms exceeded', 30_000);
      mockAction.execute.mockRejectedValueOnce(new ClientActionOutcomeUnknownError(noAnswer));

      const error = await port
        .executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user)
        .catch(caught => caught);

      expect(error).toBeInstanceOf(ActionMayHaveRunError);
      expect(error.cause).toBe(noAnswer);
      expect(error.userMessage).toBe(
        'The action was sent but the agent gave no answer, so it may have run. Check whether it ' +
          'did before running it again.',
      );
    });

    it('sets pre-filled values (strict) before executing', async () => {
      mockAction.execute.mockResolvedValue({ success: 'done' });

      await port.executeAction(
        { collection: 'users', action: 'refund', id: [1], values: { amount: 50 } },
        user,
      );

      expect(mockAction.setFields).toHaveBeenCalledWith({ amount: 50 });
      expect(mockAction.execute).toHaveBeenCalled();
    });

    it('maps an unknown field on setFields to ActionFormValidationError', async () => {
      mockAction.setFields.mockRejectedValue(new ClientUnknownActionFieldError('x'));

      await expect(
        port.executeAction(
          { collection: 'users', action: 'refund', id: [1], values: { x: 1 } },
          user,
        ),
      ).rejects.toBeInstanceOf(ActionFormValidationError);
      expect(mockAction.execute).not.toHaveBeenCalled();
    });

    // A change hook rejecting the value is the customer's own validation, so Full AI must still
    // degrade to a human review rather than hard-erroring the step.
    it.each([400, 422])(
      'maps a %i from the change hook to ActionFormValidationError',
      async status => {
        mockAction.setFields.mockRejectedValue(new AgentHttpError(status, { errors: ['bad'] }));

        await expect(
          port.executeAction(
            { collection: 'users', action: 'refund', id: [1], values: { amount: -1 } },
            user,
          ),
        ).rejects.toBeInstanceOf(ActionFormValidationError);
        expect(mockAction.execute).not.toHaveBeenCalled();
      },
    );

    // These are 4xx too, but they say nothing about the submitted value: telling the operator to fix
    // the form when the agent refused the caller or throttled it would send them after the wrong thing.
    it.each([401, 403, 404, 408, 429])(
      'does not blame the form for a %i from the change hook',
      async status => {
        mockAction.setFields.mockRejectedValue(new AgentHttpError(status, 'refused'));

        const error = await port
          .executeAction(
            { collection: 'users', action: 'refund', id: [1], values: { amount: 50 } },
            user,
          )
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(AgentPortError);
        expect(error).not.toBeInstanceOf(ActionFormValidationError);
        expect((error as AgentPortError).errorKind).toBeUndefined();
        expect(mockAction.execute).not.toHaveBeenCalled();
      },
    );

    it('does not blame the form for a 5xx from the change hook', async () => {
      mockAction.setFields.mockRejectedValue(new AgentHttpError(500, 'hook crashed'));

      const error = await port
        .executeAction(
          { collection: 'users', action: 'refund', id: [1], values: { amount: 50 } },
          user,
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AgentPortError);
      expect(error).not.toBeInstanceOf(ActionFormValidationError);
      expect((error as AgentPortError).errorKind).toBeUndefined();
    });

    // setFields awaits a /hooks/change request for any field carrying a change hook, so it can fail
    // for reasons that have nothing to do with the submitted values.
    it('does not blame the form for a transport failure on setFields', async () => {
      mockAction.setFields.mockRejectedValue(new Error('socket hang up'));

      const error = await port
        .executeAction(
          { collection: 'users', action: 'refund', id: [1], values: { amount: 50 } },
          user,
        )
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AgentPortError);
      expect(error).not.toBeInstanceOf(ActionFormValidationError);
      expect((error as AgentPortError).errorKind).toBeUndefined();
      expect(mockAction.execute).not.toHaveBeenCalled();
    });

    it('re-wraps agent-client ActionRequiresApprovalError, carrying the allowed roles', async () => {
      mockAction.execute.mockRejectedValue(new ClientApprovalError('Needs approval', [7, 9]));

      const error = await port
        .executeAction({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ActionRequiresApprovalError);
      expect((error as ActionRequiresApprovalError).roleIdsAllowedToApprove).toEqual([7, 9]);
    });

    it('re-wraps agent-client ActionFormValidationError', async () => {
      mockAction.execute.mockRejectedValue(new ClientFormValidationError('invalid'));

      await expect(
        port.executeAction({ collection: 'users', action: 'refund', id: [1] }, user),
      ).rejects.toBeInstanceOf(ActionFormValidationError);
    });

    it('keeps the backend refusal message when the action is refused', async () => {
      mockAction.execute.mockRejectedValue(
        new ClientFormValidationError('Account cannot be closed: 2 cards still active'),
      );

      const error = (await port
        .executeAction({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch((e: unknown) => e)) as ActionFormValidationError;

      expect(error.backendMessage).toBe('Account cannot be closed: 2 cards still active');
      expect(error.message).toBe(
        'Action "refund" was refused by the backend: Account cannot be closed: 2 cards still active',
      );
      expect(error.userMessage).toBe('The backend refused this action.');
    });

    it('has no backend message when the refusal body carried none', async () => {
      mockAction.execute.mockRejectedValue(
        new ClientFormValidationError(
          'The action form values were rejected.',
          undefined,
          new AgentHttpError(400, '<html>Bad Request</html>'),
        ),
      );

      const error = (await port
        .executeAction({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch((e: unknown) => e)) as ActionFormValidationError;

      expect(error).toBeInstanceOf(ActionFormValidationError);
      expect(error.backendMessage).toBeUndefined();
      expect(error.message).toBe('Action "refund" rejected the submitted form values');
    });

    it('flattens and caps a long multi-line backend message', async () => {
      mockAction.execute.mockRejectedValue(
        new ClientFormValidationError(`Blocked:\n- card\n${'x'.repeat(600)}`),
      );

      const error = (await port
        .executeAction({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch((e: unknown) => e)) as ActionFormValidationError;

      expect(error.backendMessage).toBe(`Blocked: - card ${'x'.repeat(484)}…`);
    });

    // forest-rails smart actions refuse with `render status: 400, json: { error: '...' }`.
    it('keeps the backend message when the change hook refuses a value', async () => {
      mockAction.setFields.mockRejectedValue(
        new AgentHttpError(400, { error: 'Smart Action: target record not found' }),
      );

      const error = (await port
        .executeAction(
          { collection: 'users', action: 'refund', id: [1], values: { amount: 50 } },
          user,
        )
        .catch((e: unknown) => e)) as ActionFormValidationError;

      expect(error).toBeInstanceOf(ActionFormValidationError);
      expect(error.backendMessage).toBe('Smart Action: target record not found');
    });

    it('has no backend message when setFields names an unknown field', async () => {
      mockAction.setFields.mockRejectedValue(new ClientUnknownActionFieldError('x'));

      const error = (await port
        .executeAction({ collection: 'users', action: 'refund', id: [1], values: { x: 1 } }, user)
        .catch((e: unknown) => e)) as ActionFormValidationError;

      expect(error.backendMessage).toBeUndefined();
    });

    it('leaves a plain permission 403 as a generic AgentPortError (step error, not a fallback)', async () => {
      mockAction.execute.mockRejectedValue(
        new AgentHttpError(403, { errors: [{ name: 'ForbiddenError' }] }, 'Forbidden'),
      );

      await expect(
        port.executeAction({ collection: 'users', action: 'refund', id: [1] }, user),
      ).rejects.toBeInstanceOf(AgentPortError);
    });
  });

  describe('getActionForm', () => {
    function makeField(over: {
      name: string;
      type?: string;
      value?: unknown;
      required?: boolean;
      description?: string;
      options?: unknown[];
      widget?: string;
      label?: string;
    }) {
      return {
        getName: () => over.name,
        getType: () => over.type ?? 'String',
        getEffectiveTypeName: () => over.type ?? 'String',
        getValue: () => over.value,
        isRequired: () => over.required ?? false,
        getPlainField: () => ({
          description: over.description,
          ...(over.label && { label: over.label }),
          ...(over.widget && { widgetEdit: { name: over.widget, parameters: {} } }),
        }),
        getMultipleChoiceField: () => ({ getOptions: () => over.options }),
      };
    }

    it("keeps the agent's response in the error when the form fails to load", async () => {
      mockLoad.mockRejectedValue(
        new AgentHttpError(500, { error: 'hook must return an array of fields' }),
      );

      const error = await port
        .getActionForm({ collection: 'users', action: 'refund', id: [1] }, user)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(AgentPortError);
      expect((error as AgentPortError).message).toBe(
        'Agent port "getActionForm" failed: Agent responded with HTTP 500 | agent error: hook must return an array of fields',
      );
    });

    it('builds the form against several records when given their ids', async () => {
      mockAction.getFields.mockReturnValue([]);

      await port.getActionForm({ collection: 'users', action: 'refund', ids: [[1], [2]] }, user);

      expect(mockCollection.action).toHaveBeenCalledWith('refund', { recordIds: [[1], [2]] });
    });

    it('should name an invalid value and keep the form from executing', async () => {
      mockAction.tryToSetFields.mockResolvedValue([]);
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'amount', type: 'Number', value: '12', required: true }),
      ]);

      const form = await port.getActionForm(
        { collection: 'users', action: 'refund', id: [1] },
        user,
      );

      expect(form).toMatchObject({
        canExecute: false,
        requiredFields: [],
        invalidValues: [{ field: 'amount', expected: 'a number' }],
      });
    });

    it('gives the options of a list of Enum', async () => {
      mockAction.tryToSetFields.mockResolvedValue([]);
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'tags', type: ['Enum'] as unknown as string }),
      ]);
      mockAction.getEnumField.mockReturnValue({ getOptions: () => ['vip', 'new'] });

      const form = await port.getActionForm({ collection: 'users', action: 'tag', id: [1] }, user);

      expect(form.fields[0].enumValues).toEqual(['vip', 'new']);
    });

    it('returns the field list, completeness and skipped fields', async () => {
      mockAction.tryToSetFields.mockResolvedValue(['ghost']);
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'amount', type: 'Number', value: 50, required: true }),
        makeField({ name: 'reason', type: 'String', required: true }),
        makeField({ name: 'tier', type: 'Enum', value: 'gold', required: false }),
      ]);
      mockAction.getEnumField.mockReturnValue({ getOptions: () => ['gold', 'silver'] });

      const form = await port.getActionForm(
        { collection: 'users', action: 'refund', id: [1], values: { amount: 50, ghost: 1 } },
        user,
      );

      expect(mockAction.tryToSetFields).toHaveBeenCalledWith({ amount: 50, ghost: 1 });
      expect(form.fields).toEqual([
        { name: 'amount', type: 'Number', value: 50, isRequired: true },
        { name: 'reason', type: 'String', value: undefined, isRequired: true },
        {
          name: 'tier',
          type: 'Enum',
          value: 'gold',
          isRequired: false,
          enumValues: ['gold', 'silver'],
        },
      ]);
      // 'reason' is required and empty → not executable yet; 'ghost' was dropped by the form.
      expect(form.canExecute).toBe(false);
      expect(form.requiredFields).toEqual(['reason']);
      expect(form.skippedFields).toEqual(['ghost']);
    });

    it('reports canExecute true when all required fields have values', async () => {
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'amount', type: 'Number', value: 50, required: true }),
      ]);

      const form = await port.getActionForm(
        { collection: 'users', action: 'refund', id: [1] },
        user,
      );

      expect(form.canExecute).toBe(true);
      expect(form.requiredFields).toEqual([]);
      expect(mockAction.tryToSetFields).not.toHaveBeenCalled();
    });

    it('surfaces widget options and descriptions, normalizing primitive options', async () => {
      mockAction.getFields.mockReturnValue([
        makeField({
          name: 'plan',
          type: 'String',
          required: true,
          description: 'Subscription plan',
          options: [
            { label: 'Basic', value: 'basic' },
            { label: 'Premium', value: 'premium' },
          ],
        }),
        makeField({ name: 'priority', type: 'String', options: ['low', 'high'] }),
      ]);

      const form = await port.getActionForm(
        { collection: 'users', action: 'subscribe', id: [1] },
        user,
      );

      expect(form.fields).toEqual([
        {
          name: 'plan',
          type: 'String',
          value: undefined,
          isRequired: true,
          description: 'Subscription plan',
          allowedValues: [
            { value: 'basic', label: 'Basic' },
            { value: 'premium', label: 'Premium' },
          ],
        },
        {
          name: 'priority',
          type: 'String',
          value: undefined,
          isRequired: false,
          allowedValues: [
            { value: 'low', label: 'low' },
            { value: 'high', label: 'high' },
          ],
        },
      ]);
    });

    it('flags the fields edited with the rich text widget', async () => {
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'body', widget: 'rich text' }),
        makeField({ name: 'subject', widget: 'text area editor' }),
      ]);

      const form = await port.getActionForm(
        { collection: 'users', action: 'send-email', id: [1] },
        user,
      );

      expect(form.fields).toEqual([
        { name: 'body', type: 'String', value: undefined, isRequired: false, isRichText: true },
        { name: 'subject', type: 'String', value: undefined, isRequired: false },
      ]);
    });

    it('keeps the label the agent gave each field', async () => {
      mockAction.getFields.mockReturnValue([
        makeField({ name: 'amount_id', label: 'Refund amount' }),
        makeField({ name: 'reason' }),
      ]);

      const form = await port.getActionForm(
        { collection: 'users', action: 'refund', id: [1] },
        user,
      );

      expect(form.fields).toEqual([
        { name: 'amount_id', label: 'Refund amount', type: 'String', isRequired: false },
        { name: 'reason', type: 'String', isRequired: false },
      ]);
    });

    it('builds the form against no record when the id is omitted (global action)', async () => {
      mockAction.getFields.mockReturnValue([]);

      await port.getActionForm({ collection: 'users', action: 'archive' }, user);

      // Parity with executeAction: a global action carries no recordId.
      expect(mockCollection.action).toHaveBeenCalledWith('archive', { recordIds: [] });
    });
  });

  describe('activity log', () => {
    function fakeActivityLogger() {
      return {
        run: jest.fn((_entry: unknown, operation: () => Promise<unknown>) => operation()),
      };
    }

    it('builds the client with the step activity logger', async () => {
      mockCollection.getOne.mockResolvedValue({ id: 42 });
      const activityLogger = fakeActivityLogger();

      await port.getRecord({ collection: 'users', id: [42] }, user, {
        activityLogger: activityLogger as never,
      });

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({ activityLogger }),
      );
    });

    it('hands the write-ahead hook of an action to agent-client', async () => {
      mockAction.execute.mockResolvedValue({ success: 'done' });
      const beforeCall = jest.fn();

      await port.executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user, {
        activityLogger: fakeActivityLogger() as never,
        beforeCall,
      });

      expect(mockAction.execute).toHaveBeenCalledWith(expect.anything(), { beforeCall });
    });

    it('hands the step logger to agent-client, which logs a single relation read', async () => {
      const activityLogger = fakeActivityLogger();
      mockRelation.get.mockResolvedValueOnce(null);

      await port.getSingleRelatedData(
        {
          collection: 'posts',
          id: [1],
          relation: 'author',
          relatedSchema: {
            collectionName: 'users',
            collectionId: 'col-users',
            collectionDisplayName: 'Users',
            primaryKeyFields: ['id'],
            fields: [],
            actions: [],
          },
        },
        user,
        { activityLogger: activityLogger as never },
      );

      expect(mockCollection.relation).toHaveBeenCalledWith('author', [1], {
        listedCollection: 'users',
      });
      expect(
        mockedCreateRemoteAgentClient.mock.calls.map(([options]) => options.activityLogger),
      ).toEqual([activityLogger]);
      expect(activityLogger.run).not.toHaveBeenCalled();
    });

    it('turns an operation blocked by its activity log into ActivityLogCreationError', async () => {
      const blocked = new ActivityLogBlockedError('unavailable');
      mockCollection.update.mockRejectedValue(blocked);

      const error = await port
        .updateRecord({ collection: 'users', id: [1], values: { name: 'a' } }, user)
        .catch(e => e);

      expect(error).toBeInstanceOf(ActivityLogCreationError);
      expect(error.cause).toBe(blocked);
    });
  });

  describe('getActionFormInfo', () => {
    it('returns hasForm:false when agent-client reports no fields', async () => {
      mockAction.getFields.mockReturnValue([]);

      const result = await port.getActionFormInfo(
        { collection: 'users', action: 'sendEmail', id: [1] },
        user,
      );

      expect(mockCollection.action).toHaveBeenCalledWith('sendEmail', { recordIds: [[1]] });
      expect(result).toEqual({ hasForm: false });
    });

    it('returns hasForm:true when agent-client reports at least one field', async () => {
      mockAction.getFields.mockReturnValue([{ getName: () => 'reason' }]);

      const result = await port.getActionFormInfo(
        { collection: 'users', action: 'sendEmail', id: [1] },
        user,
      );

      expect(result).toEqual({ hasForm: true });
    });

    it('forwards composite ids as arrays (agent-client handles pipe encoding)', async () => {
      mockAction.getFields.mockReturnValue([]);

      await port.getActionFormInfo(
        { collection: 'users', action: 'sendEmail', id: [1, 'abc'] },
        user,
      );

      expect(mockCollection.action).toHaveBeenCalledWith('sendEmail', { recordIds: [[1, 'abc']] });
    });
  });

  describe('buildActionEndpoints', () => {
    it('passes fields and hooks from schema to agent-client (supports Ruby agent fallback)', async () => {
      const schemaCache = new SchemaCache();
      schemaCache.set(1, 'users', {
        collectionName: 'users',
        collectionId: 'col-users',
        collectionDisplayName: 'Users',
        primaryKeyFields: ['id'],
        fields: [{ fieldName: 'id', displayName: 'id', isRelationship: false }],
        actions: [
          {
            name: 'refund',
            displayName: 'Refund',
            endpoint: '/forest/actions/refund',
            hooks: { load: true, change: ['amount'] },
            fields: [{ field: 'amount', type: 'Number', isRequired: true }],
            layout: [{ component: 'input', fieldId: 'amount' }],
          },
        ],
      });
      const customPort = new AgentClientAgentPort({
        agentUrl: 'http://localhost:3310',
        authSecret: 'secret',
        schemaCache,
      });

      await customPort.executeAction({ collection: 'users', action: 'refund', id: [1] }, user);

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({
          schema: [
            {
              name: 'users',
              fields: [{ field: 'id', isPrimaryKey: true }],
              actions: [
                {
                  id: 'refund',
                  name: 'refund',
                  endpoint: '/forest/actions/refund',
                  hooks: { load: true, change: ['amount'] },
                  fields: [{ field: 'amount', type: 'Number', isRequired: true }],
                  layout: [{ component: 'input', fieldId: 'amount' }],
                },
              ],
            },
          ],
        }),
      );
    });

    it('forwards omitted hooks/fields as-is so agent-client keeps probing /hooks/load', async () => {
      // Default schema in beforeEach has no hooks/fields on actions. They must NOT be coerced to
      // {load: false} / []: agent-client would then skip the probe and render an empty static
      // form where a legacy agent could have answered with the real one.
      await port.executeAction({ collection: 'users', action: 'sendEmail', id: [1] }, user);

      expect(mockedCreateRemoteAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({
          schema: expect.arrayContaining([
            {
              name: 'users',
              fields: [{ field: 'id', isPrimaryKey: true }],
              actions: expect.arrayContaining([
                expect.objectContaining({ name: 'sendEmail', hooks: undefined, fields: undefined }),
              ]),
            },
          ]),
        }),
      );
    });
  });

  describe('resolvePolymorphicType', () => {
    it('returns the type and id the relation points to', async () => {
      mockRelation.target.mockResolvedValue({ type: 'orders', id: '99' });

      const result = await port.resolvePolymorphicType(
        { collection: 'comments', id: ['tenant-1', 5], relation: 'commentable' },
        user,
      );

      expect(result).toEqual({ type: 'orders', id: '99' });
      expect(mockClient.collection).toHaveBeenCalledWith('comments');
      expect(mockCollection.relation).toHaveBeenCalledWith('commentable', ['tenant-1', 5]);
      expect(mockRelation.target).toHaveBeenCalledWith();
    });

    it.each([
      ['the relation is unset', null],
      ['the target has no type', { id: '99' }],
    ])('returns null when %s', async (_label, target) => {
      mockRelation.target.mockResolvedValue(target);

      await expect(
        port.resolvePolymorphicType(
          { collection: 'comments', id: [7], relation: 'commentable' },
          user,
        ),
      ).resolves.toBeNull();
    });

    it('throws RecordNotFoundError when the parent is gone', async () => {
      const { RecordNotFoundError: ClientRecordNotFoundError } = jest.requireActual(
        '@forestadmin/agent-client',
      );
      mockRelation.target.mockRejectedValue(new ClientRecordNotFoundError('comments', '7'));

      await expect(
        port.resolvePolymorphicType(
          { collection: 'comments', id: [7], relation: 'commentable' },
          user,
        ),
      ).rejects.toThrow(new RecordNotFoundError('comments', [7]));
    });

    it('wraps agent errors in AgentPortError', async () => {
      mockRelation.target.mockRejectedValue(new Error('boom'));

      await expect(
        port.resolvePolymorphicType(
          { collection: 'comments', id: [7], relation: 'commentable' },
          user,
        ),
      ).rejects.toThrow(AgentPortError);
    });
  });

  describe('probe', () => {
    let fetchSpy: jest.SpyInstance;

    beforeEach(() => {
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(jest.fn());
    });

    afterEach(() => {
      fetchSpy.mockRestore();
    });

    it('resolves when the agent returns 200 at GET /forest/', async () => {
      fetchSpy.mockResolvedValue(new Response(null, { status: 200 }));

      await expect(port.probe()).resolves.toBeUndefined();

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://localhost:3310/forest/',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('throws when the agent responds with 404 (wrong URL / not a Forest agent)', async () => {
      fetchSpy.mockResolvedValue(new Response(null, { status: 404, statusText: 'Not Found' }));

      await expect(port.probe()).rejects.toThrow(AgentProbeError);
      await expect(port.probe()).rejects.toThrow(/404.*Not Found/);
    });

    it('throws when the agent responds with 401 (reverse proxy auth / wrong host)', async () => {
      fetchSpy.mockResolvedValue(new Response(null, { status: 401, statusText: 'Unauthorized' }));

      await expect(port.probe()).rejects.toThrow(AgentProbeError);
      await expect(port.probe()).rejects.toThrow(/401.*Unauthorized/);
    });

    it('throws AgentProbeError with status when the agent responds with 5xx', async () => {
      fetchSpy.mockResolvedValue(
        new Response(null, { status: 503, statusText: 'Service Unavailable' }),
      );

      await expect(port.probe()).rejects.toThrow(AgentProbeError);
      await expect(port.probe()).rejects.toThrow(/503.*Service Unavailable/);
    });

    it('throws AgentProbeError with "cannot reach" when fetch throws and chains the cause', async () => {
      const underlying = new TypeError('fetch failed');
      fetchSpy.mockRejectedValue(underlying);

      await expect(port.probe()).rejects.toThrow(AgentProbeError);
      await expect(port.probe()).rejects.toThrow(/cannot reach.*fetch failed/);

      let caughtCause: unknown;

      try {
        await port.probe();
      } catch (error) {
        caughtCause = (error as AgentProbeError).cause;
      }

      expect(caughtCause).toBe(underlying);
    });

    it('throws AgentProbeError with "timeout" when fetch is aborted by the signal', async () => {
      const abortError = new Error('This operation was aborted');
      abortError.name = 'TimeoutError';
      fetchSpy.mockRejectedValue(abortError);

      await expect(port.probe()).rejects.toThrow(AgentProbeError);
      await expect(port.probe()).rejects.toThrow(/timeout after 5000ms/);
    });

    it('passes an AbortSignal with 5s timeout to fetch', async () => {
      fetchSpy.mockResolvedValue(new Response(null, { status: 200 }));

      await port.probe();

      const fetchCall = fetchSpy.mock.calls[0];
      expect(fetchCall[1]?.signal).toBeInstanceOf(AbortSignal);
    });
  });
});
