import type { AgentPort } from '../../src/ports/agent-port';
import type { AiModelPort } from '../../src/ports/ai-model-port';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { AvailableStepExecution, StepUser } from '../../src/types/execution-context';
import type { CollectionSchema } from '../../src/types/validated/collection';
import type { BaseChatModel, RemoteTool } from '@forestadmin/ai-proxy';

import { ServerUtils } from '@forestadmin/forestadmin-client';
import jsonwebtoken from 'jsonwebtoken';
import request from 'supertest';
import { z } from 'zod';

import createConsoleLogger from '../../src/adapters/console-logger';
import CredentialEncryption from '../../src/crypto/credential-encryption';
import { ActionFormValidationError } from '../../src/errors';
import ExecutorHttpServer from '../../src/http/executor-http-server';
import OAuthTokenService from '../../src/oauth/token-service';
import RemoteToolFetcher from '../../src/remote-tool-fetcher';
import Runner from '../../src/runner';
import SchemaCache from '../../src/schema-cache';
import InMemoryMcpOAuthCredentialsStore from '../../src/stores/in-memory-mcp-oauth-credentials-store';
import InMemoryStore from '../../src/stores/in-memory-store';
import { TriggerType } from '../../src/types/validated/execution';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const AUTH_SECRET = 'test-auth-secret';
const ENV_SECRET = 'a'.repeat(64);

const STEP_USER: StepUser = {
  id: 1,
  email: 'john@example.com',
  firstName: 'John',
  lastName: 'Doe',
  team: 'Operations',
  renderingId: 1,
  role: 'admin',
  permissionLevel: 'admin',
  tags: {},
};

const COLLECTION_SCHEMA: CollectionSchema = {
  collectionName: 'customers',
  collectionId: 'col-customers',
  collectionDisplayName: 'Customers',
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' },
    { fieldName: 'email', displayName: 'Email', isRelationship: false, type: 'String' },
    { fieldName: 'name', displayName: 'Name', isRelationship: false, type: 'String' },
  ],
  actions: [],
};

const COLLECTION_SCHEMA_WITH_STATUS: CollectionSchema = {
  collectionName: 'customers',
  collectionId: 'col-customers',
  collectionDisplayName: 'Customers',
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' },
    { fieldName: 'status', displayName: 'Status', isRelationship: false, type: 'String' },
  ],
  actions: [],
};

const COLLECTION_SCHEMA_WITH_ACTIONS: CollectionSchema = {
  collectionName: 'customers',
  collectionId: 'col-customers',
  collectionDisplayName: 'Customers',
  primaryKeyFields: ['id'],
  fields: [{ fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' }],
  actions: [
    { name: 'send_email', displayName: 'Send Email', endpoint: '/forest/actions/send-email' },
  ],
};

const COLLECTION_SCHEMA_WITH_RELATION: CollectionSchema = {
  collectionName: 'customers',
  collectionId: 'col-customers',
  collectionDisplayName: 'Customers',
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' },
    {
      fieldName: 'order',
      displayName: 'Order',
      isRelationship: true,
      relationType: 'BelongsTo',
      relatedCollectionName: 'orders',
    },
  ],
  actions: [],
};

const ORDERS_SCHEMA: CollectionSchema = {
  collectionName: 'orders',
  collectionId: 'col-orders',
  collectionDisplayName: 'Orders',
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' },
    { fieldName: 'total', displayName: 'Total', isRelationship: false, type: 'Number' },
  ],
  actions: [],
};

const BASE_RECORD_REF = { collectionName: 'customers', recordId: [42], stepIndex: 0 };

// ---------------------------------------------------------------------------
// Mock builders
// ---------------------------------------------------------------------------

function signToken(payload: object) {
  return jsonwebtoken.sign(payload, AUTH_SECRET, { expiresIn: '1h' });
}

function createMockModel(toolCallArgs: Record<string, unknown>): BaseChatModel {
  const invoke = jest.fn().mockResolvedValue({
    tool_calls: [{ name: 'read-selected-record-fields', args: toolCallArgs }],
  });

  return { invoke, bindTools: jest.fn().mockReturnThis() } as unknown as BaseChatModel;
}

function createSequentialMockModel(
  ...responses: Array<{ name: string; args: Record<string, unknown> }>
): BaseChatModel {
  const invoke = jest.fn();

  for (const resp of responses) {
    invoke.mockResolvedValueOnce({ tool_calls: [{ name: resp.name, args: resp.args }] });
  }

  return { invoke, bindTools: jest.fn().mockReturnThis() } as unknown as BaseChatModel;
}

