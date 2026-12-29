import type { Logger } from '../../src/types';

import { exec } from 'child_process';
import path from 'path';

import login from '../../src/externals/login';

jest.mock('child_process', () => ({
  exec: jest.fn(),
}));

describe('login', () => {
  const variables = {
    FOREST_SERVER_URL: 'https://the.checked.server',
    TOKEN_PATH: '/home/user',
    NODE_TLS_REJECT_UNAUTHORIZED: '1',
  };

  beforeEach(() => {
    (exec as unknown as jest.Mock).mockClear();
  });

  describe('when the "login successful" message is not received', () => {
    it('should reject the login', async () => {
      const process = {
        stdout: { on: jest.fn() },
        stderr: { on: jest.fn() },
        on: jest.fn().mockImplementation((_, cb) => {
          cb();
        }),
      } as unknown as NodeJS.Process;
      (exec as unknown as jest.Mock).mockReturnValue(process);

      const logger: Logger = { write: jest.fn() } as unknown as Logger;

      await expect(login(logger, variables, { PATH: '/bin' })).rejects.toThrow('Login failed');

      expect(process.stdout.on).toHaveBeenCalledWith('data', expect.any(Function));
      expect(process.stderr.on).toHaveBeenCalledWith('data', expect.any(Function));
      expect(process.on).toHaveBeenCalledWith('close', expect.any(Function));
    });
  });

  it('should run forest-cli with the variables of the user and the checked server', async () => {
    const subProcess = {
      stdout: { on: jest.fn((_, cb) => cb('Login successful')) },
      stderr: { on: jest.fn() },
      on: jest.fn((_, cb) => cb()),
    };
    (exec as unknown as jest.Mock).mockReturnValue(subProcess);

    await login({ write: jest.fn() } as unknown as Logger, variables, {
      PATH: '/bin',
      FOREST_URL: 'https://another.server',
    });

    expect(exec).toHaveBeenCalledWith(expect.stringMatching(/forest-cli\/bin\/run login$/), {
      cwd: path.dirname(require.resolve('forest-cli/bin/run')),
      env: {
        PATH: '/bin',
        FOREST_URL: 'https://the.checked.server',
        FOREST_SERVER_URL: 'https://the.checked.server',
        TOKEN_PATH: '/home/user',
        NODE_TLS_REJECT_UNAUTHORIZED: '1',
      },
    });
  });

  it('should resolve a relative TOKEN_PATH from the folder of the command', async () => {
    const subProcess = {
      stdout: { on: jest.fn((_, cb) => cb('Login successful')) },
      stderr: { on: jest.fn() },
      on: jest.fn((_, cb) => cb()),
    };
    (exec as unknown as jest.Mock).mockReturnValue(subProcess);

    await login(
      { write: jest.fn() } as unknown as Logger,
      { ...variables, TOKEN_PATH: './tokens' },
      {},
    );

    expect(exec).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        env: expect.objectContaining({ TOKEN_PATH: path.join(process.cwd(), 'tokens') }),
      }),
    );
  });
});
