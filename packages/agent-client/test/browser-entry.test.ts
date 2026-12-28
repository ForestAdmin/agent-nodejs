import { build } from 'esbuild';
import fs from 'fs';
import nock from 'nock';
import path from 'path';
import superagent from 'superagent';
import vm from 'vm';

import { AgentHttpError, RemoteAgentClient, createRemoteAgentClient } from '../src/browser';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { browserBuildOptions, browserCjsBuildOptions } = require('../scripts/build-browser');

async function bundleForTheBrowser(options = browserBuildOptions) {
  return build({
    ...options,
    external: [],
    format: 'iife',
    globalName: 'agentClient',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
}

const FOREST_SERVER = {
  source: 'front' as const,
  url: 'https://forest.example.com',
  token: 'saas-token',
  renderingId: 42,
  collectionIds: { users: 'users-id' },
};
const PAGE_CLIENT = `createRemoteAgentClient({
  agent: { url: 'https://agent.example.com' },
  forestServer: ${JSON.stringify(FOREST_SERVER)},
})`;

describe('browser entry', () => {
  beforeEach(() => {
    nock(FOREST_SERVER.url)
      .persist()
      .post('/api/activity-logs-requests')
      .reply(200, { data: { id: 'log', attributes: { index: 'idx' } } })
      .patch('/api/activity-logs-requests/idx/log/status')
      .reply(200, {});
  });

  afterEach(() => nock.cleanAll());

  it('bundles for the browser without a Node built-in or a server-only package', async () => {
    const result = await bundleForTheBrowser();

    const serverOnly = Object.keys(result.metafile.inputs).filter(input =>
      /(forestadmin-client|datasource-toolkit)\//.test(input),
    );

    expect(serverOnly).toEqual([]);
  });

  it('bundles no route that files a log under another source than the front', async () => {
    const [bundle] = (await bundleForTheBrowser()).outputFiles;

    expect(bundle.text).toContain('/api/activity-logs-requests');
    expect(bundle.text).not.toContain('/api/activity-logs-requests/mcp');
    expect(bundle.text).not.toContain('Forest-Application-Source');
  });

  it('builds a client in a page that has none of the Node globals', async () => {
    const [bundle] = (await bundleForTheBrowser()).outputFiles;
    const page = vm.createContext({ console, URL, TextEncoder, btoa, setTimeout, clearTimeout });

    vm.runInContext(
      `${bundle.text};
      globalThis.client = agentClient.${PAGE_CLIENT};`,
      page,
    );

    expect(typeof page.client.collection).toBe('function');
  });

  it('builds a client from the CommonJS bundle in a page that has none of the Node globals', async () => {
    const [bundle] = (
      await build({
        ...browserCjsBuildOptions,
        external: [],
        write: false,
        logLevel: 'silent',
      })
    ).outputFiles;
    const page = vm.createContext({ console, URL, TextEncoder, btoa, setTimeout, clearTimeout });

    vm.runInContext(
      `const module = { exports: {} };
      ${bundle.text};
      globalThis.client = module.exports.${PAGE_CLIENT};`,
      page,
    );

    expect(typeof page.client.collection).toBe('function');
  });

  it('points every condition of its exports map at a file the build writes', () => {
    const { exports } = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'),
    );
    const targets: string[] = [];

    const collect = (value: unknown) => {
      if (typeof value === 'string') targets.push(value);
      else Object.values(value as object).forEach(collect);
    };

    collect(exports);
    const bundled = [browserBuildOptions.outfile, browserCjsBuildOptions.outfile];

    const unbuilt = targets
      .filter(target => !target.includes('*'))
      .filter(target => {
        const file = path.join(__dirname, '..', target);
        if (bundled.includes(file) || target === './package.json') return false;

        return !fs.existsSync(
          file.replace('/dist/', '/src/').replace(/(\.d)?\.js$|\.d\.ts$/, '.ts'),
        );
      });

    expect(unbuilt).toEqual([]);
  });

  it('refuses to build a client without an agent url', () => {
    expect(() =>
      createRemoteAgentClient({ agent: { url: '' }, forestServer: FOREST_SERVER }),
    ).toThrow('An agent client needs `agent: { url }`');
  });

  it('builds a client that reads the agent like the server entry does', async () => {
    nock('https://agent.example.com')
      .get('/forest/users')
      .query({ timezone: 'America/New_York' })
      .matchHeader('authorization', 'Bearer token')
      .reply(200, { data: [{ type: 'users', id: '1', attributes: { name: 'Ada' } }] });

    const client = createRemoteAgentClient({
      agent: { url: 'https://agent.example.com' },
      forestServer: FOREST_SERVER,
      token: 'token',
      timezone: 'America/New_York',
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
        forestServer: FOREST_SERVER,
        token: 'token',
        onUnauthorized,
      });

      await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });

    it('leaves the caller alone on another error status', async () => {
      nock('https://agent.example.com').get('/forest/users').query(true).reply(403, {});
      const onUnauthorized = jest.fn();

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        forestServer: FOREST_SERVER,
        token: 'token',
        onUnauthorized,
      });

      await expect(client.collection('users').list()).rejects.toMatchObject({ status: 403 });
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    describe('when the caller fails to handle it', () => {
      const failure = new Error('logout failed');
      let consoleError: jest.SpyInstance;

      beforeEach(() => {
        nock('https://agent.example.com').get('/forest/users').query(true).reply(401, {});
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      });

      afterEach(() => jest.restoreAllMocks());

      it('logs the failure and still rejects with the agent error', async () => {
        const client = createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          forestServer: FOREST_SERVER,
          token: 'token',
          onUnauthorized: () => {
            throw failure;
          },
        });

        await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
        expect(consoleError.mock.calls).toEqual([
          ['onUnauthorized failed, the agent error is thrown anyway:', failure],
        ]);
      });

      it('logs an asynchronous failure instead of leaving it unhandled', async () => {
        const client = createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          forestServer: FOREST_SERVER,
          token: 'token',
          onUnauthorized: () => Promise.reject(failure),
        });

        await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
        await new Promise(setImmediate);
        expect(consoleError.mock.calls).toEqual([
          ['onUnauthorized failed, the agent error is thrown anyway:', failure],
        ]);
      });

      it('still rejects with the agent error when the token can no longer be read', async () => {
        const token = jest
          .fn()
          .mockReturnValueOnce('token')
          .mockImplementation(() => {
            throw failure;
          });
        const onUnauthorized = jest.fn();

        const client = createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          forestServer: FOREST_SERVER,
          token,
          onUnauthorized,
        });

        await expect(client.collection('users').list()).rejects.toBeInstanceOf(AgentHttpError);
        expect(onUnauthorized).not.toHaveBeenCalled();
        expect(consoleError.mock.calls).toEqual([
          ['onUnauthorized failed, the agent error is thrown anyway:', failure],
        ]);
      });
    });

    it('asks a token function only once when nobody listens for a 401', async () => {
      nock('https://agent.example.com').get('/forest/users').query(true).reply(401, {});
      const token = jest.fn(() => 'signed');

      const client = createRemoteAgentClient({
        agent: { url: 'https://agent.example.com' },
        forestServer: FOREST_SERVER,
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
        forestServer: FOREST_SERVER,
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

    const toTheAgent = (spy: jest.SpyInstance) =>
      spy.mock.calls.filter((_, call) =>
        spy.mock.contexts[call].url.startsWith('https://agent.example.com'),
      );

    async function countThenBan(client: RemoteAgentClient) {
      await client.collection('users').count();
      await (await client.collection('users').action('Ban', { recordIds: ['1'] })).execute();
    }

    it('sends the session cookie and waits as long as the agent takes', async () => {
      await countThenBan(
        createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          forestServer: FOREST_SERVER,
          schema,
        }),
      );

      expect(toTheAgent(withCredentials)).toEqual([[], []]);
      expect(toTheAgent(timeout)).toEqual([[0], [0]]);
    });

    it('bounds the calls with the timeouts the caller sets', async () => {
      await countThenBan(
        createRemoteAgentClient({
          agent: { url: 'https://agent.example.com' },
          forestServer: FOREST_SERVER,
          schema,
          timeoutMs: 2500,
          actionTimeoutMs: 45_000,
        }),
      );

      expect(toTheAgent(timeout)).toEqual([[2500], [45_000]]);
    });
  });
});
