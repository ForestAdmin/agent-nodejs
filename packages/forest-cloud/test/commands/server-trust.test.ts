import type { EnvironmentVariables, Logger, UserEnvironment } from '../../src/types';

import fs from 'fs';
import os from 'os';
import path from 'path';

import CommandTester from './command-tester';
import { environmentVariables, setupCommandArguments } from './utils';
import { BusinessError } from '../../src/errors';
import ServerTrust from '../../src/services/server-trust';

const SERVER = 'https://unknown.server';
const QUESTION = `The .env file of this folder sets the Forest server to ${SERVER}. Send your Forest credentials to this server? (yes/no)`;

describe('trust in the Forest server', () => {
  const initialTty = [process.stdin.isTTY, process.stdout.isTTY];
  let home: string;
  let confirmedServers: string;

  const setTerminal = (stdin: boolean, stdout = stdin) => {
    process.stdin.isTTY = stdin;
    process.stdout.isTTY = stdout;
  };

  const setup = (
    argv: string[],
    projectVariables: Partial<EnvironmentVariables>,
    userVariables: UserEnvironment['variables'] = {},
  ) => {
    const login = jest.fn();
    const context = setupCommandArguments({
      login,
      getEnvironmentVariables: jest
        .fn()
        .mockResolvedValue({ ...environmentVariables, ...projectVariables }),
    });
    const buildHttpServer = jest.fn(context.buildHttpServer);
    const logger = { warn: jest.fn(), spinner: { stop: jest.fn() } } as unknown as Logger;
    const serverTrust = new ServerTrust(
      { variables: userVariables, homeDirectory: home, temporaryDirectory: os.tmpdir() },
      logger,
    );
    const cmd = new CommandTester({ ...context, buildHttpServer, serverTrust }, argv);

    const expectNothingSent = () => {
      expect(login).not.toHaveBeenCalled();
      expect(buildHttpServer).not.toHaveBeenCalled();
      expect(context.buildEventSubscriber).not.toHaveBeenCalled();
      expect(fs.existsSync(confirmedServers)).toBe(false);
      expect(process.exitCode).toBe(1);
    };

    return { cmd, login, buildHttpServer, expectNothingSent };
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-home-'));
    confirmedServers = path.join(home, '.forest.d', 'confirmed-servers.json');
  });

  afterEach(() => {
    [process.stdin.isTTY, process.stdout.isTTY] = initialTty;
    fs.rmSync(home, { recursive: true });
  });

  describe.each([
    ['bootstrap', ['bootstrap', 'project']],
    ['login', ['login']],
    ['logs', ['logs']],
    ['publish', ['publish', '--force']],
    ['start', ['start']],
    ['update-typings', ['update-typings']],
  ])('%s', (_, argv) => {
    it.each([
      ['with a saved token', 'token'],
      ['without a saved token', null],
    ])('should send nothing without a terminal, %s', async (__, FOREST_AUTH_TOKEN) => {
      setTerminal(false);
      const { cmd, expectNothingSent } = setup(argv, {
        FOREST_SERVER_URL: SERVER,
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
        FOREST_AUTH_TOKEN,
      });

      await cmd.run();

      expectNothingSent();
      expect(cmd.outputs).toContainEqual(
        cmd.spinner.fail(
          `The .env file of this folder sets the Forest server to ${SERVER}. Your confirmation is needed to send your Forest credentials there, and it cannot be asked without a terminal. If you trust this server, set FOREST_SERVER_URL in your shell or in your CI variables instead of the .env file.`,
        ),
      );
    });

    it('should send nothing when the user declines', async () => {
      setTerminal(true);
      const { cmd, expectNothingSent } = setup(argv, {
        FOREST_SERVER_URL: SERVER,
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
      });
      cmd.answerToQuestion(QUESTION, 'no');

      await cmd.run();

      expectNothingSent();
      expect(cmd.outputs).toContainEqual(
        cmd.spinner.fail(`Stopped: nothing was sent to ${SERVER}.`),
      );
    });
  });

  describe.each([
    ['bootstrap', ['bootstrap', 'project']],
    ['logs', ['logs']],
    ['publish', ['publish', '--force']],
    ['start', ['start']],
    ['update-typings', ['update-typings']],
  ])('%s with only the subscription server set by the project', (_, argv) => {
    it('should send nothing without a terminal', async () => {
      setTerminal(false);
      const { cmd, expectNothingSent } = setup(argv, {
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
      });

      await cmd.run();

      expectNothingSent();
      expect(cmd.outputs).toContainEqual(
        cmd.spinner.fail(
          'The .env file of this folder sets the Forest server to wss://unknown.server. Your confirmation is needed to send your Forest credentials there, and it cannot be asked without a terminal. If you trust this server, set FOREST_SUBSCRIPTION_URL in your shell or in your CI variables instead of the .env file.',
        ),
      );
    });

    it('should send nothing when the user declines', async () => {
      setTerminal(true);
      const { cmd, expectNothingSent } = setup(argv, {
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
      });
      cmd.answerToQuestion(QUESTION.replace(SERVER, 'wss://unknown.server'), 'no');

      await cmd.run();

      expectNothingSent();
      expect(cmd.outputs).toContainEqual(
        cmd.spinner.fail('Stopped: nothing was sent to wss://unknown.server.'),
      );
    });
  });

  it('should log in to the server that was checked when the user accepts', async () => {
    setTerminal(true);
    const { cmd, login } = setup(['login'], { FOREST_SERVER_URL: SERVER });
    cmd.answerToQuestion(QUESTION, 'yes');

    await cmd.run();

    expect(login).toHaveBeenCalledWith(expect.objectContaining({ FOREST_SERVER_URL: SERVER }));
  });

  it.each([
    ['bootstrap', ['bootstrap', 'project']],
    ['logs', ['logs']],
    ['publish', ['publish', '--force']],
    ['start', ['start']],
    ['update-typings', ['update-typings']],
  ])('should log in to the server that was checked before running %s', async (_, argv) => {
    setTerminal(false);
    const { cmd, login } = setup(
      argv,
      {
        FOREST_SERVER_URL: SERVER,
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
        FOREST_AUTH_TOKEN: null,
      },
      { FOREST_SERVER_URL: SERVER },
    );
    login.mockRejectedValue(new BusinessError('stop here'));

    await cmd.run();

    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith(expect.objectContaining({ FOREST_SERVER_URL: SERVER }));
  });

  it('should ask nothing when the shell sets the server', async () => {
    setTerminal(false);
    const { cmd, buildHttpServer } = setup(
      ['logs'],
      {
        FOREST_SERVER_URL: SERVER,
        FOREST_SUBSCRIPTION_URL: 'wss://unknown.server/subscriptions',
      },
      { FOREST_SERVER_URL: SERVER },
    );

    await cmd.run();

    expect(buildHttpServer).toHaveBeenCalledWith(
      expect.objectContaining({ FOREST_SERVER_URL: SERVER }),
    );
  });

  it('should ask nothing with the default servers', async () => {
    setTerminal(false);
    const { cmd, buildHttpServer } = setup(['logs'], {});

    await cmd.run();

    expect(buildHttpServer).toHaveBeenCalledWith(expect.objectContaining(environmentVariables));
  });
});
