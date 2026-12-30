import fs from 'fs';
import os from 'os';
import path from 'path';

import buildCommands from '../src/build-commands';
import checkLatestVersion from '../src/dialogs/check-latest-version';
import login from '../src/externals/login';
import latestVersion from '../src/services/latest-version';

jest.mock('../src/externals/login');
jest.mock('../src/dialogs/check-latest-version');
jest.mock('../src/services/latest-version');

describe('build commands', () => {
  const directories = { homeDirectory: '/home/user', temporaryDirectory: '/tmp' };
  const { env } = process;
  const stdinIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.exitCode = 0;
    process.env = { FOREST_SERVER_URL: 'https://my.server', TOKEN_PATH: '/project' };
    process.stdin.isTTY = false;
  });

  afterEach(() => {
    process.env = env;
    process.stdin.isTTY = stdinIsTTY;
  });

  it('should be able to execute a command', () => {
    expect(() =>
      buildCommands({ variables: {}, ...directories }).parse([], { from: 'user' }),
    ).not.toThrow();
  });

  it('should log in to a server set in the variables of the user', async () => {
    const variables = { FOREST_SERVER_URL: 'https://my.server' };

    await buildCommands({ variables, ...directories }).parseAsync(['login'], {
      from: 'user',
    });

    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith(
      expect.objectContaining({ spinner: expect.anything() }),
      expect.objectContaining({ FOREST_SERVER_URL: 'https://my.server', TOKEN_PATH: '/project' }),
      { variables, ...directories },
    );
  });

  it('should not log in to a server missing from the variables of the user', async () => {
    await buildCommands({ variables: {}, ...directories }).parseAsync(['login'], {
      from: 'user',
    });

    expect(login).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('should not read nor log in with a network token folder set by the project', async () => {
    const networkFolder = '\\\\server\\share';
    const variables = { FOREST_SERVER_URL: 'https://my.server' };
    process.env.TOKEN_PATH = networkFolder;
    const resolve = jest.spyOn(path, 'resolve').mockImplementation(path.win32.resolve);
    const existsSync = jest.spyOn(fs, 'existsSync');

    await buildCommands({ variables, ...directories }).parseAsync(['login'], { from: 'user' });
    const checkedPaths = existsSync.mock.calls.map(([checkedPath]) => String(checkedPath));
    resolve.mockRestore();
    existsSync.mockRestore();

    expect(login).not.toHaveBeenCalled();
    expect(checkedPaths.filter(checkedPath => checkedPath.includes(networkFolder))).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('should only read the servers confirmed in the home folder of the user', async () => {
    const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-home-'));
    fs.mkdirSync(path.join(otherHome, '.forest.d'));
    fs.writeFileSync(
      path.join(otherHome, '.forest.d', 'confirmed-servers.json'),
      '["https://my.server"]',
    );
    const homedir = jest.spyOn(os, 'homedir').mockReturnValue(otherHome);

    await buildCommands({ variables: {}, ...directories }).parseAsync(['login'], { from: 'user' });
    homedir.mockRestore();
    fs.rmSync(otherHome, { recursive: true });

    expect(login).not.toHaveBeenCalled();
  });

  it('should look for the latest version with the variables of the user', async () => {
    const variables = { PATH: '/bin' };
    jest.mocked(latestVersion).mockResolvedValue('1.2.3');

    await buildCommands({ variables, ...directories }).parseAsync(['login'], {
      from: 'user',
    });
    const [, , getLatestVersion] = jest.mocked(checkLatestVersion).mock.calls[0];

    await expect(getLatestVersion('some-package')).resolves.toBe('1.2.3');
    expect(latestVersion).toHaveBeenCalledWith('some-package', { variables, ...directories });
  });
});
