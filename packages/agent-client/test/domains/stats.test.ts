import nock from 'nock';

import HttpRequester from '../../src/http-requester';
import {
  AgentHttpError,
  ChartRouteVariableError,
  UnexpectedAgentAnswerError,
  createRemoteAgentClient,
} from '../../src/index';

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
        .computeChart({ type: 'Value', aggregator: 'Count', aggregateFieldName: null, filter });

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
        .computeChart(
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
        .computeChart(
          { type: 'Pie', aggregator: 'Count', groupByFieldName: 'status' },
          { recordId: 42, contextVariables: { recordId: '7' } },
        );

      expect(body).toEqual(expect.objectContaining({ contextVariables: { recordId: '42' } }));
    });

    it('returns the value as the agent computed it, keys of a grouped record included', async () => {
      const grouped = [{ key: { _id: 'abc', first_name: 'Ada' }, value: 3 }];
      agentAnswers('/forest/stats/orders', grouped);

      const value = await client.collection('orders').computeChart({
        type: 'Pie',
        aggregator: 'Count',
        groupByFieldName: 'customer:first_name',
      });

      expect(value).toEqual(grouped);
    });

    it('sends a composite record id the way the agent reads it', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 1 });

      await client
        .collection('orders')
        .computeChart({ type: 'Value', aggregator: 'Count' }, { recordId: ['eu', 7] });

      expect(body).toEqual(
        expect.objectContaining({ record_id: 'eu|7', contextVariables: { recordId: 'eu|7' } }),
      );
    });

    it('sends record 0 as the record the chart is shown on', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 1 });

      await client
        .collection('orders')
        .computeChart({ type: 'Value', aggregator: 'Count' }, { recordId: 0 });

      expect(body).toEqual(
        expect.objectContaining({ record_id: '0', contextVariables: { recordId: '0' } }),
      );
    });

    it('leaves out the current user variables, which the agent computes itself', async () => {
      agentAnswers('/forest/stats/orders', { countCurrent: 1 });

      await client.collection('orders').computeChart(
        { type: 'Value', aggregator: 'Count' },
        {
          contextVariables: {
            'currentUser.email': 'ada@example.com',
            'period.selectedValue': 'Q1',
          },
        },
      );

      expect(body).toEqual(
        expect.objectContaining({ contextVariables: { 'period.selectedValue': 'Q1' } }),
      );
    });

    it('rejects with the agent error when the chart is not allowed', async () => {
      nock(AGENT_URL).post('/forest/stats/orders').query(true).reply(403, {});

      await expect(
        client.collection('orders').computeChart({ type: 'Value', aggregator: 'Count' }),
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

    it('injects the page variables into its route, keeping the declared one in the body', async () => {
      agentAnswers('/forest/_charts/mrr/eu', { countCurrent: 9 });
      const chart = {
        type: 'Value' as const,
        apiRoute: '/forest/_charts/mrr/{{dropdown.selectedValue}}',
      };

      await client.apiChart(chart, { contextVariables: { 'dropdown.selectedValue': 'eu' } });

      expect(body).toEqual({
        ...chart,
        contextVariables: { 'dropdown.selectedValue': 'eu' },
      });
    });

    it('encodes a variable injected into its route', async () => {
      const scope = agentAnswers('/forest/_charts/mrr/eu%2Fwest', { countCurrent: 9 });

      await client.apiChart(
        { type: 'Value', apiRoute: '/forest/_charts/mrr/{{dropdown.selectedValue}}' },
        { contextVariables: { 'dropdown.selectedValue': 'eu/west' } },
      );

      expect(scope.isDone()).toBe(true);
    });

    it('injects the current user into its route without sending it, as the agent computes it', async () => {
      agentAnswers('/forest/_charts/team/ops', { countCurrent: 9 });
      const chart = {
        type: 'Value' as const,
        apiRoute: '/forest/_charts/team/{{currentUser.team.name}}',
      };

      await client.apiChart(chart, { contextVariables: { 'currentUser.team.name': 'ops' } });

      expect(body).toEqual({ ...chart, contextVariables: {} });
    });

    it.each([
      ['no value', {}],
      ['null', { 'period.selectedValue': null }],
      ['an empty string', { 'period.selectedValue': '' }],
      ['an empty list', { 'period.selectedValue': [] }],
    ])(
      'rejects a route variable the page gave %s, before calling the agent',
      async (_, contextVariables) => {
        await expect(
          client.apiChart(
            { type: 'Value', apiRoute: '/forest/_charts/mrr/{{period.selectedValue}}' },
            { contextVariables },
          ),
        ).rejects.toMatchObject({
          constructor: ChartRouteVariableError,
          variable: 'period.selectedValue',
        });
      },
    );
  });

  describe('on an API route, with several variables', () => {
    it('injects every variable of its route, a 0 included', async () => {
      const scope = agentAnswers('/forest/_charts/eu/0', { countCurrent: 9 });

      await client.apiChart(
        {
          type: 'Value',
          apiRoute: '/forest/_charts/{{region.selectedValue}}/{{offset.selectedValue}}',
        },
        { contextVariables: { 'region.selectedValue': 'eu', 'offset.selectedValue': 0 } },
      );

      expect(scope.isDone()).toBe(true);
    });

    it.each(['.', '..'])(
      'rejects a route variable worth %s, which would post the chart to another route',
      async value => {
        await expect(
          client.apiChart(
            { type: 'Value', apiRoute: '/forest/_charts/mrr/{{region.selectedValue}}' },
            { contextVariables: { 'region.selectedValue': value } },
          ),
        ).rejects.toMatchObject({
          constructor: ChartRouteVariableError,
          variable: 'region.selectedValue',
        });
      },
    );
  });

  describe('on a query', () => {
    const query = { type: 'Value' as const, query: 'SELECT 1 AS value', connectionName: 'main' };

    function agentAnnounces(status: number, capabilities: Record<string, unknown> = {}) {
      return nock(AGENT_URL)
        .post('/forest/_internal/capabilities', { collectionNames: [] })
        .query(true)
        .reply(status, { collections: [], ...capabilities });
    }

    function newClient() {
      return createRemoteAgentClient({
        agent: { url: AGENT_URL },
        token: 'token',
        timezone: 'Europe/Paris',
      });
    }

    it('sends a query chart to the native query route of an agent that announces a connection', async () => {
      agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
      agentAnswers('/forest/_internal/native_query', { countCurrent: 1 });

      const value = await newClient().queryChart(query);

      expect(value).toEqual({ countCurrent: 1 });
      expect(body).toEqual({ ...query, contextVariables: {} });
    });

    it('sends it to the stats route of an agent that announces no native query connection', async () => {
      agentAnnounces(200, { nativeQueryConnections: [] });
      const scope = agentAnswers('/forest/stats', { countCurrent: 1 });

      await newClient().queryChart(query, { recordId: '9' });

      expect(scope.isDone()).toBe(true);
      expect(body).toEqual({ ...query, record_id: '9', contextVariables: { recordId: '9' } });
    });

    it.each([404, 405, 501])(
      'sends it to the stats route of an agent answering %s on the capabilities route',
      async status => {
        agentAnnounces(status);
        const scope = agentAnswers('/forest/stats', { countCurrent: 1 });

        await newClient().queryChart(query);

        expect(scope.isDone()).toBe(true);
      },
    );

    it('asks the agent its capabilities once per client', async () => {
      const capabilities = agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
      agentAnswers('/forest/_internal/native_query', { countCurrent: 1 });
      const second = agentAnswers('/forest/_internal/native_query', { countCurrent: 2 });
      const queryClient = newClient();

      await queryClient.queryChart(query);
      const value = await queryClient.queryChart(query);

      expect(value).toEqual({ countCurrent: 2 });
      expect(capabilities.isDone()).toBe(true);
      expect(second.isDone()).toBe(true);
    });

    it('asks the capabilities again after a failed read, rejecting the chart that met it', async () => {
      agentAnnounces(500);
      agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
      const scope = agentAnswers('/forest/_internal/native_query', { countCurrent: 1 });
      const queryClient = newClient();

      await expect(queryClient.queryChart(query)).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 500,
      });
      await queryClient.queryChart(query);

      expect(scope.isDone()).toBe(true);
    });

    it.each([
      ['no value', {}],
      ['an empty list', { value: [] }],
    ])(
      'reads a Value query whose agent answers %s, as for no row, as null',
      async (_, attributes) => {
        agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
        nock(AGENT_URL)
          .post('/forest/_internal/native_query')
          .query(true)
          .reply(200, { data: { id: 'a1', type: 'stats', attributes } });

        await expect(newClient().queryChart(query)).resolves.toBeNull();
      },
    );

    const pie = { type: 'Pie' as const, query: 'SELECT 1', connectionName: 'main' };

    function agentAnswersQuery(attributes: Record<string, unknown>) {
      agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
      nock(AGENT_URL)
        .post('/forest/_internal/native_query')
        .query(true)
        .reply(200, { data: { id: 'a1', type: 'stats', attributes } });
    }

    it('reads an Objective query as the single value its agent answers', async () => {
      agentAnswersQuery({ value: { value: 3, objective: 10 } });

      await expect(newClient().queryChart({ ...pie, type: 'Objective' })).resolves.toEqual({
        value: 3,
        objective: 10,
      });
    });

    it.each([[[]], [[{ key: 'paid', value: 3 }]]])(
      'reads a Pie query as the list its agent answers: %j',
      async value => {
        agentAnswersQuery({ value });

        await expect(newClient().queryChart(pie)).resolves.toEqual(value);
      },
    );

    it.each([
      ['no value', {}],
      ['a null value', { value: null }],
    ])('rejects a Pie query whose agent answers %s', async (_, attributes) => {
      agentAnswersQuery(attributes);

      await expect(newClient().queryChart(pie)).rejects.toThrow(UnexpectedAgentAnswerError);
    });

    it('rejects a capabilities answer that is not one, such as a proxy page, and asks again', async () => {
      nock(AGENT_URL)
        .post('/forest/_internal/capabilities')
        .query(true)
        .reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });
      agentAnnounces(200, { nativeQueryConnections: [{ name: 'main' }] });
      const scope = agentAnswers('/forest/_internal/native_query', { countCurrent: 1 });
      const queryClient = newClient();

      await expect(queryClient.queryChart(query)).rejects.toThrow(UnexpectedAgentAnswerError);
      await queryClient.queryChart(query);

      expect(scope.isDone()).toBe(true);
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

      await expect(client.collection('orders').computeChart(definition)).rejects.toThrow(
        new UnexpectedAgentAnswerError(
          'The agent answered the chart with no value: check its URL and any proxy in front of it.',
        ),
      );
    });

    it('rejects an API chart whose handler returned nothing rather than draw an empty chart', async () => {
      nock(AGENT_URL)
        .post('/forest/_charts/mrr')
        .query(true)
        .reply(200, { data: { id: 'a1', type: 'stats', attributes: {} } });

      await expect(
        client.apiChart({ type: 'Value', apiRoute: '/forest/_charts/mrr' }),
      ).rejects.toThrow(UnexpectedAgentAnswerError);
    });

    it('rejects an answer the browser could not parse rather than draw an empty chart', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(client.collection('orders').computeChart(definition)).rejects.toThrow(
        UnexpectedAgentAnswerError,
      );
    });
  });
});
