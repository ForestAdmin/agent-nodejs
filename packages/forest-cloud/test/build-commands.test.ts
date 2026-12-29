import buildCommands from '../src/build-commands';
import checkLatestVersion from '../src/dialogs/check-latest-version';
import login from '../src/externals/login';
import latestVersion from '../src/services/latest-version';

jest.mock('../src/externals/login');
jest.mock('../src/dialogs/check-latest-version');
jest.mock('../src/services/latest-version');

describe('build commands', () => {
  const { env } = process;
  const stdinIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { FOREST_SERVER_URL: 'https://my.server', TOKEN_PATH: '/project' };
    process.stdin.isTTY = false;
  });

  afterEach(() => {
    process.env = env;
    process.stdin.isTTY = stdinIsTTY;
  });

  it('should be able to execute a command', () => {
    expect(() =>
      buildCommands({ variables: {}, homeDirectory: '/home/user' }).parse([], { from: 'user' }),
    ).not.toThrow();
  });

  it('should log in to a server set in the variables of the user', async () => {
    const variables = { FOREST_SERVER_URL: 'https://my.server' };

    await buildCommands({ variables, homeDirectory: '/home/user' }).parseAsync(['login'], {
      from: 'user',
    });

    expect(login).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledWith(
      expect.objectContaining({ spinner: expect.anything() }),
      expect.objectContaining({ FOREST_SERVER_URL: 'https://my.server', TOKEN_PATH: '/project' }),
      variables,
    );
  });

  it('should not log in to a server missing from the variables of the user', async () => {
    await buildCommands({ variables: {}, homeDirectory: '/home/user' }).parseAsync(['login'], {
      from: 'user',
    });

    expect(login).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('should look for the latest version with the variables of the user', async () => {
    const variables = { PATH: '/bin' };
    jest.mocked(latestVersion).mockResolvedValue('1.2.3');

    await buildCommands({ variables, homeDirectory: '/home/user' }).parseAsync(['login'], {
      from: 'user',
    });
    const [, , getLatestVersion] = jest.mocked(checkLatestVersion).mock.calls[0];

    await expect(getLatestVersion('some-package')).resolves.toBe('1.2.3');
    expect(latestVersion).toHaveBeenCalledWith('some-package', variables);
  });
});
