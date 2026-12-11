import type OAuthTokenService from '../../src/oauth/token-service';
import type { AgentPort } from '../../src/ports/agent-port';
import type { AiModelPort } from '../../src/ports/ai-model-port';
import type { Logger } from '../../src/ports/logger-port';
import type { TelemetryPort } from '../../src/ports/telemetry-port';
import type { AvailableRunDispatch, WorkflowPort } from '../../src/ports/workflow-port';
import type { AvailableStepExecution, StepUser } from '../../src/types/execution-context';
import type { StepExecutionData } from '../../src/types/step-execution-data';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { StepDefinition } from '../../src/types/validated/step-definition';
import type { StepMetricsSnapshot } from '../../src/types/validated/step-metrics';
import type { BaseChatModel, RemoteTool } from '@forestadmin/ai-proxy';

import { ServerUtils } from '@forestadmin/forestadmin-client';
import { z } from 'zod';

import { RecordNotFoundError } from '../../src/errors';
import Runner from '../../src/runner';
import SchemaCache from '../../src/schema-cache';
import InMemoryStore from '../../src/stores/in-memory-store';
import StepMetricsAggregator from '../../src/telemetry/step-metrics-aggregator';
import StepMetricsReporter from '../../src/telemetry/step-metrics-reporter';
import { TriggerType } from '../../src/types/validated/execution';
import {
  StepExecutionMode,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  drainActivityLogs: jest.fn().mockResolvedValue([]),
}));

// Letters only, so it also fits the error-class pattern `^[A-Z][A-Za-z]+Error$`: a marker the
// allowlist refuses would only prove the window is dropped, not that the marker is stripped.
const MARKER = 'Zqxmarker';
const containsMarker = (payload: unknown) =>
  JSON.stringify(payload).toLowerCase().includes(MARKER.toLowerCase());

class ZqxmarkerError extends Error {
  constructor() {
    super(`${MARKER} thrown by the client's own code`);
    this.name = 'ZqxmarkerError';
  }
}

const CUSTOMERS = `${MARKER}_customers`;
const CONTACTS = `${MARKER}_contacts`;
const EMAIL_FIELD = `${MARKER}_email`;
const EMAIL_DISPLAY = `${MARKER} Email`;
const STATUS_FIELD = `${MARKER}_status`;
const RELATION = `${MARKER}_contacts_relation`;
const RELATION_DISPLAY = `${MARKER} Contacts`;
const ACTION = `${MARKER}_send_email`;
const ACTION_DISPLAY = `${MARKER} Send Email`;
const MCP_TOOL = `${MARKER}_notify`;
const MCP_SERVER_ID = `${MARKER}-mcp`;

const USER: StepUser = {
  id: 1,
  email: `${MARKER}@client.example`,
  firstName: MARKER,
  lastName: `${MARKER} Doe`,
  team: `${MARKER} Team`,
  renderingId: 1,
  role: `${MARKER} role`,
  permissionLevel: 'admin',
  tags: { [MARKER]: MARKER },
};

const CUSTOMERS_SCHEMA: CollectionSchema = {
  collectionName: CUSTOMERS,
  collectionId: `${MARKER}-col-customers`,
  collectionDisplayName: `${MARKER} Customers`,
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: 'id', displayName: 'Id', isRelationship: false, type: 'Number' },
    { fieldName: EMAIL_FIELD, displayName: EMAIL_DISPLAY, isRelationship: false, type: 'String' },
    {
      fieldName: STATUS_FIELD,
      displayName: `${MARKER} Status`,
      isRelationship: false,
      type: 'String',
    },
    {
      fieldName: RELATION,
      displayName: RELATION_DISPLAY,
      isRelationship: true,
      relationType: 'HasMany',
      relatedCollectionName: CONTACTS,
    },
  ],
  actions: [{ name: ACTION, displayName: ACTION_DISPLAY, endpoint: `/forest/actions/${MARKER}` }],
};

