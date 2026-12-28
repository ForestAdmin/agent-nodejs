import buildClient from '../../src/utils/agent-caller';
import { clearSchemaCache } from '../../src/utils/schema-fetcher';
import {
  AMOUNT_CONDITION,
  RISK_CONDITION,
  USER_ID,
  actionsOf,
  activityLogger,
  agentAnswering,
  call,
  countingAgent,
  extra,
  filtersSentBy,
  loansWith,
  mockLogger,
  permissionServiceOf,
  useSchema,
} from '../helpers/available-actions';

jest.mock('../../src/utils/agent-caller');

const riskOnly = permissionServiceOf({
  conditionOf: name => (name === 'Rate the risk' ? RISK_CONDITION : undefined),
});

const RISK_FILTER = {
  aggregator: 'and',
  conditions: [{ field: 'status', operator: 'equal', value: 'open' }],
};

describe('declareGetAvailableActionsTool conditions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearSchemaCache();
    useSchema(loansWith());
  });

  it('should keep an action whose condition every record matches', async () => {
    countingAgent(() => 2);

    const result = await call(riskOnly, [12, 13]);

    expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
    expect(riskOnly.getConditionalTriggerCondition).toHaveBeenCalledWith({
      userId: USER_ID,
      collectionName: 'loans',
      customActionName: 'Rate the risk',
    });
  });

  it('should leave out an action whose condition only some records match', async () => {
    countingAgent(filters => (filters?.includes('status') ? 1 : 2));

    const result = await call(riskOnly, [12, 13]);

    expect(actionsOf(result)).toEqual(['Upload document']);
  });

  it('should match each action with the outcome of its own condition', async () => {
    countingAgent(filters => (filters?.includes('amount') ? 1 : 2));
    const permissionService = permissionServiceOf({
      conditionOf: name => (name === 'Rate the risk' ? RISK_CONDITION : AMOUNT_CONDITION),
    });

    const result = await call(permissionService, [12, 13]);

    expect(actionsOf(result)).toEqual(['Rate the risk']);
  });

  it('should count the records and the records matching the condition, without a source key', async () => {
    const query = countingAgent(() => 1);

    await call(permissionServiceOf({ conditionOf: () => RISK_CONDITION }), [12]);

    const idsFilter = { field: 'id', operator: 'in', value: [12] };

    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'get', path: '/forest/loans/count' }),
    );
    expect(filtersSentBy(query)).toEqual([
      idsFilter,
      { aggregator: 'and', conditions: [idsFilter, RISK_FILTER] },
    ]);
  });

  it('should build the agent client for the caller with the fetched schema', async () => {
    countingAgent(() => 1);

    await call(riskOnly, [12]);

    expect(buildClient).toHaveBeenCalledWith(
      extra,
      expect.objectContaining({ permissionService: riskOnly }),
      { collections: loansWith() },
    );
  });

  it('should match the records of a composite primary key on every key part', async () => {
    useSchema(loansWith(undefined, ['bankId', 'loanId']));
    const query = countingAgent(() => 2);

    const result = await call(riskOnly, ['1|12', '1|13']);

    expect(actionsOf(result)).toEqual(['Rate the risk', 'Upload document']);
    expect(filtersSentBy(query)[0]).toEqual({
      aggregator: 'or',
      conditions: ['12', '13'].map(loanId => ({
        aggregator: 'and',
        conditions: [
          { field: 'bankId', operator: 'equal', value: '1' },
          { field: 'loanId', operator: 'equal', value: loanId },
        ],
      })),
    });
  });

  it('should answer an error for a record id that does not fit a composite primary key', async () => {
    useSchema(loansWith(undefined, ['bankId', 'loanId']));
    countingAgent(() => 1);

    const result = await call(riskOnly, [12]);

    expect(result).toEqual({
      content: [
        {
          type: 'text',
          text: 'The record id "12" does not match the primary key (bankId, loanId): join its values with "|"',
        },
      ],
      isError: true,
    });
  });

  it('should write no activity log entry while counting', async () => {
    countingAgent(() => 1);

    await call(riskOnly, [12]);

    expect(activityLogger.run).not.toHaveBeenCalled();
    expect(activityLogger.record).not.toHaveBeenCalled();
  });

  describe('when the agent refuses a count', () => {
    beforeEach(() => {
      agentAnswering(filters =>
        filters?.includes('status')
          ? {
              status: 403,
              body: { errors: [{ detail: "You cannot filter on 'customer:status'" }] },
            }
          : { body: { count: 1 } },
      );
    });

    it('should keep the action, for the agent to check on execution', async () => {
      const result = await call(riskOnly, [12]);

      expect(result).toEqual({
        content: [
          { type: 'text', text: JSON.stringify({ actions: ['Rate the risk', 'Upload document'] }) },
        ],
      });
    });

    it('should log the refusal without the agent message', async () => {
      await call(riskOnly, [12]);

      expect(mockLogger).toHaveBeenCalledWith(
        'Warn',
        'getAvailableActions: the agent refused a condition count (HTTP 403), ' +
          'so the action stays listed and the agent checks it on execution',
      );
    });
  });

  it('should answer an error rather than a partial list when the agent fails', async () => {
    agentAnswering(() => ({ status: 500, body: { errors: [{ detail: 'Agent down' }] } }));

    const result = await call(riskOnly, [12]);

    expect(result).toEqual({
      content: [{ type: 'text', text: 'Agent responded with HTTP 500' }],
      isError: true,
    });
  });

  it('should answer an error when the agent has count deactivated', async () => {
    agentAnswering(() => ({ body: { meta: { count: 'deactivated' } } }));

    const result = await call(riskOnly, [12]);

    expect(result).toEqual({
      content: [
        {
          type: 'text',
          text: 'Cannot check the action conditions: the agent did not return a count',
        },
      ],
      isError: true,
    });
  });
});