function createMockAiClient(model: BaseChatModel): AiModelPort {
  return {
    getModel: jest.fn().mockReturnValue(model),
    loadRemoteTools: jest.fn().mockResolvedValue([]),
    loadRemoteToolsWithFailures: jest.fn().mockResolvedValue({ tools: [], failures: [] }),
    closeConnections: jest.fn().mockResolvedValue(undefined),
  } as unknown as AiModelPort;
}

function createMockWorkflowPort(overrides: Partial<WorkflowPort> = {}): jest.Mocked<WorkflowPort> {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn().mockResolvedValue(null),
    updateStepExecution: jest.fn().mockResolvedValue(null),
    getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'renewed-lock' }),
    ...overrides,
  } as jest.Mocked<WorkflowPort>;
}

function createMockAgentPort(): jest.Mocked<AgentPort> {
  return {
    getRecord: jest.fn().mockResolvedValue({
      collectionName: 'customers',
      recordId: [42],
      values: { id: 42, email: 'john@example.com', name: 'John Doe' },
    }),
    updateRecord: jest.fn().mockResolvedValue({
      collectionName: 'customers',
      recordId: [42],
      values: { id: 42, status: 'active' },
    }),
    getRelatedData: jest.fn().mockResolvedValue([]),
    getSingleRelatedData: jest.fn().mockResolvedValue(null),
    getRelatedRecordId: jest.fn().mockResolvedValue(null),
    resolvePolymorphicType: jest.fn().mockResolvedValue(null),
    executeAction: jest.fn().mockResolvedValue({ result: undefined }),
    getActionFormInfo: jest.fn().mockResolvedValue({ hasForm: false }),
    getActionForm: jest.fn().mockResolvedValue({
      fields: [],
      canExecute: true,
      requiredFields: [],
      invalidValues: [],
      skippedFields: [],
    }),
    probe: jest.fn().mockResolvedValue(undefined),
  } as jest.Mocked<AgentPort>;
}

// ---------------------------------------------------------------------------
// Integration setup
// ---------------------------------------------------------------------------

function createIntegrationSetup(overrides?: {
  workflowPort?: jest.Mocked<WorkflowPort>;
  model?: BaseChatModel;
  agentPort?: jest.Mocked<AgentPort>;
  aiClient?: AiModelPort;
  pollingIntervalS?: number;
}) {
  const model = overrides?.model ?? createMockModel({ fieldNames: ['Email'] });
  const aiClient = overrides?.aiClient ?? createMockAiClient(model);
  const workflowPort = overrides?.workflowPort ?? createMockWorkflowPort();
  const agentPort = overrides?.agentPort ?? createMockAgentPort();
  const runStore = new InMemoryStore();
  const schemaCache = new SchemaCache();
  const mcpOAuthCredentialsStore = new InMemoryMcpOAuthCredentialsStore();
  const credentialEncryption = new CredentialEncryption('a'.repeat(64));
  const mcpOAuthTokenService = new OAuthTokenService({
    store: mcpOAuthCredentialsStore,
    encryption: credentialEncryption,
    logger: createConsoleLogger(),
  });

  const runner = new Runner({
    agentPort,
    workflowPort,
    runStore,
    schemaCache,
    aiModelPort: aiClient,
    forestServerUrl: 'https://api.forestadmin.com',
    pollingIntervalS: overrides?.pollingIntervalS ?? 60,
    envSecret: ENV_SECRET,
    authSecret: AUTH_SECRET,
    mcpOAuthTokenService,
  });

  const remoteToolFetcher = new RemoteToolFetcher(
    workflowPort,
    aiClient,
    createConsoleLogger(),
    mcpOAuthTokenService,
  );

  const server = new ExecutorHttpServer({
    port: 0,
    runner,
    authSecret: AUTH_SECRET,
    workflowPort,
    mcpOAuthCredentialsStore,
    credentialEncryption,
    remoteToolFetcher,
  });

  return { runner, server, workflowPort, agentPort, runStore, aiClient, model };
}

