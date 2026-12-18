import type { AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { ExecutionContext } from '../../src/types/execution-context';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { StepDefinition } from '../../src/types/validated/step-definition';

import { AgentHttpError } from '@forestadmin/agent-client';

import activityLogContext from './activity-log-context';
import { agentPortError } from '../../src/adapters/agent-errors';
import { ActivityLogCreationError, RecordNotFoundError } from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import LoadRelatedRecordStepExecutor from '../../src/executors/load-related-record-step-executor';
import ReadRecordStepExecutor from '../../src/executors/read-record-step-executor';
import TriggerRecordActionStepExecutor from '../../src/executors/trigger-record-action-step-executor';
import UpdateRecordStepExecutor from '../../src/executors/update-record-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import {
  StepExecutionMode,
  StepType,
  WORKFLOW_START_STEP_ID,
} from '../../src/types/validated/step-definition';

const SCHEMAS: Record<string, CollectionSchema> = {
  claims: {
    collectionName: 'claims',
    collectionId: 'col-claims',
    collectionDisplayName: 'Claims',
    primaryKeyFields: ['id'],
    fields: [
      { fieldName: 'status', displayName: 'Status', isRelationship: false },
      {
        fieldName: 'customer',
        displayName: 'Customer',
        isRelationship: true,
        relationType: 'BelongsTo',
        relatedCollectionName: 'customers',
      },
    ],
    actions: [],
  },
  customers: {
    collectionName: 'customers',
    collectionId: 'col-customers',
    collectionDisplayName: 'Customers',
    primaryKeyFields: ['id'],
    fields: [
      { fieldName: 'name', displayName: 'Name', isRelationship: false },
      {
        fieldName: 'address',
        displayName: 'Address',
        isRelationship: true,
        relationType: 'HasOne',
        relatedCollectionName: 'addresses',
      },
      {
        fieldName: 'orders',
        displayName: 'Orders',
        isRelationship: true,
        relationType: 'HasMany',
        relatedCollectionName: 'orders',
      },
      {
        fieldName: 'owner',
        displayName: 'Owner',
        isRelationship: true,
        relationType: 'BelongsTo',
        relatedCollectionName: 'addresses',
        polymorphicTypeField: 'ownerType',
        polymorphicReferencedModels: ['addresses'],
      },
      {
        fieldName: 'latestClaim',
        displayName: 'Latest claim',
        isRelationship: true,
        relationType: 'HasOne',
        relatedCollectionName: 'claims',
      },
    ],
    actions: [],
  },
  addresses: {
    collectionName: 'addresses',
    collectionId: 'col-addresses',
    collectionDisplayName: 'Addresses',
    primaryKeyFields: ['id'],
    fields: [
      { fieldName: 'city', displayName: 'City', isRelationship: false, type: 'String' },
      {
        fieldName: 'country',
        displayName: 'Country',
        isRelationship: true,
        relationType: 'BelongsTo',
        relatedCollectionName: 'countries',
      },
    ],
    actions: [{ name: 'verify', displayName: 'Verify', endpoint: '/forest/actions/verify' }],
  },
  countries: {
    collectionName: 'countries',
    collectionId: 'col-countries',
    collectionDisplayName: 'Countries',
    primaryKeyFields: ['code'],
    fields: [{ fieldName: 'label', displayName: 'Label', isRelationship: false }],
    actions: [],
  },
};

const agentRefusal = (operation: string, status: number) =>
  agentPortError(operation, new AgentHttpError(status, {}, ''));

const ROOT: RecordRef = { collectionName: 'claims', recordId: [3], stepIndex: 0 };

type Links = Record<string, string[] | null | Error>;

const DEFAULT_LINKS: Links = {
  'claims/3/customer': ['12'],
  'customers/12/address': ['78'],
};

