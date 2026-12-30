import type { Logger, UserEnvironment } from '../../src/types';

import fs from 'fs';
import os from 'os';
import path from 'path';

import askQuestion from '../../src/dialogs/ask-question';
import { BusinessError } from '../../src/errors';
import ServerTrust from '../../src/services/server-trust';

jest.mock('../../src/dialogs/ask-question');

const DEFAULT_SERVER = 'https://api.forestadmin.com';
const DEFAULT_SUBSCRIPTION = 'wss://api.forestadmin.com/subscriptions';

describe('ServerTrust', () => {
  const initialTty = [process.stdin.isTTY, process.stdout.isTTY];
  const initialEnv = process.env;
  let logger: Logger;
  let home: string;
  let confirmedServers: string;

  const buildTrust = (variables: UserEnvironment['variables'] = {}, homeDirectory = home) =>
    new ServerTrust({ variables, homeDirectory, temporaryDirectory: os.tmpdir() }, logger);

  const writeList = (content: string) => {
    fs.mkdirSync(path.dirname(confirmedServers), { recursive: true });
    fs.writeFileSync(confirmedServers, content);
  };

  const readList = () => JSON.parse(fs.readFileSync(confirmedServers, 'utf8'));

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-home-'));
    confirmedServers = path.join(home, '.forest.d', 'confirmed-servers.json');
    logger = { warn: jest.fn(), spinner: { stop: jest.fn() } } as unknown as Logger;
    process.env = {};
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    jest.mocked(askQuestion).mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    process.env = initialEnv;
    [process.stdin.isTTY, process.stdout.isTTY] = initialTty;
    fs.rmSync(home, { recursive: true });
  });

  it.each([
    [DEFAULT_SERVER, DEFAULT_SUBSCRIPTION],
    [`${DEFAULT_SERVER}/`, DEFAULT_SUBSCRIPTION],
    ['https://API.forestadmin.com:443', DEFAULT_SUBSCRIPTION],
  ])('should accept the default server written %s', async (server, subscription) => {
    await buildTrust().ensureTrusted({
      FOREST_SERVER_URL: server,
      FOREST_SUBSCRIPTION_URL: subscription,
    });

    expect(askQuestion).not.toHaveBeenCalled();
  });

  it.each([
    ['https://api.forestadmin.com@other.server', 'https://other.server'],
    ['https://api.forestadmin.com.other.server', 'https://api.forestadmin.com.other.server'],
    ['https://api.forestadmin.com:8443', 'https://api.forestadmin.com:8443'],
    ['http://localhost:3001', 'http://localhost:3001'],
  ])('should show the real host of %s', async (server, origin) => {
    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: server });

    expect(askQuestion).toHaveBeenCalledWith(
      `The .env file of this folder sets the Forest server to ${origin}. Send your Forest credentials to this server?`,
    );
    expect(readList()).toEqual([origin]);
  });

  it.each([
    [undefined, 'Missing FOREST_SERVER_URL. Please check your .env file.'],
    ['some.wrong.url', 'FOREST_SERVER_URL is invalid. Please check your .env file.\nInvalid URL'],
    [
      'ws://some.wrong.url',
      "FOREST_SERVER_URL is invalid, it must start with 'http://' or 'https://'. Please check your .env file.",
    ],
  ])('should refuse the server url %s', async (server, message) => {
    await expect(
      buildTrust().ensureTrusted({ FOREST_SERVER_URL: server as string }),
    ).rejects.toThrow(new BusinessError(message));
  });

  it('should refuse a subscription url without encryption', async () => {
    const refusal = buildTrust().ensureTrusted({
      FOREST_SERVER_URL: DEFAULT_SERVER,
      FOREST_SUBSCRIPTION_URL: 'ws://api.forestadmin.com/subscriptions',
    });

    await expect(refusal).rejects.toThrow(BusinessError);
    await expect(refusal).rejects.toThrow("it must start with 'wss://'");
  });

  it('should refuse http on another host than localhost, even when set in the shell', async () => {
    const refusal = buildTrust({ FOREST_SERVER_URL: 'http://my.server' }).ensureTrusted({
      FOREST_SERVER_URL: 'http://my.server',
    });

    await expect(refusal).rejects.toThrow(BusinessError);
    await expect(refusal).rejects.toThrow(
      'The Forest server is set to http://my.server: use https://.',
    );
  });

  it.each(['http://localhost.my.server', 'http://127.0.0.1.my.server', 'http://my-localhost'])(
    'should not read %s as localhost',
    async server => {
      await expect(
        buildTrust({ FOREST_SERVER_URL: server }).ensureTrusted({ FOREST_SERVER_URL: server }),
      ).rejects.toThrow(`The Forest server is set to ${server}: use https://.`);
    },
  );

  it.each(['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001'])(
    'should accept %s set in the shell, with its subscription url',
    async server => {
      await buildTrust({ FOREST_SERVER_URL: server }).ensureTrusted({
        FOREST_SERVER_URL: server,
        FOREST_SUBSCRIPTION_URL: `${server.replace('http', 'wss')}/subscriptions`,
      });

      expect(askQuestion).not.toHaveBeenCalled();
    },
  );

  it.each(['FOREST_SERVER_URL', 'FOREST_URL'])(
    'should accept the server that the shell sets in %s',
    async variable => {
      await buildTrust({ [variable]: 'https://my.server' }).ensureTrusted({
        FOREST_SERVER_URL: 'https://my.server',
        FOREST_SUBSCRIPTION_URL: 'wss://my.server/subscriptions',
      });

      expect(askQuestion).not.toHaveBeenCalled();
    },
  );

  it('should accept the subscription server set in the shell', async () => {
    await buildTrust({ FOREST_SUBSCRIPTION_URL: 'wss://my.events' }).ensureTrusted({
      FOREST_SERVER_URL: DEFAULT_SERVER,
      FOREST_SUBSCRIPTION_URL: 'wss://my.events',
    });

    expect(askQuestion).not.toHaveBeenCalled();
  });

  it('should ask for another subscription server than the one of the shell', async () => {
    await buildTrust({ FOREST_SERVER_URL: 'https://my.server' }).ensureTrusted({
      FOREST_SERVER_URL: 'https://my.server',
      FOREST_SUBSCRIPTION_URL: 'wss://other.server',
    });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to wss://other.server.'));
    expect(readList()).toEqual(['wss://other.server']);
  });

  it('should ask for a subscription on another port than the server', async () => {
    await buildTrust({ FOREST_SERVER_URL: 'https://my.server' }).ensureTrusted({
      FOREST_SERVER_URL: 'https://my.server',
      FOREST_SUBSCRIPTION_URL: 'wss://my.server:9443',
    });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to wss://my.server:9443.'));
  });

  it('should ask for http on localhost when only https was confirmed', async () => {
    writeList('["https://localhost:3001"]');

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'http://localhost:3001' });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to http://localhost:3001.'));
  });

  it('should only ask for the server that was not confirmed', async () => {
    writeList('["https://my.server"]');

    await buildTrust().ensureTrusted({
      FOREST_SERVER_URL: 'https://my.server',
      FOREST_SUBSCRIPTION_URL: 'wss://my.events',
    });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to wss://my.events.'));
  });

  it('should ask for a server that was only confirmed for the subscription', async () => {
    writeList('["wss://my.events"]');

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.events' });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.events.'));
  });

  it('should ask for a server that the shell only sets for the subscription', async () => {
    await buildTrust({ FOREST_SUBSCRIPTION_URL: 'wss://my.events' }).ensureTrusted({
      FOREST_SERVER_URL: 'https://my.events',
    });

    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.events.'));
  });

  it('should accept the subscription on a server that was confirmed', async () => {
    writeList('["https://my.events"]');

    await buildTrust().ensureTrusted({
      FOREST_SERVER_URL: DEFAULT_SERVER,
      FOREST_SUBSCRIPTION_URL: 'wss://my.events',
    });

    expect(askQuestion).not.toHaveBeenCalled();
  });

  it('should name both variables when two servers cannot be confirmed', async () => {
    process.stdin.isTTY = false;

    await expect(
      buildTrust().ensureTrusted({
        FOREST_SERVER_URL: 'https://my.server',
        FOREST_SUBSCRIPTION_URL: 'wss://my.events',
      }),
    ).rejects.toThrow('set FOREST_SERVER_URL and FOREST_SUBSCRIPTION_URL in your shell');
  });

  it('should stop the spinner before asking', async () => {
    jest.mocked(askQuestion).mockImplementation(async () => {
      expect(logger.spinner.stop).toHaveBeenCalledTimes(1);

      return true;
    });

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });

    expect.assertions(1);
  });

  it('should ask once for two servers, then remember both', async () => {
    const urls = {
      FOREST_SERVER_URL: 'https://my.server',
      FOREST_SUBSCRIPTION_URL: 'wss://my.events',
    };
    await buildTrust().ensureTrusted(urls);
    await buildTrust().ensureTrusted(urls);

    expect(askQuestion).toHaveBeenCalledTimes(1);
    expect(askQuestion).toHaveBeenCalledWith(
      expect.stringContaining('https://my.server and wss://my.events'),
    );
    expect(readList()).toEqual(['https://my.server', 'wss://my.events']);
  });

  it.each([
    [false, true],
    [true, false],
  ])('should refuse when stdin is a tty: %s and stdout: %s', async (stdin, stdout) => {
    process.stdin.isTTY = stdin;
    process.stdout.isTTY = stdout;

    await expect(
      buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' }),
    ).rejects.toThrow('set FOREST_SERVER_URL in your shell or in your CI variables');
    expect(askQuestion).not.toHaveBeenCalled();
    expect(fs.existsSync(confirmedServers)).toBe(false);
  });

  it('should not remember a declined server', async () => {
    jest.mocked(askQuestion).mockResolvedValue(false);

    await expect(
      buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' }),
    ).rejects.toThrow('Stopped: nothing was sent to https://my.server.');
    expect(fs.existsSync(confirmedServers)).toBe(false);
  });

  it('should accept without a terminal a server confirmed with forest-cli', async () => {
    process.stdin.isTTY = false;
    writeList('["https://my.server"]');

    await expect(
      buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' }),
    ).resolves.toBeUndefined();
  });

  it('should keep a server that another command added during the question', async () => {
    jest.mocked(askQuestion).mockImplementation(async () => {
      writeList('["https://added.meanwhile"]');

      return true;
    });

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });

    expect(readList()).toEqual(['https://added.meanwhile', 'https://my.server']);
  });

  it.each(['["https://my.server"', '{"https://my.server":true}'])(
    'should warn, ask and not overwrite the unusable list %s',
    async content => {
      writeList(content);

      await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(confirmedServers));
      expect(askQuestion).toHaveBeenCalledTimes(1);
      expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.server.'));
      expect(fs.readFileSync(confirmedServers, 'utf8')).toBe(content);
    },
  );

  it('should not overwrite a list that became unusable during the question', async () => {
    jest.mocked(askQuestion).mockImplementation(async () => {
      writeList('not a list');

      return true;
    });

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });

    expect(fs.readFileSync(confirmedServers, 'utf8')).toBe('not a list');
  });

  it('should ignore the entries of the list that are not urls', async () => {
    writeList('[null, 12, "my.server"]');

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });

    expect(askQuestion).toHaveBeenCalledTimes(1);
    expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.server.'));
  });

  it('should warn when the confirmation cannot be saved', async () => {
    fs.writeFileSync(path.join(home, '.forest.d'), '');
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    await buildTrust().ensureTrusted({ FOREST_SERVER_URL: 'https://my.server' });
    jest.restoreAllMocks();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not remember this confirmation'),
    );
  });

  describe('with a list in the current folder', () => {
    const initialFolder = process.cwd();
    beforeEach(() => {
      writeList('["https://my.server"]');
      process.chdir(home);
    });
    afterEach(() => process.chdir(initialFolder));

    it.each(['', '.'])(
      'should only read the list of the home folder, even when it is "%s"',
      async homeDirectory => {
        await buildTrust({}, homeDirectory).ensureTrusted({
          FOREST_SERVER_URL: 'https://my.server',
        });

        expect(askQuestion).toHaveBeenCalledTimes(1);
        expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.server.'));
      },
    );

    it('should only read the list of the home folder, whatever TOKEN_PATH is', async () => {
      const userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-home-'));
      process.env.TOKEN_PATH = home;

      await buildTrust({ TOKEN_PATH: home }, userHome).ensureTrusted({
        FOREST_SERVER_URL: 'https://my.server',
      });
      fs.rmSync(userHome, { recursive: true });

      expect(askQuestion).toHaveBeenCalledTimes(1);
      expect(askQuestion).toHaveBeenCalledWith(expect.stringContaining('to https://my.server.'));
    });
  });

  describe('with a proxy', () => {
    const proxy = 'http://my.proxy:8080';
    const urls = {
      FOREST_SERVER_URL: DEFAULT_SERVER,
      FOREST_SUBSCRIPTION_URL: DEFAULT_SUBSCRIPTION,
    };

    it.each(['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY'])(
      'should refuse %s set by the project when certificates are not verified',
      async variable => {
        process.env = { [variable]: proxy, NODE_TLS_REJECT_UNAUTHORIZED: '0' };

        const refusal = buildTrust().ensureTrusted(urls);

        await expect(refusal).rejects.toThrow(BusinessError);
        await expect(refusal).rejects.toThrow(
          `If you trust this proxy, set ${variable} in your shell`,
        );
      },
    );

    it('should accept a proxy of the project that https requests do not use', async () => {
      process.env = { HTTP_PROXY: proxy, NODE_TLS_REJECT_UNAUTHORIZED: '0' };

      await expect(buildTrust().ensureTrusted(urls)).resolves.toBeUndefined();
    });

    it.each(['HTTP_PROXY', 'ALL_PROXY'])(
      'should refuse %s set by the project for a server without https',
      async variable => {
        process.env = { [variable]: proxy };

        await expect(
          buildTrust({ FOREST_URL: 'http://localhost:3001' }).ensureTrusted({
            FOREST_SERVER_URL: 'http://localhost:3001',
          }),
        ).rejects.toThrow(`If you trust this proxy, set ${variable} in your shell`);
      },
    );

    it.each(['SSL_CERT_FILE', 'SSL_CERT_DIR'])(
      'should refuse the proxy of the project when it also sets %s',
      async variable => {
        process.env = { HTTPS_PROXY: proxy, [variable]: './certificates' };

        await expect(buildTrust().ensureTrusted(urls)).rejects.toThrow(
          'If you trust this proxy, set HTTPS_PROXY in your shell',
        );
      },
    );

    it('should accept the proxy of the project with the certificates of the shell', async () => {
      process.env = { HTTPS_PROXY: proxy, SSL_CERT_FILE: '/etc/ssl/cert.pem' };

      await expect(
        buildTrust({ SSL_CERT_FILE: '/etc/ssl/cert.pem' }).ensureTrusted(urls),
      ).resolves.toBeUndefined();
    });

    it('should ignore an empty proxy variable', async () => {
      process.env = { HTTPS_PROXY: '', NODE_TLS_REJECT_UNAUTHORIZED: '0' };

      await expect(buildTrust().ensureTrusted(urls)).resolves.toBeUndefined();
    });

    it('should accept the proxy of the project when certificates are verified', async () => {
      process.env = { HTTPS_PROXY: proxy };

      await expect(buildTrust().ensureTrusted(urls)).resolves.toBeUndefined();
    });

    it('should accept the proxy of the shell when certificates are not verified', async () => {
      process.env = { HTTPS_PROXY: proxy, NODE_TLS_REJECT_UNAUTHORIZED: '0' };

      await expect(buildTrust({ HTTPS_PROXY: proxy }).ensureTrusted(urls)).resolves.toBeUndefined();
    });
  });
});
