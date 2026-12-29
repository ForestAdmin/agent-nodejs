import type { AgentPort } from '../../src/ports/agent-port';
import type { RunStore } from '../../src/ports/run-store';
import type { WorkflowPort } from '../../src/ports/workflow-port';
import type { CallScope, ExecutionContext } from '../../src/types/execution-context';
import type { StepExecutionData } from '../../src/types/step-execution-data';
import type { CollectionSchema, RecordRef } from '../../src/types/validated/collection';
import type { Step } from '../../src/types/validated/execution';
import type { ConditionStepDefinition } from '../../src/types/validated/step-definition';
import type { ConditionStepOutcome } from '../../src/types/validated/step-outcome';
import type { z } from 'zod';

import { AgentHttpError } from '@forestadmin/agent-client';

import activityLogContext from './activity-log-context';
import { agentPortError } from '../../src/adapters/agent-errors';
import { RecordNotFoundError } from '../../src/errors';
import AgentWithLog from '../../src/executors/agent-with-log';
import ConditionStepExecutor from '../../src/executors/condition-step-executor';
import SchemaCache from '../../src/schema-cache';
import SchemaResolver from '../../src/schema-resolver';
import {
  ConditionStepDefinitionSchema,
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
        relatedCollectionName: 'addresses',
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
      { fieldName: 'city', displayName: 'City', isRelationship: false },
      { fieldName: 'zip', displayName: 'Zip', isRelationship: false },
    ],
    actions: [],
  },
};

const agentRefusal = (operation: string, status: number) =>
  agentPortError(operation, new AgentHttpError(status, {}, ''));

const ROOT: RecordRef = { collectionName: 'claims', recordId: [3], stepIndex: 0 };

type Links = Record<string, string[] | null | Error>;
type Values = Record<string, Record<string, unknown> | Error>;

const DEFAULT_LINKS: Links = {
  'claims/3/customer': ['12'],
  'customers/12/address': ['78'],
};

const DEFAULT_VALUES: Values = {
  'claims/3': { status: 'open' },
  'addresses/78': { city: 'Lyon', zip: '69001' },
};

function makeAgentPort(links: Links = DEFAULT_LINKS, values: Values = DEFAULT_VALUES) {
  return {
    getRelatedRecordId: jest.fn(({ collection, id, relation }) => {
      const link = links[`${collection}/${id.join('|')}/${relation}`];
      if (link instanceof Error) return Promise.reject(link);

      return Promise.resolve(link ?? null);
    }),
    getRecord: jest.fn(({ collection, id, fields }) => {
      const record = values[`${collection}/${id.join('|')}`] ?? {};
      if (record instanceof Error) return Promise.reject(record);

      const projected = Object.fromEntries(
        Object.entries(record).filter(([name]) => fields.includes(name)),
      );

      return Promise.resolve({ collectionName: collection, recordId: id, values: projected });
    }),
  } as unknown as jest.Mocked<AgentPort>;
}

function makeRunStore(executions: StepExecutionData[] = []): jest.Mocked<RunStore> {
  return {
    init: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
    getStepExecutions: jest.fn().mockResolvedValue(executions),
    saveStepExecution: jest.fn().mockResolvedValue(undefined),
    deleteStepExecution: jest.fn().mockResolvedValue(undefined),
  } as jest.Mocked<RunStore>;
}

function makeWorkflowPort(): WorkflowPort {
  return {
    getCollectionSchema: jest.fn((name: string) => Promise.resolve(SCHEMAS[name])),
  } as unknown as WorkflowPort;
}

type ConditionPreRecordedArgs = NonNullable<
  z.input<typeof ConditionStepDefinitionSchema>['preRecordedArgs']
>;
type ConditionInput = Record<string, unknown>;

function makeStep(optionConditions: ConditionPreRecordedArgs['optionConditions']) {
  return ConditionStepDefinitionSchema.parse({
    type: StepType.Condition,
    executionType: StepExecutionMode.Manual,
    title: 'Route the claim',
    options: [...optionConditions.map(o => o.option), 'Other'],
    preRecordedArgs: { optionConditions, fallbackOption: 'Other' },
  });
}

