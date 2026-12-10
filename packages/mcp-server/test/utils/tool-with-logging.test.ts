import { AgentHttpError } from '@forestadmin/agent-client';
import { z } from 'zod';

import registerToolWithLogging from '../../src/utils/tool-with-logging';

describe('registerToolWithLogging', () => {
  let mockMcpServer: { registerTool: jest.Mock };
  let mockLogger: jest.Mock;
  let registeredHandler: (args: unknown, extra: unknown) => Promise<unknown>;

  const toolConfig = {
    title: 'Test Tool',
    description: 'A test tool',
    inputSchema: {
      name: z.string(),
      count: z.number(),
    },
  };

  beforeEach(() => {
    mockMcpServer = {
      registerTool: jest.fn((_, __, handler) => {
        registeredHandler = handler;
      }),
    };
    mockLogger = jest.fn();
  });

  describe('tool registration', () => {
    it('should register the tool with the MCP server', () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      expect(mockMcpServer.registerTool).toHaveBeenCalledWith(
        'test-tool',
        toolConfig,
        expect.any(Function),
      );
    });

    it('should return the tool name', () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      const result = registerToolWithLogging(
        mockMcpServer as never,
        'my-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      expect(result).toBe('my-tool');
    });
  });

  describe('validation error logging', () => {
    it('should log validation error when arguments are invalid', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const invalidArgs = { name: 123, count: 'not a number' };
      await registeredHandler(invalidArgs, {});

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining('Tool "test-tool" validation error:'),
      );
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('name:'));
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('count:'));
    });

    it('should log validation error for missing required field', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const missingFieldArgs = { name: 'test' };
      await registeredHandler(missingFieldArgs, {});

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining('Tool "test-tool" validation error:'),
      );
      expect(mockLogger).toHaveBeenCalledWith('Error', expect.stringContaining('count:'));
    });

    it('should not log when arguments are valid', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const validArgs = { name: 'test', count: 42 };
      await registeredHandler(validArgs, {});

      expect(mockLogger).not.toHaveBeenCalled();
    });
  });

  describe('handler execution', () => {
    it('should call the handler with the original arguments', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const args = { name: 'test', count: 42 };
      const extra = { sessionId: '123' };
      await registeredHandler(args, extra);

      expect(handler).toHaveBeenCalledWith(args, extra);
    });

    it('should return the handler result', async () => {
      const expectedResult = { content: [{ type: 'text', text: 'success' }] };
      const handler = jest.fn().mockResolvedValue(expectedResult);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});

      expect(result).toBe(expectedResult);
    });

    it('should catch handler errors and return isError result without logging', async () => {
      const error = new Error('Handler failed');
      const handler = jest.fn().mockRejectedValue(error);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: expect.stringContaining('Handler failed') }],
        isError: true,
      });
      expect(mockLogger).not.toHaveBeenCalled();
    });

    it('should stringify non-Error throws in isError result', async () => {
      const handler = jest.fn().mockRejectedValue({ code: 'FAIL', detail: 'something broke' });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: '{"code":"FAIL","detail":"something broke"}' }],
        isError: true,
      });
    });

    it('should fallback to String() when JSON.stringify returns undefined', async () => {
      const handler = jest.fn().mockRejectedValue(undefined);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'undefined' }],
        isError: true,
      });
    });

    it('should fallback to String() when thrown value has circular references', async () => {
      const circular: Record<string, unknown> = { name: 'loop' };
      circular.self = circular;
      const handler = jest.fn().mockRejectedValue(circular);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: '[object Object]' }],
        isError: true,
      });
    });

    it('should surface the agent error detail and HTTP status for an AgentHttpError', async () => {
      const error = new AgentHttpError(422, {
        errors: [{ name: 'ValidationError', detail: 'The value "reason" is required' }],
      });
      const handler = jest.fn().mockRejectedValue(error);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'The value "reason" is required (HTTP 422)' }],
        isError: true,
      });
    });

    it('should return the generic HTTP message without a doubled status when the body is not JSON:API', async () => {
      const error = new AgentHttpError(500, '<html>Internal Server Error</html>');
      const handler = jest.fn().mockRejectedValue(error);

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Agent responded with HTTP 500' }],
        isError: true,
      });
    });

    it('should use the message of a thrown non-Error object that has one', async () => {
      const handler = jest.fn().mockRejectedValue({ message: 'boom', code: 'X' });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const result = await registeredHandler({ name: 'test', count: 42 }, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'boom' }],
        isError: true,
      });
    });

    it('should call handler even when validation fails', async () => {
      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'test-tool',
        toolConfig,
        handler,
        mockLogger,
        undefined,
      );

      const invalidArgs = { name: 123, count: 'bad' };
      await registeredHandler(invalidArgs, {});

      expect(handler).toHaveBeenCalledWith(invalidArgs, {});
    });
  });

  describe('optional fields', () => {
    it('should handle optional fields in schema', async () => {
      const optionalConfig = {
        title: 'Optional Tool',
        description: 'Tool with optional fields',
        inputSchema: {
          name: z.string(),
          description: z.string().optional(),
        },
      };

      const handler = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });

      registerToolWithLogging(
        mockMcpServer as never,
        'optional-tool',
        optionalConfig,
        handler,
        mockLogger,
        undefined,
      );

      await registeredHandler({ name: 'test' }, {});

      expect(mockLogger).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledWith({ name: 'test' }, {});
    });
  });

  describe('tool-call telemetry', () => {
    function register(handler: jest.Mock, toolCallRecorder?: { record: jest.Mock }) {
      registerToolWithLogging(
        mockMcpServer as never,
        'list',
        toolConfig,
        handler,
        mockLogger,
        toolCallRecorder,
      );
    }

    it('records a successful call under its tool name, with its duration and nothing else', async () => {
      const record = jest.fn();
      const result = { content: [{ type: 'text', text: 'ok' }] };
      register(jest.fn().mockResolvedValue(result), { record });

      await expect(registeredHandler({ name: 'users', count: 1 }, {})).resolves.toBe(result);

      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith({
        tool: 'list',
        outcome: 'success',
        durationMs: expect.any(Number),
      });
    });

    it('records a failed call with the class of the error it started from', async () => {
      const record = jest.fn();
      register(jest.fn().mockRejectedValue(new AgentHttpError(500, {})), { record });

      const result = await registeredHandler({ name: 'users', count: 1 }, {});

      expect(result).toMatchObject({ isError: true });
      expect(record).toHaveBeenCalledWith({
        tool: 'list',
        outcome: 'error',
        errorClass: 'AgentHttpError',
        durationMs: expect.any(Number),
      });
    });

    it('records an error it does not know as Unexpected', async () => {
      const record = jest.fn();
      register(jest.fn().mockRejectedValue(new Error('boom')), { record });

      await registeredHandler({ name: 'users', count: 1 }, {});

      expect(record).toHaveBeenCalledWith({
        tool: 'list',
        outcome: 'error',
        errorClass: 'Unexpected',
        durationMs: expect.any(Number),
      });
    });

    it('measures the time the handler took', async () => {
      const record = jest.fn();
      const now = jest.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_250);
      register(jest.fn().mockResolvedValue({ content: [] }), { record });

      await registeredHandler({ name: 'users', count: 1 }, {});

      expect(record).toHaveBeenCalledWith({ tool: 'list', outcome: 'success', durationMs: 250 });
      now.mockRestore();
    });

    it('still answers a successful write as a success when recording throws', async () => {
      const record = jest.fn(() => {
        throw new Error('telemetry down');
      });
      const result = { content: [{ type: 'text', text: 'created' }] };
      register(jest.fn().mockResolvedValue(result), { record });

      await expect(registeredHandler({ name: 'users', count: 1 }, {})).resolves.toBe(result);
      expect(mockLogger).toHaveBeenCalledWith(
        'Warn',
        'Tool telemetry could not record the call to "list": telemetry down',
      );
    });

    it('answers the tool error unchanged when recording a failure throws', async () => {
      const record = jest.fn(() => {
        throw new Error('telemetry down');
      });
      register(jest.fn().mockRejectedValue(new Error('Collection not found')), { record });

      await expect(registeredHandler({ name: 'users', count: 1 }, {})).resolves.toEqual({
        content: [{ type: 'text', text: 'Collection not found' }],
        isError: true,
      });
    });

    it('records nothing and answers as before when telemetry is off', async () => {
      const result = { content: [{ type: 'text', text: 'ok' }] };
      register(jest.fn().mockResolvedValue(result));

      await expect(registeredHandler({ name: 'users', count: 1 }, {})).resolves.toBe(result);
      expect(mockLogger).not.toHaveBeenCalledWith('Warn', expect.anything());
    });
  });
});
