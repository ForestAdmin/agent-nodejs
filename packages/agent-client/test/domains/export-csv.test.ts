import type { AddressInfo } from 'net';

import { type WriteStream, createWriteStream, mkdtempSync, readFileSync } from 'fs';
import { type Server, type ServerResponse, createServer } from 'http';
import nock from 'nock';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import { gzipSync } from 'zlib';

import {
  AgentHttpError,
  AgentTimeoutError,
  AgentUnreachableError,
  UnexpectedAgentAnswerError,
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

  describe('on a slow or silent agent', () => {
    let agent: Server;
    let local: ReturnType<typeof createRemoteAgentClient>;

    beforeEach(async () => {
      agent = createServer((request, response) => {
        if (request.url?.startsWith('/forest/slow.csv')) {
          response.writeHead(200, { 'Content-Type': 'text/csv' });
          response.write('id,name\n');
          setTimeout(() => response.end('1,Ada\n'), 300);
        } else if (request.url?.startsWith('/forest/stalled.csv')) {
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
        timeoutMs: 100,
      });
    });

    afterEach(() => {
      agent.closeAllConnections();
      agent.close();
    });

    it.each([
      ['a collection', () => local.collection('slow')],
      ['a segment', () => local.collection('slow').segment('active')],
    ])('writes the whole CSV of %s export slower than the client timeout', async (_, exporter) => {
      const stream = file();

      await exporter().exportCsv(stream);

      expect(readFileSync(stream.path, 'utf8')).toBe('id,name\n1,Ada\n');
    });

    it.each([
      ['its CSV halfway', 'stalled'],
      ['the reason it refuses the export', 'refused'],
      ['any answer after a redirect', 'moved'],
    ])(
      'rejects with AgentTimeoutError past maxTimeAllowed when the agent stops sending %s',
      async (_, name) => {
        await expect(
          local.collection(name).exportCsv(file(), { maxTimeAllowed: 200 }),
        ).rejects.toMatchObject({ constructor: AgentTimeoutError, timeoutMs: 200 });
      },
    );

    it('rejects a segment export with AgentTimeoutError past its maxTimeAllowed', async () => {
      await expect(
        local.collection('stalled').segment('active').exportCsv(file(), { maxTimeAllowed: 200 }),
      ).rejects.toMatchObject({ constructor: AgentTimeoutError, timeoutMs: 200 });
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

  async function listening(agent: Server): Promise<string> {
    await new Promise<void>(resolve => {
      agent.listen(0, '127.0.0.1', resolve);
    });

    return `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
  }

  it('rejects an export whose compressed CSV ends before its end', async () => {
    const gzipped = gzipSync(`id,name\n${'1,Ada\n'.repeat(5000)}`);
    const agent = createServer((_, response) => {
      response.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Encoding': 'gzip' });
      response.end(gzipped.subarray(0, gzipped.length / 2));
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });

    try {
      await expect(local.collection('customers').exportCsv(file())).rejects.toBeInstanceOf(
        AgentUnreachableError,
      );
    } finally {
      agent.close();
    }
  });

  const gzippedReason = gzipSync(JSON.stringify({ errors: [{ detail: 'Bad gateway' }] }));

  it.each([
    ['cut short', gzippedReason.subarray(0, gzippedReason.length / 2)],
    ['corrupt', Buffer.from('not gzip at all')],
  ])('rejects with its status a refusal whose compressed reason is %s', async (_, body) => {
    const agent = createServer((__, response) => {
      response.writeHead(502, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      response.end(body);
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });

    try {
      await expect(local.collection('customers').exportCsv(file())).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 502,
      });
    } finally {
      agent.close();
    }
  });

  it('rejects with its status a refusal whose corrupt compressed body comes in parts', async () => {
    const agent = createServer((_, response) => {
      response.writeHead(502, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      response.write('not gzip');
      setTimeout(() => response.end('more'), 50);
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });

    try {
      await expect(local.collection('customers').exportCsv(file())).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 502,
      });
    } finally {
      agent.closeAllConnections();
      agent.close();
    }
  });

  it('rejects with its status a refusal its file cannot take', async () => {
    const agent = createServer((_, response) => {
      response.writeHead(502, { 'Content-Type': 'text/plain' });
      response.write('Bad');
      setTimeout(() => response.end(' gateway'), 50);
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });
    const unwritable = new Writable({
      write: (_chunk, _encoding, callback) => callback(new Error('ENOSPC')),
    }) as unknown as WriteStream;

    try {
      await expect(local.collection('customers').exportCsv(unwritable)).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 502,
      });
    } finally {
      agent.closeAllConnections();
      agent.close();
    }
  });

  it('writes the whole CSV into a destination that is also readable', async () => {
    nock(AGENT_URL).get('/forest/customers.csv').query(true).reply(200, 'id,name\n1,Ada\n');
    const destination = new PassThrough();
    let received = '';
    destination.on('data', chunk => {
      received += chunk;
    });

    await client.collection('customers').exportCsv(destination as unknown as WriteStream);

    expect(received).toBe('id,name\n1,Ada\n');
  });

  it('stops downloading an export whose file cannot be written', async () => {
    let downloadStopped: () => void;
    const stopped = new Promise<void>(resolve => {
      downloadStopped = resolve;
    });
    const agent = createServer((_, response) => {
      response.on('close', () => downloadStopped());
      response.writeHead(200, { 'Content-Type': 'text/csv' });
      response.write('id,name\n');
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });
    const unwritable = new Writable({
      write: (_chunk, _encoding, callback) => callback(new Error('ENOSPC')),
    }) as unknown as WriteStream;

    try {
      await expect(local.collection('customers').exportCsv(unwritable)).rejects.toThrow('ENOSPC');
      await stopped;
    } finally {
      agent.closeAllConnections();
      agent.close();
    }
  });

  it.each([
    ['a collection', (logged: typeof client) => logged.collection('customers')],
    ['a segment', (logged: typeof client) => logged.collection('customers').segment('active')],
  ])(
    'rejects %s export whose file cannot be opened while its log entry is created',
    async (_, exporter) => {
      const slowLogger = {
        run: async (__: unknown, operation: () => Promise<unknown>) => {
          await new Promise(resolve => {
            setTimeout(resolve, 50);
          });

          return operation();
        },
        record: jest.fn(),
      };
      const logged = createRemoteAgentClient({
        agent: { url: AGENT_URL },
        token: 'token',
        activityLogger: slowLogger as never,
      });
      const missing = createWriteStream(
        join(mkdtempSync(join(tmpdir(), 'export-')), 'no', 'x.csv'),
      );

      await expect(exporter(logged).exportCsv(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('rejects an export into a destination already closed, calling no agent', async () => {
    const agent = nock(AGENT_URL).get('/forest/customers.csv').query(true).reply(200, 'id\n');
    const closed = new PassThrough();
    closed.destroy();

    await expect(
      client.collection('customers').exportCsv(closed as unknown as WriteStream),
    ).rejects.toThrow('closed before the whole CSV was written');
    expect(agent.isDone()).toBe(false);
  });

  it('rejects and stops an export whose destination is closed while the CSV streams', async () => {
    let downloadStopped: () => void;
    const stopped = new Promise<void>(resolve => {
      downloadStopped = resolve;
    });
    const agent = createServer((_, response) => {
      response.on('close', () => downloadStopped());
      response.writeHead(200, { 'Content-Type': 'text/csv' });
      response.write('id,name\n');
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });
    const destination = new PassThrough();
    destination.once('data', () => destination.destroy());

    try {
      await expect(
        local.collection('customers').exportCsv(destination as unknown as WriteStream),
      ).rejects.toThrow('closed before the whole CSV was written');
      await stopped;
    } finally {
      agent.closeAllConnections();
      agent.close();
    }
  });

  it.each([
    ['a redirect to an HTML login page', '/login'],
    ['a redirect loop', '/forest/customers.csv'],
  ])('rejects an export answered by %s, writing none of it', async (_, location) => {
    const agent = createServer((request, response) => {
      if (request.url?.startsWith('/login')) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<html>Sign in</html>');
      } else {
        response.writeHead(302, { Location: location });
        response.end('Found');
      }
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });
    const stream = file();

    try {
      await expect(local.collection('customers').exportCsv(stream)).rejects.toBeInstanceOf(
        UnexpectedAgentAnswerError,
      );
      expect(stream.bytesWritten).toBe(0);
    } finally {
      stream.destroy();
      agent.closeAllConnections();
      agent.close();
    }
  });

  it.each([
    [
      'an HTML page',
      (response: ServerResponse) => {
        response.writeHead(200, { 'Content-Type': 'text/html' });
        response.end('<html>Sign in</html>');
      },
    ],
    ['a connection cut before any answer', (response: ServerResponse) => response.socket.destroy()],
    [
      'a CSV cut halfway',
      (response: ServerResponse) => {
        response.writeHead(200, { 'Content-Type': 'text/csv' });
        response.write('id,name\n');
        setImmediate(() => response.socket.destroy());
      },
    ],
    [
      'a compressed CSV cut short',
      (response: ServerResponse) => {
        const gzipped = gzipSync(`id,name\n${'1,Ada\n'.repeat(5000)}`);
        response.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Encoding': 'gzip' });
        response.end(gzipped.subarray(0, gzipped.length / 2));
      },
    ],
    ['nothing until the deadline', () => undefined],
  ])('closes the file of an export answered by %s', async (_, answer) => {
    const agent = createServer((__, response) => {
      answer(response);
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });
    const stream = file();

    try {
      await expect(
        local.collection('customers').exportCsv(stream, { maxTimeAllowed: 300 }),
      ).rejects.toThrow();
      expect(stream.destroyed).toBe(true);
    } finally {
      stream.destroy();
      agent.closeAllConnections();
      agent.close();
    }
  });

  it('rejects with its status a refusal whose connection is cut before its reason ends', async () => {
    const agent = createServer((_, response) => {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.write('{"errors":');
      setTimeout(() => response.socket.destroy(), 50);
    });
    const local = createRemoteAgentClient({ agent: { url: await listening(agent) } });

    try {
      await expect(local.collection('customers').exportCsv(file())).rejects.toMatchObject({
        constructor: AgentHttpError,
        status: 403,
      });
    } finally {
      agent.close();
    }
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
