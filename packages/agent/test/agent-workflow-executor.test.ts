/* eslint-disable @typescript-eslint/no-explicit-any */

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';

import * as factories from './__factories__';
import Agent from '../src/agent';

// Mock routes so start() doesn't need a real datasource HTTP stack.
const mockSetupRoute = jest.fn();
const mockBootstrap = jest.fn();
const mockMakeRoutes = jest.fn();

jest.mock('../src/routes', () => ({
  __esModule: true,
  default: (...args) => mockMakeRoutes(...args),
}));

jest.mock('@forestadmin/datasource-customizer');

// Mock the optional executor package: start()/stop() are observable, no real DB or HTTP server.
const mockExecutorStart = jest.fn();
const mockExecutorStop = jest.fn();
const mockBuildDatabaseExecutor = jest.fn();
const mockBuildInMemoryExecutor = jest.fn();

jest.mock('@forestadmin/workflow-executor', () => ({
  __esModule: true,
  buildDatabaseExecutor: (options: unknown) => mockBuildDatabaseExecutor(options),
  buildInMemoryExecutor: (options: unknown) => mockBuildInMemoryExecutor(options),
}));

beforeEach(() => {
  jest.clearAllMocks();

  mockMakeRoutes.mockReturnValue([{ setupRoutes: mockSetupRoute, bootstrap: mockBootstrap }]);
  mockBuildDatabaseExecutor.mockReturnValue({
    start: mockExecutorStart,
    stop: mockExecutorStop,
    state: 'idle',
  });
  mockBuildInMemoryExecutor.mockReturnValue({
    start: mockExecutorStart,
    stop: mockExecutorStop,
    state: 'idle',
  });
  jest
    .mocked(DataSourceCustomizer.prototype.getDataSource)
    .mockResolvedValue(factories.dataSource.build());
});

