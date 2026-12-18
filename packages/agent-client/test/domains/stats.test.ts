import nock from 'nock';

import AgentHttpError from '../../src/errors';
import HttpRequester from '../../src/http-requester';
import { createRemoteAgentClient } from '../../src/index';

const AGENT_URL = 'https://agent.example.com';
const filter = {
  aggregator: 'and',
  conditions: [{ field: 'status', operator: 'equal', value: 'paid' }],
};

function statsReply(value: unknown) {
  return { data: { id: 'a1', type: 'stats', attributes: { value } } };
}

describe('classic charts', () => {
  const client = createRemoteAgentClient({
    agent: { url: AGENT_URL },
    token: 'token',
    timezone: 'Europe/Paris',
  });
  let body: Record<string, unknown>;

  beforeEach(() => {
    body = undefined;
  });

  afterEach(() => nock.cleanAll());

  function agentAnswers(path: string, value: unknown) {
    return nock(AGENT_URL)
      .post(path, requestBody => {
        body = requestBody;

        return true;
      })
      .query({ timezone: 'Europe/Paris' })
      .reply(200, statsReply(value));
  }

  describe('on a collection', () => {
    it('sends the chart as the admin UI does, naming its collection, and returns its value', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 12, countPrevious: 10 });

      const value = await client
        .collection('orders')
        .chart({ type: 'Value', aggregator: 'Count', aggregateFieldName: null, filter });

      expect(value).toEqual({ countCurrent: 12, countPrevious: 10 });
      expect(body).toEqual({
        type: 'Value',
        aggregator: 'Count',
        aggregateFieldName: null,
        filter,
        sourceCollectionName: 'orders',
        contextVariables: {},
      });
    });

    it('sends the record a chart is shown on, both where the agent templates it and where older agents read it', async () => {
      agentAnswers('/forest/stats/orders', [{ key: 'paid', value: 3 }]);

      await client
        .collection('orders')
        .chart(
          { type: 'Pie', aggregator: 'Count', groupByFieldName: 'status' },
          { recordId: 42, contextVariables: { 'dropdown.selectedValue': 'eu' } },
        );

      expect(body).toEqual(
        expect.objectContaining({
          record_id: '42',
          contextVariables: { 'dropdown.selectedValue': 'eu', recordId: '42' },
        }),
      );
    });

    it('sends the record it is shown on over a record id the page variables already carry', async () => {
      agentAnswers('/forest/stats/orders', [{ key: 'paid', value: 3 }]);

      await client
        .collection('orders')
        .chart(
          { type: 'Pie', aggregator: 'Count', groupByFieldName: 'status' },
          { recordId: 42, contextVariables: { recordId: '7' } },
        );

      expect(body).toEqual(expect.objectContaining({ contextVariables: { recordId: '42' } }));
    });

    it('sends the parameters of an agent older than chart templating as they are, naming the collection', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 4 });
      const legacy = {
        type: 'Value' as const,
        aggregate: 'Count',
        aggregate_field: undefined,
        filters: JSON.stringify(filter),
      };

      const value = await client.collection('orders').legacyChart(legacy, { recordId: 7 });

      expect(value).toEqual({ countCurrent: 4 });
      expect(body).toEqual({
        type: 'Value',
        aggregate: 'Count',
        filters: JSON.stringify(filter),
        collection: 'orders',
        record_id: '7',
      });
    });

    it('returns the value as the agent computed it, keys of a grouped record included', async () => {
      const grouped = [{ key: { _id: 'abc', first_name: 'Ada' }, value: 3 }];
      agentAnswers('/forest/stats/orders', grouped);

      const value = await client
        .collection('orders')
        .chart({ type: 'Pie', aggregator: 'Count', groupByFieldName: 'customer:first_name' });

      expect(value).toEqual(grouped);
    });

    it('sends a composite record id the way the agent reads it', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 1 });

      await client
        .collection('orders')
        .chart({ type: 'Value', aggregator: 'Count' }, { recordId: ['eu', 7] });

      expect(body).toEqual(
        expect.objectContaining({ record_id: 'eu|7', contextVariables: { recordId: 'eu|7' } }),
      );
    });

    it('sends record 0 as the record the chart is shown on', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 1 });

      await client
        .collection('orders')
        .chart({ type: 'Value', aggregator: 'Count' }, { recordId: 0 });

      expect(body).toEqual(
        expect.objectContaining({ record_id: '0', contextVariables: { recordId: '0' } }),
      );
    });

    it('rejects with the agent error when the chart is not allowed', async () => {
      nock(AGENT_URL).post('/forest/stats/orders').query(true).reply(403, {});

      await expect(
        client.collection('orders').chart({ type: 'Value', aggregator: 'Count' }),
      ).rejects.toMatchObject({ constructor: AgentHttpError, status: 403 });
    });
  });

  describe('on an API route', () => {
    it('posts the chart to its route, as declared, with the page context', async () => {
      agentAnswers('/forest/_charts/mrr', { countCurrent: 9 });
      const chart = { type: 'Value' as const, apiRoute: '/forest/_charts/mrr' };

      const value = await client.apiChart(chart, { recordId: 3 });

      expect(value).toEqual({ countCurrent: 9 });
      expect(body).toEqual({ ...chart, record_id: '3', contextVariables: { recordId: '3' } });
    });

    it('posts to the route the page resolved its variables into, keeping the declared one in the body', async () => {
      agentAnswers('/forest/_charts/mrr/eu', { countCurrent: 9 });
      const chart = {
        type: 'Value' as const,
        apiRoute: '/forest/_charts/mrr/{{dropdown.selectedValue}}',
      };

      await client.apiChart(chart, { route: '/forest/_charts/mrr/eu' });

      expect(body).toEqual({ ...chart, contextVariables: {} });
    });

    it('keeps the escapes of a variable the page encoded into the route', async () => {
      const scope = agentAnswers('/forest/_charts/mrr/eu%2Fwest', { countCurrent: 9 });

      await client.apiChart(
        { type: 'Value', apiRoute: '/forest/_charts/mrr/{{dropdown.selectedValue}}' },
        { route: '/forest/_charts/mrr/eu%2Fwest' },
      );

      expect(scope.isDone()).toBe(true);
    });
  });

  describe('on a query', () => {
    const query = { type: 'Value' as const, query: 'SELECT 1 AS value', connectionName: 'main' };

    it('sends a query chart to the native query route', async () => {
      agentAnswers('/forest/_internal/native_query', { countCurrent: 1 });

      const value = await client.queryChart(query);

      expect(value).toEqual({ countCurrent: 1 });
      expect(body).toEqual({ ...query, contextVariables: {} });
    });

    it('sends it to the stats route of an agent without the native query route', async () => {
      agentAnswers('/forest/stats', { countCurrent: 1 });

      await client.queryChart(query, { nativeQuery: false, recordId: '9' });

      expect(body).toEqual({ ...query, record_id: '9', contextVariables: { recordId: '9' } });
    });
  });

  describe('on an answer that holds no chart', () => {
    const definition = {
      type: 'Value' as const,
      aggregator: 'Count' as const,
      aggregateFieldName: null,
    };

    it('rejects a page that is not a chart, such as a proxy login page', async () => {
      nock(AGENT_URL)
        .post('/forest/stats/orders')
        .query(true)
        .reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });

      await expect(client.collection('orders').chart(definition)).rejects.toThrow(
        'The agent answered the chart with no value',
      );
    });

    it('rejects an API chart whose handler returned nothing rather than draw an empty chart', async () => {
      nock(AGENT_URL)
        .post('/forest/_charts/mrr')
        .query(true)
        .reply(200, { data: { id: 'a1', type: 'stats', attributes: {} } });

      await expect(
        client.apiChart({ type: 'Value', apiRoute: '/forest/_charts/mrr' }),
      ).rejects.toThrow('The agent answered the chart with no value');
    });

    it('rejects an answer the browser could not parse rather than draw an empty chart', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(
        client.queryChart({ type: 'Value', query: 'SELECT 1', connectionName: 'main' }),
      ).rejects.toThrow('The agent answered the chart with no value');
    });
  });
});
