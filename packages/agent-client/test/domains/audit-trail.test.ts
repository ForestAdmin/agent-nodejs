import nock from 'nock';

import AgentHttpError from '../../src/errors';
import HttpRequester from '../../src/http-requester';
import { createRemoteAgentClient } from '../../src/index';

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

describe('audit trail', () => {
  const client = createRemoteAgentClient({ agent: { url: AGENT_URL }, token: 'token' });

  afterEach(() => {
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  describe('of a record', () => {
    it('reads the newest entries first, with their values exactly as stored', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp' })
        .reply(200, { data: [entry], meta: { count: 1, availableUsers } });

      const page = await client.collection('customers').auditTrail(42);

      expect(page).toEqual({ entries: [entry], count: 1, availableUsers });
    });

    it('hands back a count of zero for a record with no history', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, { data: [], meta: { count: 0, availableUsers: [] } });

      const page = await client.collection('customers').auditTrail(42);

      expect(page).toEqual({ entries: [], count: 0, availableUsers: [] });
    });

    it('sends the filters, the page and the time zone the caller asked for', async () => {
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
          'page[size]': '20',
          'page[number]': '2',
        })
        .reply(200, { data: [] });

      const page = await client.collection('customers').auditTrail(42, {
        sort: 'asc',
        userIds: [1, 2],
        operations: ['update', 'action'],
        search: '  grace ',
        startDate: '2026-01-01',
        endDate: '2026-02-01',
        pagination: { size: 20, number: 2 },
        timezone: 'America/New_York',
      });

      expect(page).toEqual({ entries: [] });
    });

    it('names no page for the first one, so the agent sends its authors', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '20' })
        .reply(200, { data: [entry], meta: { count: 1, availableUsers } });

      const page = await client
        .collection('customers')
        .auditTrail(42, { pagination: { size: 20, number: 1 } });

      expect(page).toEqual({ entries: [entry], count: 1, availableUsers });
    });

    it('sends no filter for an empty list of authors or operations', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp' })
        .reply(200, { data: [] });

      await expect(
        client.collection('customers').auditTrail(42, { userIds: [], operations: [] }),
      ).resolves.toEqual({ entries: [] });
    });

    it('rejects an answer the browser could not parse rather than show no history', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(client.collection('customers').auditTrail(42)).rejects.toThrow(
        'The agent answered the audit trail with no list of entries',
      );
    });

    it('rejects a page that is not an audit trail, such as a proxy login page', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/42')
        .query(true)
        .reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });

      await expect(client.collection('customers').auditTrail(42)).rejects.toThrow(
        'The agent answered the audit trail with no list of entries',
      );
    });

    it('encodes a record id that holds a path separator', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/a%2Fb')
        .query(true)
        .reply(200, { data: [] });

      await expect(client.collection('customers').auditTrail('a/b')).resolves.toEqual({
        entries: [],
      });
    });

    it('sends a composite record id packed as the agent reads it', async () => {
      const scope = nock(AGENT_URL)
        .get('/forest/_audit-trail/customers/eu%7C7')
        .query(true)
        .reply(200, { data: [] });

      await client.collection('customers').auditTrail(['eu', 7]);

      expect(scope.isDone()).toBe(true);
    });

    it('rejects with a 404 the caller can read when the agent has no audit trail', async () => {
      nock(AGENT_URL).get('/forest/_audit-trail/customers/42').query(true).reply(404, {});

      await expect(client.collection('customers').auditTrail(42)).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 404,
      });
    });
  });

  describe('of the whole project', () => {
    it('reads one page and hands back the cursor of the next one', async () => {
      const cursor = { before: '2026-12-01T10:00:00.000Z', excludeIds: [3] };
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({ timezone: 'Europe/Paris', sort: '-timestamp', 'page[size]': '50' })
        .reply(200, { data: [entry], meta: { cursor, availableUsers } });

      const page = await client.auditTrail({ pageSize: 50 });

      expect(page).toEqual({ entries: [entry], cursor, availableUsers });
    });

    it('resumes from a cursor and says when the walk is over', async () => {
      nock(AGENT_URL)
        .get('/forest/_audit-trail')
        .query({
          timezone: 'Europe/Paris',
          sort: 'timestamp',
          'page[size]': '50',
          after: '2026-12-01T10:00:00.000Z',
          excludeIds: '3,4',
          operations: 'delete',
        })
        .reply(200, { data: [], meta: { cursor: null } });

      const page = await client.auditTrail({
        pageSize: 50,
        sort: 'asc',
        operations: ['delete'],
        cursor: { after: '2026-12-01T10:00:00.000Z', excludeIds: [3, 4] },
      });

      expect(page).toEqual({ entries: [], cursor: null });
    });

    it('resumes a newest-first walk from the cursor the agent handed back', async () => {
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

      const page = await client.auditTrail({
        pageSize: 50,
        cursor: { before: '2026-12-01T10:00:00.000Z', excludeIds: [3] },
      });

      expect(page).toEqual({ entries: [entry], cursor: null });
    });

    it('rejects an answer the browser could not parse rather than end the walk', async () => {
      jest.spyOn(HttpRequester.prototype, 'query').mockResolvedValueOnce(null);

      await expect(client.auditTrail()).rejects.toThrow(
        'The agent answered the audit trail with no list of entries',
      );
    });
  });
});
