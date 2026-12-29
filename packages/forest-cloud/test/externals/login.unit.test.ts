import type { Logger } from '../../src/types';

import { exec } from 'child_process';
import { beforeEach } from 'node:test';

import login from '../../src/externals/login';

jest.mock('child_process', () => ({
  exec: jest.fn(),
}));

describe('login', () => {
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

      await expect(login(logger, 'https://the.checked.server', { PATH: '/bin' })).rejects.toThrow(
        'Login failed',
      );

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

    await login({ write: jest.fn() } as unknown as Logger, 'https://the.checked.server', {
      PATH: '/bin',
      FOREST_URL: 'https://another.server',
    });

    expect(exec).toHaveBeenCalledWith(expect.stringMatching(/forest-cli\/bin\/run login$/), {
      env: {
        PATH: '/bin',
        FOREST_URL: 'https://the.checked.server',
        FOREST_SERVER_URL: 'https://the.checked.server',
      },
    });
  });
});