const recordCondition = (overrides: ConditionInput = {}): ConditionInput => ({
  sourceType: 'record',
  sourceStepId: WORKFLOW_START_STEP_ID,
  relationPath: ['customer', 'address'],
  fieldName: 'city',
  operator: 'equal',
  value: 'Lyon',
  ...overrides,
});

const option = (name: string, ...conditions: ConditionInput[]) => ({
  option: name,
  aggregator: 'and' as const,
  conditions: conditions as ConditionPreRecordedArgs['optionConditions'][number]['conditions'],
});

function makeContext(
  stepDefinition: ConditionStepDefinition,
  {
    agentPort = makeAgentPort(),
    runStore = makeRunStore(),
    previousSteps = [],
    callScope,
  }: {
    agentPort?: AgentPort;
    runStore?: RunStore;
    previousSteps?: Step[];
    callScope?: CallScope;
  } = {},
): ExecutionContext<ConditionStepDefinition> {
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
    stepId: 'cond-1',
    stepIndex: 2,
    collectionId: 'col-claims',
    baseRecordRef: ROOT,
    stepDefinition,
    model: {} as ExecutionContext['model'],
    runStore,
    user,
    schemaResolver,
    previousSteps,
    ...(callScope && { callScope }),
    timezone: 'UTC',
    logger: jest.fn(),
    activityLogger,
    agent: new AgentWithLog({ agentPort, user, activityLogger }),
  };
}

const loadStep = (stepIndex = 1): Step => ({
  stepDefinition: {
    type: StepType.LoadRelatedRecord,
    executionType: StepExecutionMode.FullyAutomated,
    title: 'Load customers',
  },
  stepOutcome: { type: 'record', stepId: 'load-1', stepIndex, status: 'success' },
});

const customer = (id: string): RecordRef => ({
  collectionName: 'customers',
  recordId: [id],
  stepIndex: 1,
});

const loadExecution = (
  executionResult: Extract<StepExecutionData, { type: 'load-related-record' }>['executionResult'],
): StepExecutionData => ({ type: 'load-related-record', stepIndex: 1, executionResult });

const relation = { name: 'customer', displayName: 'Customer' } as never;

async function run(context: ExecutionContext<ConditionStepDefinition>) {
  const result = await new ConditionStepExecutor(context).execute();

  return result.stepOutcome as ConditionStepOutcome;
}

function savedEvaluations(runStore: jest.Mocked<RunStore>) {
  const [, saved] = runStore.saveStepExecution.mock.calls.at(-1) as [string, StepExecutionData];

  return ((saved as { executionParams: unknown }).executionParams as { evaluations: unknown[] })
    .evaluations;
}

