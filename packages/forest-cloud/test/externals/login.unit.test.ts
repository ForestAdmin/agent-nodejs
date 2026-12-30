import type { Logger } from '../../src/types';

import { execFile } from 'child_process';
import EventEmitter from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import login from '../../src/externals/login';

jest.mock('child_process', () => ({
  execFile: jest.fn(),
}));

describe('login', () => {
  const variables = {
    FOREST_SERVER_URL: 'https://the.checked.server',
    TOKEN_PATH: '/home/user',
    NODE_TLS_REJECT_UNAUTHORIZED: '1',
  };
  const buildUser = (userVariables: NodeJS.ProcessEnv = {}) => ({
    variables: userVariables,
    homeDirectory: '/home/user',
    temporaryDirectory: os.tmpdir(),
  });
  let logger: Logger;
  let workingFolder: string;
  let workingFolderContent: string[];

  const mockForestCli = (
    run: (subProcess: EventEmitter, stdout: EventEmitter, stderr: EventEmitter) => void,
  ) => {
    jest.mocked(execFile).mockImplementation(((
      _: string,
      __: string[],
      { cwd }: { cwd: string },
    ) => {
      workingFolder = cwd;
      workingFolderContent = fs.readdirSync(cwd);
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const subProcess = Object.assign(new EventEmitter(), { stdout, stderr });
      setImmediate(() => run(subProcess, stdout, stderr));

      return subProcess;
    }) as unknown as typeof execFile);
  };

  const succeed = (subProcess: EventEmitter, stdout: EventEmitter) => {
    stdout.emit('data', 'Login successful');
    subProcess.emit('close');
  };

  beforeEach(() => {
    jest.mocked(execFile).mockReset();
    logger = { write: jest.fn() } as unknown as Logger;
  });

  it('should reject when the "login successful" message is not received', async () => {
    mockForestCli((subProcess, stdout, stderr) => {
      stdout.emit('data', 'Logging in');
      stderr.emit('data', 'Wrong code');
      subProcess.emit('close');
    });

    await expect(login(logger, variables, buildUser({ PATH: '/bin' }))).rejects.toThrow(
      'Login failed',
    );

    expect(logger.write).toHaveBeenCalledWith('Logging in', 'stdout');
    expect(logger.write).toHaveBeenCalledWith('Wrong code', 'stderr');
    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should reject when forest-cli cannot be started', async () => {
    mockForestCli(subProcess => subProcess.emit('error', new Error('spawn ENOTDIR')));

    await expect(login(logger, variables, buildUser({ PATH: '/bin' }))).rejects.toThrow(
      'spawn ENOTDIR',
    );

    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should run forest-cli with the variables of the user and the checked server', async () => {
    mockForestCli(succeed);

    await login(
      logger,
      variables,
      buildUser({ PATH: '/bin', FOREST_URL: 'https://another.server' }),
    );

    expect(execFile).toHaveBeenCalledWith(
      process.execPath,
      [require.resolve('forest-cli/bin/run'), 'login'],
      {
        cwd: expect.any(String),
        env: {
          PATH: '/bin',
          FOREST_URL: 'https://the.checked.server',
          FOREST_SERVER_URL: 'https://the.checked.server',
          TOKEN_PATH: '/home/user',
          NODE_TLS_REJECT_UNAUTHORIZED: '1',
        },
      },
    );
  });

  it('should run forest-cli in an empty folder, then remove it', async () => {
    mockForestCli(succeed);

    await login(logger, variables, buildUser());

    // A path inside a package is not a real folder with Yarn Plug'n'Play
    expect(workingFolder).not.toContain('node_modules');
    expect(workingFolder).not.toBe(process.cwd());
    expect(workingFolderContent).toEqual([]);
    expect(fs.existsSync(workingFolder)).toBe(false);
  });

  it('should resolve a relative TOKEN_PATH from the folder of the command', async () => {
    mockForestCli(succeed);

    await login(logger, { ...variables, TOKEN_PATH: './tokens' }, buildUser());

    expect(execFile).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({ TOKEN_PATH: path.join(process.cwd(), 'tokens') }),
      }),
    );
  });
});
