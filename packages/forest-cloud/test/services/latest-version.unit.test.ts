import childProcess from 'child_process';
import EventEmitter, { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import latestVersion from '../../src/services/latest-version';

describe('latestVersion', () => {
  const folders: string[] = [];

  const run = (npmScript?: string) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-npm-'));
    folders.push(folder);

    if (npmScript) {
      fs.writeFileSync(path.join(folder, 'npm'), `#!/bin/sh\n${npmScript}\n`, { mode: 0o755 });
    }

    return latestVersion('some-package', {
      variables: { PATH: folder },
      homeDirectory: '/home/user',
      temporaryDirectory: os.tmpdir(),
    });
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    folders.splice(0).forEach(folder => fs.rmSync(folder, { recursive: true }));
  });

  it('should run npm once, in an empty folder, with the variables of the user', async () => {
    const npm = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    let content: string[];
    const spawn = jest.spyOn(childProcess, 'spawn').mockImplementation(((
      _: string,
      __: string[],
      { cwd }: { cwd: string },
    ) => {
      content = fs.readdirSync(cwd);
      setImmediate(() => {
        npm.stdout.emit('data', '1.2.3\n');
        npm.emit('close', 0);
      });

      return npm;
    }) as unknown as typeof childProcess.spawn);

    await expect(
      latestVersion('some-package', {
        variables: { PATH: '/bin' },
        homeDirectory: '/home/user',
        temporaryDirectory: os.tmpdir(),
      }),
    ).resolves.toBe('1.2.3');

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      'npm',
      ['--global', '--loglevel=error', '--fetch-retries=0', 'view', 'some-package', 'version'],
      { cwd: expect.any(String), env: { PATH: '/bin' } },
    );
    const { cwd } = spawn.mock.calls[0][2];
    expect(cwd).not.toBe(process.cwd());
    expect(content).toEqual([]);
    expect(fs.existsSync(cwd as string)).toBe(false);
  });

  it('should reject with the error of npm', async () => {
    await expect(run('echo "npm error code E404" >&2; exit 1')).rejects.toThrow(
      'Error while retrieving the version:npm error code E404',
    );
  });

  it('should leave no timer behind when npm cannot be started', async () => {
    const setTimer = jest.spyOn(global, 'setTimeout');
    const clearTimer = jest.spyOn(global, 'clearTimeout');

    await expect(run()).rejects.toThrow('ENOENT');

    const index = setTimer.mock.calls.findIndex(([, delay]) => delay === 15_000);
    expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[index].value);
  });

  it('should stop waiting after 15 seconds, even for a program started by npm', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    const spawn = jest.spyOn(childProcess, 'spawn');

    const refusal = run('/bin/sh -c "echo started; /bin/sleep 3"; echo 1.2.3').catch(
      error => error,
    );

    while (!spawn.mock.results.length) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(setImmediate);
    }

    await once(spawn.mock.results[0].value.stdout, 'data');
    jest.advanceTimersByTime(15_000);

    expect((await refusal).message).toContain('npm did not answer in time');
    const npm = spawn.mock.results[0].value;
    expect(npm.killed).toBe(true);
    expect([npm.stdout.destroyed, npm.stderr.destroyed]).toEqual([true, true]);
  });
});
