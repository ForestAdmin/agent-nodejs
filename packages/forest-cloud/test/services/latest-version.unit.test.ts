import childProcess from 'child_process';
import EventEmitter from 'events';

import latestVersion from '../../src/services/latest-version';

describe('latestVersion', () => {
  const mockNpm = () => {
    const npm = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const spawn = jest
      .spyOn(childProcess, 'spawn')
      .mockReturnValue(npm as unknown as ReturnType<typeof childProcess.spawn>);

    return { npm, spawn };
  };

  afterEach(() => jest.restoreAllMocks());

  it('should run npm once, with the variables of the user and a time limit', async () => {
    const { npm, spawn } = mockNpm();

    const version = latestVersion('@forestadmin/forest-cloud', { PATH: '/bin' });
    npm.stdout.emit('data', '1.2.3\n');
    npm.emit('close', 0);

    await expect(version).resolves.toBe('1.2.3');
    expect(spawn).toHaveBeenCalledWith(
      'npm',
      ['--loglevel=error', '--fetch-retries=0', 'view', '@forestadmin/forest-cloud', 'version'],
      { env: { PATH: '/bin' }, timeout: 15_000 },
    );
  });

  it('should reject when npm is stopped by the time limit', async () => {
    const { npm } = mockNpm();

    const version = latestVersion('@forestadmin/forest-cloud', { PATH: '/bin' });
    npm.emit('close', null, 'SIGTERM');

    await expect(version).rejects.toThrow('Error while retrieving the version');
  });
});
