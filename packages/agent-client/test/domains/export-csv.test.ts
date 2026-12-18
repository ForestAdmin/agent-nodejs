import { createWriteStream, mkdtempSync, readFileSync } from 'fs';
import nock from 'nock';
import { tmpdir } from 'os';
import { join } from 'path';

import { AgentHttpError, AgentUnreachableError, createRemoteAgentClient } from '../../src/index';

const AGENT_URL = 'https://agent.example.com';

describe('exportCsv', () => {
  const client = createRemoteAgentClient({ agent: { url: AGENT_URL }, token: 'token' });
  const file = () => createWriteStream(join(mkdtempSync(join(tmpdir(), 'export-')), 'out.csv'));

  afterEach(() => nock.cleanAll());

  it('writes the CSV the agent streams', async () => {
    nock(AGENT_URL).get('/forest/customers.csv').query(true).reply(200, 'id,name\n1,Ada\n');
    const stream = file();

    await client.collection('customers').exportCsv(stream);

    expect(readFileSync(stream.path, 'utf8')).toBe('id,name\n1,Ada\n');
  });

  it('rejects with the reason the agent gives for refusing the export', async () => {
    nock(AGENT_URL)
      .get('/forest/customers.csv')
      .query(true)
      .reply(403, { errors: [{ detail: 'You are not allowed to export' }] });

    await expect(client.collection('customers').exportCsv(file())).rejects.toMatchObject({
      constructor: AgentHttpError,
      status: 403,
      agentMessage: 'You are not allowed to export',
    });
  });

  it('rejects an export to an agent that refuses the connection', async () => {
    nock(AGENT_URL)
      .get('/forest/customers.csv')
      .query(true)
      .replyWithError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

    await expect(client.collection('customers').exportCsv(file())).rejects.toBeInstanceOf(
      AgentUnreachableError,
    );
  });
});