const CONTACTS_SCHEMA: CollectionSchema = {
  collectionName: CONTACTS,
  collectionId: `${MARKER}-col-contacts`,
  collectionDisplayName: `${MARKER} Contacts`,
  primaryKeyFields: ['id'],
  fields: [
    { fieldName: EMAIL_FIELD, displayName: EMAIL_DISPLAY, isRelationship: false, type: 'String' },
  ],
  actions: [],
};

const SCHEMAS: Record<string, CollectionSchema> = {
  [CUSTOMERS]: CUSTOMERS_SCHEMA,
  [CONTACTS]: CONTACTS_SCHEMA,
};

const BASE_RECORD: RecordRef = { collectionName: CUSTOMERS, recordId: [42], stepIndex: 0 };
const contact = (id: number): RecordRef => ({
  collectionName: CONTACTS,
  recordId: [`${MARKER}-${id}`],
  stepIndex: 1,
});

const LOAD_CONTACTS_STEP_ID = `${MARKER}-load-contacts`;

const LOAD_CONTACTS: Step = {
  stepDefinition: {
    type: StepType.LoadRelatedRecord,
    executionType: StepExecutionMode.Manual,
    title: `${MARKER} load contacts`,
    preRecordedArgs: {
      selectedRecordStepId: WORKFLOW_START_STEP_ID,
      relationName: RELATION,
      multiple: true,
    },
  },
  stepOutcome: { type: 'record', stepId: LOAD_CONTACTS_STEP_ID, stepIndex: 1, status: 'success' },
};

const LOADED_CONTACTS: StepExecutionData = {
  type: 'load-related-record',
  stepIndex: 1,
  executionParams: { name: RELATION, displayName: RELATION_DISPLAY },
  executionResult: {
    relation: { name: RELATION, displayName: RELATION_DISPLAY },
    records: [contact(1), contact(2), contact(3)],
  },
  selectedRecordRef: BASE_RECORD,
};

const TOKEN_USAGE = { input_tokens: 100, output_tokens: 20, input_token_details: {} };

type AiReply = { name: string; args: Record<string, unknown>; replyModel?: string };

function aiReply({ name, args, replyModel }: AiReply) {
  return {
    tool_calls: [{ name, args }],
    usage_metadata: TOKEN_USAGE,
    ...(replyModel && { response_metadata: { model_name: replyModel } }),
  };
}

const READ_EMAIL: AiReply = {
  name: 'read-selected-record-fields',
  args: { fieldNames: [EMAIL_DISPLAY] },
};

interface Scenario {
  runId: string;
  stepDefinition: StepDefinition;
  aiReplies?: AiReply[];
  previousSteps?: Step[];
  stored?: StepExecutionData[];
  getRecord?: jest.Mock;
}

const failingWith = (error: Error) => jest.fn().mockRejectedValue(error);

