import type { AddressInfo } from 'net';

import { createWriteStream, mkdtempSync, readFileSync } from 'fs';
import { type Server, createServer } from 'http';
import nock from 'nock';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'zlib';

import {
  AgentHttpError,
  AgentTimeoutError,
  AgentUnreachableError,
  createRemoteAgentClient,
} from '../../src/index';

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

  it('writes the whole CSV of an export that streams for longer than the client timeout', async () => {
    const agent = createServer((_, response) => {
      response.writeHead(200, { 'Content-Type': 'text/csv' });
      response.write('id,name\n');
      let row = 0;
      const next = setInterval(() => {
        row += 1;

        if (row < 8) {
          response.write(`${row},Ada\n`);

          return;
        }

        clearInterval(next);
        response.end();
      }, 50);
    });
    await new Promise<void>(resolve => {
      agent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = agent.address() as AddressInfo;
    const local = createRemoteAgentClient({
      agent: { url: `http://127.0.0.1:${port}` },
      timeoutMs: 100,
    });
    const stream = file();

    try {
      await local.collection('customers').exportCsv(stream);
    } finally {
      agent.close();
    }

    expect(readFileSync(stream.path, 'utf8')).toBe(
      `id,name\n${[1, 2, 3, 4, 5, 6, 7].map(row => `${row},Ada\n`).join('')}`,
    );
  });

  describe('on an agent that stops sending', () => {
    let agent: Server;
    let local: ReturnType<typeof createRemoteAgentClient>;

    beforeEach(async () => {
      agent = createServer((request, response) => {
        if (request.url?.startsWith('/forest/stalled.csv')) {
          response.writeHead(200, { 'Content-Type': 'text/csv' });
          response.write('id,name\n');
        } else if (request.url?.startsWith('/forest/refused.csv')) {
          response.writeHead(403, { 'Content-Type': 'application/json' });
          response.write('{"errors":');
        } else if (request.url?.startsWith('/forest/moved.csv')) {
          response.writeHead(302, { Location: '/forest/silent.csv' });
          response.end();
        }
      });
      await new Promise<void>(resolve => {
        agent.listen(0, '127.0.0.1', resolve);
      });
      const { port } = agent.address() as AddressInfo;
      local = createRemoteAgentClient({
        agent: { url: `http://127.0.0.1:${port}` },
        timeoutMs: 200,
      });
    });

    afterEach(() => {
      agent.closeAllConnections();
      agent.close();
    });

    it.each([
      ['its CSV halfway', 'stalled'],
      ['the reason it refuses the export', 'refused'],
      ['any answer after a redirect', 'moved'],
    ])('rejects with AgentTimeoutError when the agent stops sending %s', async (_, name) => {
      await expect(local.collection(name).exportCsv(file())).rejects.toBeInstanceOf(
        AgentTimeoutError,
      );
    });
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

  it('rejects with the reason of a refusal a proxy compressed', async () => {
    nock(AGENT_URL)
      .get('/forest/customers.csv')
      .query(true)
      .reply(
        403,
        gzipSync(JSON.stringify({ errors: [{ detail: 'You are not allowed to export' }] })),
        {
          'Content-Encoding': 'gzip',
        },
      );

    await expect(client.collection('customers').exportCsv(file())).rejects.toMatchObject({
      constructor: AgentHttpError,
      agentMessage: 'You are not allowed to export',
    });
  });

  it('rejects an export whose connection is cut while the CSV streams', async () => {
    const agent = createServer((_, response) => {
      response.writeHead(200, { 'Content-Type': 'text/csv' });
      response.write('id,name\n');
      setImmediate(() => response.socket.destroy());
    });
    await new Promise<void>(resolve => {
      agent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = agent.address() as AddressInfo;
    const local = createRemoteAgentClient({ agent: { url: `http://127.0.0.1:${port}` } });

    try {
      await expect(local.collection('customers').exportCsv(file())).rejects.toBeInstanceOf(
        AgentUnreachableError,
      );
    } finally {
      agent.close();
    }
  });
});