function makeAgentPort(
  links: Links = DEFAULT_LINKS,
  recordReadError?: Error,
): jest.Mocked<AgentPort> {
  return {
    getRelatedRecordId: jest.fn(({ collection, id, relation }) => {
      const link = links[`${collection}/${id.join('|')}/${relation}`];
      if (link instanceof Error) return Promise.reject(link);

      return Promise.resolve(link ?? null);
    }),
    getRecord: jest.fn(({ collection, id }) => {
      if (recordReadError) return Promise.reject(recordReadError);

      return Promise.resolve({
        collectionName: collection,
        recordId: id,
        values: { city: 'Lyon', name: 'Ada' },
      });
    }),
    updateRecord: jest.fn(({ collection, id, values }) =>
      Promise.resolve({ collectionName: collection, recordId: id, values }),
    ),
    getRelatedData: jest.fn().mockResolvedValue([]),
    getSingleRelatedData: jest.fn().mockResolvedValue(null),
    resolvePolymorphicType: jest.fn().mockResolvedValue(null),
    executeAction: jest.fn().mockResolvedValue({ result: undefined }),
    getActionFormInfo: jest.fn().mockResolvedValue({ hasForm: false }),
    getActionForm: jest
      .fn()
      .mockResolvedValue({ fields: [], canExecute: true, requiredFields: [], skippedFields: [] }),
    probe: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<AgentPort>;
}

function makeRunStore(executions: unknown[] = []): RunStore {
  return {
    init: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getStepExecutions: jest.fn().mockResolvedValue(executions),
    saveStepExecution: jest.fn().mockResolvedValue(undefined),
    deleteStepExecution: jest.fn().mockResolvedValue(undefined),
  };
}

function makeWorkflowPort(): WorkflowPort {
  return {
    getAvailableRuns: jest.fn().mockResolvedValue({ pending: [], malformed: [] }),
    getAvailableRun: jest.fn().mockResolvedValue(null),
    updateStepExecution: jest.fn().mockResolvedValue(undefined),
    getCollectionSchema: jest.fn((name: string) => Promise.resolve(SCHEMAS[name])),
    getMcpServerConfigs: jest.fn().mockResolvedValue({}),
    hasRunAccess: jest.fn().mockResolvedValue(true),
    reportExecutorMetadata: jest.fn().mockResolvedValue(undefined),
    releaseRun: jest.fn().mockResolvedValue(undefined),
    renewRunLock: jest.fn().mockResolvedValue({ status: 'renewed', lockedAt: 'renewed-lock' }),
  };
}

function makeContext<TStep extends StepDefinition>(
  stepDefinition: TStep,
  {
    agentPort = makeAgentPort(),
    runStore = makeRunStore(),
    previousSteps = [],
  }: { agentPort?: AgentPort; runStore?: RunStore; previousSteps?: Step[] } = {},
): ExecutionContext<TStep> {
  const schemaResolver = new SchemaResolver(new SchemaCache(), makeWorkflowPort(), 'run-1', 1);
  const user = {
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
  const activityLogger = activityLogContext();

  return {
    runId: 'run-1',
    stepId: 'step-1',
    stepIndex: 2,
    collectionId: 'col-claims',
    baseRecordRef: ROOT,
    stepDefinition,
    model: {} as ExecutionContext['model'],
    runStore,
    user,
    schemaResolver,
    previousSteps,
    timezone: 'UTC',
    logger: jest.fn(),
    activityLogger,
    agent: new AgentWithLog({ agentPort, user, activityLogger }),
  };
}

const readStep = (preRecordedArgs: Record<string, unknown>) => ({
  type: StepType.ReadRecord as const,
  executionType: StepExecutionMode.FullyAutomated as const,
  title: 'Read address',
  preRecordedArgs: { fieldNames: ['city'], ...preRecordedArgs },
});

const updateStep = (preRecordedArgs: Record<string, unknown>) => ({
  type: StepType.UpdateRecord as const,
  executionType: StepExecutionMode.FullyAutomated as const,
  title: 'Fix city',
  preRecordedArgs: { fieldName: 'city', value: 'Paris', ...preRecordedArgs },
});

describe('a record step whose source is reached through to-one relations', () => {
  describe('on Get Data, from the starting record', () => {
    it('reads the record at the end of the path, with one agent call per hop plus two', async () => {
      const agentPort = makeAgentPort();
      const runStore = makeRunStore();
      const context = makeContext(
        readStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        { agentPort, runStore },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRelatedRecordId.mock.calls.map(([query]) => query)).toEqual([
        {
          collection: 'claims',
          id: [3],
          relation: 'customer',
          relatedSchema: SCHEMAS.customers,
        },
        {
          collection: 'customers',
          id: ['12'],
          relation: 'address',
          relatedSchema: SCHEMAS.addresses,
        },
      ]);
      expect(agentPort.getRecord.mock.calls.map(([query]) => query)).toEqual([
        { collection: 'addresses', id: ['78'], fields: ['id'] },
        { collection: 'addresses', id: ['78'], fields: ['city'] },
      ]);
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          selectedRecordRef: { collectionName: 'addresses', recordId: ['78'], stepIndex: 0 },
          executionResult: { fields: [{ name: 'city', displayName: 'City', value: 'Lyon' }] },
        }),
      );
    });

    it('reads each hop under the step activity logger', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
        { agentPort },
      );

      await new ReadRecordStepExecutor(context).execute();

      expect(agentPort.getRelatedRecordId).toHaveBeenCalledWith(
        expect.objectContaining({ relation: 'customer' }),
        expect.objectContaining({ id: 1 }),
        { activityLogger: context.activityLogger },
      );
    });
  });

  describe('when the path leads nowhere', () => {
    it.each([
      [
        'the last relation links no record',
        { 'claims/3/customer': ['12'], 'customers/12/address': null },
        'no Address was found at Starting record › Customer › Address.',
      ],
      [
        'the first relation links no record',
        { 'claims/3/customer': null },
        'no Customer was found at Starting record › Customer.',
      ],
      [
        'a record in the middle of the path is out of the caller’s scope',
        {
          'claims/3/customer': ['12'],
          'customers/12/address': new RecordNotFoundError('customers', ['12']),
        },
        'no Customer was found at Starting record › Customer.',
      ],
    ])('refuses to write naming the missing record when %s', async (_case, links, message) => {
      const agentPort = makeAgentPort(links);
      const context = makeContext(
        updateStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        { agentPort },
      );

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error: `Couldn't run "Fix city": ${message}`,
        errorKind: 'operator',
      });
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('refuses to write when the record at the end is out of the caller’s scope', async () => {
      const context = makeContext(
        updateStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        { agentPort: makeAgentPort(DEFAULT_LINKS, new RecordNotFoundError('addresses', ['78'])) },
      );

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.error).toBe(
        'Couldn\'t run "Fix city": no Address was found at Starting record › Customer › Address.',
      );
    });

    it('continues Get Data with every field empty, read on no record and saved on none', async () => {
      const agentPort = makeAgentPort({
        'claims/3/customer': ['12'],
        'customers/12/address': null,
      });
      const runStore = makeRunStore();
      const context = makeContext(
        readStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        { agentPort, runStore },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(agentPort.getRecord).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'read-record',
        stepIndex: 2,
        executionParams: { fields: [{ name: 'city', displayName: 'City' }] },
        executionResult: { fields: [{ name: 'city', displayName: 'City', value: null }] },
      });
    });

    it('continues Load Related Record with no record loaded', async () => {
      const agentPort = makeAgentPort({ 'claims/3/customer': null });
      const runStore = makeRunStore();
      const context = makeContext(
        {
          type: StepType.LoadRelatedRecord,
          executionType: StepExecutionMode.Manual,
          title: 'Load country',
          preRecordedArgs: {
            selectedRecordStepId: WORKFLOW_START_STEP_ID,
            relationPath: ['customer', 'address'],
            relationName: 'country',
          },
        },
        { agentPort, runStore },
      );

      const result = await new LoadRelatedRecordStepExecutor(context).execute();

      // The orchestrator skips a Sub-workflow pinned to this load only on a count of zero.
      expect(result.stepOutcome).toEqual(
        expect.objectContaining({ status: 'success', loadedRecordCount: 0 }),
      );
      expect(agentPort.getSingleRelatedData).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'load-related-record',
        stepIndex: 2,
        executionResult: { skipped: true },
        loadedCollectionName: 'countries',
      });
    });

    it('names itself as the empty load on one record of a load running once per record', async () => {
      const runStore = makeRunStore();
      const context = {
        ...makeContext(
          {
            type: StepType.LoadRelatedRecord,
            executionType: StepExecutionMode.Manual,
            title: 'Load country',
            preRecordedArgs: {
              selectedRecordStepId: WORKFLOW_START_STEP_ID,
              relationPath: ['customer', 'address'],
              relationName: 'country',
            },
          },
          { agentPort: makeAgentPort({ 'claims/3/customer': null }), runStore },
        ),
        perRecordLabel: 'Claims #3',
      };

      await new LoadRelatedRecordStepExecutor(context).execute();

      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'load-related-record',
        stepIndex: 2,
        executionResult: { skipped: true, emptySourceStepIndex: 2 },
        loadedCollectionName: 'countries',
      });
    });

    it('continues Load Related Record without saying what it was to load when its relation is not pinned', async () => {
      const runStore = makeRunStore();
      const context = makeContext(
        {
          type: StepType.LoadRelatedRecord,
          executionType: StepExecutionMode.Manual,
          title: 'Load country',
          preRecordedArgs: {
            selectedRecordStepId: WORKFLOW_START_STEP_ID,
            relationPath: ['customer', 'address'],
          },
        },
        { agentPort: makeAgentPort({ 'claims/3/customer': null }), runStore },
      );

      const result = await new LoadRelatedRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'load-related-record',
        stepIndex: 2,
        executionResult: { skipped: true },
      });
    });

    it('continues Get Data without asking the AI which fields to read when none is pinned', async () => {
      const invoke = jest.fn();
      const runStore = makeRunStore();
      const context = {
        ...makeContext(
          {
            type: StepType.ReadRecord as const,
            executionType: StepExecutionMode.FullyAutomated as const,
            title: 'Read address',
            preRecordedArgs: {
              selectedRecordStepId: WORKFLOW_START_STEP_ID,
              relationPath: ['customer', 'address'],
            },
          },
          { agentPort: makeAgentPort({ 'claims/3/customer': null }), runStore },
        ),
        model: {
          bindTools: jest.fn(() => ({ invoke })),
          invoke,
        } as unknown as ExecutionContext['model'],
      };

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(context.model.bindTools).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
        type: 'read-record',
        stepIndex: 2,
        executionParams: { fields: [] },
        executionResult: { fields: [] },
      });
    });

    it('keeps reporting a starting record that no longer exists as such', async () => {
      const context = makeContext(
        readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
        {
          agentPort: makeAgentPort({
            'claims/3/customer': new RecordNotFoundError('claims', [3]),
          }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.error).toBe(
        'The record no longer exists. It may have been deleted.',
      );
    });
  });

  describe('on the steps that act on the record at the end of the path', () => {
    const triggerStep = {
      type: StepType.TriggerAction as const,
      executionType: StepExecutionMode.FullyAutomated as const,
      title: 'Verify address',
      preRecordedArgs: {
        selectedRecordStepId: WORKFLOW_START_STEP_ID,
        relationPath: ['customer', 'address'],
        actionName: 'verify',
      },
    };
    const loadStepDefinition = {
      type: StepType.LoadRelatedRecord as const,
      executionType: StepExecutionMode.FullyAutomated as const,
      title: 'Load country',
      preRecordedArgs: {
        selectedRecordStepId: WORKFLOW_START_STEP_ID,
        relationPath: ['customer', 'address'],
        relationName: 'country',
      },
    };
    const addressRefused: Links = {
      'claims/3/customer': ['12'],
      'customers/12/address': agentRefusal('getRelatedRecordId', 403),
    };

    it('refuses Trigger Action naming the missing record when the path leads nowhere', async () => {
      const agentPort = makeAgentPort({
        'claims/3/customer': ['12'],
        'customers/12/address': null,
      });

      const result = await new TriggerRecordActionStepExecutor(
        makeContext(triggerStep, { agentPort }),
      ).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error:
          'Couldn\'t run "Verify address": no Address was found at Starting record › Customer › Address.',
        errorKind: 'operator',
      });
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('refuses Trigger Action naming the collection the user cannot read', async () => {
      const agentPort = makeAgentPort(addressRefused);

      const result = await new TriggerRecordActionStepExecutor(
        makeContext(triggerStep, { agentPort }),
      ).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error:
          'Couldn\'t run "Verify address": the user running this workflow can\'t access Addresses.',
        errorKind: 'configuration',
      });
      expect(agentPort.executeAction).not.toHaveBeenCalled();
    });

    it('refuses Update Data naming the collection the user cannot read', async () => {
      const agentPort = makeAgentPort(addressRefused);

      const result = await new UpdateRecordStepExecutor(
        makeContext(
          updateStep({
            selectedRecordStepId: WORKFLOW_START_STEP_ID,
            relationPath: ['customer', 'address'],
          }),
          { agentPort },
        ),
      ).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error: 'Couldn\'t run "Fix city": the user running this workflow can\'t access Addresses.',
        errorKind: 'configuration',
      });
      expect(agentPort.updateRecord).not.toHaveBeenCalled();
    });

    it('refuses Load Related Record naming the collection the user cannot read', async () => {
      const agentPort = makeAgentPort(addressRefused);
      const runStore = makeRunStore();

      const result = await new LoadRelatedRecordStepExecutor(
        makeContext(loadStepDefinition, { agentPort, runStore }),
      ).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error:
          'Couldn\'t run "Load country": the user running this workflow can\'t access Addresses.',
        errorKind: 'configuration',
      });
      expect(agentPort.getSingleRelatedData).not.toHaveBeenCalled();
      expect(runStore.saveStepExecution).not.toHaveBeenCalled();
    });
  });

  describe('when the person running the workflow cannot read a collection of the path', () => {
    it('fails the step naming the collection the hop leads to when the agent refuses the read', async () => {
      const refusal = agentRefusal('getRelatedRecordId', 403);
      const context = makeContext(
        readStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        {
          agentPort: makeAgentPort({
            'claims/3/customer': ['12'],
            'customers/12/address': refusal,
          }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error:
          'Couldn\'t run "Read address": the user running this workflow can\'t access Addresses.',
        errorKind: 'configuration',
      });
    });

    describe('on the first hop, where the root collection was never read', () => {
      const firstHopRefused = {
        'claims/3/customer': agentRefusal('getRelatedRecordId', 403),
      };

      it('names the root collection when its record is refused too', async () => {
        const agentPort = makeAgentPort(firstHopRefused, agentRefusal('getRecord', 403));
        const context = makeContext(
          readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
          { agentPort },
        );

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(result.stepOutcome.error).toBe(
          'Couldn\'t run "Read address": the user running this workflow can\'t access Claims.',
        );
        expect(agentPort.getRecord.mock.calls[0][0]).toEqual({
          collection: 'claims',
          id: [3],
          fields: ['id'],
        });
      });

      it('names the collection the hop leads to when the root record is readable', async () => {
        const context = makeContext(
          readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
          { agentPort: makeAgentPort(firstHopRefused) },
        );

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(result.stepOutcome.error).toBe(
          'Couldn\'t run "Read address": the user running this workflow can\'t access Customers.',
        );
      });

      it('keeps the failure of the root read when it fails for another reason', async () => {
        const context = makeContext(
          readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
          {
            agentPort: makeAgentPort(firstHopRefused, agentRefusal('getRecord', 500)),
          },
        );

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          error: 'An error occurred while accessing your data.',
        });
      });
    });

    it('fails on an agent refusing the token as a step without a path does, not retryable', async () => {
      const tokenRefused = new AgentHttpError(401, {}, '');
      const withPath = makeAgentPort({
        'claims/3/customer': agentPortError('getRelatedRecordId', tokenRefused),
      });
      const withoutPath = makeAgentPort(DEFAULT_LINKS, agentPortError('getRecord', tokenRefused));

      const pathResult = await new ReadRecordStepExecutor(
        makeContext(
          readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
          { agentPort: withPath },
        ),
      ).execute();
      const rootResult = await new ReadRecordStepExecutor(
        makeContext(
          readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, fieldNames: ['status'] }),
          { agentPort: withoutPath },
        ),
      ).execute();

      expect(pathResult.stepOutcome).toEqual(rootResult.stepOutcome);
      expect(pathResult.stepOutcome).toMatchObject({
        status: 'error',
        error: 'An error occurred while accessing your data.',
      });
      expect(pathResult.stepOutcome).not.toHaveProperty('errorKind');
    });

    it('reports a refused activity log as an audit log failure, not as a refused collection', async () => {
      const context = makeContext(
        readStep({
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
        }),
        {
          agentPort: makeAgentPort({
            'claims/3/customer': ['12'],
            'customers/12/address': new ActivityLogCreationError({ reason: 'notAuthorized' }),
          }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome).toMatchObject({
        status: 'error',
        error:
          'Could not record this step in the audit log. Please try again, or contact your administrator if the problem persists.',
      });
    });

    it('names the collection at the end of the path when its record is refused', async () => {
      const context = makeContext(
        readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
        {
          agentPort: makeAgentPort(DEFAULT_LINKS, agentRefusal('getRecord', 403)),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.error).toBe(
        'Couldn\'t run "Read address": the user running this workflow can\'t access Customers.',
      );
    });

    it('keeps any other agent failure as it is', async () => {
      const context = makeContext(
        readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath: ['customer'] }),
        {
          agentPort: makeAgentPort({
            'claims/3/customer': agentRefusal('getRelatedRecordId', 500),
          }),
        },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.error).toBe('An error occurred while accessing your data.');
    });
  });

  it.each([
    ['a to-many relation', ['customer', 'orders']],
    ['a polymorphic relation, even with a single target', ['customer', 'owner']],
    ['a relation the collection does not have', ['customer', 'invoice']],
  ])('refuses a path through %s as a configuration error', async (_case, relationPath) => {
    const agentPort = makeAgentPort();
    const context = makeContext(
      readStep({ selectedRecordStepId: WORKFLOW_START_STEP_ID, relationPath }),
      { agentPort },
    );

    const result = await new ReadRecordStepExecutor(context).execute();

    expect(result.stepOutcome).toMatchObject({
      status: 'error',
      error: 'The pre-configured step parameters are invalid',
      errorKind: 'configuration',
    });
    expect(agentPort.getRecord).not.toHaveBeenCalled();
  });

  describe('from a record a Load Related Record step loaded', () => {
    const loadStep: Step = {
      stepDefinition: {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.FullyAutomated,
        title: 'Find claim',
      },
      stepOutcome: { type: 'record', stepId: 'find-claim', stepIndex: 1, status: 'success' },
    };
    const loaded: RecordRef = { collectionName: 'claims', recordId: [9], stepIndex: 1 };
    const loadExecution = {
      type: 'load-related-record',
      stepIndex: 1,
      executionResult: { relation: { name: 'claim', displayName: 'Claim' }, record: loaded },
    };

    it('starts the path from the loaded record', async () => {
      const agentPort = makeAgentPort({ 'claims/9/customer': ['44'] });
      const runStore = makeRunStore([loadExecution]);
      const context = makeContext(
        readStep({
          selectedRecordStepId: 'find-claim',
          relationPath: ['customer'],
          fieldNames: ['name'],
        }),
        { agentPort, runStore, previousSteps: [loadStep] },
      );

      const result = await new ReadRecordStepExecutor(context).execute();

      expect(result.stepOutcome.status).toBe('success');
      expect(runStore.saveStepExecution).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          selectedRecordRef: { collectionName: 'customers', recordId: ['44'], stepIndex: 1 },
        }),
      );
    });

    describe('that loaded nothing', () => {
      const emptyLoadExecution = {
        type: 'load-related-record',
        stepIndex: 1,
        executionParams: { name: 'latestClaim', displayName: 'Latest claim' },
        executionResult: { skipped: true },
        selectedRecordRef: { collectionName: 'customers', recordId: ['5'], stepIndex: 0 },
      };
      const fromEmptyLoad = (runStore = makeRunStore([emptyLoadExecution])) => ({
        agentPort: makeAgentPort(),
        runStore,
        previousSteps: [loadStep],
      });

      it('continues Get Data with every field empty', async () => {
        const options = fromEmptyLoad();
        const context = makeContext(
          readStep({
            selectedRecordStepId: 'find-claim',
            relationPath: ['customer'],
            fieldNames: ['name'],
          }),
          options,
        );

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(options.agentPort.getRecord).not.toHaveBeenCalled();
        expect(options.runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'read-record',
          stepIndex: 2,
          executionParams: { fields: [{ name: 'name', displayName: 'Name' }] },
          executionResult: { fields: [{ name: 'name', displayName: 'Name', value: null }] },
        });
      });

      it('continues Load Related Record with no record loaded', async () => {
        const options = fromEmptyLoad();
        const context = makeContext(
          {
            type: StepType.LoadRelatedRecord,
            executionType: StepExecutionMode.FullyAutomated,
            title: 'Load address',
            preRecordedArgs: {
              selectedRecordStepId: 'find-claim',
              relationPath: ['customer'],
              relationName: 'address',
            },
          },
          options,
        );

        const result = await new LoadRelatedRecordStepExecutor(context).execute();

        expect(result.stepOutcome.status).toBe('success');
        expect(options.agentPort.getSingleRelatedData).not.toHaveBeenCalled();
        expect(options.runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
          type: 'load-related-record',
          stepIndex: 2,
          executionResult: { skipped: true },
          loadedCollectionName: 'addresses',
        });
      });

      it('refuses Update Data naming the step that loaded nothing and what it was to load', async () => {
        const options = fromEmptyLoad();
        const context = makeContext(
          updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
          options,
        );

        const result = await new UpdateRecordStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          error: 'Couldn\'t run "Fix city": "Find claim" didn\'t load a Claims.',
          errorKind: 'operator',
        });
        expect(options.agentPort.updateRecord).not.toHaveBeenCalled();
      });

      it('refuses Trigger Action naming the step that loaded nothing and what it was to load', async () => {
        const options = fromEmptyLoad();
        const context = makeContext(
          {
            type: StepType.TriggerAction,
            executionType: StepExecutionMode.FullyAutomated,
            title: 'Verify address',
            preRecordedArgs: {
              selectedRecordStepId: 'find-claim',
              relationPath: ['customer'],
              actionName: 'verify',
            },
          },
          options,
        );

        const result = await new TriggerRecordActionStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          error: 'Couldn\'t run "Verify address": "Find claim" didn\'t load a Claims.',
          errorKind: 'operator',
        });
        expect(options.agentPort.executeAction).not.toHaveBeenCalled();
      });

      it('names what a Load Related Record left empty by its own path was to load', async () => {
        const options = fromEmptyLoad(
          makeRunStore([
            {
              type: 'load-related-record',
              stepIndex: 1,
              executionResult: { skipped: true },
              loadedCollectionName: 'claims',
            },
          ]),
        );
        const context = makeContext(
          updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
          options,
        );

        const result = await new UpdateRecordStepExecutor(context).execute();

        expect(result.stepOutcome.error).toBe(
          'Couldn\'t run "Fix city": "Find claim" didn\'t load a Claims.',
        );
      });

      it('names a record when what the step was to load is unknown', async () => {
        const options = fromEmptyLoad(
          makeRunStore([
            { type: 'load-related-record', stepIndex: 1, executionResult: { skipped: true } },
          ]),
        );
        const context = makeContext(
          updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
          options,
        );

        const result = await new UpdateRecordStepExecutor(context).execute();

        expect(result.stepOutcome.error).toBe(
          'Couldn\'t run "Fix city": "Find claim" didn\'t load a record.',
        );
      });

      describe('when what it was to load is unknown', () => {
        const unknownLoad = () =>
          fromEmptyLoad(
            makeRunStore([
              { type: 'load-related-record', stepIndex: 1, executionResult: { skipped: true } },
            ]),
          );

        it('fails Get Data, which has no collection to read the fields from', async () => {
          const context = makeContext(
            readStep({
              selectedRecordStepId: 'find-claim',
              relationPath: ['customer'],
              fieldNames: ['name'],
            }),
            unknownLoad(),
          );

          const result = await new ReadRecordStepExecutor(context).execute();

          expect(result.stepOutcome).toMatchObject({
            status: 'error',
            error: 'Couldn\'t run "Read address": "Find claim" didn\'t load a record.',
            errorKind: 'operator',
          });
        });

        it('continues Load Related Record without saying what it was to load', async () => {
          const options = unknownLoad();
          const context = makeContext(
            {
              type: StepType.LoadRelatedRecord,
              executionType: StepExecutionMode.FullyAutomated,
              title: 'Load address',
              preRecordedArgs: {
                selectedRecordStepId: 'find-claim',
                relationPath: ['customer'],
                relationName: 'address',
              },
            },
            options,
          );

          const result = await new LoadRelatedRecordStepExecutor(context).execute();

          expect(result.stepOutcome.status).toBe('success');
          expect(options.runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
            type: 'load-related-record',
            stepIndex: 2,
            executionResult: { skipped: true },
          });
        });
      });

      describe('whose candidates the operator passed over', () => {
        const declinedLoad = () =>
          fromEmptyLoad(
            makeRunStore([
              {
                type: 'load-related-record',
                stepIndex: 1,
                selectedRecordRef: { collectionName: 'customers', recordId: ['5'], stepIndex: 0 },
                pendingData: {
                  availableFields: [{ name: 'latestClaim', displayName: 'Latest claim' }],
                  suggestedField: { name: 'latestClaim', displayName: 'Latest claim' },
                  availableRecordIds: [{ recordId: ['9'], referenceFieldValue: 'Claim 9' }],
                },
                userConfirmation: { userConfirmed: false },
                executionResult: { skipped: true },
              },
            ]),
          );

        it('refuses Update Data naming what the step was to load', async () => {
          const context = makeContext(
            updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
            declinedLoad(),
          );

          const result = await new UpdateRecordStepExecutor(context).execute();

          expect(result.stepOutcome.error).toBe(
            'Couldn\'t run "Fix city": "Find claim" didn\'t load a Claims.',
          );
        });

        it('continues Get Data with every field empty', async () => {
          const options = declinedLoad();
          const context = makeContext(
            readStep({
              selectedRecordStepId: 'find-claim',
              relationPath: ['customer'],
              fieldNames: ['name'],
            }),
            options,
          );

          const result = await new ReadRecordStepExecutor(context).execute();

          expect(result.stepOutcome.status).toBe('success');
          expect(options.runStore.saveStepExecution).toHaveBeenCalledWith('run-1', {
            type: 'read-record',
            stepIndex: 2,
            executionParams: { fields: [{ name: 'name', displayName: 'Name' }] },
            executionResult: { fields: [{ name: 'name', displayName: 'Name', value: null }] },
          });
        });
      });

      it('keeps the error of a step whose execution is out of shape', async () => {
        const options = fromEmptyLoad(makeRunStore([]));
        const context = makeContext(
          updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
          options,
        );

        const result = await new UpdateRecordStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          error:
            'This step uses "Find claim" as its source, but that step didn\'t load any record.',
        });
        expect(result.stepOutcome).not.toHaveProperty('errorKind');
      });

      it('keeps the empty-list error of a call pinned to a Multiple step that loaded nothing', async () => {
        const multipleLoadStep: Step = {
          ...loadStep,
          stepDefinition: {
            ...loadStep.stepDefinition,
            preRecordedArgs: { multiple: true },
          } as Step['stepDefinition'],
        };
        const context = {
          ...makeContext(
            updateStep({
              selectedRecordStepId: WORKFLOW_START_STEP_ID,
              relationPath: ['customer'],
            }),
            {
              agentPort: makeAgentPort(),
              runStore: makeRunStore([emptyLoadExecution]),
              previousSteps: [multipleLoadStep],
            },
          ),
          callScope: { selectedRecordStepId: 'find-claim', pinnedFrameStepIndexes: [1] },
        };

        const result = await new UpdateRecordStepExecutor(context).execute();

        expect(result.stepOutcome.error).toBe(
          '"Find claim" loaded no Latest claim, so the Sub-workflow has none to run for.',
        );
      });

      it('keeps failing a step without a relation path as before', async () => {
        const options = fromEmptyLoad();
        const context = makeContext(readStep({ selectedRecordStepId: 'find-claim' }), options);

        const result = await new ReadRecordStepExecutor(context).execute();

        expect(result.stepOutcome).toMatchObject({
          status: 'error',
          error:
            'This step uses "Find claim" as its source, but that step didn\'t load any record.',
          errorKind: 'empty-source',
        });
      });
    });

    it('names the loading step at the start of the path when a record is missing', async () => {
      const context = makeContext(
        updateStep({ selectedRecordStepId: 'find-claim', relationPath: ['customer'] }),
        {
          agentPort: makeAgentPort({ 'claims/9/customer': null }),
          runStore: makeRunStore([loadExecution]),
          previousSteps: [loadStep],
        },
      );

      const result = await new UpdateRecordStepExecutor(context).execute();

      expect(result.stepOutcome.error).toBe(
        'Couldn\'t run "Fix city": no Customer was found at "Find claim" › Customer.',
      );
    });
  });

  it('writes on the record at the end of the path on Update Data', async () => {
    const agentPort = makeAgentPort();
    const context = makeContext(
      {
        type: StepType.UpdateRecord,
        executionType: StepExecutionMode.FullyAutomated,
        title: 'Fix city',
        preRecordedArgs: {
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
          fieldName: 'city',
          value: 'Paris',
        },
      },
      { agentPort },
    );

    const result = await new UpdateRecordStepExecutor(context).execute();

    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.updateRecord).toHaveBeenCalledWith(
      { collection: 'addresses', id: ['78'], values: { city: 'Paris' } },
      expect.objectContaining({ id: 1 }),
      expect.anything(),
    );
  });

  it('runs the action on the record at the end of the path on Trigger Action', async () => {
    const agentPort = makeAgentPort();
    const context = makeContext(
      {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.FullyAutomated,
        title: 'Verify address',
        preRecordedArgs: {
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
          actionName: 'verify',
        },
      },
      { agentPort },
    );

    const result = await new TriggerRecordActionStepExecutor(context).execute();

    expect(result.stepOutcome.status).toBe('success');
    expect(agentPort.executeAction).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'addresses', action: 'verify', id: ['78'] }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('follows its relation from the record at the end of the path on Load Related Record', async () => {
    const agentPort = makeAgentPort();
    agentPort.getSingleRelatedData.mockResolvedValue({
      collectionName: 'countries',
      recordId: ['FR'],
      values: { label: 'France' },
    });
    const context = makeContext(
      {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.FullyAutomated,
        title: 'Load country',
        preRecordedArgs: {
          selectedRecordStepId: WORKFLOW_START_STEP_ID,
          relationPath: ['customer', 'address'],
          relationName: 'country',
        },
      },
      { agentPort },
    );

    await new LoadRelatedRecordStepExecutor(context).execute();

    expect(agentPort.getSingleRelatedData).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'addresses', id: ['78'], relation: 'country' }),
      expect.anything(),
      expect.anything(),
    );
  });
});