describe('a decision on a record reached through to-one relations', () => {
  describe('from the starting record', () => {
    it('compares the field of the record at the end of the path, read in n + 1 agent calls', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        agentPort,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'In Lyon' });
      expect(agentPort.getRelatedRecordId).toHaveBeenCalledTimes(2);
      expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        { collection: 'addresses', id: ['78'], fields: ['city'] },
        expect.anything(),
        expect.anything(),
      );
    });

    it('fails the decision as a configuration error on a path through a to-many relation', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        makeStep([option('In Lyon', recordCondition({ relationPath: ['customer', 'orders'] }))]),
        { agentPort },
      );

      const outcome = await run(context);

      expect(outcome).toMatchObject({
        status: 'error',
        error: 'The pre-configured step parameters are invalid',
        errorKind: 'configuration',
      });
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('reads the starting record itself when the condition has no relation path', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        makeStep([
          option(
            'Open',
            recordCondition({ relationPath: undefined, fieldName: 'status', value: 'open' }),
          ),
        ]),
        { agentPort },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Open');
      expect(agentPort.getRelatedRecordId).not.toHaveBeenCalled();
      expect(agentPort.getRecord).toHaveBeenCalledWith(
        { collection: 'claims', id: [3], fields: ['status'] },
        expect.anything(),
        expect.anything(),
      );
    });

    it('reads a record once with every field its conditions compare', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        makeStep([
          option(
            'Lyon centre',
            recordCondition(),
            recordCondition({ fieldName: 'zip', value: '69001' }),
          ),
          option('Elsewhere', recordCondition({ operator: 'not_equal' })),
        ]),
        { agentPort },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Lyon centre');
      expect(agentPort.getRelatedRecordId).toHaveBeenCalledTimes(2);
      expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
      expect(agentPort.getRecord.mock.calls[0][0].fields).toEqual(['city', 'zip']);
    });

    it('reads the starting record and the record at the end of the path for one option', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        makeStep([
          option(
            'Open in Lyon',
            recordCondition({ relationPath: undefined, fieldName: 'status', value: 'open' }),
            recordCondition(),
          ),
        ]),
        { agentPort },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Open in Lyon');
      expect(agentPort.getRecord.mock.calls.map(([query]) => query)).toEqual([
        { collection: 'claims', id: [3], fields: ['status'] },
        { collection: 'addresses', id: ['78'], fields: ['city'] },
      ]);
    });

    it('still routes on a field the record has when another option compares one it no longer has', async () => {
      const agentPort = makeAgentPort();
      const runStore = makeRunStore();
      const context = makeContext(
        makeStep([
          option('In Rhône', recordCondition({ fieldName: 'region', value: 'Rhône' })),
          option('In Lyon', recordCondition()),
        ]),
        { agentPort, runStore },
      );

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'In Lyon' });
      expect(agentPort.getRecord.mock.calls[0][0].fields).toEqual(['city']);
      expect(savedEvaluations(runStore)[0]).toEqual({
        option: 'In Rhône',
        outcome: 'not-matched',
        conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
      });
    });

    it('counts a condition comparing a relation as not met without asking the agent for it', async () => {
      const agentPort = makeAgentPort();
      const runStore = makeRunStore();
      const context = makeContext(
        makeStep([
          option(
            'Has customer',
            recordCondition({ relationPath: undefined, fieldName: 'customer' }),
          ),
        ]),
        { agentPort, runStore },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Other');
      expect(agentPort.getRecord.mock.calls[0][0].fields).toEqual(['id']);
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'field-not-loaded' }],
        }),
      ]);
    });

    it('reads nothing for an option past the one that matched', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(
        makeStep([
          option(
            'Open',
            recordCondition({ relationPath: undefined, fieldName: 'status', value: 'open' }),
          ),
          option('In Lyon', recordCondition()),
        ]),
        { agentPort },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Open');
      expect(agentPort.getRelatedRecordId).not.toHaveBeenCalled();
    });

    it('counts the condition as not met when a relation of the path links no record', async () => {
      const runStore = makeRunStore();
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        agentPort: makeAgentPort({ 'claims/3/customer': ['12'], 'customers/12/address': null }),
        runStore,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
      expect(savedEvaluations(runStore)).toEqual([
        {
          option: 'In Lyon',
          outcome: 'not-matched',
          conditions: [{ index: 0, met: null, reason: 'record-not-found' }],
        },
      ]);
    });

    it('counts the condition as not met when the starting record is gone', async () => {
      const runStore = makeRunStore();
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        agentPort: makeAgentPort({
          'claims/3/customer': new RecordNotFoundError('claims', [3]),
        }),
        runStore,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'record-not-found' }],
        }),
      ]);
    });

    it('stops the step when the user cannot read a collection of the path', async () => {
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        agentPort: makeAgentPort({
          'claims/3/customer': ['12'],
          'customers/12/address': agentRefusal('getRelatedRecordId', 403),
        }),
      });

      const outcome = await run(context);

      expect(outcome.status).toBe('error');
      expect(outcome.error).toBe(
        `Couldn't run "Route the claim": the user running this workflow can't access Addresses.`,
      );
    });
  });

  describe('from a Load Related Record step', () => {
    const fromLoad = (overrides: ConditionInput = {}) =>
      recordCondition({ sourceStepId: 'load-1', relationPath: ['address'], ...overrides });

    it('follows the path from the record the step loaded', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(makeStep([option('In Lyon', fromLoad())]), {
        agentPort,
        previousSteps: [loadStep()],
        runStore: makeRunStore([loadExecution({ relation, record: customer('12') })]),
      });

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('In Lyon');
      expect(agentPort.getRelatedRecordId).toHaveBeenCalledTimes(1);
    });

    it('counts the condition as not met when the step loaded no record', async () => {
      const runStore = makeRunStore([loadExecution({ skipped: true })]);
      const context = makeContext(makeStep([option('In Lyon', fromLoad())]), {
        previousSteps: [loadStep()],
        runStore,
      });

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Other');
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'record-not-found' }],
        }),
      ]);
    });

    it('counts the condition as not met when the step was not reached', async () => {
      const runStore = makeRunStore();
      const context = makeContext(makeStep([option('In Lyon', fromLoad())]), { runStore });

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Other');
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
        }),
      ]);
    });

    describe('that loaded several records', () => {
      const severalLoaded = () =>
        makeRunStore([loadExecution({ relation, records: [customer('12'), customer('13')] })]);
      const links: Links = { 'customers/12/address': ['78'], 'customers/13/address': ['79'] };
      const values: Values = {
        'addresses/78': { city: 'Lyon' },
        'addresses/79': { city: 'Paris' },
      };

      it.each([
        ['any', 'In Lyon'],
        ['every', 'Other'],
        ['none', 'Other'],
      ])('reads one value per record and applies "%s"', async (quantifier, expected) => {
        const runStore = severalLoaded();
        const context = makeContext(makeStep([option('In Lyon', fromLoad({ quantifier }))]), {
          agentPort: makeAgentPort(links, values),
          previousSteps: [loadStep()],
          runStore,
        });

        const outcome = await run(context);

        expect(outcome.selectedOption).toBe(expected);
      });

      describe('when the path of one record leads to no record', () => {
        it.each([
          ['Lyon', 'any', 'In Lyon', { matched: 1, evaluated: 2 }],
          ['Lyon', 'every', 'Other', { matched: 1, evaluated: 2 }],
          ['Lyon', 'none', 'Other', { matched: 1, evaluated: 2 }],
          ['Paris', 'any', 'Other', { matched: 0, evaluated: 2 }],
          ['Paris', 'every', 'Other', { matched: 0, evaluated: 2 }],
          ['Paris', 'none', 'Other', { matched: 0, evaluated: 2 }],
        ])(
          'counts that record as failing the condition (other record in %s, "%s")',
          async (city, quantifier, expected, records) => {
            const runStore = severalLoaded();
            const context = makeContext(makeStep([option('In Lyon', fromLoad({ quantifier }))]), {
              agentPort: makeAgentPort(
                { 'customers/12/address': ['78'], 'customers/13/address': null },
                { 'addresses/78': { city } },
              ),
              previousSteps: [loadStep()],
              runStore,
            });

            const outcome = await run(context);

            expect(outcome).toMatchObject({ status: 'success', selectedOption: expected });
            expect(savedEvaluations(runStore)).toEqual([
              expect.objectContaining({
                conditions: [{ index: 0, met: expected === 'In Lyon', records }],
              }),
            ]);
          },
        );

        it.each(['any', 'every', 'none'])(
          'routes to the fallback when no record leads anywhere ("%s")',
          async quantifier => {
            const context = makeContext(makeStep([option('In Lyon', fromLoad({ quantifier }))]), {
              agentPort: makeAgentPort(
                { 'customers/12/address': null, 'customers/13/address': null },
                {},
              ),
              previousSteps: [loadStep()],
              runStore: severalLoaded(),
            });

            const outcome = await run(context);

            expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
          },
        );
      });

      it('counts a loaded record that is gone as failing the condition', async () => {
        const runStore = severalLoaded();
        const context = makeContext(
          makeStep([option('All in Lyon', fromLoad({ quantifier: 'every' }))]),
          {
            agentPort: makeAgentPort(
              {
                'customers/12/address': ['78'],
                'customers/13/address': new RecordNotFoundError('customers', ['13']),
              },
              values,
            ),
            previousSteps: [loadStep()],
            runStore,
          },
        );

        const outcome = await run(context);

        expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
        expect(savedEvaluations(runStore)).toEqual([
          expect.objectContaining({
            conditions: [{ index: 0, met: false, records: { matched: 1, evaluated: 2 } }],
          }),
        ]);
      });

      it('still leaves a record whose field was not read unchecked', async () => {
        const runStore = severalLoaded();
        const context = makeContext(
          makeStep([option('All in Lyon', fromLoad({ quantifier: 'every' }))]),
          {
            agentPort: makeAgentPort(links, { 'addresses/78': { city: 'Lyon' } }),
            previousSteps: [loadStep()],
            runStore,
          },
        );

        const outcome = await run(context);

        expect(outcome.status).toBe('awaiting-input');
        const [, saved] = runStore.saveStepExecution.mock.calls[0];
        expect(
          ((saved as { executionParams: unknown }).executionParams as { unchecked: string[] })
            .unchecked,
        ).toEqual(['13']);
      });

      it('counts a record of a Load Related Record running once per record that loaded nothing as failing the condition', async () => {
        const runStore = makeRunStore([
          {
            type: 'load-related-record',
            stepIndex: 1,
            iterations: [
              {
                sourceRecordRef: { collectionName: 'claims', recordId: ['1'], stepIndex: 0 },
                attempt: 1,
                executionResult: { relation, record: customer('12') },
              },
              {
                sourceRecordRef: { collectionName: 'claims', recordId: ['2'], stepIndex: 0 },
                attempt: 1,
                executionResult: { skipped: true },
              },
            ],
          } as unknown as StepExecutionData,
        ]);
        const context = makeContext(
          makeStep([option('All in Lyon', fromLoad({ quantifier: 'every' }))]),
          { agentPort: makeAgentPort(links, values), previousSteps: [loadStep()], runStore },
        );

        const outcome = await run(context);

        expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
        expect(savedEvaluations(runStore)).toEqual([
          expect.objectContaining({
            conditions: [{ index: 0, met: false, records: { matched: 1, evaluated: 2 } }],
          }),
        ]);
      });

      it('refuses a condition without a quantifier', async () => {
        const context = makeContext(makeStep([option('In Lyon', fromLoad())]), {
          agentPort: makeAgentPort(links, values),
          previousSteps: [loadStep()],
          runStore: severalLoaded(),
        });

        const outcome = await run(context);

        expect(outcome).toMatchObject({
          status: 'error',
          error: expect.stringContaining(
            'without saying whether any, every or no record must match',
          ),
        });
      });
    });
  });

  describe('from the starting record of a call pinned to a Load Related Record step', () => {
    const callScope: CallScope = {
      selectedRecordStepId: 'load-1',
      pinnedFrameStepIndexes: [1],
      calledWorkflowCollectionName: 'claims',
      isPinned: true,
    };

    it('counts the condition as not met when the pinned step loaded no record', async () => {
      const runStore = makeRunStore([loadExecution({ skipped: true })]);
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        previousSteps: [loadStep()],
        runStore,
        callScope,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'record-not-found' }],
        }),
      ]);
    });

    it('counts the condition as not met when the operator declined every record the pinned step offered', async () => {
      const runStore = makeRunStore([
        {
          type: 'load-related-record',
          stepIndex: 1,
          pendingData: { availableRecordIds: [['12']] },
          executionResult: { skipped: true },
        } as unknown as StepExecutionData,
      ]);
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        previousSteps: [loadStep()],
        runStore,
        callScope,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({ status: 'success', selectedOption: 'Other' });
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'record-not-found' }],
        }),
      ]);
    });

    it('follows the path from the record the pinned step loaded', async () => {
      const agentPort = makeAgentPort();
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        agentPort,
        previousSteps: [loadStep()],
        runStore: makeRunStore([loadExecution({ relation, record: { ...ROOT, stepIndex: 1 } })]),
        callScope,
      });

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('In Lyon');
      expect(agentPort.getRelatedRecordId).toHaveBeenCalledTimes(2);
    });

    it('stops the step when the pinned record is not of the called workflow collection', async () => {
      const context = makeContext(makeStep([option('In Lyon', recordCondition())]), {
        previousSteps: [loadStep()],
        runStore: makeRunStore([loadExecution({ relation, record: customer('12') })]),
        callScope,
      });

      const outcome = await run(context);

      expect(outcome).toMatchObject({
        status: 'error',
        error:
          'This workflow runs on claims, but the step that called it sent a record from customers. Set the record on the Sub-workflow step in the calling workflow.',
      });
    });
  });

  describe('step definition', () => {
    const parse = (condition: ConditionInput) =>
      ConditionStepDefinitionSchema.safeParse({
        type: StepType.Condition,
        executionType: StepExecutionMode.Manual,
        options: ['A', 'Other'],
        preRecordedArgs: { optionConditions: [option('A', condition)], fallbackOption: 'Other' },
      });

    it('accepts a record source with or without a relation path', () => {
      expect(parse(recordCondition()).success).toBe(true);
      expect(parse(recordCondition({ relationPath: undefined })).success).toBe(true);
    });

    it.each([
      ['on a Get Data source', { sourceType: 'get-data', sourceStepId: 'read-1' }],
      ['longer than 3 relations', { relationPath: ['a', 'b', 'c', 'd'] }],
      ['empty', { relationPath: [] }],
      ['with a blank relation', { relationPath: ['customer', ''] }],
    ])('refuses a relation path %s', (_, overrides) => {
      expect(parse(recordCondition(overrides)).success).toBe(false);
    });
  });
});

