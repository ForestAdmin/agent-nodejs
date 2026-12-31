import type { Logger } from '../../src/ports/logger-port';
import type { McpOAuthCredentialsStore } from '../../src/ports/mcp-oauth-credentials-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type RemoteToolFetcher from '../../src/remote-tool-fetcher';
import type Runner from '../../src/runner';

import http from 'http';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';

import CredentialEncryption from '../../src/crypto/credential-encryption';
import {
  MalformedRunError,
  RunAlreadyInFlightError,
  RunNotFoundError,
  RunStorePortError,
  UserMismatchError,
  WorkflowPortError,
} from '../../src/errors';
import ExecutorHttpServer from '../../src/http/executor-http-server';
import InMemoryMcpOAuthCredentialsStore from '../../src/stores/in-memory-mcp-oauth-credentials-store';

const AUTH_SECRET = 'test-auth-secret';

function signToken(payload: object, secret = AUTH_SECRET, options?: jsonwebtoken.SignOptions) {
  return jsonwebtoken.sign(payload, secret, { expiresIn: '1h', ...options });
}

function createMockRunner(overrides: Partial<Runner> = {}): Runner {
  return {
    state: 'running',
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    triggerPoll: jest.fn().mockResolvedValue(undefined),
    getRunStepExecutions: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as Runner;
}

function createMockWorkflowPort(overrides: Partial<WorkflowPort> = {}): WorkflowPort {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn(),
    updateStepExecution: jest.fn().mockResolvedValue(undefined),
    getCollectionSchema: jest.fn(),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'renewed-lock' }),
    ...overrides,
  } as unknown as WorkflowPort;
}

function createMockFetcher(): RemoteToolFetcher {
  return {
    fetch: jest.fn().mockResolvedValue({ tools: [], mcpServerName: undefined }),
  } as unknown as RemoteToolFetcher;
}

function createServer(
  overrides: {
    runner?: Runner;
    workflowPort?: WorkflowPort;
    logger?: jest.MockedFunction<Logger>;
    mcpOAuthCredentialsStore?: McpOAuthCredentialsStore;
    credentialEncryption?: CredentialEncryption;
    remoteToolFetcher?: RemoteToolFetcher;
  } = {},
) {
  return new ExecutorHttpServer({
    port: 0,
    runner: overrides.runner ?? createMockRunner(),
    authSecret: AUTH_SECRET,
    workflowPort: overrides.workflowPort ?? createMockWorkflowPort(),
    logger: overrides.logger,
    mcpOAuthCredentialsStore:
      overrides.mcpOAuthCredentialsStore ?? new InMemoryMcpOAuthCredentialsStore(),
    credentialEncryption:
      overrides.credentialEncryption ?? new CredentialEncryption('a'.repeat(64)),
    remoteToolFetcher: overrides.remoteToolFetcher ?? createMockFetcher(),
  });
}

