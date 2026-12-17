import type { ForestServerClient } from '../../src/http-client';
import type { Logger } from '../../src/server';
import type { RegisteredToolConfig } from '../helpers/registered-tool-config';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types';

import { AgentUnreachableError } from '@forestadmin/agent-client';

import declareCreateTool from '../../src/tools/create';
import buildClient from '../../src/utils/agent-caller';
import createMockForestServerClient from '../helpers/forest-server-client';

jest.mock('../../src/utils/agent-caller');

const mockLogger: Logger = jest.fn();

const mockBuildClient = buildClient as jest.MockedFunction<typeof buildClient>;

describe('declareCreateTool', () => {
  let mcpServer: McpServer;
  let mockForestServerClient: jest.Mocked<ForestServerClient>;
  let registeredToolHandler: (options: unknown, extra: unknown) => Promise<unknown>;
  let registeredToolConfig: RegisteredToolConfig;

  beforeEach(() => {
    jest.clearAllMocks();

    mockForestServerClient = createMockForestServerClient();

    mcpServer = {
      registerTool: jest.fn((name, config, handler) => {
        registeredToolConfig = config;
        registeredToolHandler = handler;
      }),
    } as unknown as McpServer;
  });

  describe('tool registration', () => {
    it('should register a tool named "create"', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(mcpServer.registerTool).toHaveBeenCalledWith(
        'create',
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('should register tool with correct title and description', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.title).toBe('Create a record');
      expect(registeredToolConfig.description).toBe(
        'Create a new record in the specified collection.',
      );
    });

    it('should not be annotated as read-only', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.annotations?.readOnlyHint).toBeUndefined();
    });

    it('should define correct input schema', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.inputSchema).toHaveProperty('collectionName');
      expect(registeredToolConfig.inputSchema).toHaveProperty('attributes');
    });

    it('should use string type for collectionName when no collection names provided', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      const schema = registeredToolConfig.inputSchema as Record<
        string,
        { options?: string[]; parse: (value: unknown) => unknown }
      >;
      expect(schema.collectionName.options).toBeUndefined();
      expect(() => schema.collectionName.parse('any-collection')).not.toThrow();
    });

    it('should use enum type for collectionName when collection names provided', () => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: ['users', 'products'],
      });

      const schema = registeredToolConfig.inputSchema as Record<
        string,
        { options: string[]; parse: (value: unknown) => unknown }
      >;
      expect(schema.collectionName.options).toEqual(['users', 'products']);
      expect(() => schema.collectionName.parse('users')).not.toThrow();
      expect(() => schema.collectionName.parse('invalid-collection')).toThrow();
    });
  });

  describe('tool execution', () => {
    const mockExtra = {
      authInfo: {
        token: 'test-token',
        extra: {
          forestServerToken: 'forest-token',
          renderingId: '123',
        },
      },
    } as unknown as RequestHandlerExtra<ServerRequest, ServerNotification>;

    beforeEach(() => {
      declareCreateTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });
    });

    it('should call buildClient with the extra parameter', async () => {
      const mockCreate = jest.fn().mockResolvedValue({ id: 1, name: 'New Record' });
      const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
      mockBuildClient.mockReturnValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClient>);

      await registeredToolHandler(
        { collectionName: 'users', attributes: { name: 'John' } },
        mockExtra,
      );

      expect(mockBuildClient).toHaveBeenCalledWith(
        mockExtra,
        expect.objectContaining({ forestServerClient: mockForestServerClient, logger: mockLogger }),
      );
    });

    it('should call rpcClient.collection with the collection name', async () => {
      const mockCreate = jest.fn().mockResolvedValue({ id: 1, name: 'New Record' });
      const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
      mockBuildClient.mockReturnValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClient>);

      await registeredToolHandler(
        { collectionName: 'products', attributes: { name: 'Product' } },
        mockExtra,
      );

      expect(mockCollection).toHaveBeenCalledWith('products');
    });

    it('should call create with the attributes', async () => {
      const mockCreate = jest
        .fn()
        .mockResolvedValue({ id: 1, name: 'John', email: 'john@test.com' });
      const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
      mockBuildClient.mockReturnValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClient>);

      const attributes = { name: 'John', email: 'john@test.com' };
      await registeredToolHandler({ collectionName: 'users', attributes }, mockExtra);

      expect(mockCreate).toHaveBeenCalledWith(attributes);
    });

    it('should return the created record as JSON text content', async () => {
      const createdRecord = { id: 1, name: 'John', email: 'john@test.com' };
      const mockCreate = jest.fn().mockResolvedValue(createdRecord);
      const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
      mockBuildClient.mockReturnValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClient>);

      const result = await registeredToolHandler(
        { collectionName: 'users', attributes: { name: 'John', email: 'john@test.com' } },
        mockExtra,
      );

      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify({ record: createdRecord }) }],
      });
    });

    describe('attributes parsing', () => {
      it('should parse attributes sent as JSON string (LLM workaround)', () => {
        const attributes = { name: 'John', age: 30 };
        const attributesAsString = JSON.stringify(attributes);

        const inputSchema = registeredToolConfig.inputSchema as Record<
          string,
          { parse: (value: unknown) => unknown }
        >;
        const parsedAttributes = inputSchema.attributes.parse(attributesAsString);

        expect(parsedAttributes).toEqual(attributes);
      });

      it('should handle attributes as object when not sent as string', async () => {
        const mockCreate = jest.fn().mockResolvedValue({ id: 1 });
        const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
        mockBuildClient.mockReturnValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClient>);

        const attributes = { name: 'John', age: 30 };
        await registeredToolHandler({ collectionName: 'users', attributes }, mockExtra);

        expect(mockCreate).toHaveBeenCalledWith(attributes);
      });
    });

    describe('error handling', () => {
      it('should parse error with nested error.text structure in message', async () => {
        const errorPayload = {
          error: {
            status: 400,
            text: JSON.stringify({
              errors: [{ name: 'ValidationError', detail: 'Name is required' }],
            }),
          },
        };
        const agentError = new Error(JSON.stringify(errorPayload));
        const mockCreate = jest.fn().mockRejectedValue(agentError);
        const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
        mockBuildClient.mockReturnValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClient>);

        const result = await registeredToolHandler(
          { collectionName: 'users', attributes: {} },
          mockExtra,
        );
        expect(result).toEqual({
          content: [{ type: 'text', text: expect.stringContaining('Name is required') }],
          isError: true,
        });
      });

      it('should return error result when no parsable error found', async () => {
        const agentError = { unknownProperty: 'some value' };
        const mockCreate = jest.fn().mockRejectedValue(agentError);
        const mockCollection = jest.fn().mockReturnValue({ create: mockCreate });
        mockBuildClient.mockReturnValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClient>);

        const result = await registeredToolHandler(
          { collectionName: 'users', attributes: {} },
          mockExtra,
        );
        expect(result).toEqual({
          content: [{ type: 'text', text: '[object Object]' }],
          isError: true,
        });
      });
    });

    it('should say a create cut after it was sent may have run', async () => {
      const reset = new AgentUnreachableError(
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      );
      mockBuildClient.mockReturnValue({
        rpcClient: {
          collection: jest.fn().mockReturnValue({ create: jest.fn().mockRejectedValue(reset) }),
        },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClient>);

      const result = await registeredToolHandler(
        { collectionName: 'users', attributes: { name: 'a' } },
        mockExtra,
      );

      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text:
              'The agent gave no answer. The request was sent, so it may have run. Check ' +
              'whether it did before running it again.',
          },
        ],
        isError: true,
      });
    });
  });
});
