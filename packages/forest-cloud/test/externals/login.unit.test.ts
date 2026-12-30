import type { Logger } from '../../src/types';

import { exec } from 'child_process';
import EventEmitter from 'events';
import fs from 'fs';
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
  let logger: Logger;
  let workingFolder: string;
  let workingFolderContent: string[];

  const mockForestCli = (run: (subProcess: EventEmitter, stdout: EventEmitter) => void) => {
    jest.mocked(exec).mockImplementation(((_: string, { cwd }: { cwd: string }) => {
      workingFolder = cwd;
      workingFolderContent = fs.readdirSync(cwd);
      const stdout = new EventEmitter();
      const subProcess = Object.assign(new EventEmitter(), { stdout, stderr: new EventEmitter() });
      setImmediate(() => run(subProcess, stdout));

      return subProcess;
    }) as unknown as typeof exec);
  };

  const succeed = (subProcess: EventEmitter, stdout: EventEmitter) => {
    stdout.emit('data', 'Login successful');
    subProcess.emit('close');
  };

  beforeEach(() => {
    jest.mocked(exec).mockReset();
    logger = { write: jest.fn() } as unknown as Logger;
  });

  it('should reject when the "login successful" message is not received', async () => {
    mockForestCli((subProcess, stdout) => {
      stdout.emit('data', 'Wrong code');
      subProcess.emit('close');
    });

    await expect(login(logger, variables, { PATH: '/bin' })).rejects.toThrow('Login failed');

    expect(logger.write).toHaveBeenCalledWith('Wrong code', 'stdout');
    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should reject when forest-cli cannot be started', async () => {
    mockForestCli(subProcess => subProcess.emit('error', new Error('spawn ENOTDIR')));

    await expect(login(logger, variables, { PATH: '/bin' })).rejects.toThrow('spawn ENOTDIR');

    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should run forest-cli with the variables of the user and the checked server', async () => {
    mockForestCli(succeed);

    await login(logger, variables, { PATH: '/bin', FOREST_URL: 'https://another.server' });

    expect(exec).toHaveBeenCalledWith(expect.stringMatching(/forest-cli\/bin\/run login$/), {
      cwd: expect.any(String),
      env: {
        PATH: '/bin',
        FOREST_URL: 'https://the.checked.server',
        FOREST_SERVER_URL: 'https://the.checked.server',
        TOKEN_PATH: '/home/user',
        NODE_TLS_REJECT_UNAUTHORIZED: '1',
      },
    });
  });

  it('should run forest-cli in an empty folder, then remove it', async () => {
    mockForestCli(succeed);

    await login(logger, variables, {});

    // A path inside a package is not a real folder with Yarn Plug'n'Play
    expect(workingFolder).not.toContain('node_modules');
    expect(workingFolder).not.toBe(process.cwd());
    expect(workingFolderContent).toEqual([]);
    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should resolve a relative TOKEN_PATH from the folder of the command', async () => {
    mockForestCli(succeed);

    await login(logger, { ...variables, TOKEN_PATH: './tokens' }, {});

    expect(exec).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        env: expect.objectContaining({ TOKEN_PATH: path.join(process.cwd(), 'tokens') }),
      }),
    );
  });
});