describe('a decision on whether a Load Related Record step loaded records', () => {
  const loadedRecord = (overrides: ConditionInput = {}): ConditionInput => ({
    sourceType: 'record',
    sourceStepId: 'load-1',
    operator: 'present',
    ...overrides,
  });
  const recordCount = (overrides: ConditionInput = {}): ConditionInput =>
    loadedRecord({ quantifier: 'count', operator: 'greater_than', value: 0, ...overrides });

  const decide = async (
    condition: ConditionInput,
    runStore: jest.Mocked<RunStore>,
    agentPort = makeAgentPort(),
    previousSteps = [loadStep()],
  ) => {
    const context = makeContext(makeStep([option('A', condition)]), {
      agentPort,
      previousSteps,
      runStore,
    });

    return (await run(context)).selectedOption;
  };

  describe('was found / was not found', () => {
    it.each([
      ['present', 'A'],
      ['blank', 'Other'],
    ])('answers "%s" on a step that loaded a record', async (operator, expected) => {
      const runStore = makeRunStore([loadExecution({ relation, record: customer('12') })]);

      expect(await decide(loadedRecord({ operator }), runStore)).toBe(expected);
    });

    it.each([
      ['present', 'Other'],
      ['blank', 'A'],
    ])('answers "%s" on a step that loaded no record', async (operator, expected) => {
      const runStore = makeRunStore([loadExecution({ skipped: true })]);

      expect(await decide(loadedRecord({ operator }), runStore)).toBe(expected);
    });

    it('answers from the run without asking the agent', async () => {
      const agentPort = makeAgentPort();
      const runStore = makeRunStore([loadExecution({ relation, record: customer('12') })]);

      expect(await decide(loadedRecord(), runStore, agentPort)).toBe('A');
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('still reads the field another condition compares on the same record', async () => {
      const agentPort = makeAgentPort(DEFAULT_LINKS, { 'customers/12': { name: 'Ada' } });
      const runStore = makeRunStore([loadExecution({ relation, record: customer('12') })]);
      const context = makeContext(
        makeStep([
          option('A', loadedRecord(), {
            ...loadedRecord({ operator: 'equal', value: 'Ada' }),
            fieldName: 'name',
          }),
        ]),
        { agentPort, previousSteps: [loadStep()], runStore },
      );

      expect((await run(context)).selectedOption).toBe('A');
      expect(agentPort.getRecord).toHaveBeenCalledTimes(1);
    });

    it('finds no record when the relation path leads nowhere', async () => {
      const agentPort = makeAgentPort({ 'customers/12/address': null });
      const runStore = makeRunStore([loadExecution({ relation, record: customer('12') })]);

      const selected = await decide(
        loadedRecord({ operator: 'blank', relationPath: ['address'] }),
        runStore,
        agentPort,
      );

      expect(selected).toBe('A');
    });

    it.each(['present', 'blank'])(
      'counts "%s" as not met when the step was not reached',
      async operator => {
        const runStore = makeRunStore();
        const context = makeContext(makeStep([option('A', loadedRecord({ operator }))]), {
          runStore,
        });

        const outcome = await run(context);

        expect(outcome.selectedOption).toBe('Other');
        expect(savedEvaluations(runStore)).toEqual([
          expect.objectContaining({
            conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
          }),
        ]);
      },
    );
  });

  it('refuses "was found" on a step that loaded several records', async () => {
    const runStore = makeRunStore([
      loadExecution({ relation, records: [customer('12'), customer('13')] }),
    ]);
    const context = makeContext(makeStep([option('A', loadedRecord())]), {
      previousSteps: [loadStep()],
      runStore,
    });

    const outcome = await run(context);

    expect(outcome).toMatchObject({
      status: 'error',
      error: expect.stringContaining('reads "record" from a step that runs once per record'),
    });
  });

  describe('on a step completed by hand after a timed-out run saved its records late', () => {
    const completedByHand = (): Step => ({ ...loadStep(), manuallyCompleted: true });
    const oneSaved = loadExecution({ relation, record: customer('12') });
    const onePerRecordSaved = {
      type: 'load-related-record',
      stepIndex: 1,
      iterations: [
        {
          sourceRecordRef: { collectionName: 'claims', recordId: [3], stepIndex: 0 },
          executionResult: { relation, record: customer('12') },
        },
      ],
    } as unknown as StepExecutionData;

    it.each([
      ['was found', loadedRecord(), oneSaved, 'Other'],
      ['was not found', loadedRecord({ operator: 'blank' }), oneSaved, 'A'],
      ['a count of 0', recordCount({ operator: 'equal', value: 0 }), onePerRecordSaved, 'A'],
    ])('answers "%s" as if nothing was loaded', async (_, condition, execution, expected) => {
      const selected = await decide(condition, makeRunStore([execution]), makeAgentPort(), [
        completedByHand(),
      ]);

      expect(selected).toBe(expected);
    });
  });

  describe('number of records', () => {
    const twoLoaded = () =>
      makeRunStore([loadExecution({ relation, records: [customer('12'), customer('13')] })]);

    it.each([
      ['equal', 2, 'A'],
      ['equal', 1, 'Other'],
      ['greater_than', 1, 'A'],
      ['greater_than', 2, 'Other'],
      ['less_than', 3, 'A'],
      ['less_than', 2, 'Other'],
    ])('compares the 2 records loaded with "%s" %d', async (operator, value, expected) => {
      expect(await decide(recordCount({ operator, value }), twoLoaded())).toBe(expected);
    });

    it('counts 0 on a step that loaded no record', async () => {
      const runStore = makeRunStore([loadExecution({ relation, records: [] })]);

      expect(await decide(recordCount({ operator: 'equal', value: 0 }), runStore)).toBe('A');
    });

    it('counts what the step loaded without asking the agent', async () => {
      const agentPort = makeAgentPort(DEFAULT_LINKS, {
        'customers/13': new RecordNotFoundError('customers', ['13']),
      });

      const selected = await decide(
        recordCount({ operator: 'equal', value: 2 }),
        twoLoaded(),
        agentPort,
      );

      expect(selected).toBe('A');
      expect(agentPort.getRecord).not.toHaveBeenCalled();
    });

    it('counts a record twice when two runs of a step running once per record loaded it', async () => {
      const runStore = makeRunStore([
        {
          type: 'load-related-record',
          stepIndex: 1,
          iterations: [3, 4].map(claimId => ({
            sourceRecordRef: { collectionName: 'claims', recordId: [claimId], stepIndex: 0 },
            executionResult: { relation, record: customer('12') },
          })),
        } as unknown as StepExecutionData,
      ]);

      expect(await decide(recordCount({ operator: 'equal', value: 2 }), runStore)).toBe('A');
    });

    it('counts the record each run of a step running once per record loaded', async () => {
      const runStore = makeRunStore([
        {
          type: 'load-related-record',
          stepIndex: 1,
          iterations: [
            {
              sourceRecordRef: { collectionName: 'claims', recordId: [3], stepIndex: 0 },
              executionResult: { relation, record: customer('12') },
            },
            {
              sourceRecordRef: { collectionName: 'claims', recordId: [4], stepIndex: 0 },
              executionResult: { skipped: true },
            },
          ],
        } as unknown as StepExecutionData,
      ]);

      expect(await decide(recordCount({ operator: 'equal', value: 1 }), runStore)).toBe('A');
    });

    it('counts the condition as not met when the step was not reached', async () => {
      const runStore = makeRunStore();
      const context = makeContext(
        makeStep([option('A', recordCount({ operator: 'equal', value: 0 }))]),
        {
          runStore,
        },
      );

      const outcome = await run(context);

      expect(outcome.selectedOption).toBe('Other');
      expect(savedEvaluations(runStore)).toEqual([
        expect.objectContaining({
          conditions: [{ index: 0, met: null, reason: 'source-step-not-reached' }],
        }),
      ]);
    });
  });

  describe('step definition', () => {
    const parse = (condition: ConditionInput) =>
      ConditionStepDefinitionSchema.safeParse({
        type: StepType.Condition,
        executionType: StepExecutionMode.Manual,
        options: ['A', 'Other'],
        preRecordedArgs: { optionConditions: [option('A', condition)], fallbackOption: 'Other' },
      });

    it.each([
      ['was found', loadedRecord()],
      ['was not found', loadedRecord({ operator: 'blank' })],
      ['was found through a relation path', loadedRecord({ relationPath: ['address'] })],
      ['a number of records', recordCount()],
      ['a number of records equal to 0', recordCount({ operator: 'equal', value: 0 })],
    ])('accepts %s', (_, condition) => {
      expect(parse(condition).success).toBe(true);
    });

    it.each([
      ['a source other than a record', loadedRecord({ sourceType: 'get-data' })],
      ['an operator other than present / blank', loadedRecord({ operator: 'equal', value: 1 })],
      ['any / every / none', loadedRecord({ quantifier: 'any' })],
      ['a count with a field', recordCount({ fieldName: 'name' })],
      ['a count through a relation path', recordCount({ relationPath: ['address'] })],
      ['a count with a text operator', recordCount({ operator: 'contains', value: '1' })],
      ['a negative count', recordCount({ value: -1 })],
      ['a decimal count', recordCount({ value: 1.5 })],
      ['a count as text', recordCount({ value: '1' })],
      ['a count with no value', recordCount({ value: undefined })],
    ])('refuses %s', (_, condition) => {
      expect(parse(condition).success).toBe(false);
    });
  });
});
