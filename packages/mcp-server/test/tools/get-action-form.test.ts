import type { ForestServerClient } from '../../src/http-client';
import type { Logger } from '../../src/server';
import type { RegisteredToolConfig } from '../helpers/registered-tool-config';
import type { Action } from '@forestadmin/agent-client';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types';

import { AgentHttpError, AgentUnreachableError } from '@forestadmin/agent-client';
import describeActionForm from '@forestadmin/agent-client/dist/action-fields/form-description';

import declareGetActionFormTool from '../../src/tools/get-action-form';
import { buildClientWithActions } from '../../src/utils/agent-caller';
import { clearSchemaCache } from '../../src/utils/schema-fetcher';

jest.mock('../../src/utils/agent-caller');

function withDescribeForm<T extends object>(
  double: T,
): T & { describeForm: Action['describeForm'] } {
  return Object.assign(double, {
    describeForm: (overrides?: Record<string, unknown>) =>
      describeActionForm(double as never, overrides),
  });
}

const mockLogger: Logger = jest.fn();
const mockForestServerClient: ForestServerClient = {
  forestServerUrl: 'https://api.forestadmin.com',
  fetchSchema: jest.fn().mockResolvedValue([]),
  listMcpEnabledWorkflows: jest.fn(),
  getMcpWorkflowById: jest.fn(),
  triggerMcpWorkflow: jest.fn(),
  getMcpWorkflowRun: jest.fn(),
  getSemanticLayerCollection: jest.fn(),
  getSemanticLayerActionDescription: jest.fn(),
};

const mockBuildClientWithActions = buildClientWithActions as jest.MockedFunction<
  typeof buildClientWithActions
>;