describe('ExecutorHttpServer', () => {
  describe('start()', () => {
    it('initializes the MCP OAuth credentials store with the logger', async () => {
      const init = jest.fn().mockResolvedValue(undefined);
      const logger: jest.MockedFunction<Logger> = jest.fn();
      const server = new ExecutorHttpServer({
        port: 0,
        runner: createMockRunner(),
        authSecret: AUTH_SECRET,
        workflowPort: createMockWorkflowPort(),
        logger,
        mcpOAuthCredentialsStore: { init } as unknown as McpOAuthCredentialsStore,
        credentialEncryption: {} as unknown as CredentialEncryption,
        remoteToolFetcher: createMockFetcher(),
      });

      await server.start();

      try {
        expect(init).toHaveBeenCalledWith(logger);
      } finally {
        await server.stop();
      }
    });
  });

  describe('JWT authentication', () => {
    it('should return 401 when no token is provided', async () => {
      const server = createServer();

      const response = await request(server.callback).get('/runs/run-1');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('should return 401 when token is signed with wrong secret', async () => {
      const server = createServer();
      const token = signToken({ id: 1 }, 'wrong-secret');

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('should return 401 when token is expired', async () => {
      const server = createServer();
      const token = signToken({ id: 1 }, AUTH_SECRET, { expiresIn: '0s' });

      // Small delay to ensure token is expired
      await new Promise(resolve => {
        setTimeout(resolve, 10);
      });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('should return 401 when token is malformed', async () => {
      const server = createServer();

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', 'Bearer not-a-jwt');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('should accept valid token in Authorization header', async () => {
      const server = createServer();
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
    });

    it('should accept valid token in forest_session_token cookie', async () => {
      const server = createServer();
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Cookie', `forest_session_token=${token}`);

      expect(response.status).toBe(200);
    });

    it('should populate ctx.state.user with the decoded JWT payload', async () => {
      let capturedUser: unknown;

      // Build a thin Koa app with the same JWT config to prove user extraction
      const Koa = (await import('koa')).default;
      const koaJwt = (await import('koa-jwt')).default;
      const app = new Koa();
      app.use(koaJwt({ secret: AUTH_SECRET, cookie: 'forest_session_token' }));
      app.use(async ctx => {
        capturedUser = ctx.state.user;
        ctx.body = { ok: true };
      });

      const token = signToken({
        id: 'user-42',
        email: 'admin@forest.com',
        firstName: 'Ada',
      });

      await request(app.callback()).get('/').set('Authorization', `Bearer ${token}`);

      expect(capturedUser).toEqual(
        expect.objectContaining({ id: 'user-42', email: 'admin@forest.com', firstName: 'Ada' }),
      );
    });
  });

  describe('GET /health', () => {
    it('returns 200 with state when runner is running', async () => {
      const server = createServer({ runner: createMockRunner({ state: 'running' } as never) });

      const response = await request(server.callback).get('/health');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ state: 'running' });
    });

    it('returns 200 with state when runner is draining', async () => {
      const server = createServer({ runner: createMockRunner({ state: 'draining' } as never) });

      const response = await request(server.callback).get('/health');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ state: 'draining' });
    });

    it('returns 503 when runner is stopped', async () => {
      const server = createServer({ runner: createMockRunner({ state: 'stopped' } as never) });

      const response = await request(server.callback).get('/health');

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ state: 'stopped' });
    });

    it('returns 503 when runner is idle', async () => {
      const server = createServer({ runner: createMockRunner({ state: 'idle' } as never) });

      const response = await request(server.callback).get('/health');

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ state: 'idle' });
    });

    it('does not require JWT authentication', async () => {
      const server = createServer();

      const response = await request(server.callback).get('/health');

      expect(response.status).toBe(200);
    });
  });

  describe('POST /code-tests', () => {
    const post = (body: object) =>
      request(createServer().callback)
        .post('/code-tests')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .send(body);
    const code = "return outcome(input.a > 1 ? 'High' : 'Low', 'because');";

    it('returns the result of each test', async () => {
      const response = await post({
        code,
        tests: [
          { name: 'high', input: { a: 2 }, expected: 'High' },
          { name: 'wrong', input: { a: 0 }, expected: 'High' },
        ],
      });

      expect(response.status).toBe(200);
      expect(response.body.results).toEqual([
        { name: 'high', expected: 'High', isPassed: true, outcome: 'High', reason: 'because' },
        { name: 'wrong', expected: 'High', isPassed: false, outcome: 'Low', reason: 'because' },
      ]);
    });

    it('stops at the first test that never ends', async () => {
      const test = { input: {}, expected: 'High' };
      const response = await post({
        code: 'while (true) {}',
        tests: [
          { ...test, name: 'first' },
          { ...test, name: 'second' },
        ],
      });

      expect(response.body.results).toEqual([
        {
          name: 'first',
          expected: 'High',
          isPassed: false,
          error: 'The code ran for more than 1 second.',
        },
      ]);
    });

    it('returns 400 on an invalid body', async () => {
      expect((await post({ code, tests: [] })).status).toBe(400);
    });

    it('returns 401 without a token', async () => {
      const response = await request(createServer().callback).post('/code-tests').send({ code });

      expect(response.status).toBe(401);
    });
  });

  describe('X-Executor-Version header', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-dynamic-require, global-require
    const { version } = require('../../package.json') as { version: string };

    it('is present on the public /health response', async () => {
      const response = await request(createServer().callback).get('/health');

      expect(response.headers['x-executor-version']).toBe(version);
    });

    it('is present on an authenticated route response', async () => {
      const token = signToken({ id: 1 });

      const response = await request(createServer().callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.headers['x-executor-version']).toBe(version);
    });

    it('is present on an error response (401, no token)', async () => {
      const response = await request(createServer().callback).get('/runs/run-1');

      expect(response.status).toBe(401);
      expect(response.headers['x-executor-version']).toBe(version);
    });
  });

  describe('run access authorization', () => {
    it('returns 401 on GET /runs/:runId when the token has invalid claims, before the access check', async () => {
      const workflowPort = createMockWorkflowPort();
      const server = createServer({ workflowPort });
      const token = signToken({ email: 'no-id@example.com' });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
      expect(workflowPort.hasRunAccess).not.toHaveBeenCalled();
    });

    it('returns 403 when hasRunAccess returns false on GET /runs/:runId', async () => {
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockResolvedValue(false),
      });
      const server = createServer({ workflowPort });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Forbidden' });
    });

    it('calls hasRunAccess with the correct runId and decoded user', async () => {
      const workflowPort = createMockWorkflowPort();
      const server = createServer({ workflowPort });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-42')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(workflowPort.hasRunAccess).toHaveBeenCalledWith(
        'run-42',
        expect.objectContaining({ id: 1 }),
      );
    });

    it('calls hasRunAccess with decoded user from cookie token', async () => {
      const workflowPort = createMockWorkflowPort();
      const server = createServer({ workflowPort });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-cookie')
        .set('Cookie', `forest_session_token=${token}`);

      expect(response.status).toBe(200);
      expect(workflowPort.hasRunAccess).toHaveBeenCalledWith(
        'run-cookie',
        expect.objectContaining({ id: 1 }),
      );
    });

    it('returns 503 when hasRunAccess throws', async () => {
      const logger = jest.fn();
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockRejectedValue(new Error('orchestrator down')),
      });
      const server = createServer({ workflowPort, logger });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'Service unavailable' });
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'Failed to check run access',
        expect.objectContaining({ runId: 'run-1', error: 'orchestrator down' }),
      );
    });

    it('does not call getRunStepExecutions when hasRunAccess returns false', async () => {
      const runner = createMockRunner();
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockResolvedValue(false),
      });
      const server = createServer({ runner, workflowPort });
      const token = signToken({ id: 1 });

      await request(server.callback).get('/runs/run-1').set('Authorization', `Bearer ${token}`);

      expect(runner.getRunStepExecutions).not.toHaveBeenCalled();
    });
  });

  describe('GET /runs/:runId', () => {
    it('should return steps from the runner', async () => {
      const steps = [{ type: 'condition' as const, stepIndex: 0 }];

      const runner = createMockRunner({
        getRunStepExecutions: jest.fn().mockResolvedValue(steps),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ steps });
      expect(runner.getRunStepExecutions).toHaveBeenCalledWith('run-1');
    });

    it('returns 503 with userMessage when getRunStepExecutions rejects with RunStorePortError', async () => {
      const runner = createMockRunner({
        getRunStepExecutions: jest
          .fn()
          .mockRejectedValue(new RunStorePortError('getStepExecutions', new Error('db down'))),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        error: 'The step state could not be accessed. Please retry.',
      });
    });

    it('should return 500 when getRunStepExecutions rejects', async () => {
      const runner = createMockRunner({
        getRunStepExecutions: jest.fn().mockRejectedValue(new Error('db error')),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it('serializes selectedRecordRef.recordId to pipe-separated string', async () => {
      const steps = [
        {
          type: 'update-record' as const,
          stepIndex: 1,
          selectedRecordRef: { collectionName: 'orders', recordId: ['pk1', 'pk2'], stepIndex: 0 },
        },
      ];
      const runner = createMockRunner({
        getRunStepExecutions: jest.fn().mockResolvedValue(steps),
      });

      const response = await request(createServer({ runner }).callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`);

      expect(response.status).toBe(200);
      expect(response.body.steps[0].selectedRecordRef.recordId).toBe('pk1|pk2');
    });

    it('serializes load-related-record pendingData candidate recordIds and executionResult.record.recordId', async () => {
      const steps = [
        {
          type: 'load-related-record' as const,
          stepIndex: 2,
          selectedRecordRef: { collectionName: 'customers', recordId: ['c1'], stepIndex: 0 },
          pendingData: {
            availableFields: [{ name: 'orders', displayName: 'Orders' }],
            suggestedField: { name: 'orders', displayName: 'Orders' },
            availableRecordIds: [{ recordId: ['o1', 'o2'], referenceFieldValue: null }],
            suggestedRecord: { recordId: ['o1', 'o2'], referenceFieldValue: null },
          },
          executionResult: {
            relation: { name: 'orders', displayName: 'Orders' },
            record: { collectionName: 'orders', recordId: ['o1', 'o2'], stepIndex: 2 },
          },
        },
      ];
      const runner = createMockRunner({
        getRunStepExecutions: jest.fn().mockResolvedValue(steps),
      });

      const response = await request(createServer({ runner }).callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`);

      expect(response.status).toBe(200);
      const step = response.body.steps[0];
      expect(step.selectedRecordRef.recordId).toBe('c1');
      expect(step.pendingData.availableRecordIds[0].recordId).toBe('o1|o2');
      expect(step.pendingData.suggestedRecord.recordId).toBe('o1|o2');
      expect(step.executionResult.record.recordId).toBe('o1|o2');
    });

    it('passes through steps without selectedRecordRef unchanged', async () => {
      const steps = [{ type: 'condition' as const, stepIndex: 0 }];
      const runner = createMockRunner({
        getRunStepExecutions: jest.fn().mockResolvedValue(steps),
      });

      const response = await request(createServer({ runner }).callback)
        .get('/runs/run-1')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ steps });
    });
  });

  describe('POST /runs/:runId/trigger', () => {
    it('should call runner.triggerPoll with runId and options', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ triggered: true });
      expect(runner.triggerPoll).toHaveBeenCalledWith('run-1', {
        pendingData: undefined,
        bearerUserId: 1,
      });
    });

    it('checks access to the run for the calling user before triggering it', async () => {
      const calls: string[] = [];
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockImplementation(async () => {
          calls.push('triggerPoll');
        }),
      });
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockImplementation(async () => {
          calls.push('hasRunAccess');

          return true;
        }),
      });
      const server = createServer({ runner, workflowPort });

      const response = await request(server.callback)
        .post('/runs/run-42/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 7 })}`);

      expect(response.status).toBe(200);
      expect(workflowPort.hasRunAccess).toHaveBeenCalledWith(
        'run-42',
        expect.objectContaining({ id: 7 }),
      );
      expect(calls).toEqual(['hasRunAccess', 'triggerPoll']);
    });

    it('returns 403 and does not trigger the run when hasRunAccess returns false', async () => {
      const runner = createMockRunner();
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockResolvedValue(false),
      });
      const server = createServer({ runner, workflowPort });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .send({ pendingData: { userConfirmed: true } });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Forbidden' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
    });

    it('returns 503 and does not trigger the run when hasRunAccess throws', async () => {
      const runner = createMockRunner();
      const workflowPort = createMockWorkflowPort({
        hasRunAccess: jest.fn().mockRejectedValue(new Error('orchestrator down')),
      });
      const server = createServer({ runner, workflowPort, logger: jest.fn() });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'Service unavailable' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
    });

    it('returns 401 and logs the invalid claims when the token carries no numeric id', async () => {
      const logger = jest.fn();
      const runner = createMockRunner();
      const server = createServer({ runner, logger });
      const token = signToken({ email: 'no-id@example.com' });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
      // The malformed-but-signed token is surfaced (issue paths/codes only, never the payload).
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Bearer token has invalid claims',
        expect.objectContaining({
          method: 'POST',
          path: '/runs/run-1/trigger',
          issues: [expect.objectContaining({ path: ['id'], code: 'invalid_type' })],
        }),
      );
    });

    it('accepts a token carrying extra claims beyond id (non-strict validation)', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });
      const token = signToken({ id: 1, role: 'admin', team: 'ops' });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(runner.triggerPoll).toHaveBeenCalledWith('run-1', {
        pendingData: undefined,
        bearerUserId: 1,
      });
    });

    it('passes pendingData from request body to runner.triggerPoll', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`)
        .send({ pendingData: { userConfirmed: true } });

      expect(response.status).toBe(200);
      expect(runner.triggerPoll).toHaveBeenCalledWith('run-1', {
        pendingData: { userConfirmed: true },
        bearerUserId: 1,
      });
    });

    it('returns 404 when triggerPoll rejects with RunNotFoundError', async () => {
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(new RunNotFoundError('run-1')),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Run not found or unavailable' });
    });

    it('returns 403 when triggerPoll rejects with UserMismatchError', async () => {
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(new UserMismatchError('run-1', 999, 1)),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Forbidden' });
    });

    it('returns 400 when triggerPoll rejects with RunAlreadyInFlightError', async () => {
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(new RunAlreadyInFlightError('run-1')),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'This step is already running.' });
    });

    it('returns 500 when triggerPoll rejects with an unexpected error', async () => {
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(new Error('unexpected')),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it('returns 503 with userMessage when triggerPoll rejects with WorkflowPortError', async () => {
      const runner = createMockRunner({
        triggerPoll: jest
          .fn()
          .mockRejectedValue(new WorkflowPortError('getAvailableRun', new Error('http 502'))),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        error:
          "This step couldn't be completed. Please try again, and contact your administrator if the problem continues.",
      });
    });

    it('logs translated errors flagged for logging, with the offending user id and the cause stack', async () => {
      const logger = jest.fn();
      // The domain error is the `cause`; the centralized log must surface its message (carrying
      // the offending/owner user ids) and ITS stack — not the synthetic HTTP wrapper's stack.
      const domainError = new UserMismatchError('run-1', 999, 1);
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(domainError),
      });

      const server = createServer({ runner, logger });
      const token = signToken({ id: 1 });

      await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(logger).toHaveBeenCalledWith(
        'Error',
        'HTTP request failed',
        expect.objectContaining({
          method: 'POST',
          path: '/runs/run-1/trigger',
          httpStatus: 403,
          error: 'User 999 not authorized for run "run-1" (owned by user 1)',
          stack: domainError.stack,
        }),
      );
    });

    it('does not log expected client churn (RunNotFoundError) through the middleware', async () => {
      const logger = jest.fn();
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(new RunNotFoundError('run-1')),
      });

      const server = createServer({ runner, logger });
      const token = signToken({ id: 1 });

      await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(logger).not.toHaveBeenCalled();
    });

    it('returns 400 with userMessage when triggerPoll rejects with MalformedRunError', async () => {
      const runner = createMockRunner({
        triggerPoll: jest.fn().mockRejectedValue(
          new MalformedRunError({
            runId: '1',
            stepId: 'step-1',
            stepIndex: 0,
            userMessage:
              'The workflow step configuration is invalid. Please check the workflow designer.',
            technicalMessage: 'Run 1 has no collectionName',
          }),
        ),
      });

      const server = createServer({ runner });
      const token = signToken({ id: 1 });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'The workflow step configuration is invalid. Please check the workflow designer.',
      });
    });
  });

  describe('request body', () => {
    const MB = 1024 * 1024;

    it('accepts a step report of exactly 50 MB', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });
      const envelope = JSON.stringify({ pendingData: { file: '' } });
      const pendingData = { file: 'a'.repeat(50 * MB - envelope.length) };

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ pendingData }));

      expect(response.status).toBe(200);
      expect(runner.triggerPoll).toHaveBeenCalledWith('run-1', { pendingData, bearerUserId: 1 });
    }, 30_000);

    // Announces the body's length without sending it, so a response proves it was never read.
    async function postAnnouncingBody(
      server: ExecutorHttpServer,
      headers: Record<string, string>,
      contentLength: number,
    ): Promise<{ status: number; body: unknown }> {
      const listener = http.createServer(server.callback);
      await new Promise<void>(resolve => {
        listener.listen(0, resolve);
      });
      const { port } = listener.address() as { port: number };

      try {
        return await new Promise((resolve, reject) => {
          const req = http.request(
            {
              port,
              method: 'POST',
              path: '/runs/run-1/trigger',
              headers: {
                ...headers,
                'Content-Type': 'application/json',
                'Content-Length': contentLength,
              },
            },
            res => {
              let raw = '';
              res.on('data', chunk => {
                raw += chunk;
              });
              res.on('end', () => {
                req.destroy();
                resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) });
              });
            },
          );
          req.on('error', reject);
          req.flushHeaders();
        });
      } finally {
        listener.closeAllConnections();
        await new Promise(resolve => {
          listener.close(resolve);
        });
      }
    }

    it('rejects a body above 50 MB with a 413', async () => {
      const runner = createMockRunner();
      const logger = jest.fn();
      const server = createServer({ runner, logger });

      const response = await postAnnouncingBody(
        server,
        { Authorization: `Bearer ${signToken({ id: 1 })}` },
        50 * MB + 1,
      );

      expect(response).toEqual({ status: 413, body: { error: 'Request body too large' } });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
      expect(logger).toHaveBeenCalledWith(
        'Error',
        'HTTP request failed',
        expect.objectContaining({ path: '/runs/run-1/trigger', error: 'request entity too large' }),
      );
    });

    it('returns 401 without reading the body when the token is missing', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });

      const response = await postAnnouncingBody(server, {}, 50 * MB + 1);

      expect(response).toEqual({ status: 401, body: { error: 'Unauthorized' } });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
    });

    it('returns 401 without parsing the body when the token is invalid', async () => {
      const server = createServer();

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 }, 'wrong-secret')}`)
        .set('Content-Type', 'application/json')
        .send('{not json');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('returns 401 without parsing the body when the token claims are invalid', async () => {
      const server = createServer();

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ email: 'no-id@example.com' })}`)
        .set('Content-Type', 'application/json')
        .send('{not json');

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'Unauthorized' });
    });

    it('returns 400 when an authenticated body is not valid JSON', async () => {
      const runner = createMockRunner();
      const server = createServer({ runner });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .set('Content-Type', 'application/json')
        .send('{not json');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid request body' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
    });

    it('returns 400 when an authenticated body has an unsupported encoding', async () => {
      const runner = createMockRunner();
      const logger = jest.fn();
      const server = createServer({ runner, logger });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'unknown')
        .send('{}');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid request body' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
      expect(logger).not.toHaveBeenCalled();
    });

    it('returns a logged 500 when an authenticated body fails to decompress', async () => {
      const runner = createMockRunner();
      const logger = jest.fn();
      const server = createServer({ runner, logger });

      const response = await request(server.callback)
        .post('/runs/run-1/trigger')
        .set('Authorization', `Bearer ${signToken({ id: 1 })}`)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .send('{}');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Internal server error' });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
      expect(logger).toHaveBeenCalledWith('Error', 'Unhandled HTTP error', {
        method: 'POST',
        path: '/runs/run-1/trigger',
        error: expect.stringContaining('incorrect header check'),
      });
    });

    it('logs an authenticated body cut off mid-upload', async () => {
      const runner = createMockRunner();
      const logger = jest.fn();
      const logged = new Promise<void>(resolve => {
        logger.mockImplementation(() => resolve());
      });
      const server = createServer({ runner, logger });
      const listener = http.createServer(server.callback);
      await new Promise<void>(resolve => {
        listener.listen(0, resolve);
      });
      const { port } = listener.address() as { port: number };

      try {
        const req = http.request({
          port,
          method: 'POST',
          path: '/runs/run-1/trigger',
          headers: {
            Authorization: `Bearer ${signToken({ id: 1 })}`,
            'Content-Type': 'application/json',
            'Content-Length': 1000,
          },
        });
        req.on('error', () => {});
        // Cutting the connection before the parser listens for 'aborted' would go unnoticed.
        listener.once('request', incoming => {
          incoming.on('newListener', event => {
            if (event === 'aborted') setImmediate(() => req.destroy());
          });
        });
        req.write('{"pend');

        await logged;
      } finally {
        listener.closeAllConnections();
        await new Promise(resolve => {
          listener.close(resolve);
        });
      }

      expect(logger).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith('Error', 'HTTP request failed', {
        method: 'POST',
        path: '/runs/run-1/trigger',
        httpStatus: 400,
        error: 'request aborted',
        stack: expect.any(String),
      });
      expect(runner.triggerPoll).not.toHaveBeenCalled();
    });
  });

  describe('start / stop', () => {
    it('should start and stop the server', async () => {
      const server = createServer();

      await server.start();
      await expect(server.stop()).resolves.toBeUndefined();
    });

    it('should handle stop when not started', async () => {
      const server = createServer();

      await expect(server.stop()).resolves.toBeUndefined();
    });
  });
});
