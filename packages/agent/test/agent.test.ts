/* eslint-disable max-classes-per-file */
/* eslint-disable @typescript-eslint/no-explicit-any */

import type { DataSourceFactory } from '@forestadmin/datasource-toolkit';

import { DataSourceCustomizer } from '@forestadmin/datasource-customizer';
import * as McpServer from '@forestadmin/mcp-server';
import { readFile } from 'fs/promises';

import * as factories from './__factories__';
import Agent from '../src/agent';
import { installAuditTrailHooks } from '../src/audit-trail';
import FrameworkMounter from '../src/framework-mounter';
import SchemaGenerator from '../src/utils/forest-schema/generator';

// Mock routes
const mockSetupRoute = jest.fn();
const mockBootstrap = jest.fn();
const mockMakeRoutes = jest.fn();

jest.mock('../src/routes', () => ({
  __esModule: true,
  default: (...args) => mockMakeRoutes(...args),
}));

// Mock options
const mockPostSchema = jest.fn();

jest.mock('@forestadmin/datasource-customizer');

beforeEach(() => {
  jest.clearAllMocks();

  mockMakeRoutes.mockReturnValue([{ setupRoutes: mockSetupRoute, bootstrap: mockBootstrap }]);
  jest
    .mocked(DataSourceCustomizer.prototype.getDataSource)
    .mockResolvedValue(factories.dataSource.build());
});