describe('Agent.addWorkflowExecutor', () => {
  const buildOptions = (overrides: Record<string, unknown> = {}) =>
    factories.forestAdminHttpDriverOptions.build({ skipSchemaUpdate: true, ...overrides });

  describe('configuration (synchronous)', () => {
    test('wires the proxy to the default loopback port 3400', () => {
      const agent = new Agent(buildOptions());

      agent.addWorkflowExecutor();

      expect((agent as any).options.workflowExecutorUrl).toBe('http://127.0.0.1:3400');
    });

    test('honors an explicit port', () => {
      const agent = new Agent(buildOptions());

      agent.addWorkflowExecutor({ port: 5005 });

      expect((agent as any).options.workflowExecutorUrl).toBe('http://127.0.0.1:5005');
    });

    test('returns the agent for chaining', () => {
      const agent = new Agent(buildOptions());

      expect(agent.addWorkflowExecutor()).toBe(agent);
    });

    test('throws when called more than once', () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor();

      expect(() => agent.addWorkflowExecutor()).toThrow(
        'addWorkflowExecutor can only be called once.',
      );
    });

    test('throws when the workflowExecutorUrl option is already set (remote executor)', () => {
      const agent = new Agent(buildOptions({ workflowExecutorUrl: 'http://remote:4001' }));

      expect(() => agent.addWorkflowExecutor()).toThrow(
        'Cannot use addWorkflowExecutor together with the workflowExecutorUrl option',
      );
    });

    test('throws when both inMemory and database are provided', () => {
      const agent = new Agent(buildOptions());

      expect(() =>
        agent.addWorkflowExecutor({ inMemory: true, database: { uri: 'postgres://localhost/db' } }),
      ).toThrow('`inMemory` and `database` are mutually exclusive');
    });

    test('throws when the ai option is partial (bypassing the type)', () => {
      const agent = new Agent(buildOptions());

      expect(() =>
        agent.addWorkflowExecutor({
          inMemory: true,
          ai: { provider: 'anthropic' },
        } as Parameters<typeof agent.addWorkflowExecutor>[0]),
      ).toThrow('`ai` requires `provider` and `model` together');
    });

    test('throws when a non-bedrock ai option has no apiKey', () => {
      const agent = new Agent(buildOptions());

      expect(() =>
        agent.addWorkflowExecutor({
          inMemory: true,
          ai: { provider: 'openai', model: 'gpt-4.1' },
        } as Parameters<typeof agent.addWorkflowExecutor>[0]),
      ).toThrow("`ai` requires `apiKey` for provider 'openai'");
    });

    test('accepts a bedrock ai option without an apiKey', () => {
      const agent = new Agent(buildOptions());

      expect(() =>
        agent.addWorkflowExecutor({
          inMemory: true,
          ai: {
            provider: 'bedrock',
            model: 'us.anthropic.claude-sonnet-4-6-v1:0',
            region: 'eu-west-3',
          },
        }),
      ).not.toThrow();
    });

    test('throws when a bedrock ai option carries an apiKey, like the CLI does', () => {
      const agent = new Agent(buildOptions());

      expect(() =>
        agent.addWorkflowExecutor({
          inMemory: true,
          ai: {
            provider: 'bedrock',
            model: 'us.anthropic.claude-sonnet-4-6-v1:0',
            region: 'eu-west-3',
            apiKey: 'sk-dropped-silently',
          },
        } as Parameters<typeof agent.addWorkflowExecutor>[0]),
      ).toThrow('`apiKey` is not used with provider `bedrock`');
    });

    describe('bedrock region', () => {
      const OLD_ENV = process.env;

      beforeEach(() => {
        process.env = { ...OLD_ENV };
        delete process.env.AWS_REGION;
        delete process.env.AWS_DEFAULT_REGION;
      });

      afterAll(() => {
        process.env = OLD_ENV;
      });

      test('throws when no region is reachable', () => {
        const agent = new Agent(buildOptions());

        expect(() =>
          agent.addWorkflowExecutor({
            inMemory: true,
            ai: { provider: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6-v1:0' },
          }),
        ).toThrow('provider `bedrock` requires `region`, AWS_REGION or AWS_DEFAULT_REGION');
      });

      test.each(['AWS_REGION', 'AWS_DEFAULT_REGION'])('accepts %s from the environment', key => {
        process.env[key] = 'eu-west-3';
        const agent = new Agent(buildOptions());

        expect(() =>
          agent.addWorkflowExecutor({
            inMemory: true,
            ai: { provider: 'bedrock', model: 'us.anthropic.claude-sonnet-4-6-v1:0' },
          }),
        ).not.toThrow();
      });
    });
  });

  describe('boot on start()', () => {
    test('builds the executor with the agent secrets, provided agentUrl, port and database', async () => {
      const options = buildOptions();
      const agent = new Agent(options);
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent/prefix',
        database: { uri: 'postgres://localhost/db' },
        port: 4400,
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          envSecret: options.envSecret,
          authSecret: options.authSecret,
          forestServerUrl: options.forestServerUrl,
          agentUrl: 'http://my-agent/prefix',
          httpPort: 4400,
          database: { uri: 'postgres://localhost/db' },
          // Embedded: the host process keeps control of SIGTERM/SIGINT and its own exit.
          manageProcessSignals: false,
        }),
      );
      expect(mockExecutorStart).toHaveBeenCalledTimes(1);
    });

    test('forwards the executor tuning options verbatim to the builder', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
        pollingIntervalS: 12,
        stepTimeoutS: 34,
        aiInvokeTimeoutS: 56,
        stopTimeoutS: 78,
        maxChainDepth: 9,
        schemaCacheTtlS: 100,
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          pollingIntervalS: 12,
          stepTimeoutS: 34,
          aiInvokeTimeoutS: 56,
          stopTimeoutS: 78,
          maxChainDepth: 9,
          schemaCacheTtlS: 100,
        }),
      );
    });

    test('maps encryptionKey to executorEncryptionKey', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
        encryptionKey: 'a'.repeat(64),
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({ executorEncryptionKey: 'a'.repeat(64) }),
      );
    });

    test('maps the ai option to a single default aiConfigurations entry', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
        ai: { provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-test' },
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          aiConfigurations: [
            {
              name: 'default',
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              apiKey: 'sk-test',
            },
          ],
        }),
      );
    });

    test('maps a bedrock ai option without an apiKey', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
        ai: {
          provider: 'bedrock',
          model: 'us.anthropic.claude-sonnet-4-6-v1:0',
          region: 'eu-west-3',
        },
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          aiConfigurations: [
            {
              name: 'default',
              provider: 'bedrock',
              model: 'us.anthropic.claude-sonnet-4-6-v1:0',
              region: 'eu-west-3',
            },
          ],
        }),
      );
    });

    test('does not inject aiConfigurations when no ai option is given', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor.mock.calls[0][0]).not.toHaveProperty('aiConfigurations');
    });

    describe('telemetry', () => {
      test.each([true, false])('forwards telemetry: %s to the database builder', async value => {
        const agent = new Agent(buildOptions());
        agent.addWorkflowExecutor({
          agentUrl: 'http://my-agent',
          database: { uri: 'postgres://localhost/db' },
          telemetry: value,
        });

        await agent.start();

        expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
          expect.objectContaining({ telemetry: value }),
        );
      });

      test('forwards telemetry to the in-memory builder', async () => {
        const agent = new Agent(buildOptions());
        agent.addWorkflowExecutor({ agentUrl: 'http://my-agent', inMemory: true, telemetry: true });

        await agent.start();

        expect(mockBuildInMemoryExecutor).toHaveBeenCalledWith(
          expect.objectContaining({ telemetry: true }),
        );
      });

      test('does not inject telemetry when the option is omitted', async () => {
        const agent = new Agent(buildOptions());
        agent.addWorkflowExecutor({
          agentUrl: 'http://my-agent',
          database: { uri: 'postgres://localhost/db' },
        });

        await agent.start();

        expect(mockBuildDatabaseExecutor.mock.calls[0][0]).not.toHaveProperty('telemetry');
      });

      test('treats an explicit undefined as omitted, without warning', async () => {
        const logger = jest.fn();
        const agent = new Agent(buildOptions({ logger }));
        agent.addWorkflowExecutor({
          agentUrl: 'http://my-agent',
          database: { uri: 'postgres://localhost/db' },
          telemetry: undefined,
        });

        await agent.start();

        expect(mockBuildDatabaseExecutor.mock.calls[0][0]).not.toHaveProperty('telemetry');
        expect(logger).not.toHaveBeenCalledWith('Warn', expect.stringContaining('`telemetry`'));
      });

      test.each(['true', 'false', 1, null])(
        'forwards telemetry: false when the option is %p',
        async value => {
          const agent = new Agent(buildOptions({ logger: jest.fn() }));
          agent.addWorkflowExecutor({
            agentUrl: 'http://my-agent',
            database: { uri: 'postgres://localhost/db' },
            telemetry: value as unknown as boolean,
          });

          await agent.start();

          expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
            expect.objectContaining({ telemetry: false }),
          );
        },
      );

      test('warns when the option is not a boolean, at addWorkflowExecutor()', () => {
        const logger = jest.fn();
        const agent = new Agent(buildOptions({ logger }));

        agent.addWorkflowExecutor({
          inMemory: true,
          telemetry: 'true' as unknown as boolean,
        });

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          '[workflow-executor] addWorkflowExecutor: `telemetry` must be a boolean, got string. ' +
            'Telemetry stays off.',
        );
      });

      test('does not warn when the option is a boolean', () => {
        const logger = jest.fn();
        const agent = new Agent(buildOptions({ logger }));

        agent.addWorkflowExecutor({ inMemory: true, telemetry: true });

        expect(logger).not.toHaveBeenCalledWith('Warn', expect.stringContaining('`telemetry`'));
      });
    });

    test('does not inject tuning defaults when those options are omitted', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });

      await agent.start();

      const forwarded = mockBuildDatabaseExecutor.mock.calls[0][0];
      expect(forwarded.pollingIntervalS).toBeUndefined();
      expect(forwarded.stepTimeoutS).toBeUndefined();
      expect(forwarded.aiInvokeTimeoutS).toBeUndefined();
      expect(forwarded.stopTimeoutS).toBeUndefined();
      expect(forwarded.maxChainDepth).toBeUndefined();
      expect(forwarded.schemaCacheTtlS).toBeUndefined();
      expect(forwarded.executorEncryptionKey).toBeUndefined();
    });

    test('forwards exactly the mapped commonOptions shape to the database builder', async () => {
      const options = buildOptions();
      const agent = new Agent(options);
      agent.addWorkflowExecutor({
        database: { uri: 'postgres://localhost/db' },
        agentUrl: 'http://my-agent/prefix',
        port: 4400,
        pollingIntervalS: 12,
        stepTimeoutS: 34,
        aiInvokeTimeoutS: 56,
        stopTimeoutS: 78,
        maxChainDepth: 9,
        schemaCacheTtlS: 100,
        ai: { provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-test' },
        encryptionKey: 'a'.repeat(64),
      });

      await agent.start();

      expect(mockBuildDatabaseExecutor.mock.calls[0][0]).toEqual({
        envSecret: options.envSecret,
        authSecret: options.authSecret,
        forestServerUrl: options.forestServerUrl,
        agentUrl: 'http://my-agent/prefix',
        httpPort: 4400,
        pollingIntervalS: 12,
        stepTimeoutS: 34,
        aiInvokeTimeoutS: 56,
        stopTimeoutS: 78,
        maxChainDepth: 9,
        schemaCacheTtlS: 100,
        executorEncryptionKey: 'a'.repeat(64),
        aiConfigurations: [
          { name: 'default', provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-test' },
        ],
        database: { uri: 'postgres://localhost/db' },
        manageProcessSignals: false,
        logger: expect.any(Function),
      });
    });

    test('forwards exactly the mapped commonOptions shape to the in-memory builder', async () => {
      const options = buildOptions();
      const agent = new Agent(options);
      agent.addWorkflowExecutor({
        inMemory: true,
        agentUrl: 'http://my-agent/prefix',
        port: 4400,
        pollingIntervalS: 12,
        stepTimeoutS: 34,
        aiInvokeTimeoutS: 56,
        stopTimeoutS: 78,
        maxChainDepth: 9,
        schemaCacheTtlS: 100,
        ai: { provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-test' },
        encryptionKey: 'a'.repeat(64),
      });

      await agent.start();

      expect(mockBuildInMemoryExecutor.mock.calls[0][0]).toEqual({
        envSecret: options.envSecret,
        authSecret: options.authSecret,
        forestServerUrl: options.forestServerUrl,
        agentUrl: 'http://my-agent/prefix',
        httpPort: 4400,
        pollingIntervalS: 12,
        stepTimeoutS: 34,
        aiInvokeTimeoutS: 56,
        stopTimeoutS: 78,
        maxChainDepth: 9,
        schemaCacheTtlS: 100,
        executorEncryptionKey: 'a'.repeat(64),
        aiConfigurations: [
          { name: 'default', provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-test' },
        ],
        manageProcessSignals: false,
        logger: expect.any(Function),
      });
    });

    test('fails the agent start when the embedded executor fails to start', async () => {
      // No graceful degradation: a failing executor (e.g. failed agent probe / unreachable DB)
      // must crash agent.start() rather than leave the agent serving a dead executor.
      mockExecutorStart.mockRejectedValueOnce(new Error('agent probe failed'));
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });

      await expect(agent.start()).rejects.toThrow('agent probe failed');
    });

    test('forwards executor logs through the agent logger with a prefix', async () => {
      const logger = jest.fn();
      mockBuildDatabaseExecutor.mockImplementation((opts: any) => {
        opts.logger('Warn', 'something happened');

        return { start: mockExecutorStart, stop: mockExecutorStop, state: 'idle' };
      });
      const agent = new Agent(buildOptions({ logger }));
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });

      await agent.start();

      expect(logger).toHaveBeenCalledWith('Warn', '[workflow-executor] something happened');
    });

    test('forwards the executor structured log context onto the message', async () => {
      const logger = jest.fn();
      mockBuildDatabaseExecutor.mockImplementation((opts: any) => {
        opts.logger('Error', 'step failed', { runId: 'run-1', error: 'boom' });

        return { start: mockExecutorStart, stop: mockExecutorStop, state: 'idle' };
      });
      const agent = new Agent(buildOptions({ logger }));
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });

      await agent.start();

      // The agent logger only takes an Error as 3rd arg, so the context must survive in the
      // message rather than being dropped.
      expect(logger).toHaveBeenCalledWith(
        'Error',
        '[workflow-executor] step failed {"runId":"run-1","error":"boom"}',
      );
    });

    test('derives the agentUrl from the standalone server port and prefix', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({ database: { uri: 'postgres://localhost/db' } });
      agent.mountOnStandaloneServer(0);

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          agentUrl: `http://127.0.0.1:${agent.standaloneServerPort}/prefix`,
        }),
      );

      await agent.stop();
    });

    test('derives the agentUrl using the standalone server host when one is provided', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({ database: { uri: 'postgres://localhost/db' } });
      // A specific bind host must be used verbatim, not replaced by a hard-coded 127.0.0.1.
      agent.mountOnStandaloneServer(0, 'localhost');

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          agentUrl: `http://localhost:${agent.standaloneServerPort}/prefix`,
        }),
      );

      await agent.stop();
    });

    test('maps a wildcard standalone host to loopback for the agentUrl', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({ database: { uri: 'postgres://localhost/db' } });
      // 0.0.0.0 is a bind wildcard, not a connectable address → the executor must use loopback.
      agent.mountOnStandaloneServer(0, '0.0.0.0');

      await agent.start();

      expect(mockBuildDatabaseExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          agentUrl: `http://127.0.0.1:${agent.standaloneServerPort}/prefix`,
        }),
      );

      await agent.stop();
    });

    test('throws when no database is configured', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({ agentUrl: 'http://my-agent' });

      await expect(agent.start()).rejects.toThrow(
        'Embedded workflow executor requires a database to persist run state',
      );
      expect(mockBuildDatabaseExecutor).not.toHaveBeenCalled();
    });

    test('builds an in-memory executor without any database when inMemory is set', async () => {
      const options = buildOptions();
      const agent = new Agent(options);
      agent.addWorkflowExecutor({ agentUrl: 'http://my-agent', inMemory: true, port: 4400 });

      await agent.start();

      expect(mockBuildInMemoryExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          envSecret: options.envSecret,
          authSecret: options.authSecret,
          agentUrl: 'http://my-agent',
          httpPort: 4400,
          manageProcessSignals: false,
        }),
      );
      // In-memory: the database builder must never be reached.
      expect(mockBuildDatabaseExecutor).not.toHaveBeenCalled();
      expect(mockExecutorStart).toHaveBeenCalledTimes(1);
    });

    test('warns that in-memory runs are not persisted', async () => {
      const logger = jest.fn();
      const agent = new Agent(buildOptions({ logger }));
      agent.addWorkflowExecutor({ agentUrl: 'http://my-agent', inMemory: true });

      await agent.start();

      expect(logger).toHaveBeenCalledWith('Warn', expect.stringContaining('in-memory run store'));
    });

    test('throws when the agentUrl cannot be derived (not standalone) and is not provided', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({ database: { uri: 'postgres://localhost/db' } });

      await expect(agent.start()).rejects.toThrow('unable to derive the agent URL');
      expect(mockBuildDatabaseExecutor).not.toHaveBeenCalled();
    });

    test('does not build an executor when addWorkflowExecutor was not called', async () => {
      const agent = new Agent(buildOptions());

      await agent.start();

      expect(mockBuildDatabaseExecutor).not.toHaveBeenCalled();
    });
  });

  describe('stop()', () => {
    test('stops the embedded executor', async () => {
      const agent = new Agent(buildOptions());
      agent.addWorkflowExecutor({
        agentUrl: 'http://my-agent',
        database: { uri: 'postgres://localhost/db' },
      });
      await agent.start();

      await agent.stop();

      expect(mockExecutorStop).toHaveBeenCalledTimes(1);
    });
  });
});
