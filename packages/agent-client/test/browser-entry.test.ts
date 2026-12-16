import { build } from 'esbuild';
import nock from 'nock';
import superagent from 'superagent';
import vm from 'vm';

import { AgentHttpError, RemoteAgentClient, createRemoteAgentClient } from '../src/browser';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { browserBuildOptions } = require('../scripts/build-browser');

async function bundleForTheBrowser() {
  return build({
    ...browserBuildOptions,
    external: [],
    format: 'iife',
    globalName: 'agentClient',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
}

describe('browser entry', () => {
  afterEach(() => nock.cleanAll());

  it('bundles for the browser without a Node built-in or a server-only package', async () => {
    const result = await bundleForTheBrowser();

    const serverOnly = Object.keys(result.metafile.inputs).filter(input =>
      /@forestadmin\/(forestadmin-client|datasource-toolkit)|packages\/(forestadmin-client|datasource-toolkit)\//.test(
        input,
      ),
    );

    expect(serverOnly).toEqual([]);
  });

  it('builds a client in a page that has none of the Node globals', async () => {
    const [bundle] = (await bundleForTheBrowser()).outputFiles;
    const page = vm.createContext({ console, URL, TextEncoder, btoa, setTimeout, clearTimeout });

    vm.runInContext(
      `${bundle.text};
      globalThis.client = agentClient.createRemoteAgentClient({ agent: { url: 'https://agent.example.com' } });`,
      page,
    );

    expect(typeof page.client.collection).toBe('function');
  });

  it('builds a client that reads the agent like the server entry does', async () => {
    nock('https://agent.example.com')
      .get('/forest/users')
      .query({ timezone: 'Europe/Paris' })
      .matchHeader('authorization', 'Bearer token')
      .reply(200, { data: [{ type: 'users', id: '1', attributes: { name: 'Ada' } }] });

    const client = createRemoteAgentClient({
      agent: { url: 'https://agent.example.com' },
      token: 'token',
      timezone: 'Europe/Paris',
    });

    expect(client).toBeInstanceOf(RemoteAgentClient);
    await expect(client.collection('users').list()).resolves.toEqual([{ id: '1', name: 'Ada' }]);
  });

  describe('on a 401', () => {
    it('tells the caller, then rejects with the agent error', async () => {
      nock('https://agent.example.com').get('/forest/users').query(true).reply(401, {});
      const onUnauthorized = jest.fn();

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        token: 'token',
        onUnauthorized,
      });

      await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });

    it('still rejects with the agent error when the caller fails to handle it', async () => {
      nock('https://agent.example.com').get('/forest/users').query(true).reply(401, {});
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        token: 'token',
        onUnauthorized: () => {
          throw new Error('logout failed');
        },
      });

      await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
    });

    it('asks a token function only once when nobody listens for a 401', async () => {
      nock('https://agent.example.com').get('/forest/users').query(true).reply(401, {});
      const token = jest.fn(() => 'signed');

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        token,
      });

      await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
      expect(token).toHaveBeenCalledTimes(1);
    });

    it('stays silent when the token changed while the request was in flight', async () => {
      let token = 'environment-a';
      nock('https://agent.example.com')
        .get('/forest/users')
        .query(true)
        .reply(() => {
          token = 'environment-b';

          return [401, {}];
        });
      const onUnauthorized = jest.fn();

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        token: () => token,
        onUnauthorized,
      });

      await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });
  });

  describe('on every request, an action execute included', () => {
    const schema = [
      {
        name: 'users',
        actions: [
          {
            id: 'users-ban',
            name: 'Ban',
            endpoint: '/forest/_actions/users/0/ban',
            hooks: { load: false, change: [] },
            fields: [],
          },
        ],
      },
    ];
    let timeout: jest.SpyInstance;
    let withCredentials: jest.SpyInstance;

    beforeEach(() => {
      timeout = jest.spyOn(superagent.Request.prototype, 'timeout');
      withCredentials = jest.spyOn(superagent.Request.prototype, 'withCredentials');
      nock('https://agent.example.com')
        .get('/forest/users/count')
        .query(true)
        .reply(200, { count: 1 })
        .post('/forest/_actions/users/0/ban')
        .query(true)
        .reply(200, { success: 'done' });
    });

    afterEach(() => jest.restoreAllMocks());

    async function countThenBan(client: RemoteAgentClient) {
      await client.collection('users').count();
      await (await client.collection('users').action('Ban', { recordIds: ['1'] })).execute();
    }

    it('sends the session cookie and waits as long as the agent takes', async () => {
      await countThenBan(
        createRemoteAgentClient({ agent: { url: 'https://agent.example.com' }, schema }),
      );

      expect(withCredentials).toHaveBeenCalledTimes(2);
      expect(timeout.mock.calls).toEqual([[0], [0]]);
    });

    it('bounds the calls with the timeouts the caller sets', async () => {
      await countThenBan(
        createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          schema,
          timeoutMs: 2500,
          actionTimeoutMs: 45_000,
        }),
      );

      expect(timeout.mock.calls).toEqual([[2500], [45_000]]);
    });
  });
});