describe('Agent', () => {
  describe('Development', () => {
    const options = factories.forestAdminHttpDriverOptions.build({
      isProduction: false,
      typingsPath: '/tmp/test_typings.ts',
      forestAdminClient: factories.forestAdminClient.build({ postSchema: mockPostSchema }),
    });

    test('addDataSource should proxy the call', async () => {
      const collection = factories.collection.build({ name: 'books' });
      const dataSource = factories.dataSource.buildWithCollections([collection]);
      const factory = async () => dataSource;

      const agent = new Agent(options);
      agent.addDataSource(factory);

      expect(DataSourceCustomizer.prototype.addDataSource).toHaveBeenCalledTimes(1);
    });

    test('addChart should proxy the call', async () => {
      const agent = new Agent(options);
      agent.addChart('name', () => 666);

      expect(DataSourceCustomizer.prototype.addChart).toHaveBeenCalledTimes(1);
    });

    test('customizeCollection should proxy the call', async () => {
      const agent = new Agent(options);
      agent.customizeCollection('name', () => {});

      expect(DataSourceCustomizer.prototype.customizeCollection).toHaveBeenCalledTimes(1);
    });

    test('removeCollection should proxy the call', async () => {
      const agent = new Agent(options);
      agent.removeCollection('name', 'name1');

      expect(DataSourceCustomizer.prototype.removeCollection).toHaveBeenCalledTimes(1);
    });

    test('use should proxy the call', async () => {
      const agent = new Agent(options);
      agent.use(async () => {});

      expect(DataSourceCustomizer.prototype.use).toHaveBeenCalledTimes(1);
    });

    test('use should be called before getDatasource in order to be correctly applied', async () => {
      const agent = new Agent(options);

      jest.mocked(DataSourceCustomizer.prototype.use).mockReturnThis();
      jest.mocked(DataSourceCustomizer.prototype.getDataSource).mockImplementationOnce(async () => {
        return factories.dataSource.build();
      });

      await agent.start();

      expect(DataSourceCustomizer.prototype.use).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledAfter(
        jest.mocked(DataSourceCustomizer.prototype.use),
      );
    });

    test("should add the customizer's factory as a datasource for the nocode customizer", async () => {
      jest
        .mocked(DataSourceCustomizer.prototype.getFactory)
        .mockReturnValueOnce('factory' as unknown as DataSourceFactory);

      const agent = new Agent(options);
      await agent.start();

      expect(agent).toBeTruthy();

      expect(DataSourceCustomizer.prototype.addDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.addDataSource).toHaveBeenCalledWith('factory');
    });

    test('installs the audit-trail hooks on start when auditTrail is configured', async () => {
      const agent = new Agent({
        ...options,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });

      await agent.start();

      expect(DataSourceCustomizer.prototype.use).toHaveBeenCalledWith(
        installAuditTrailHooks,
        expect.objectContaining({ critical: false, redact: undefined }),
      );
    });

    test('queues the audit-trail hooks once, whatever the number of restarts', async () => {
      const agent = new Agent({
        ...options,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });

      await agent.start();
      await agent.restart();
      await agent.restart();

      const hookCalls = jest
        .mocked(DataSourceCustomizer.prototype.use)
        .mock.calls.filter(([plugin]) => plugin === installAuditTrailHooks);
      expect(hookCalls).toHaveLength(1);
    });

    test('queues the audit-trail hooks once when the agent is stopped and started again', async () => {
      const agent = new Agent({
        ...options,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });

      await agent.start();
      await agent.stop();
      await agent.start();

      const hookCalls = jest
        .mocked(DataSourceCustomizer.prototype.use)
        .mock.calls.filter(([plugin]) => plugin === installAuditTrailHooks);
      expect(hookCalls).toHaveLength(1);
    });

    test('queues the audit-trail store init and hooks once when a failed start is retried', async () => {
      const forestAdminClient = factories.forestAdminClient.build({
        postSchema: mockPostSchema,
        subscribeToServerEvents: jest
          .fn()
          .mockRejectedValueOnce(new Error('subscription failed'))
          .mockResolvedValue(undefined),
      });
      const agent = new Agent({
        ...options,
        forestAdminClient,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });
      const { customizer } = agent as unknown as { customizer: DataSourceCustomizer };

      await expect(() => agent.start()).rejects.toThrow('subscription failed');
      await agent.start();

      const useMock = jest.mocked(DataSourceCustomizer.prototype.use).mock;
      const queuedOnAgent = useMock.calls.filter((_, i) => useMock.instances[i] === customizer);
      expect(queuedOnAgent).toHaveLength(2);
      expect(queuedOnAgent[1][0]).toBe(installAuditTrailHooks);
    });

    test('warns that a datasource added after start is not audited', async () => {
      const logger = jest.fn();
      const agent = new Agent({
        ...options,
        logger,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });

      await agent.start();
      agent.addDataSource(jest.fn());

      expect(logger).toHaveBeenCalledWith(
        'Warn',
        expect.stringContaining('a datasource added after agent.start() is not audited'),
      );
    });

    test('does not warn about the audit trail for a datasource added before start', () => {
      const logger = jest.fn();
      const agent = new Agent({
        ...options,
        logger,
        auditTrail: { connectionString: 'sqlite::memory:' },
      });

      agent.addDataSource(jest.fn());

      expect(logger).not.toHaveBeenCalledWith('Warn', expect.stringContaining('Audit trail'));
    });

    test('start should create new schema definition/meta and upload apimap', async () => {
      const agent = new Agent(options);
      await agent.start();

      expect(mockSetupRoute).toHaveBeenCalledTimes(1);
      expect(mockBootstrap).toHaveBeenCalledTimes(1);
      expect(mockMakeRoutes).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).toHaveBeenCalledTimes(1);

      expect(mockPostSchema).toHaveBeenCalledWith({
        collections: [],
        meta: {
          liana: 'forest-nodejs-agent',
          liana_version: expect.stringMatching(/\d+\.\d+\.\d+.*/),
          liana_features: null,
          stack: expect.anything(),
        },
      });
    });

    test('start should post the stack databases but keep them out of the schema file', async () => {
      const databases = [{ type: 'postgres', name: 'shop_production' }];
      jest
        .mocked(DataSourceCustomizer.prototype.getDataSource)
        .mockResolvedValue(factories.dataSource.build({ schema: { charts: [], databases } }));

      const agent = new Agent(options);
      await agent.start();

      expect(mockPostSchema).toHaveBeenCalledWith(
        expect.objectContaining({
          meta: expect.objectContaining({
            stack: expect.objectContaining({ engine: 'nodejs', databases }),
          }),
        }),
      );
      const written = await readFile(options.schemaPath, 'utf8');
      expect(JSON.parse(written).meta.stack).not.toHaveProperty('databases');
      expect(written).not.toContain('shop_production');
    });

    test('that should upload the schema with experimental features', async () => {
      const agent = new Agent({
        ...options,
        experimental: {
          webhookCustomActions: true,
        },
      });
      await agent.start();

      expect(mockSetupRoute).toHaveBeenCalledTimes(1);
      expect(mockBootstrap).toHaveBeenCalledTimes(1);
      expect(mockMakeRoutes).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).toHaveBeenCalledTimes(1);

      expect(mockPostSchema).toHaveBeenCalledWith({
        collections: [],
        meta: {
          liana: 'forest-nodejs-agent',
          liana_version: expect.stringMatching(/\d+\.\d+\.\d+.*/),
          liana_features: {
            'webhook-custom-actions': expect.stringMatching(/\d+\.\d+\.\d+.*/),
          },
          stack: expect.anything(),
        },
      });
    });

    test('start should subscribe server events and add listener to restart', async () => {
      const agent = new Agent({
        ...options,
        experimental: {
          webhookCustomActions: true,
        },
        instantCacheRefresh: true,
      });

      await agent.start();

      expect(options.forestAdminClient.subscribeToServerEvents).toHaveBeenCalledTimes(1);
      expect(options.forestAdminClient.onRefreshCustomizations).toHaveBeenCalledTimes(1);
    });

    test('restart should not subscribe server events and add listener to restart', async () => {
      const agent = new Agent({
        ...options,
        experimental: {
          webhookCustomActions: true,
        },
        instantCacheRefresh: true,
      });

      await agent.start();
      await agent.restart();

      expect(options.forestAdminClient.subscribeToServerEvents).toHaveBeenCalledTimes(1);
      expect(options.forestAdminClient.onRefreshCustomizations).toHaveBeenCalledTimes(1);
    });

    test('restart should re-build datasource and re-bootstrap routes', async () => {
      const agent = new Agent({
        ...options,
        experimental: {
          webhookCustomActions: true,
        },
        instantCacheRefresh: true,
      });

      await agent.start();
      await agent.restart();

      expect(mockSetupRoute).toHaveBeenCalledTimes(2);
      expect(mockBootstrap).toHaveBeenCalledTimes(2);
      expect(mockMakeRoutes).toHaveBeenCalledTimes(2);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(2);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).toHaveBeenCalledTimes(2);

      expect(DataSourceCustomizer.prototype.use).toHaveBeenCalledTimes(2);
    });

    describe('when a restart is already in progress', () => {
      test('should ignore concurrent restart calls and not rebuild routes again', async () => {
        const mockLogger = jest.fn();
        const agent = new Agent({ ...options, logger: mockLogger });

        await agent.start();
        jest.clearAllMocks();

        // Make the next getDataSource call hang so the first restart is still
        // in progress when the second one is triggered.
        let releaseFirstRestart: () => void = () => {};

        jest.mocked(DataSourceCustomizer.prototype.getDataSource).mockImplementationOnce(
          () =>
            new Promise(resolve => {
              releaseFirstRestart = () => resolve(factories.dataSource.build());
            }),
        );

        const firstRestart = agent.restart();
        const secondRestart = agent.restart();

        releaseFirstRestart();
        await Promise.all([firstRestart, secondRestart]);

        expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
        expect(mockSetupRoute).toHaveBeenCalledTimes(1);
        expect(mockBootstrap).toHaveBeenCalledTimes(1);
        expect(mockMakeRoutes).toHaveBeenCalledTimes(1);
        expect(mockLogger).toHaveBeenCalledWith(
          'Debug',
          'Agent is already restarting. Do nothing.',
        );
      });

      test('should allow a new restart once the previous one has finished', async () => {
        const agent = new Agent(options);

        await agent.start();
        jest.clearAllMocks();

        await agent.restart();
        await agent.restart();

        expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(2);
        expect(mockSetupRoute).toHaveBeenCalledTimes(2);
        expect(mockBootstrap).toHaveBeenCalledTimes(2);
      });

      test('should log that the agent is restarting on each accepted restart', async () => {
        const mockLogger = jest.fn();
        const agent = new Agent({ ...options, logger: mockLogger });

        await agent.start();
        mockLogger.mockClear();

        await agent.restart();

        expect(mockLogger).toHaveBeenCalledWith('Info', 'Agent is restarting...');
      });
    });

    describe('generateSchemaOnly', () => {
      test('should build and write the schema to disk and log where', async () => {
        const logger = jest.fn();
        const agent = new Agent({ ...options, logger });

        await agent.generateSchemaOnly();

        expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledOnceWith(logger);
        const { collections } = JSON.parse(await readFile(options.schemaPath, 'utf8'));
        expect(collections).toEqual([]);
        expect(logger).toHaveBeenCalledWith('Info', `Schema written to ${options.schemaPath}`);
      });

      test('should keep the datasource databases out of the written schema', async () => {
        jest.mocked(DataSourceCustomizer.prototype.getDataSource).mockResolvedValue(
          factories.dataSource.build({
            schema: { charts: [], databases: [{ type: 'postgres', name: 'shop_production' }] },
          }),
        );
        const agent = new Agent(options);

        await agent.generateSchemaOnly();

        const written = await readFile(options.schemaPath, 'utf8');
        expect(JSON.parse(written).meta.stack).not.toHaveProperty('databases');
        expect(written).not.toContain('shop_production');
      });

      test('should write the typings when typingsPath is set', async () => {
        const agent = new Agent(options);

        await agent.generateSchemaOnly();

        expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).toHaveBeenCalledOnceWith(
          options.typingsPath,
          options.typingsMaxDepth,
          options.logger,
        );
      });

      test('should not write the typings when typingsPath is not set', async () => {
        const agent = new Agent({ ...options, typingsPath: null });

        await agent.generateSchemaOnly();

        expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).not.toHaveBeenCalled();
      });

      test('should neither send the schema to Forest nor build the routes', async () => {
        const agent = new Agent(options);

        await agent.generateSchemaOnly();

        expect(mockPostSchema).not.toHaveBeenCalled();
        expect(options.forestAdminClient.subscribeToServerEvents).not.toHaveBeenCalled();
        expect(mockMakeRoutes).not.toHaveBeenCalled();
      });

      test('should build the schema in production instead of reading it from disk', async () => {
        const buildSchema = jest.spyOn(SchemaGenerator.prototype, 'buildSchema');
        // A path that does not exist: start() would throw "mandatory in production",
        // generateSchemaOnly must build the schema instead.
        const agent = new Agent({
          ...options,
          isProduction: true,
          schemaPath: '/tmp/.forest-generate-prod.json',
        });

        await agent.generateSchemaOnly();

        expect(buildSchema).toHaveBeenCalledTimes(1);
        const { collections } = JSON.parse(
          await readFile('/tmp/.forest-generate-prod.json', 'utf8'),
        );
        expect(collections).toEqual([]);
      });

      test('should log an Error and rethrow when generation fails', async () => {
        const logger = jest.fn();
        jest
          .mocked(DataSourceCustomizer.prototype.getDataSource)
          .mockRejectedValueOnce(new Error('boom'));
        const agent = new Agent({ ...options, logger });

        await expect(agent.generateSchemaOnly()).rejects.toThrow('boom');
        expect(logger).toHaveBeenCalledWith('Error', 'Forest Admin schema generation failed: boom');
      });

      test('does not install audit-trail hooks, so the audit database is never touched', async () => {
        const agent = new Agent({
          ...options,
          auditTrail: { connectionString: 'sqlite::memory:' },
        });

        await agent.generateSchemaOnly();

        // Only `customizationService.addCustomizations` — not the audit-trail plugin, which
        // would otherwise connect to and migrate the (here, real in-memory) audit database.
        expect(DataSourceCustomizer.prototype.use).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Production', () => {
    const options = factories.forestAdminHttpDriverOptions.build({
      isProduction: true,
      typingsPath: '/tmp/test_typings.ts',
      forestAdminClient: factories.forestAdminClient.build({ postSchema: mockPostSchema }),
      schemaPath: `${__dirname}/__data__/agent-schema.json`,
    });

    test('start should throw if the schema does not exists', async () => {
      const agent = new Agent({
        ...options,
        schemaPath: '/tmp/does_not_exists.json',
      });

      await expect(() => agent.start()).rejects.toThrow(
        'Providing a schema is mandatory in production',
      );
    });

    test('start should read existing definition and upload apimap with current meta', async () => {
      const agent = new Agent(options);
      await agent.start();

      expect(mockSetupRoute).toHaveBeenCalledTimes(1);
      expect(mockBootstrap).toHaveBeenCalledTimes(1);
      expect(mockMakeRoutes).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).not.toHaveBeenCalled();

      const { collections } = JSON.parse(await readFile(options.schemaPath, 'utf8'));

      expect(mockPostSchema).toHaveBeenCalledWith(
        expect.objectContaining({
          collections,
          meta: expect.objectContaining({
            liana: 'forest-nodejs-agent',
            liana_features: null,
            liana_version: expect.any(String),
          }),
        }),
      );
    });

    test('start should post the stack databases while only reading the schema file', async () => {
      const databases = [{ type: 'postgres', name: 'shop_production' }];
      jest
        .mocked(DataSourceCustomizer.prototype.getDataSource)
        .mockResolvedValue(factories.dataSource.build({ schema: { charts: [], databases } }));
      const before = await readFile(options.schemaPath, 'utf8');

      const agent = new Agent(options);
      await agent.start();

      expect(mockPostSchema).toHaveBeenCalledWith(
        expect.objectContaining({
          meta: expect.objectContaining({ stack: expect.objectContaining({ databases }) }),
        }),
      );
      expect(await readFile(options.schemaPath, 'utf8')).toBe(before);
    });

    test('start should not update schema when specified', async () => {
      const agent = new Agent({ ...options, skipSchemaUpdate: true });
      await agent.start();

      expect(mockSetupRoute).toHaveBeenCalledTimes(1);
      expect(mockBootstrap).toHaveBeenCalledTimes(1);
      expect(mockMakeRoutes).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledTimes(1);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).not.toHaveBeenCalled();

      expect(mockPostSchema).not.toHaveBeenCalled();
    });
  });

  describe('start error handling', () => {
    test('should log the error and re-throw when buildRouterAndSendSchema fails', async () => {
      const mockLogger = jest.fn();
      const options = factories.forestAdminHttpDriverOptions.build({ logger: mockLogger });
      const agent = new Agent(options);

      jest
        .mocked(DataSourceCustomizer.prototype.getDataSource)
        .mockRejectedValueOnce(new Error('datasource connection failed'));

      await expect(() => agent.start()).rejects.toThrow('datasource connection failed');

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        'Forest Admin agent startup failure: datasource connection failed',
      );
    });

    test('should log the error and re-throw when subscribeToServerEvents fails', async () => {
      const mockLogger = jest.fn();
      const forestAdminClient = factories.forestAdminClient.build({
        subscribeToServerEvents: jest.fn().mockRejectedValue(new Error('subscription failed')),
      });
      const options = factories.forestAdminHttpDriverOptions.build({
        logger: mockLogger,
        forestAdminClient,
      });
      const agent = new Agent(options);

      await expect(() => agent.start()).rejects.toThrow('subscription failed');

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        'Forest Admin agent startup failure: subscription failed',
      );
    });

    test('closes the audit-trail connection when a later startup step fails', async () => {
      const close = jest.fn().mockResolvedValue(undefined);
      const forestAdminClient = factories.forestAdminClient.build({
        subscribeToServerEvents: jest.fn().mockRejectedValue(new Error('subscription failed')),
      });
      const options = factories.forestAdminHttpDriverOptions.build({ forestAdminClient });
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };

      await expect(() => agent.start()).rejects.toThrow('subscription failed');

      expect(close).toHaveBeenCalledTimes(1);
    });

    test('logs the close failure but rethrows the original startup error', async () => {
      const mockLogger = jest.fn();
      const close = jest.fn().mockRejectedValue(new Error('connection reset'));
      const forestAdminClient = factories.forestAdminClient.build({
        subscribeToServerEvents: jest.fn().mockRejectedValue(new Error('subscription failed')),
      });
      const options = factories.forestAdminHttpDriverOptions.build({
        logger: mockLogger,
        forestAdminClient,
      });
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };

      await expect(() => agent.start()).rejects.toThrow('subscription failed');

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        'Failed to close the audit-trail database connection: connection reset',
      );
    });

    test('does not close the audit-trail connection when the failure happens after mount()', async () => {
      // Once mount() has succeeded the host framework is already serving requests against this
      // connection; closing it here (because a later step — the embedded executor — failed)
      // would break those requests instead of freeing an unused pool.
      const close = jest.fn().mockResolvedValue(undefined);
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };
      (agent as unknown as { embeddedExecutor: { start: jest.Mock } }).embeddedExecutor = {
        start: jest.fn().mockRejectedValue(new Error('executor failed')),
      };

      await expect(() => agent.start()).rejects.toThrow('executor failed');

      expect(close).not.toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    test('stop should close the Forest Admin client', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      await agent.stop();

      expect(options.forestAdminClient.close).toHaveBeenCalledTimes(1);
    });

    test('closes the audit-trail connection when one is configured', async () => {
      // `withDefaults` always rebuilds `auditTrail` from a connection string via
      // `createSqlAuditStore`, so a fake `close` can't be injected through the constructor —
      // it's set directly on the already-built runtime options instead.
      const close = jest.fn().mockResolvedValue(undefined);
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };

      await agent.stop();

      expect(close).toHaveBeenCalledTimes(1);
    });

    test('closes the audit-trail connection only after the framework has fully stopped', async () => {
      // FrameworkMounter.stop() is what drains in-flight requests (e.g. the standalone server
      // waits for open connections to finish). Closing the audit trail before that would let a
      // create/update/delete still being handled reach its after-hook against an already-closed
      // store, losing the audit entry for a write that otherwise succeeded.
      const order: string[] = [];
      const close = jest.fn().mockImplementation(async () => {
        order.push('audit-trail close');
      });
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };
      jest.spyOn(FrameworkMounter.prototype, 'stop').mockImplementationOnce(async () => {
        order.push('framework stop');
      });

      await agent.stop();

      expect(order).toEqual(['framework stop', 'audit-trail close']);
    });

    test('does not attempt to close anything when no audit trail is configured', async () => {
      const options = factories.forestAdminHttpDriverOptions.build({ auditTrail: null });
      const agent = new Agent(options);

      await expect(agent.stop()).resolves.toBeUndefined();
    });

    test('logs and still stops the framework when closing the audit trail fails', async () => {
      const mockLogger = jest.fn();
      const close = jest.fn().mockRejectedValue(new Error('connection reset'));
      const options = factories.forestAdminHttpDriverOptions.build({ logger: mockLogger });
      const agent = new Agent(options);
      (agent as unknown as { options: { auditTrail: unknown } }).options.auditTrail = {
        store: {},
        close,
      };

      await expect(agent.stop()).resolves.toBeUndefined();

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        'Failed to close the audit-trail database connection: connection reset',
      );
      expect(options.forestAdminClient.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateTypesOnFileSystem', () => {
    test('should write/update the typings file if apimap has changed', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      await agent.updateTypesOnFileSystem('the/path/to/typings.d.ts', 42);

      expect(DataSourceCustomizer.prototype.getDataSource).toHaveBeenCalledOnceWith(options.logger);
      expect(DataSourceCustomizer.prototype.updateTypesOnFileSystem).toHaveBeenCalledOnceWith(
        'the/path/to/typings.d.ts',
        42,
      );
    });
  });

  describe('Datasource customizer', () => {
    it.each([true, false])('should set ignoreMissingSchemaElementErrors  to %s', async value => {
      const options = factories.forestAdminHttpDriverOptions.build();

      // eslint-disable-next-line no-new
      new Agent({ ...options, ignoreMissingSchemaElementErrors: value });

      expect(DataSourceCustomizer).toHaveBeenCalledWith(
        expect.objectContaining({
          ignoreMissingSchemaElementErrors: value,
        }),
      );
    });

    describe('Nocode customizer', () => {
      it.each([true, false])('provide the option to the underlying customizer', async value => {
        const options = factories.forestAdminHttpDriverOptions.build();

        // eslint-disable-next-line no-new
        const agent = new Agent({ ...options, ignoreMissingSchemaElementErrors: value });

        jest.clearAllMocks();

        await agent.start();

        expect(DataSourceCustomizer).toHaveBeenCalledWith(
          expect.objectContaining({
            ignoreMissingSchemaElementErrors: value,
          }),
        );
      });
    });
  });

  describe('MCP server', () => {
    let mcpServerSpy: jest.SpyInstance;
    let mockGetHttpCallback: jest.Mock;

    beforeEach(() => {
      mockGetHttpCallback = jest.fn().mockResolvedValue(jest.fn());
      mcpServerSpy = jest
        .spyOn(McpServer, 'ForestMCPServer')
        .mockImplementation(() => ({ getHttpCallback: mockGetHttpCallback } as any));
    });

    afterEach(() => {
      mcpServerSpy.mockRestore();
    });

    test('should not initialize MCP server when mountAiMcpServer() is not called', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      // Agent should start without any issues when MCP is not configured
      await agent.start();

      // The agent started successfully
      expect(mockSetupRoute).toHaveBeenCalledTimes(1);
      // MCP server should not be initialized
      expect(mcpServerSpy).not.toHaveBeenCalled();
    });

    test('mountAiMcpServer() should return this for chaining', () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      const result = agent.mountAiMcpServer();

      expect(result).toBe(agent);
    });

    test('should initialize MCP server when mountAiMcpServer() is called', async () => {
      const mockLogger = jest.fn();
      const options = factories.forestAdminHttpDriverOptions.build({ logger: mockLogger });
      const agent = new Agent(options);

      agent.mountAiMcpServer();
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalled();
      expect(mockGetHttpCallback).toHaveBeenCalled();
      expect(mockLogger).toHaveBeenCalledWith('Info', '[MCP] Server initialized successfully');
    });

    test('should pass enabledTools to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer({ enabledTools: ['describeCollection', 'list', 'listRelated'] });
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledTools: ['describeCollection', 'list', 'listRelated'],
        }),
      );
    });

    test('should pass basePath to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer({ basePath: '/mcp' });
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(expect.objectContaining({ basePath: '/mcp' }));
    });

    test('should pass tokenTtl to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer({ tokenTtl: { accessTokenSeconds: 900, refreshTokenSeconds: 86400 } });
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenTtl: { accessTokenSeconds: 900, refreshTokenSeconds: 86400 },
        }),
      );
    });

    test('should pass apps to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer({ apps: true });
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(expect.objectContaining({ apps: true }));
    });

    test('should pass allowedOAuthClients to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer({ allowedOAuthClients: ['dust.tt'] });
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedOAuthClients: ['dust.tt'],
        }),
      );
    });

    test('passes an in-process agentDispatcher to ForestMCPServer', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);

      agent.mountAiMcpServer();
      await agent.start();

      expect(mcpServerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentDispatcher: expect.objectContaining({ request: expect.any(Function) }),
        }),
      );
    });

    test('threads a basePath-scoped route matcher to the MCP middleware', async () => {
      const options = factories.forestAdminHttpDriverOptions.build();
      const agent = new Agent(options);
      type SetMcpCallback = (handler: { matches: (url: string) => boolean } | null) => void;
      const setMcpCallbackSpy = jest.spyOn(
        agent as unknown as { setMcpCallback: SetMcpCallback },
        'setMcpCallback',
      );

      agent.mountAiMcpServer({ basePath: '/ai' });
      await agent.start();

      const matcher = setMcpCallbackSpy.mock.calls.at(-1)?.[0]?.matches;
      expect(matcher?.('/ai/mcp')).toBe(true);
      expect(matcher?.('/oauth/token')).toBe(false);
    });

    test('should log error when MCP initialization fails', async () => {
      const mockLogger = jest.fn();
      const options = factories.forestAdminHttpDriverOptions.build({ logger: mockLogger });
      const agent = new Agent(options);

      mockGetHttpCallback.mockRejectedValue(new Error('MCP init failed'));

      agent.mountAiMcpServer();

      await expect(agent.start()).rejects.toThrow('MCP init failed');

      expect(mockLogger).toHaveBeenCalledWith(
        'Error',
        expect.stringContaining('Failed to initialize MCP server'),
      );
    });

    describe('IP whitelist warning', () => {
      const warning = expect.stringContaining('[MCP] The IP whitelist is enabled');

      const build = (getIpWhitelistConfiguration: jest.Mock) => {
        const logger = jest.fn();
        const forestAdminClient = factories.forestAdminClient.build({
          getIpWhitelistConfiguration,
        });
        const agent = new Agent(
          factories.forestAdminHttpDriverOptions.build({ logger, forestAdminClient }),
        );

        return { agent, logger };
      };

      test('warns once when the whitelist is enabled', async () => {
        const { agent, logger } = build(jest.fn().mockResolvedValue({ isFeatureEnabled: true }));

        agent.mountAiMcpServer();
        await agent.start();

        expect(logger.mock.calls.filter(([, message]) => message.includes('IP whitelist'))).toEqual(
          [['Warn', warning]],
        );
      });

      test('prefixes the warned routes with the MCP basePath', async () => {
        const { agent, logger } = build(jest.fn().mockResolvedValue({ isFeatureEnabled: true }));

        agent.mountAiMcpServer({ basePath: 'ai/' });
        await agent.start();

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          expect.stringContaining(
            '(/ai/mcp, /ai/mcp/uploads, /ai/oauth/*, ' +
              '/.well-known/oauth-authorization-server/ai, ' +
              '/.well-known/oauth-protected-resource/ai/mcp)',
          ),
        );
      });

      test('warns with root routes when no basePath is set', async () => {
        const { agent, logger } = build(jest.fn().mockResolvedValue({ isFeatureEnabled: true }));

        agent.mountAiMcpServer();
        await agent.start();

        expect(logger).toHaveBeenCalledWith(
          'Warn',
          expect.stringContaining(
            '(/mcp, /mcp/uploads, /oauth/*, /.well-known/oauth-authorization-server, ' +
              '/.well-known/oauth-protected-resource/mcp)',
          ),
        );
      });

      test('does not warn when the whitelist is disabled', async () => {
        const { agent, logger } = build(jest.fn().mockResolvedValue({ isFeatureEnabled: false }));

        agent.mountAiMcpServer();
        await agent.start();

        expect(logger).not.toHaveBeenCalledWith('Warn', warning);
      });

      test('does not warn when the MCP server is not mounted', async () => {
        const getConfiguration = jest.fn().mockResolvedValue({ isFeatureEnabled: true });
        const { agent, logger } = build(getConfiguration);

        await agent.start();

        expect(logger).not.toHaveBeenCalledWith('Warn', warning);
      });

      test('does not warn again on restart', async () => {
        const getConfiguration = jest.fn().mockResolvedValue({ isFeatureEnabled: true });
        const { agent, logger } = build(getConfiguration);

        agent.mountAiMcpServer();
        await agent.start();
        await agent.restart();

        expect(
          logger.mock.calls.filter(([, message]) => /IP whitelist is enabled/.test(message)),
        ).toHaveLength(1);
        expect(getConfiguration).toHaveBeenCalledTimes(1);
      });

      test('keeps booting and logs at Debug when the configuration cannot be read', async () => {
        const { agent, logger } = build(jest.fn().mockRejectedValue(new Error('saas down')));

        agent.mountAiMcpServer();
        await expect(agent.start()).resolves.toBeUndefined();

        expect(logger).toHaveBeenCalledWith(
          'Debug',
          '[MCP] Could not read the IP whitelist configuration: saas down',
        );
      });
    });
  });
});
