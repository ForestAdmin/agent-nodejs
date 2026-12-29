import childProcess from 'child_process';
import EventEmitter from 'events';

import latestVersion from '../../src/services/latest-version';

describe('latestVersion', () => {
  afterEach(() => jest.restoreAllMocks());

  it('should run npm with the variables of the user', async () => {
    const npm = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const spawn = jest
      .spyOn(childProcess, 'spawn')
      .mockReturnValue(npm as unknown as ReturnType<typeof childProcess.spawn>);

    const version = latestVersion('@forestadmin/forest-cloud', { PATH: '/bin' });
    npm.stdout.emit('data', '1.2.3\n');
    npm.emit('close', 0);

    await expect(version).resolves.toBe('1.2.3');
    expect(spawn).toHaveBeenCalledWith(
      'npm',
      ['--loglevel=error', 'view', '@forestadmin/forest-cloud', 'version'],
      { env: { PATH: '/bin' } },
    );
  });
});
