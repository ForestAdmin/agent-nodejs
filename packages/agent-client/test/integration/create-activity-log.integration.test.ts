import type { AddressInfo } from 'net';

import {
  ActivityLogSource,
  createActivityLogger,
  drainActivityLogs,
} from '@forestadmin/forestadmin-client';
import http from 'http';

import Collection from '../../src/domains/collection';
import HttpRequester from '../../src/http-requester';

const STATUS_PATH = '/api/activity-logs-requests/idx/log-1/status';

type ServerBehaviour = {
  created: unknown;
  createStatus: number;
  refuseRecords: boolean;
};

describe('activity log of a record created through agent-client (integration)', () => {
  let server: http.Server;
  let url: string;
  let behaviour: ServerBehaviour;
  let statusBodies: unknown[];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
      });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');

        if (req.method === 'POST' && req.url?.startsWith('/forest/users')) {
          res.statusCode = behaviour.createStatus;
          res.end(JSON.stringify(behaviour.created));

          return;
        }

        if (req.method === 'POST' && req.url === '/api/activity-logs-requests/mcp') {
          res.end(
            JSON.stringify({
              data: { id: 'log-1', type: 'activity-logs-requests', attributes: { index: 'idx' } },
            }),
          );

          return;
        }

        if (req.method === 'PATCH' && req.url === STATUS_PATH) {
          const parsed = JSON.parse(body);
          statusBodies.push(parsed);
          const refused = behaviour.refuseRecords && 'records' in parsed;
          res.statusCode = refused ? 400 : 200;
          res.end(JSON.stringify(refused ? { errors: [{ detail: 'records not allowed' }] } : {}));

          return;
        }

        res.statusCode = 404;
        res.end();
      });
    });

    await new Promise<void>(resolve => {
      server.listen(0, resolve);
    });
    url = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => {
      server.close(resolve);
    });
  });

  beforeEach(() => {
    statusBodies = [];
    behaviour = {
      created: { data: { id: '42', type: 'users', attributes: { name: 'a' } } },
      createStatus: 200,
      refuseRecords: false,
    };
  });

  const createUser = async () => {
    const collection = new Collection({
      name: 'users',
      httpRequester: new HttpRequester('agent-token', { url }),
      actionEndpoints: {},
      activityLogger: createActivityLogger({
        serverUrl: url,
        serverToken: 'server-token',
        renderingId: 1,
        source: ActivityLogSource.MCP,
        logger: jest.fn(),
      }),
    });

    try {
      return await collection.create({ name: 'a' });
    } finally {
      await drainActivityLogs();
    }
  };

  it('should send the created record id with the completed status', async () => {
    await createUser();

    expect(statusBodies).toEqual([{ status: 'completed', records: ['42'] }]);
  });

  it('should send the packed id of a record with a composite key', async () => {
    behaviour.created = { data: { id: 'tenant|7', type: 'users', attributes: { name: 'a' } } };

    await createUser();

    expect(statusBodies).toEqual([{ status: 'completed', records: ['tenant|7'] }]);
  });

  it('should send the id of a record whose primary key is not named id', async () => {
    behaviour.created = { data: { id: '9', type: 'users', attributes: { uuid: '9', name: 'a' } } };

    await createUser();

    expect(statusBodies).toEqual([{ status: 'completed', records: ['9'] }]);
  });

  it('should send the status alone when the agent answers no record', async () => {
    behaviour.created = { data: null };

    await createUser();

    expect(statusBodies).toEqual([{ status: 'completed' }]);
  });

  it('should keep no id on the log of a failed create', async () => {
    behaviour.createStatus = 500;
    behaviour.created = { errors: [{ detail: 'boom' }] };

    await expect(createUser()).rejects.toThrow();

    expect(statusBodies).toEqual([{ status: 'failed' }]);
  });

  it('should still complete the log on a Forest server that refuses record ids', async () => {
    behaviour.refuseRecords = true;

    await expect(createUser()).resolves.toMatchObject({ id: '42' });

    expect(statusBodies).toEqual([
      { status: 'completed', records: ['42'] },
      { status: 'completed' },
    ]);
  });
});