function buildPendingStep(
  overrides: Partial<AvailableStepExecution> & Pick<AvailableStepExecution, 'stepDefinition'>,
): AvailableStepExecution {
  return {
    runId: 'run-1',
    stepId: 'step-1',
    stepIndex: 0,
    timezone: 'UTC',
    collectionId: 'col-1',
    triggerType: TriggerType.Manual,
    baseRecordRef: BASE_RECORD_REF,
    previousSteps: [],
    user: STEP_USER,

    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('workflow execution (integration)', () => {
  const forestServerCall = jest.spyOn(ServerUtils, 'queryWithBearerToken');

  beforeEach(() => {
    forestServerCall.mockReset();
    forestServerCall.mockResolvedValue({ data: { id: 'log-1', attributes: { index: '0' } } });
  });

  afterAll(() => forestServerCall.mockRestore());

  it('read-record happy path: trigger → AI selects field → read record → success', async () => {
    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step: {
          runId: 'run-1',
          stepId: 'step-1',
          stepIndex: 0,
          collectionId: 'col-1',
          triggerType: TriggerType.Manual,
          baseRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
          stepDefinition: { type: StepType.ReadRecord, prompt: 'Read the customer email' },
          previousSteps: [],
          user: STEP_USER,
        },
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
    });

    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // Act — the front triggers the step
    const response = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    // Assert — HTTP response
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ triggered: true });

    // Assert — orchestrator was notified with success
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'record',
        status: 'success',
        stepId: 'step-1',
        stepIndex: 0,
      }),
    );

    // Assert — agent was called to read the record
    expect(agentPort.getRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'customers',
        id: [42],
        fields: ['email'],
      }),
      expect.objectContaining({ id: STEP_USER.id }),
      expect.anything(),
    );

    // Assert — step data was saved in the RunStore
    const steps = await runStore.getStepExecutions('run-1');
    expect(steps).toHaveLength(1);
    expect(steps[0]).toEqual(
      expect.objectContaining({
        type: 'read-record',
        stepIndex: 0,
        executionResult: {
          fields: [{ value: 'john@example.com', name: 'email', displayName: 'Email' }],
        },
      }),
    );
  });

  it('leaves the run unclaimed and runs no step when access to it is refused', async () => {
    const workflowPort = createMockWorkflowPort({
      hasRunAccess: jest.fn().mockResolvedValue(false),
      getAvailableRun: jest.fn().mockResolvedValue({
        step: buildPendingStep({
          stepDefinition: { type: StepType.ReadRecord, prompt: 'Read the customer email' },
        }),
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
    });
    const { server, runStore, agentPort } = createIntegrationSetup({ workflowPort });
    await runStore.init();

    const response = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${signToken({ id: STEP_USER.id })}`)
      .send();

    expect(response.status).toBe(403);
    expect(workflowPort.getAvailableRun).not.toHaveBeenCalled();
    expect(agentPort.getRecord).not.toHaveBeenCalled();
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 1. Condition step: AI chooses an option → success
  // -------------------------------------------------------------------------

  it('condition: AI chooses an option → success', async () => {
    const model = createMockModel({
      option: 'Yes',
      reasoning: 'Customer is active',
      question: 'Is active?',
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.Condition,
        executionType: StepExecutionMode.FullyAutomated,
        options: ['Yes', 'No'],
        prompt: 'Is the customer active?',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
    });

    const { server, runStore } = createIntegrationSetup({ workflowPort, model });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    const response = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(response.status).toBe(200);

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'condition',
        status: 'success',
        stepId: 'step-1',
        stepIndex: 0,
        selectedOption: 'Yes',
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 2. Update-record: awaiting-input → confirm → success
  // -------------------------------------------------------------------------

  it('update-record: awaiting-input → confirm → success', async () => {
    const model = createMockModel({
      input: { fieldName: 'Status', value: 'active', reasoning: 'update status' },
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.UpdateRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Update the status',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_STATUS),
    });

    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort, model });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // 1st trigger → awaiting-input
    const res1 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(res1.status).toBe(200);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'awaiting-input' }),
    );

    // 2nd trigger with userConfirmed: true → success
    const res2 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({ pendingData: { userConfirmed: true } });

    expect(res2.status).toBe(200);
    expect(agentPort.updateRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'customers',
        id: [42],
        values: { status: 'active' },
      }),
      expect.objectContaining({ id: STEP_USER.id }),
      expect.anything(),
    );
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'success' }),
    );
  });

  // -------------------------------------------------------------------------
  // 3. Trigger-action: awaiting-input → confirm → success
  // -------------------------------------------------------------------------

  it('trigger-action: awaiting-input → confirm → success', async () => {
    const model = createMockModel({
      actionName: 'Send Email',
      reasoning: 'send email',
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Send the email',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_ACTIONS),
    });

    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort, model });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // 1st trigger → awaiting-input
    const res1 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(res1.status).toBe(200);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'awaiting-input' }),
    );

    // 2nd trigger with userConfirmed: true + actionResult (frontend executed the action itself)
    const res2 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({
        pendingData: {
          userConfirmed: true,
          actionResult: { success: 'Email sent' },
        },
      });

    expect(res2.status).toBe(200);
    // Executor no longer re-runs the action — the frontend is the one that executed it.
    expect(agentPort.executeAction).not.toHaveBeenCalled();
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'success' }),
    );
  });

  it('trigger-action manual with approval outcomes: the form files a request → pauses on it', async () => {
    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.Manual,
        prompt: 'Send the email',
        preRecordedArgs: { selectedRecordStepId: 'workflow-start', actionName: 'send_email' },
        approvalOutcomes: true,
      },
    });
    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_ACTIONS),
    });
    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort });
    await runStore.init();
    const token = signToken({ id: STEP_USER.id });

    await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();
    const res = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({
        pendingData: {
          userConfirmed: true,
          submissionOutcome: 'pending-approval',
          approvalRequest: { id: '12' },
        },
      });

    expect(res.status).toBe(200);
    expect(agentPort.executeAction).not.toHaveBeenCalled();
    expect(workflowPort.updateStepExecution).toHaveBeenLastCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'record',
        status: 'awaiting-input',
        awaitingInputReason: 'pending-approval',
        approvalRequests: [{ id: '12' }],
        actionTarget: expect.objectContaining({ actionName: 'send_email' }),
      }),
    );
  });

  it('trigger-action AI-assisted with approval outcomes: declining the form takes the branch picked', async () => {
    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Send the email',
        preRecordedArgs: { selectedRecordStepId: 'workflow-start', actionName: 'send_email' },
        approvalOutcomes: true,
      },
    });
    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_ACTIONS),
    });
    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort });
    await runStore.init();
    const token = signToken({ id: STEP_USER.id });

    await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();
    const res = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({ pendingData: { userConfirmed: false, selectedOption: 'rejected' } });

    expect(res.status).toBe(200);
    expect(agentPort.executeAction).not.toHaveBeenCalled();
    expect(workflowPort.updateStepExecution).toHaveBeenLastCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'success', selectedOption: 'rejected' }),
    );
  });

  it('trigger-action Full AI: a backend refusal pauses with its message for the run view', async () => {
    const model = createSequentialMockModel({
      name: 'fill_action_form',
      args: { values: { block_fx: true } },
    });
    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Close the account',
        preRecordedArgs: { selectedRecordStepId: 'workflow-start', actionName: 'send_email' },
      },
    });
    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest
        .fn()
        .mockResolvedValue({ step, auth: { forestServerToken: 'test-forest-token' } }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_ACTIONS),
    });
    const agentPort = createMockAgentPort();
    agentPort.getActionForm
      .mockResolvedValueOnce({
        fields: [{ name: 'block_fx', type: 'Boolean', isRequired: true }],
        canExecute: false,
        requiredFields: ['block_fx'],
        invalidValues: [],
        skippedFields: [],
      })
      .mockResolvedValueOnce({
        fields: [{ name: 'block_fx', type: 'Boolean', isRequired: true, value: true }],
        canExecute: true,
        requiredFields: [],
        invalidValues: [],
        skippedFields: [],
      });
    agentPort.executeAction.mockRejectedValue(
      new ActionFormValidationError(
        'send_email',
        undefined,
        'Account cannot be closed: 2 cards still active',
      ),
    );
    const { server, runStore } = createIntegrationSetup({ workflowPort, model, agentPort });
    await runStore.init();
    const token = signToken({ id: STEP_USER.id });

    await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();
    const response = await request(server.callback)
      .get('/runs/run-1')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(response.body.steps[0].pendingData.fullAiFallback).toEqual({
      reason: 'backend-refused',
      backendMessage: 'Account cannot be closed: 2 cards still active',
    });
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'awaiting-input' }),
    );
  });

  // -------------------------------------------------------------------------
  // 4. Load-related-record: BelongsTo → awaiting-input → confirm → success
  // -------------------------------------------------------------------------

  it('load-related-record: BelongsTo → awaiting-input → confirm → success', async () => {
    const model = createMockModel({
      relationName: 'Order',
      reasoning: 'load order',
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Load the order',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockImplementation(async (collectionName: string) => {
        if (collectionName === 'orders') return ORDERS_SCHEMA;

        return COLLECTION_SCHEMA_WITH_RELATION;
      }),
    });

    const agentPort = createMockAgentPort();
    // BelongsTo → xToOne path: the port resolves the related record via getSingleRelatedData,
    // which the adapter implements by projecting on the parent's record endpoint.
    agentPort.getSingleRelatedData.mockResolvedValue({
      collectionName: 'orders',
      recordId: ['99'],
      values: { id: '99' },
    });

    const { server, runStore } = createIntegrationSetup({
      workflowPort,
      model,
      agentPort,
    });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // 1st trigger → awaiting-input
    const res1 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(res1.status).toBe(200);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'awaiting-input' }),
    );

    // 2nd trigger with userConfirmed: true → success
    const res2 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({ pendingData: { userConfirmed: true } });

    expect(res2.status).toBe(200);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'success' }),
    );

    const steps = await runStore.getStepExecutions('run-1');
    expect(steps).toHaveLength(1);
    expect(steps[0]).toEqual(
      expect.objectContaining({
        type: 'load-related-record',
        executionResult: {
          relation: { name: 'order', displayName: 'Order' },
          // xToOne packs the related PK as a string via split('|') of the agent's
          // serialized relation id.
          record: { collectionName: 'orders', recordId: ['99'], stepIndex: 0 },
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 5. MCP task: awaiting-input → confirm → success
  // -------------------------------------------------------------------------

  it('mcp: awaiting-input → confirm → success', async () => {
    const mcpToolInvoke = jest.fn().mockResolvedValue('OK');
    const fakeRemoteTool = {
      base: {
        name: 'send_notification',
        description: 'Send a notification',
        schema: z.object({ message: z.string() }),
        invoke: mcpToolInvoke,
      },
      sourceId: 'mcp-1',
      sourceType: 'mcp',
    } as unknown as RemoteTool;

    const model = createSequentialMockModel(
      { name: 'send_notification', args: { message: 'Hello' } },
      { name: 'complete-step', args: { summary: 'Notification sent' } },
    );

    const aiClient = createMockAiClient(model);
    (aiClient.loadRemoteToolsWithFailures as jest.Mock).mockResolvedValue({
      tools: [fakeRemoteTool],
      failures: [],
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Send a notification',
        mcpServerId: 'mcp-1',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      // Two configs but only one matches step.mcpServerId — the assertion below proves
      // RemoteToolFetcher actually scopes the Record before loading tools.
      getMcpServerConfigs: jest.fn().mockResolvedValue({
        'mcp-server-1': { id: 'mcp-1', url: 'http://fake' },
        'mcp-server-2': { id: 'mcp-2', url: 'http://other' },
      }),
    });

    const { server, runStore } = createIntegrationSetup({
      workflowPort,
      model,
      aiClient,
    });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // 1st trigger → awaiting-input
    const res1 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(res1.status).toBe(200);
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'mcp', status: 'awaiting-input' }),
    );

    // 2nd trigger with userConfirmed: true → tool executed → success
    const res2 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({ pendingData: { userConfirmed: true } });

    expect(res2.status).toBe(200);
    expect(mcpToolInvoke).toHaveBeenCalledWith({ message: 'Hello' });
    expect(forestServerCall).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'post',
        path: '/api/activity-logs-requests',
        bearerToken: 'test-forest-token',
        headers: { 'Forest-Application-Source': 'WorkflowExecutor' },
      }),
    );
    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ type: 'mcp', status: 'success' }),
    );
    // Scoping must reach the AI port — only the matching server is forwarded, not the full map.
    expect(aiClient.loadRemoteToolsWithFailures).toHaveBeenCalledWith({
      'mcp-server-1': expect.objectContaining({ id: 'mcp-1' }),
    });

    const run = await request(server.callback)
      .get('/runs/run-1')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(run.body.steps[0]).toEqual(
      expect.objectContaining({
        type: 'mcp',
        toolCalls: [
          {
            name: 'send_notification',
            sourceId: 'mcp-1',
            input: { message: 'Hello' },
            result: 'OK',
          },
        ],
        executionResult: {
          success: true,
          toolResult: 'OK',
          formattedResponse: 'Notification sent',
        },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 6. User mismatch → 403
  // -------------------------------------------------------------------------

  it('user mismatch → HTTP 403', async () => {
    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Read email',
      },
      user: { ...STEP_USER, id: 1 },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
    });

    const { server, runStore } = createIntegrationSetup({ workflowPort });
    await runStore.init();

    // Sign token with a different user id
    const token = signToken({ id: 999 });

    const response = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'Forbidden' });
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 7. GET /runs/:runId after trigger returns saved step data
  // -------------------------------------------------------------------------

  it('GET /runs/:runId returns step data after trigger', async () => {
    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Read the customer email',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
    });

    const { server, runStore } = createIntegrationSetup({ workflowPort });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // Trigger the step first
    await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    // GET the run data
    const response = await request(server.callback)
      .get('/runs/run-1')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(response.status).toBe(200);
    expect(response.body.steps).toHaveLength(1);
    expect(response.body.steps[0]).toEqual(
      expect.objectContaining({
        type: 'read-record',
        stepIndex: 0,
      }),
    );
  });

  // -------------------------------------------------------------------------
  // 8. Run not found → 404
  // -------------------------------------------------------------------------

  it('run not found → HTTP 404', async () => {
    // Default mock returns null for getAvailableRun
    const { server, runStore, workflowPort } = createIntegrationSetup();
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    const response = await request(server.callback)
      .post('/runs/run-unknown/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Run not found or unavailable' });
    expect(workflowPort.updateStepExecution).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 9. Skip step (userConfirmed: false) → success without side effects
  // -------------------------------------------------------------------------

  it('skip step (userConfirmed: false) → success without executing action', async () => {
    const model = createMockModel({
      input: { fieldName: 'Status', value: 'active', reasoning: 'update status' },
    });

    const step = buildPendingStep({
      stepDefinition: {
        type: StepType.UpdateRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Update the status',
      },
    });

    const workflowPort = createMockWorkflowPort({
      getAvailableRun: jest.fn().mockResolvedValue({
        step,
        auth: { forestServerToken: 'test-forest-token' },
        lockedAt: null,
      }),
      getCollectionSchema: jest.fn().mockResolvedValue(COLLECTION_SCHEMA_WITH_STATUS),
    });

    const { server, agentPort, runStore } = createIntegrationSetup({ workflowPort, model });
    await runStore.init();

    const token = signToken({ id: STEP_USER.id });

    // 1st trigger → awaiting-input
    await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send();

    // 2nd trigger with userConfirmed: false → skip
    const res2 = await request(server.callback)
      .post('/runs/run-1/trigger')
      .set('Authorization', `Bearer ${token}`)
      .send({ pendingData: { userConfirmed: false } });

    expect(res2.status).toBe(200);
    expect(agentPort.updateRecord).not.toHaveBeenCalled();
    expect(workflowPort.updateStepExecution).toHaveBeenLastCalledWith(
      'run-1',
      expect.objectContaining({ type: 'record', status: 'success' }),
    );

    const steps = await runStore.getStepExecutions('run-1');
    expect(steps[0]).toEqual(expect.objectContaining({ executionResult: { skipped: true } }));
  });

  // -------------------------------------------------------------------------
  // 10. Polling executes a step
  // -------------------------------------------------------------------------

  it('polling executes a step', async () => {
    const model = createMockModel({ fieldNames: ['Email'] });

    const pendingStep = buildPendingStep({
      stepDefinition: {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Read the customer email',
      },
    });

    const workflowPort = createMockWorkflowPort({
      // Return the step only on the first poll, then empty (to avoid re-execution loops)
      getAvailableRuns: jest
        .fn()
        .mockResolvedValueOnce({
          pending: [
            { step: pendingStep, auth: { forestServerToken: 'test-forest-token' }, lockedAt: null },
          ],
          malformed: [],
        })
        .mockResolvedValue({ pending: [], malformed: [] }),
    });

    const { runner, runStore } = createIntegrationSetup({
      workflowPort,
      model,
      pollingIntervalS: 0.05,
    });

    await runStore.init();

    // Start the runner (no httpPort → no real server started)
    await runner.start();

    // Wait for the poll cycle to execute the step
    await new Promise<void>(resolve => {
      const check = setInterval(() => {
        if ((workflowPort.updateStepExecution as jest.Mock).mock.calls.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 20);
    });

    expect(workflowPort.updateStepExecution).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'record',
        status: 'success',
        stepId: 'step-1',
        stepIndex: 0,
      }),
    );

    await runner.stop();
  }, 10_000);
});
