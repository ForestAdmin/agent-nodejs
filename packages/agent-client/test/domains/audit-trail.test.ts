import nock from 'nock';

import HttpRequester from '../../src/http-requester';
import {
  AgentHttpError,
  AuditTrailUnavailableError,
  RecordNotFoundError,
  UnexpectedAgentAnswerError,
  createRemoteAgentClient,
} from '../../src/index';

const AGENT_URL = 'https://agent.example.com';

const entry = {
  id: '3',
  timestamp: '2026-12-01T10:00:00.000Z',
  operation: 'update',
  collection: 'customers',
  recordId: '42',
  userId: 1,
  correlationKey: 'k',
  previousValues: { first_name: 'Ada' },
  newValues: { first_name: 'Grace' },
};
const availableUsers = [{ id: 1, firstName: 'Ada', lastName: 'L', email: 'ada@example.com' }];

function newClient() {
  return createRemoteAgentClient({ agent: { url: AGENT_URL }, token: 'token' });
}

function agentAnnounces(status: number, capabilities: Record<string, unknown>) {
  return nock(AGENT_URL)
    .post('/forest/_internal/capabilities', { collectionNames: [] })
    .query(true)
    .reply(status, { collections: [], ...capabilities });
}

describe('audit trail', () => {
  const client = newClient();

  afterEach(() => {
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  describe('of a record', () => {
    it('reads the newest entries first, with their values exactly as stored', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '20' })
        .reply(200, { data: [entry], meta: { count: 1, availableUsers } });

      const page = await client.collection('customers').auditTrail(42).list();

      expect(page).toEqual({ entries: [entry], count: 1, availableUsers, cursor: null });
    });

    it('hands back a count of zero for a record with no history', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, { data: [], meta: { count: 0, availableUsers: [] } });

      const page = await client.collection('customers').auditTrail(42).list();

      expect(page).toEqual({ entries: [], count: 0, availableUsers: [], cursor: null });
    });

    it('sends the filters and the time zone the caller asked for', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({
          timezone: 'America/New_York',
          sort: 'timestamp',
          userIds: '1,2',
          operations: 'update,action',
          search: 'grace',
          startDate: '2026-01-01',
          endDate: '2026-02-01',
          'page[size]': '10',
        })
        .reply(200, { data: [], meta: { count: 0 } });

      const page = await client
        .collection('customers')
        .auditTrail(42)
        .list({
          sort: 'asc',
          userIds: [1, 2],
          operations: ['update', 'action'],
          search: '  grace ',
          startDate: '2026-01-01',
          endDate: '2026-02-01',
          pageSize: 10,
          timezone: 'America/New_York',
        });

      expect(page).toEqual({ entries: [], count: 0, cursor: null });
    });

    it('names no page for the first one, so the agent sends its authors', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '2' })
        .reply(200, { data: [entry, entry], meta: { count: 5, availableUsers } });

      const page = await client.collection('customers').auditTrail(42).list({ pageSize: 2 });

      expect(page).toEqual({
        entries: [entry, entry],
        count: 5,
        availableUsers,
        cursor: expect.any(Object),
      });
    });

    it('walks the pages with only the cursor it hands back, keeping the first page filters', async () => {
      const filtered = {
        timezone: 'Europe/Paris',
        sort: '-timestamp',
        operations: 'update',
        search: 'Ada',
        'page[size]': '2',
      };
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(filtered)
        .reply(200, { data: [entry, entry], meta: { count: 5 } });
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ ...filtered, 'page[number]': '2' })
        .reply(200, { data: [entry, entry], meta: { count: 5 } });
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ ...filtered, 'page[number]': '3' })
        .reply(200, { data: [entry], meta: { count: 5 } });
      const customers = client.collection('customers');

      const first = await customers.auditTrail(42).list({
        pageSize: 2,
        operations: ['update'],
        search: 'Ada',
      });
      const second = await customers.auditTrail(42).list({ cursor: first.cursor });
      const last = await customers.auditTrail(42).list({ cursor: second.cursor });

      expect(last).toEqual({ entries: [entry], count: 5, cursor: null });
    });

    it('refuses a cursor passed beside other options, which it would ignore', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, { data: [entry, entry], meta: { count: 5 } });
      const customers = client.collection('customers');
      const { cursor } = await customers.auditTrail(42).list({ pageSize: 2 });

      await expect(
        customers
          .auditTrail(42)
          .list({ search: 'Ada', cursor } as unknown as { cursor: typeof cursor }),
      ).rejects.toThrow('Pass a cursor alone');
    });

    it('refuses a null cursor rather than read the first page again', async () => {
      await expect(
        client.collection('customers').auditTrail(42).list({ cursor: null }),
      ).rejects.toThrow('no further page');
    });

    it('refuses a cursor handed back for another record', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, { data: [entry, entry], meta: { count: 5 } });
      const customers = client.collection('customers');
      const { cursor } = await customers.auditTrail(42).list({ pageSize: 2 });

      await expect(customers.auditTrail(43).list({ cursor })).rejects.toThrow('another record');
      await expect(client.collection('orders').auditTrail(42).list({ cursor })).rejects.toThrow(
        'another record',
      );
    });

    it('asks no more than the 100 entries the agent serves a page, and walks to the last one', async () => {
      const capped = { timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '100' };
      const answer = { data: Array(100).fill(entry), meta: { count: 500 } };
      [{}, ...['2', '3', '4', '5'].map(number => ({ 'page[number]': number }))].forEach(page =>
        nock(AGENT_URL)
          .get('/forest/_audit-trail/customers/42')
          .query({ ...capped, ...page })
          .reply(200, answer),
      );
      const trail = client.collection('customers').auditTrail(42);

      let page = await trail.list({ pageSize: 200 });
      let pagesRead = 1;

      while (page.cursor) {
        // eslint-disable-next-line no-await-in-loop
        page = await trail.list({ cursor: page.cursor });
        pagesRead += 1;
      }

      expect(pagesRead).toBe(5);
    });

    it.each([0, -1, 2.5])(
      "reads a page size of %s as the agent's default, so the walk ends",
      async pageSize => {
        nock(AGENT_URL)
          .get('/forest/_audit-trail/customers/42')
          .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '20' })
          .reply(200, { data: [entry], meta: { count: 1 } });

        const page = await client.collection('customers').auditTrail(42).list({ pageSize });

        expect(page.cursor).toBeNull();
      },
    );

    it('hands back a next page after a full page when the agent sends no count', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, { data: [entry, entry] });

      const page = await client.collection('customers').auditTrail(42).list({ pageSize: 2 });

      expect(page).toEqual({ entries: [entry, entry], cursor: expect.any(Object) });
    });

    it('sends no filter for an empty list of authors or operations', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '20' })
        .reply(200, { data: [] });

      await expect(
        client.collection('customers').auditTrail(42).list({ userIds: [], operations: [] }),
      ).resolves.toEqual({ entries: [], cursor: null });
    });

    it('rejects an answer the browser could not parse rather than show no history', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(client.collection('customers').auditTrail(42).list()).rejects.toThrow(
        UnexpectedAgentAnswerError,
      );
    });

    it('rejects a page that is not an audit trail, such as a proxy login page', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });

      await expect(client.collection('customers').auditTrail(42).list()).rejects.toThrow(
        'The agent answered the audit trail with no list of entries',
      );
    });

    it('encodes a record id that holds a path separator', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/a%2Fb')
        .query(true)
        .reply(200, { data: [] });

      await expect(client.collection('customers').auditTrail('a/b').list()).resolves.toEqual({
        entries: [],
        cursor: null,
      });
    });

    it('sends a composite record id packed as the agent reads it', async () => {
      const scope = nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/eu%7C7')
        .query(true)
        .reply(200, { data: [] });

      await client.collection('customers').auditTrail(['eu', 7]).list();

      expect(scope.isDone()).toBe(true);
    });

    it.each([
      ['announces none', 200, { agentCapabilities: { canUseAuditTrail: false } }],
      ['has no capabilities route', 404, {}],
      ['answers 405 on its capabilities route', 405, {}],
      ['answers 501 on its capabilities route', 501, {}],
    ])(
      'rejects with AuditTrailUnavailableError when the agent %s',
      async (_, capabilitiesStatus, capabilities) => {
        nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(404, {});
        agentAnnounces(capabilitiesStatus, capabilities);

        await expect(
          newClient().collection('customers').auditTrail(42).list(),
        ).rejects.toBeInstanceOf(AuditTrailUnavailableError);
      },
    );

    it('rejects with the trail 404 when the capabilities read that should explain it fails', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(404, {});
      agentAnnounces(500, {});

      await expect(newClient().collection('customers').auditTrail(42).list()).rejects.toMatchObject(
        {
          constructor: AgentHttpError,
          status: 404,
        },
      );
    });

    it('asks the capabilities again after a read of them failed', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).times(2).reply(404, {});
      agentAnnounces(500, {});
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: false } });
      const customers = newClient().collection('customers');

      await expect(customers.auditTrail(42).list()).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 404,
      });
      await expect(customers.auditTrail(42).list()).rejects.toBeInstanceOf(
        AuditTrailUnavailableError,
      );
    });

    it('rejects with the agent error any failure other than a 404, asking no capabilities', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(500, {});
      const capabilities = agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: false } });

      await expect(newClient().collection('customers').auditTrail(42).list()).rejects.toMatchObject(
        {
          constructor: AgentHttpError,
          status: 500,
        },
      );
      expect(capabilities.isDone()).toBe(false);
    });

    it('rejects with the trail 404 when the capabilities answer holds no list of collections', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(404, {});
      nock(AGENT_URL)
        .post('/forest/_internal/capabilities')
        .query(true)
        .reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });

      await expect(newClient().collection('customers').auditTrail(42).list()).rejects.toMatchObject(
        {
          constructor: AgentHttpError,
          status: 404,
        },
      );
    });

    it('rejects with RecordNotFoundError a record the agent does not find in its audit trail', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(404, {});
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: true } });

      await expect(newClient().collection('customers').auditTrail(42).list()).rejects.toMatchObject(
        {
          constructor: RecordNotFoundError,
          collectionName: 'customers',
          recordId: '42',
        },
      );
    });
  });

  describe('asked whether a record is deleted', () => {
    function agentReadsRecord(status: number, body: Record<string, unknown> = {}) {
      return nock(AGENT_URL).get('/forest/customers/42').query(true).reply(status, body);
    }

    function agentReadsTrail(status: number, body: Record<string, unknown> = {}) {
      return nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '1' })
        .reply(status, body);
    }

    it('answers false for a record the caller can read, whose trail is served too', async () => {
      agentReadsRecord(200, { data: { id: '42', type: 'customers', attributes: {} } });
      const trail = agentReadsTrail(200, { data: [entry] });

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).resolves.toBe(false);
      expect(trail.isDone()).toBe(false);
    });

    it('answers true for a record that no longer exists, whose trail is still served', async () => {
      agentReadsRecord(404);
      agentReadsTrail(200, { data: [entry] });

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).resolves.toBe(true);
    });

    it('answers false for a record that exists outside the scope of the caller', async () => {
      agentReadsRecord(404);
      agentReadsTrail(404);
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: true } });

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).resolves.toBe(false);
    });

    it('rejects with AuditTrailUnavailableError when the agent serves no audit trail', async () => {
      agentReadsRecord(404);
      agentReadsTrail(404);
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: false } });

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).rejects.toBeInstanceOf(AuditTrailUnavailableError);
    });

    it.each([403, 500])('rejects with the agent error a record read answered %s', async status => {
      agentReadsRecord(status);

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).rejects.toMatchObject({ constructor: AgentHttpError, status });
    });

    it('rejects with the agent error a trail read answered 500', async () => {
      agentReadsRecord(404);
      agentReadsTrail(500);

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).rejects.toMatchObject({ constructor: AgentHttpError, status: 500 });
    });

    it('rejects a trail answer holding no list of entries rather than call the record deleted', async () => {
      agentReadsRecord(404);
      agentReadsTrail(200, {});

      await expect(
        newClient().collection('customers').auditTrail(42).isRecordDeleted(),
      ).rejects.toBeInstanceOf(UnexpectedAgentAnswerError);
    });
  });

  describe('of the whole project', () => {
    it('reads one page and hands back a cursor for the next one', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '50' })
        .reply(200, {
          data: [entry],
          meta: { cursor: { before: '2026-12-01T10:00:00.000Z', excludeIds: [3] }, availableUsers },
        });

      const page = await client.auditTrail().list({ pageSize: 50 });

      expect(page).toEqual({ entries: [entry], cursor: expect.any(Object), availableUsers });
    });

    it('walks the timeline oldest first with only the cursor, keeping its filters, to the end', async () => {
      agentAnnounces(200, {
        agentCapabilities: { canUseAuditTrailTimeline: true, canSortAuditTrailTimeline: true },
      });
      const filtered = {
        timezone: 'Europe/Paris',
        sort: 'timestamp',
        'page[size]': '50',
        operations: 'delete',
      };
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query(filtered)
        .reply(200, {
          data: [entry],
          meta: { cursor: { after: '2026-12-01T10:00:00.000Z', excludeIds: [3, 4] } },
        });
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({ ...filtered, after: '2026-12-01T10:00:00.000Z', excludeIds: '3,4' })
        .reply(200, { data: [], meta: { cursor: null } });
      const timelineClient = newClient();

      const first = await timelineClient.auditTrail().list({
        pageSize: 50,
        sort: 'asc',
        operations: ['delete'],
      });
      const last = await timelineClient.auditTrail().list({ cursor: first.cursor });

      expect(last).toEqual({ entries: [], cursor: null });
    });

    it('resumes a newest-first walk from the cursor the agent handed back', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '50' })
        .reply(200, {
          data: [entry],
          meta: { cursor: { before: '2026-12-01T10:00:00.000Z', excludeIds: [3] } },
        });
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({
          timezone: 'Europe/Paris',
          sort: '-timestamp',
          'page[size]': '50',
          before: '2026-12-01T10:00:00.000Z',
          excludeIds: '3',
        })
        .reply(200, { data: [entry], meta: { cursor: null } });

      const first = await client.auditTrail().list({ pageSize: 50 });
      const last = await client.auditTrail().list({ cursor: first.cursor });

      expect(last).toEqual({ entries: [entry], cursor: null });
    });

    it('refuses a timeline cursor passed beside other options, which it would ignore', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query(true)
        .reply(200, { data: [entry], meta: { cursor: { before: 'c1', excludeIds: [3] } } });
      const { cursor } = await client.auditTrail().list({ pageSize: 50 });

      await expect(
        client.auditTrail().list({ pageSize: 10, cursor } as unknown as { cursor: typeof cursor }),
      ).rejects.toThrow('Pass a cursor alone');
    });

    it('rejects an answer the browser could not parse rather than end the walk', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(client.auditTrail().list()).rejects.toThrow(
        new UnexpectedAgentAnswerError(
          'The agent answered the audit trail with no list of entries: check its URL and any proxy in front of it.',
        ),
      );
    });

    it('reads the timeline oldest first from an agent that announces it can sort it', async () => {
      agentAnnounces(200, {
        agentCapabilities: { canUseAuditTrailTimeline: true, canSortAuditTrailTimeline: true },
      });
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({ timezone: 'Europe/Paris', sort: 'timestamp' })
        .reply(200, { data: [entry], meta: { cursor: null } });

      await expect(newClient().auditTrail().list({ sort: 'asc' })).resolves.toEqual({
        entries: [entry],
        cursor: null,
      });
    });

    it('rejects asking the timeline oldest first from an agent with no timeline as having none', async () => {
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrail: false } });

      await expect(newClient().auditTrail().list({ sort: 'asc' })).rejects.toThrow(
        new AuditTrailUnavailableError(),
      );
    });

    it('rejects asking the timeline oldest first from an agent that cannot sort it', async () => {
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrailTimeline: true } });

      await expect(newClient().auditTrail().list({ sort: 'asc' })).rejects.toBeInstanceOf(
        AuditTrailUnavailableError,
      );
    });

    it('rejects with AuditTrailUnavailableError when the agent serves a record trail but no timeline', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail').query(true).reply(404, {});
      agentAnnounces(200, {
        agentCapabilities: { canUseAuditTrail: true, canUseAuditTrailTimeline: false },
      });

      await expect(newClient().auditTrail().list()).rejects.toBeInstanceOf(
        AuditTrailUnavailableError,
      );
    });

    it('rejects with the agent error a 404 from an agent that serves the timeline', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail').query(true).reply(404, {});
      agentAnnounces(200, { agentCapabilities: { canUseAuditTrailTimeline: true } });

      await expect(newClient().auditTrail().list()).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 404,
      });
    });
  });
});
