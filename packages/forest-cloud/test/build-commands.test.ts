import buildCommands from '../src/build-commands';
import login from '../src/externals/login';

jest.mock('../src/externals/login');
jest.mock('../src/dialogs/check-latest-version');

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
      'https://my.server',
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
});
