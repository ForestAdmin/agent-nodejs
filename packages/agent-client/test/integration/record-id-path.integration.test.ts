import type { AgentConnection } from '../../src/index';
import type { AddressInfo } from 'net';

import Router from '@koa/router';
import http from 'http';
import Koa from 'koa';
import inject from 'light-my-request';

import { createRemoteAgentClient } from '../../src/index';

// Registers routes the way the agent's BaseRoute does, so a name is matched as raw route text and
// an id is read back through @koa/router's own param decoding.
function routeSlug(name: string): string {
  return encodeURI(name).replace(/([+?*])/g, '\\$1');
}

function buildAgentApp(collectionNames: string[]) {
  const reads: Array<{ route: string; params: Record<string, string> }> = [];
  const router = new Router({ prefix: '/forest' });

  const record =
    (route: string, body: unknown, status = 200) =>
    (ctx: Koa.Context) => {
      reads.push({ route, params: { ...ctx.params } });
      ctx.status = status;
      if (body !== undefined) ctx.body = body;
    };

  for (const name of collectionNames) {
    const slug = routeSlug(name);
    const recordBody = { data: { id: '1', type: name, attributes: { id: '1' } } };
    const relationPath = `/${slug}/:parentId/relationships/${routeSlug('posts')}`;

    router.get(`/${slug}/:id`, record(`${name}.getOne`, recordBody));
    router.put(`/${slug}/:id`, record(`${name}.update`, recordBody));
    router.get(`${relationPath}/count`, record(`${name}.relationCount`, { count: 0 }));
    router.get(relationPath, record(`${name}.relationList`, { data: [] }));
    router.post(relationPath, record(`${name}.associate`, undefined, 204));
    router.delete(relationPath, record(`${name}.dissociate`, undefined, 204));
  }

  const app = new Koa();
  app.use(router.routes());

  return { callback: app.callback(), reads };
}

const ids = [
  ['a plus', 'qa2118-r+1'],
  ['a star', 'qa2118-s*1'],
  ['a space', 'qa2118-r 1'],
  ['a percent sign', 'a%2Bb'],
  ['a question mark, a hash and a percent sign', 's?x#y%z'],
  ['a slash', 'a/b'],
];

describe.each(['http', 'in-process'])('A record id in a path over the %s transport', transport => {
  const agent = buildAgentApp(['users', 'a+b']);
  let server: http.Server;
  let connection: AgentConnection;

  beforeAll(async () => {
    if (transport === 'http') {
      server = http.createServer(agent.callback);
      await new Promise<void>(resolve => {
        server.listen(0, resolve);
      });
      connection = { url: `http://localhost:${(server.address() as AddressInfo).port}` };
    } else {
      connection = {
        dispatcher: {
          async request({ method, path, headers, query }) {
            const response = await inject(agent.callback, {
              method: method.toUpperCase() as 'GET',
              url: path,
              headers,
              query: query as Record<string, string>,
            });

            return {
              status: response.statusCode,
              body: response.payload ? JSON.parse(response.payload) : undefined,
              text: response.payload,
            };
          },
        },
      };
    }
  });

  afterAll(async () => {
    if (server) {
      await new Promise(resolve => {
        server.close(resolve);
      });
    }
  });

  beforeEach(() => {
    agent.reads.length = 0;
  });

  const client = () => createRemoteAgentClient({ agent: connection, token: 'tok' });

  it.each(ids)('should update the record whose id has %s', async (_label, id) => {
    await client().collection('users').update(id, { city: 'LYON' });

    expect(agent.reads).toEqual([{ route: 'users.update', params: { id } }]);
  });

  it.each(ids)('should read the record whose id has %s', async (_label, id) => {
    await client().collection('users').getOne(id);

    expect(agent.reads).toEqual([{ route: 'users.getOne', params: { id } }]);
  });

  it.each(ids)('should list and count the relation of a parent whose id has %s', async (_l, id) => {
    await client().collection('users').relation('posts', id).listAndCount();

    expect(agent.reads).toIncludeSameMembers([
      { route: 'users.relationList', params: { parentId: id } },
      { route: 'users.relationCount', params: { parentId: id } },
    ]);
  });

  it.each(ids)('should associate to a parent whose id has %s', async (_label, id) => {
    await client().collection('users').relation('posts', id).associate('42');

    expect(agent.reads).toEqual([{ route: 'users.associate', params: { parentId: id } }]);
  });

  it.each(ids)('should dissociate from a parent whose id has %s', async (_label, id) => {
    await client().collection('users').relation('posts', id).dissociate(['42']);

    expect(agent.reads).toEqual([{ route: 'users.dissociate', params: { parentId: id } }]);
  });

  it('should still reach a collection whose name has a plus', async () => {
    await client().collection('a+b').update('1', { city: 'LYON' });

    expect(agent.reads).toEqual([{ route: 'a+b.update', params: { id: '1' } }]);
  });
});