// Every step type, each outcome the story names, and a step running once per record, succeeding and
// failing. Run ids are Forest's decimal ids, but one failure carries a client-shaped run id that
// must never be sent.
const SCENARIOS: Scenario[] = [
  {
    runId: '101',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read the email`,
      prompt: `${MARKER} read the customer's email`,
    },
    aiReplies: [{ ...READ_EMAIL, replyModel: MARKER }],
  },
  {
    runId: '102',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read again`,
      prompt: `${MARKER} read it again`,
    },
    aiReplies: [{ ...READ_EMAIL, replyModel: `${MARKER}-20250101` }],
  },
  {
    runId: '103',
    stepDefinition: {
      type: StepType.Condition,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} is it active`,
      prompt: `${MARKER} is the customer active?`,
      options: [`${MARKER} yes`, `${MARKER} no`],
    },
    aiReplies: [
      {
        name: 'choose-gateway-option',
        args: { option: `${MARKER} yes`, reasoning: MARKER, question: MARKER },
      },
    ],
  },
  {
    runId: '104',
    stepDefinition: {
      type: StepType.UpdateRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} set the status`,
      preRecordedArgs: {
        selectedRecordStepId: WORKFLOW_START_STEP_ID,
        fieldName: STATUS_FIELD,
        value: `${MARKER} active`,
      },
    },
  },
  {
    runId: '105',
    stepDefinition: {
      type: StepType.TriggerAction,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} send the email`,
      prompt: `${MARKER} send the email`,
    },
    aiReplies: [
      { name: 'select-action', args: { actionName: ACTION_DISPLAY, reasoning: MARKER } },
    ],
  },
  {
    runId: '106',
    stepDefinition: {
      type: StepType.LoadRelatedRecord,
      executionType: StepExecutionMode.AutomatedWithConfirmation,
      title: `${MARKER} load the contacts`,
      prompt: `${MARKER} load the contacts`,
    },
    aiReplies: [
      { name: 'select-relation', args: { relationName: RELATION_DISPLAY, reasoning: MARKER } },
    ],
  },
  {
    runId: '107',
    stepDefinition: {
      type: StepType.Mcp,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} notify`,
      prompt: `${MARKER} send a notification`,
      mcpServerId: MCP_SERVER_ID,
    },
    aiReplies: [
      { name: MCP_TOOL, args: { message: MARKER } },
      { name: 'complete-step', args: { summary: MARKER } },
    ],
  },
  {
    runId: '108',
    stepDefinition: {
      type: StepType.Guidance,
      executionType: StepExecutionMode.Manual,
      title: `${MARKER} write the answer`,
      prompt: `${MARKER} write the answer`,
    },
  },
  {
    runId: '109',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read each contact`,
      preRecordedArgs: { selectedRecordStepId: LOAD_CONTACTS_STEP_ID, fieldNames: [EMAIL_FIELD] },
    },
    previousSteps: [LOAD_CONTACTS],
    stored: [LOADED_CONTACTS],
  },
  {
    runId: '110',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read a deleted record`,
      preRecordedArgs: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldNames: [EMAIL_FIELD] },
    },
    getRecord: failingWith(new RecordNotFoundError(CUSTOMERS, [`${MARKER}-42`])),
  },
  {
    runId: '111',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read while the agent fails`,
      preRecordedArgs: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldNames: [EMAIL_FIELD] },
    },
    getRecord: failingWith(new Error(`${MARKER} socket closed`)),
  },
  {
    runId: `${MARKER}-run`,
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read with a client-shaped run id`,
      preRecordedArgs: { selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldNames: [EMAIL_FIELD] },
    },
    getRecord: failingWith(new ZqxmarkerError()),
  },
  {
    runId: '112',
    stepDefinition: {
      type: StepType.ReadRecord,
      executionType: StepExecutionMode.FullyAutomated,
      title: `${MARKER} read each contact while one fails`,
      preRecordedArgs: { selectedRecordStepId: LOAD_CONTACTS_STEP_ID, fieldNames: [EMAIL_FIELD] },
    },
    previousSteps: [LOAD_CONTACTS],
    stored: [LOADED_CONTACTS],
    getRecord: failingWith(new Error(`${MARKER} contact unreachable`)),
  },
];

function makeStep(scenario: Scenario): AvailableStepExecution {
  return {
    runId: scenario.runId,
    stepId: `${MARKER}-step`,
    stepIndex: 2,
    collectionId: CUSTOMERS_SCHEMA.collectionId,
    triggerType: TriggerType.Manual,
    baseRecordRef: BASE_RECORD,
    stepDefinition: scenario.stepDefinition,
    previousSteps: scenario.previousSteps ?? [],
    user: USER,
    timezone: 'UTC',
    workflowName: `${MARKER} onboarding`,
  } as AvailableStepExecution;
}

function makeAgentPort(): jest.Mocked<AgentPort> {
  return {
    getRecord: jest.fn(async ({ collection, id }: { collection: string; id: unknown[] }) => ({
      collectionName: collection,
      recordId: id,
      values: { id: 42, [EMAIL_FIELD]: `${MARKER}@record.example`, [STATUS_FIELD]: MARKER },
    })),
    updateRecord: jest.fn(async ({ collection, id }: { collection: string; id: unknown[] }) => ({
      collectionName: collection,
      recordId: id,
      values: { [STATUS_FIELD]: `${MARKER} active` },
    })),
    getRelatedData: jest.fn().mockResolvedValue([]),
    getSingleRelatedData: jest.fn().mockResolvedValue(null),
    resolvePolymorphicType: jest.fn().mockResolvedValue(null),
    executeAction: jest.fn().mockResolvedValue({ result: MARKER }),
    getActionFormInfo: jest.fn().mockResolvedValue({ hasForm: false }),
    getActionForm: jest.fn().mockResolvedValue({
      fields: [],
      canExecute: true,
      requiredFields: [],
      invalidValues: [],
      skippedFields: [],
    }),
    probe: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<AgentPort>;
}

function makeWorkflowPort(): jest.Mocked<WorkflowPort> {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn(),
    updateStepExecution: jest.fn().mockResolvedValue(null),
    getCollectionSchema: jest.fn().mockImplementation(async (name: string) => SCHEMAS[name]),
    getMcpServerConfigs: jest
      .fn()
      .mockResolvedValue({ [`${MARKER} server`]: { id: MCP_SERVER_ID, url: 'http://mcp' } }),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'lock-1' }),
  };
}

function makeMcpTool(): RemoteTool {
  return {
    base: {
      name: MCP_TOOL,
      description: `${MARKER} sends a notification`,
      schema: z.object({ message: z.string() }),
      invoke: jest.fn().mockResolvedValue(MARKER),
    },
    sourceId: MCP_SERVER_ID,
    sourceType: 'mcp',
  } as unknown as RemoteTool;
}

async function runEveryScenario() {
  const sent: StepMetricsSnapshot[] = [];
  const telemetryPort: TelemetryPort = {
    sendStepMetrics: jest.fn(async snapshot => {
      sent.push(snapshot);
    }),
  };
  const logger: jest.MockedFunction<Logger> = jest.fn();
  const aggregator = new StepMetricsAggregator({ executorVersion: '1.0.0' });
  const stepMetricsReporter = new StepMetricsReporter({ aggregator, telemetryPort, logger });

  // The configured name is the client's own deployment name: a reply naming no model falls back to it.
  const invoke = jest.fn();
  const model = {
    model: `${MARKER}-deployment`,
    invoke,
    bindTools: jest.fn().mockReturnThis(),
  } as unknown as BaseChatModel;
  const aiModelPort = {
    getModel: jest.fn().mockReturnValue(model),
    loadRemoteTools: jest.fn().mockResolvedValue([makeMcpTool()]),
    loadRemoteToolsWithFailures: jest
      .fn()
      .mockResolvedValue({ tools: [makeMcpTool()], failures: [] }),
    closeConnections: jest.fn().mockResolvedValue(undefined),
  } as unknown as AiModelPort;

  const runStore = new InMemoryStore();
  const workflowPort = makeWorkflowPort();
  const agentPort = makeAgentPort();
  const runner = new Runner({
    agentPort,
    workflowPort,
    runStore,
    schemaCache: new SchemaCache(),
    pollingIntervalS: 60,
    aiModelPort,
    forestServerUrl: 'https://api.forestadmin.com',
    envSecret: 'a'.repeat(64),
    authSecret: 'auth-secret',
    logger,
    mcpOAuthTokenService: {} as OAuthTokenService,
    stepMetrics: aggregator,
    stepMetricsReporter,
  });

  await runner.start();

  /* eslint-disable no-await-in-loop */
  for (const scenario of SCENARIOS) {
    await Promise.all(
      (scenario.stored ?? []).map(execution =>
        runStore.saveStepExecution(scenario.runId, execution),
      ),
    );

    invoke.mockReset();
    for (const reply of scenario.aiReplies ?? []) invoke.mockResolvedValueOnce(aiReply(reply));

    if (scenario.getRecord) agentPort.getRecord.mockImplementationOnce(scenario.getRecord);

    workflowPort.getAvailableRun.mockResolvedValueOnce({
      step: makeStep(scenario),
      auth: { forestServerToken: 'forest-token' },
      lockedAt: 'lock-0',
    } as AvailableRunDispatch);

    await runner.triggerPoll(scenario.runId);
    await (runner as unknown as { inFlightRuns: { drain(): Promise<void> } }).inFlightRuns.drain();
  }
  /* eslint-enable no-await-in-loop */

  // Stopping flushes the open window through the telemetry port, as a shutdown does.
  await runner.stop();

  return { sent, logger, workflowPort };
}

describe('step telemetry privacy (integration)', () => {
  let sent: StepMetricsSnapshot[];
  let logger: jest.MockedFunction<Logger>;
  let workflowPort: jest.Mocked<WorkflowPort>;
  const forestServerCall = jest.spyOn(ServerUtils, 'queryWithBearerToken');

  beforeAll(async () => {
    forestServerCall.mockResolvedValue({ data: { id: 'log-1', attributes: { index: '0' } } });
    ({ sent, logger, workflowPort } = await runEveryScenario());
  });

  afterAll(() => forestServerCall.mockRestore());

  it('ran every scenario to the outcome it was built for', () => {
    const outcomes = Object.fromEntries(
      workflowPort.updateStepExecution.mock.calls.map(([runId, outcome]) => [
        runId,
        outcome.status,
      ]),
    );

    expect(outcomes).toEqual({
      '101': 'success',
      '102': 'success',
      '103': 'success',
      '104': 'success',
      '105': 'success',
      '106': 'awaiting-input',
      '107': 'success',
      '108': 'awaiting-input',
      '109': 'success',
      '110': 'error',
      '111': 'error',
      [`${MARKER}-run`]: 'error',
      '112': 'error',
    });
  });

  it('sends one window, which the allowlist never had to drop', () => {
    expect(sent).toHaveLength(1);
    expect(logger).not.toHaveBeenCalledWith(
      'Warn',
      expect.stringContaining('does not match the allowlist'),
      expect.anything(),
    );
  });

  it('sends a window counting every step type and outcome it ran', () => {
    const entries = sent[0].entries.map(({ durationBuckets, ...entry }) => entry);

    expect(entries).toEqual(
      expect.arrayContaining([
        { stepType: StepType.ReadRecord, status: 'success', unexpected: false, count: 3 },
        { stepType: StepType.Condition, status: 'success', unexpected: false, count: 1 },
        { stepType: StepType.UpdateRecord, status: 'success', unexpected: false, count: 1 },
        { stepType: StepType.TriggerAction, status: 'success', unexpected: false, count: 1 },
        {
          stepType: StepType.LoadRelatedRecord,
          status: 'awaiting-input',
          unexpected: false,
          count: 1,
        },
        { stepType: StepType.Mcp, status: 'success', unexpected: false, count: 1 },
        { stepType: StepType.Guidance, status: 'awaiting-input', unexpected: false, count: 1 },
        {
          stepType: StepType.ReadRecord,
          status: 'error',
          errorKind: 'operator',
          errorClass: 'RecordNotFoundError',
          unexpected: false,
          count: 1,
          runIds: ['110'],
        },
        {
          stepType: StepType.ReadRecord,
          status: 'error',
          errorClass: 'Unexpected',
          unexpected: true,
          count: 3,
          runIds: ['111', '112'],
        },
      ]),
    );
    expect(entries).toHaveLength(9);
  });

  it('sends a model name the client typed as other, from the reply or the configuration', () => {
    expect(sent[0].tokens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stepType: StepType.ReadRecord, model: 'other' }),
        expect.objectContaining({ stepType: StepType.Condition, model: 'other' }),
      ]),
    );
    expect(sent[0].tokens.every(({ model }) => model === 'other')).toBe(true);
  });

  it('sends only Forest run ids', () => {
    const runIds = sent[0].entries.flatMap(entry => entry.runIds ?? []);

    expect(runIds).toEqual(['110', '111', '112']);
  });

  it('never sends the marker planted in any client-typed input', () => {
    expect(sent.filter(containsMarker)).toEqual([]);
  });
});