describe('declareGetActionFormTool', () => {
  let mcpServer: McpServer;
  let registeredToolHandler: (options: unknown, extra: unknown) => Promise<unknown>;
  let registeredToolConfig: RegisteredToolConfig;

  beforeEach(() => {
    jest.clearAllMocks();

    mcpServer = {
      registerTool: jest.fn((name, config, handler) => {
        registeredToolConfig = config;
        registeredToolHandler = handler;
      }),
    } as unknown as McpServer;
  });

  describe('tool registration', () => {
    it('should register a tool named "getActionForm"', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(mcpServer.registerTool).toHaveBeenCalledWith(
        'getActionForm',
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('should register tool with correct title and description', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.title).toBe('Retrieve action form');
      expect(registeredToolConfig.description).toContain(
        'Retrieve and validate the form for a specific action',
      );
      expect(registeredToolConfig.description).toContain('canExecute');
    });

    it('tells the model to fill revealed fields even once canExecute is true', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.description).toContain(
        'look for fields that were not in the previous response',
      );
      expect(registeredToolConfig.description).toContain(
        '"canExecute" only means the required fields are filled',
      );
    });

    it('should be annotated as read-only', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.annotations).toEqual({ readOnlyHint: true });
    });

    it('should define correct input schema', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      expect(registeredToolConfig.inputSchema).toHaveProperty('collectionName');
      expect(registeredToolConfig.inputSchema).toHaveProperty('actionName');
      expect(registeredToolConfig.inputSchema).toHaveProperty('recordIds');
      expect(registeredToolConfig.inputSchema).toHaveProperty('values');
    });

    it('should use string type for collectionName when no collection names provided', () => {
      declareGetActionFormTool(mcpServer, {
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
      declareGetActionFormTool(mcpServer, {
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

    it('should accept array of strings or numbers for recordIds', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      const schema = registeredToolConfig.inputSchema as Record<
        string,
        { parse: (value: unknown) => unknown }
      >;
      expect(() => schema.recordIds.parse(['1', '2', '3'])).not.toThrow();
      expect(() => schema.recordIds.parse([1, 2, 3])).not.toThrow();
      expect(() => schema.recordIds.parse(['1', 2, '3'])).not.toThrow();
    });

    it('should accept null for recordIds (global actions)', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      const schema = registeredToolConfig.inputSchema as Record<
        string,
        { parse: (value: unknown) => unknown }
      >;
      expect(() => schema.recordIds.parse(null)).not.toThrow();
    });

    it('should accept optional values parameter', () => {
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });

      const schema = registeredToolConfig.inputSchema as Record<
        string,
        { parse: (value: unknown) => unknown }
      >;
      expect(() => schema.values.parse(undefined)).not.toThrow();
      expect(() => schema.values.parse({ fieldName: 'value' })).not.toThrow();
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
      declareGetActionFormTool(mcpServer, {
        forestServerClient: mockForestServerClient,
        logger: mockLogger,
        collectionNames: [],
      });
    });

    it('should call buildClientWithActions with the extra parameter and forestServerUrl', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1, 2] },
        mockExtra,
      );

      expect(mockBuildClientWithActions).toHaveBeenCalledWith(
        mockExtra,
        expect.objectContaining({ forestServerClient: mockForestServerClient, logger: mockLogger }),
      );
    });

    it('should call rpcClient.collection with the collection name', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      await registeredToolHandler(
        { collectionName: 'products', actionName: 'archive', recordIds: [1] },
        mockExtra,
      );

      expect(mockCollection).toHaveBeenCalledWith('products');
    });

    it('should call action with the action name and recordIds', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const recordIds = [1, 2, 3];
      await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds },
        mockExtra,
      );

      expect(mockAction).toHaveBeenCalledWith('sendEmail', { recordIds });
    });

    it('should call tryToSetFields when values are provided', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const values = { subject: 'Test', message: 'Hello' };
      await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1], values },
        mockExtra,
      );

      expect(mockTryToSetFields).toHaveBeenCalledWith(values);
    });

    // Resolving here would put the bytes back in the model's context, and handing the handle to a
    // change hook makes it read `.buffer` off a string and throw a 500. So it is withheld, and the
    // other values still reach the hook.
    it('withholds an upload handle from the change hooks instead of resolving it', async () => {
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([]),
          tryToSetFields: mockTryToSetFields,
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const values = {
        document: '$uploadedFile:some-token',
        attachments: ['$uploadedFile:another'],
        note: 'hello',
      };
      await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1], values },
        mockExtra,
      );

      expect(mockTryToSetFields).toHaveBeenCalledWith({ note: 'hello' });
    });

    // Withholding must not make the field unsatisfiable: the agent never sees the handle, so
    // counting it as missing would leave canExecute false with nothing the model could send.
    it('counts a withheld handle as filling its required field, and echoes it back', async () => {
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'Document',
              getType: () => 'File',
              getTypeName: () => 'File',
              getEffectiveTypeName: () => 'File',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: mockTryToSetFields,
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        {
          collectionName: 'users',
          actionName: 'sendEmail',
          recordIds: [1],
          values: { Document: '$uploadedFile:some-token' },
        },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(payload.canExecute).toBe(true);
      expect(payload.requiredFields).toEqual([]);
      expect(payload.fields[0].value).toBe('$uploadedFile:some-token');
    });

    it('does the same for a FileList: the array of handles fills the field and is echoed back', async () => {
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'Attachments',
              getType: () => ['File'],
              getTypeName: () => 'FileList',
              getEffectiveTypeName: () => 'FileList',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: mockTryToSetFields,
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        {
          collectionName: 'users',
          actionName: 'sendEmail',
          recordIds: [1],
          values: { Attachments: ['$uploadedFile:a', '$uploadedFile:b'] },
        },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(payload.canExecute).toBe(true);
      expect(payload.fields[0].value).toEqual(['$uploadedFile:a', '$uploadedFile:b']);
    });

    it('reports a v1 String field carrying the file picker widget as a File, and leaves its neighbours alone', async () => {
      const mockGetEnumField = jest.fn().mockReturnValue({
        getOptions: () => ['Passport', 'Driving licence'],
      });
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'doc_type_0',
              getType: () => 'Enum',
              getTypeName: () => 'Enum',
              getEffectiveTypeName: () => 'Enum',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({ hook: 'onFieldChanged' }),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
            {
              getName: () => 'file_0',
              getType: () => 'String',
              getTypeName: () => 'String',
              getEffectiveTypeName: () => 'File',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({ hook: 'onFieldChanged' }),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
            {
              getName: () => 'comments_0',
              getType: () => 'String',
              getTypeName: () => 'String',
              getEffectiveTypeName: () => 'String',
              getValue: () => undefined,
              isRequired: () => false,
              getPlainField: () => ({ hook: 'onFieldChanged' }),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: jest.fn().mockResolvedValue([]),
          getEnumField: mockGetEnumField,
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'KYC - Upload doc.', recordIds: [1] },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(payload.fields).toEqual([
        {
          name: 'doc_type_0',
          type: 'Enum',
          value: undefined,
          isRequired: true,
          enumValues: ['Passport', 'Driving licence'],
        },
        { name: 'file_0', type: 'File', value: undefined, isRequired: true },
        { name: 'comments_0', type: 'String', value: undefined, isRequired: false },
      ]);
      expect(mockGetEnumField).toHaveBeenCalledWith('doc_type_0');
    });

    it('reports a v1 list of Strings carrying the file picker widget as a FileList, and a native File as a File', async () => {
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'files_0',
              getType: () => ['String'],
              getTypeName: () => 'StringList',
              getEffectiveTypeName: () => 'FileList',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
            {
              getName: () => 'Document',
              getType: () => 'File',
              getTypeName: () => 'File',
              getEffectiveTypeName: () => 'File',
              getValue: () => undefined,
              isRequired: () => false,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: jest.fn().mockResolvedValue([]),
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'KYC - Upload doc.', recordIds: [1] },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(payload.fields).toEqual([
        { name: 'files_0', type: 'FileList', value: undefined, isRequired: true },
        { name: 'Document', type: 'File', value: undefined, isRequired: false },
      ]);
    });

    it('withholds and echoes a handle sent to a v1 String file picker field, still reported as a File', async () => {
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'file_0',
              getType: () => 'String',
              getTypeName: () => 'String',
              getEffectiveTypeName: () => 'File',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({ hook: 'onFieldChanged' }),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
            {
              getName: () => 'comments_0',
              getType: () => 'String',
              getTypeName: () => 'String',
              getEffectiveTypeName: () => 'String',
              getValue: () => 'signed today',
              isRequired: () => false,
              getPlainField: () => ({ hook: 'onFieldChanged' }),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: mockTryToSetFields,
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        {
          collectionName: 'users',
          actionName: 'KYC - Upload doc.',
          recordIds: [1],
          values: { file_0: '$uploadedFile:kyc-token', comments_0: 'signed today' },
        },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(mockTryToSetFields).toHaveBeenCalledWith({ comments_0: 'signed today' });
      expect(payload.fields).toEqual([
        {
          name: 'file_0',
          type: 'File',
          value: '$uploadedFile:kyc-token',
          isRequired: true,
        },
        { name: 'comments_0', type: 'String', value: 'signed today', isRequired: false },
      ]);
      expect(payload.canExecute).toBe(true);
      expect(payload.requiredFields).toEqual([]);
    });

    // `in` would walk the prototype chain: a field literally named toString would read as filled
    // by Object.prototype.toString — a function — and canExecute would come back true on an empty
    // form.
    it('does not count a field named like an Object.prototype member as filled', async () => {
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'toString',
              getType: () => 'String',
              getTypeName: () => 'String',
              getEffectiveTypeName: () => 'String',
              getValue: () => undefined,
              isRequired: () => true,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => null }),
            },
          ]),
          tryToSetFields: jest.fn().mockResolvedValue([]),
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        {
          collectionName: 'users',
          actionName: 'sendEmail',
          recordIds: [1],
          values: { note: 'hello' },
        },
        mockExtra,
      );
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0].text);

      expect(payload.canExecute).toBe(false);
      expect(payload.requiredFields).toEqual(['toString']);
    });

    it('should not call tryToSetFields when values are not provided', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      expect(mockTryToSetFields).not.toHaveBeenCalled();
    });

    it('should return form fields with their properties', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
        {
          getName: () => 'message',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => 'Default message',
          isRequired: () => false,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const expectedResponse = {
        fields: [
          { name: 'subject', type: 'String', value: undefined, isRequired: true },
          { name: 'message', type: 'String', value: 'Default message', isRequired: false },
        ],
        canExecute: false,
        requiredFields: ['subject'],
        skippedFields: [],
      };

      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify(expectedResponse) }],
      });
    });

    it('should return canExecute true when all required fields have values', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => 'Test Subject',
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
        {
          getName: () => 'message',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => 'Test Message',
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(true);
      expect(parsedResult.requiredFields).toEqual([]);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute false when some required fields are missing values', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
        {
          getName: () => 'message',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => 'Test Message',
          isRequired: () => false,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(false);
      expect(parsedResult.requiredFields).toEqual(['subject']);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute true when required field has falsy value 0', async () => {
      const mockFields = [
        {
          getName: () => 'quantity',
          getType: () => 'Number',
          getTypeName: () => 'Number',
          getEffectiveTypeName: () => 'Number',
          getValue: () => 0,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'updateQuantity', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(true);
      expect(parsedResult.requiredFields).toEqual([]);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute true when required field has falsy value false', async () => {
      const mockFields = [
        {
          getName: () => 'isActive',
          getType: () => 'Boolean',
          getTypeName: () => 'Boolean',
          getEffectiveTypeName: () => 'Boolean',
          getValue: () => false,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'setStatus', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(true);
      expect(parsedResult.requiredFields).toEqual([]);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute true when required field has empty string value', async () => {
      const mockFields = [
        {
          getName: () => 'notes',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => '',
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'addNotes', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(true);
      expect(parsedResult.requiredFields).toEqual([]);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute false when required field has null value', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => null,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(false);
      expect(parsedResult.requiredFields).toEqual(['subject']);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return canExecute true when there are no required fields', async () => {
      const mockFields = [
        {
          getName: () => 'optionalField',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => false,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.canExecute).toBe(true);
      expect(parsedResult.requiredFields).toEqual([]);
      expect(parsedResult.skippedFields).toEqual([]);
    });

    it('should return enumValues for Enum type fields', async () => {
      const mockFields = [
        {
          getName: () => 'status',
          getType: () => 'Enum',
          getTypeName: () => 'Enum',
          getEffectiveTypeName: () => 'Enum',
          getValue: () => undefined,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
        {
          getName: () => 'message',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => false,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockGetEnumField = jest.fn().mockReturnValue({
        getOptions: () => ['Active', 'Inactive', 'Pending'],
      });
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
          getEnumField: mockGetEnumField,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'updateStatus', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.fields).toEqual([
        {
          name: 'status',
          type: 'Enum',
          value: undefined,
          isRequired: true,
          enumValues: ['Active', 'Inactive', 'Pending'],
        },
        { name: 'message', type: 'String', value: undefined, isRequired: false },
      ]);
      expect(mockGetEnumField).toHaveBeenCalledWith('status');
    });

    it('should not let a form with an invalid value execute, and name it', async () => {
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'amount',
              getType: () => 'Number',
              getTypeName: () => 'Number',
              getEffectiveTypeName: () => 'Number',
              getValue: () => '12',
              isRequired: () => true,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => undefined }),
            },
          ]),
          tryToSetFields: jest.fn().mockResolvedValue([]),
          getEnumField: jest.fn().mockReturnValue({ getOptions: () => undefined }),
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'refund', recordIds: [1], values: { amount: '12' } },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult).toMatchObject({
        canExecute: false,
        requiredFields: [],
        invalidValues: [{ field: 'amount', expected: 'a number' }],
      });
    });

    it('should return enumValues for a list of Enum', async () => {
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: jest.fn().mockReturnValue([
            {
              getName: () => 'tags',
              getType: () => ['Enum'],
              getTypeName: () => 'EnumList',
              getEffectiveTypeName: () => 'EnumList',
              getValue: () => undefined,
              isRequired: () => false,
              getPlainField: () => ({}),
              getMultipleChoiceField: () => ({ getOptions: () => undefined }),
            },
          ]),
          tryToSetFields: jest.fn().mockResolvedValue([]),
          getEnumField: jest.fn().mockReturnValue({ getOptions: () => ['vip', 'new'] }),
        }),
      );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'tag', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.fields).toEqual([
        { name: 'tags', type: 'EnumList', isRequired: false, enumValues: ['vip', 'new'] },
      ]);
    });

    it('should return description and allowedValues for choice widget fields', async () => {
      const mockFields = [
        {
          getName: () => 'plan',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => true,
          getPlainField: () => ({ description: 'Subscription plan' }),
          getMultipleChoiceField: () => ({
            getOptions: () => [
              { label: 'Basic', value: 'basic' },
              { label: 'Premium', value: 'premium' },
            ],
          }),
        },
        {
          getName: () => 'priority',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => false,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => ['low', 'high'] }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'subscribe', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.fields).toEqual([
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

    it('should handle empty fields array', async () => {
      const mockGetFields = jest.fn().mockReturnValue([]);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const expectedResponse = {
        fields: [],
        canExecute: true,
        requiredFields: [],
        skippedFields: [],
      };

      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify(expectedResponse) }],
      });
    });

    it('should tell the developer to upload the schema when Forest Admin has none yet', async () => {
      clearSchemaCache();
      jest
        .mocked(mockForestServerClient.fetchSchema)
        .mockResolvedValueOnce(
          {} as unknown as Awaited<ReturnType<ForestServerClient['fetchSchema']>>,
        );
      const mockAction = jest
        .fn()
        .mockResolvedValue(
          withDescribeForm({ getFields: jest.fn().mockReturnValue([]), tryToSetFields: jest.fn() }),
        );
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: jest.fn().mockReturnValue({ action: mockAction }) },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text:
              'Forest Admin has no schema for this environment, and will not until the developer ' +
              'starts the agent with schema upload enabled; this call works again once Forest ' +
              'Admin has the schema.',
          },
        ],
        isError: true,
      });
    });

    it('should return skipped fields when tryToSetFields skips fields due to dynamic form behavior', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => 'Test Subject',
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      // tryToSetFields returns skipped fields (e.g., 'removedField' was removed by dynamic form)
      const mockTryToSetFields = jest
        .fn()
        .mockResolvedValue(['removedField', 'anotherRemovedField']);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        {
          collectionName: 'users',
          actionName: 'sendEmail',
          recordIds: [1],
          values: { subject: 'Test', removedField: 'value', anotherRemovedField: 'value2' },
        },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.skippedFields).toEqual(['removedField', 'anotherRemovedField']);
      expect(parsedResult.canExecute).toBe(true);
    });

    it('should return empty skippedFields when no values are provided', async () => {
      const mockFields = [
        {
          getName: () => 'subject',
          getType: () => 'String',
          getTypeName: () => 'String',
          getEffectiveTypeName: () => 'String',
          getValue: () => undefined,
          isRequired: () => true,
          getPlainField: () => ({}),
          getMultipleChoiceField: () => ({ getOptions: () => undefined }),
        },
      ];
      const mockGetFields = jest.fn().mockReturnValue(mockFields);
      const mockTryToSetFields = jest.fn().mockResolvedValue([]);
      const mockAction = jest.fn().mockResolvedValue(
        withDescribeForm({
          getFields: mockGetFields,
          tryToSetFields: mockTryToSetFields,
        }),
      );
      const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
      mockBuildClientWithActions.mockResolvedValue({
        rpcClient: { collection: mockCollection },
        authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
      } as unknown as ReturnType<typeof buildClientWithActions>);

      const result = await registeredToolHandler(
        { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
        mockExtra,
      );

      const parsedResult = JSON.parse((result as { content: { text: string }[] }).content[0].text);
      expect(parsedResult.skippedFields).toEqual([]);
      // tryToSetFields should not have been called since no values were provided
      expect(mockTryToSetFields).not.toHaveBeenCalled();
    });

    describe('when the agent fails to load the form', () => {
      function agentFailing(error: unknown) {
        const mockCollection = jest
          .fn()
          .mockReturnValue({ action: jest.fn().mockRejectedValue(error) });
        mockBuildClientWithActions.mockResolvedValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClientWithActions>);
      }

      const loadForm = () =>
        registeredToolHandler(
          { collectionName: 'users', actionName: 'sendEmail', recordIds: [1] },
          mockExtra,
        );

      it('should hide the detail of a 5xx from the model and log it', async () => {
        agentFailing(new AgentHttpError(500, { errors: [{ detail: 'hook crashed' }] }));

        await expect(loadForm()).resolves.toEqual({
          content: [{ type: 'text', text: 'Agent responded with HTTP 500' }],
          isError: true,
        });
        expect(mockLogger).toHaveBeenCalledWith('Warn', 'Agent answered HTTP 500: hook crashed');
      });

      it.each([
        [
          'a refused connection',
          new AgentUnreachableError(
            Object.assign(new Error('connect ECONNREFUSED 10.0.0.4:3310'), {
              code: 'ECONNREFUSED',
            }),
          ),
        ],
        ['an answer without a valid HTTP status', new AgentHttpError(0, undefined, '')],
      ])('should say the agent could not be reached on %s, without its host', async (_, error) => {
        agentFailing(error);

        await expect(loadForm()).resolves.toEqual({
          content: [{ type: 'text', text: 'The agent could not be reached.' }],
          isError: true,
        });
      });
    });

    describe('values parsing', () => {
      it('should parse values sent as JSON string (LLM workaround)', () => {
        const values = { subject: 'Test', message: 'Hello' };
        const valuesAsString = JSON.stringify(values);

        const inputSchema = registeredToolConfig.inputSchema as Record<
          string,
          { parse: (value: unknown) => unknown }
        >;
        const parsedValues = inputSchema.values.parse(valuesAsString);

        expect(parsedValues).toEqual(values);
      });

      it('should handle values as object when not sent as string', async () => {
        const mockGetFields = jest.fn().mockReturnValue([]);
        const mockTryToSetFields = jest.fn().mockResolvedValue([]);
        const mockAction = jest.fn().mockResolvedValue(
          withDescribeForm({
            getFields: mockGetFields,
            tryToSetFields: mockTryToSetFields,
          }),
        );
        const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
        mockBuildClientWithActions.mockResolvedValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClientWithActions>);

        const values = { subject: 'Test', message: 'Hello' };
        await registeredToolHandler(
          { collectionName: 'users', actionName: 'sendEmail', recordIds: [1], values },
          mockExtra,
        );

        expect(mockTryToSetFields).toHaveBeenCalledWith(values);
      });
    });

    describe('error handling', () => {
      it('should propagate errors from the action call', async () => {
        const agentError = new Error('Action not found');
        const mockAction = jest.fn().mockRejectedValue(agentError);
        const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
        mockBuildClientWithActions.mockResolvedValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClientWithActions>);

        const result = await registeredToolHandler(
          { collectionName: 'users', actionName: 'nonExistent', recordIds: [1] },
          mockExtra,
        );
        expect(result).toEqual({
          content: [{ type: 'text', text: expect.stringContaining('Action not found') }],
          isError: true,
        });
      });

      it('should propagate errors from tryToSetFields call', async () => {
        const tryToSetFieldsError = new Error('Invalid field value');
        const mockGetFields = jest.fn().mockReturnValue([]);
        const mockTryToSetFields = jest.fn().mockRejectedValue(tryToSetFieldsError);
        const mockAction = jest.fn().mockResolvedValue(
          withDescribeForm({
            getFields: mockGetFields,
            tryToSetFields: mockTryToSetFields,
          }),
        );
        const mockCollection = jest.fn().mockReturnValue({ action: mockAction });
        mockBuildClientWithActions.mockResolvedValue({
          rpcClient: { collection: mockCollection },
          authData: { userId: 1, renderingId: '123', environmentId: 1, projectId: 1 },
        } as unknown as ReturnType<typeof buildClientWithActions>);

        const result = await registeredToolHandler(
          {
            collectionName: 'users',
            actionName: 'sendEmail',
            recordIds: [1],
            values: { invalidField: 'value' },
          },
          mockExtra,
        );
        expect(result).toEqual({
          content: [{ type: 'text', text: expect.stringContaining('Invalid field value') }],
          isError: true,
        });
      });
    });
  });
});
