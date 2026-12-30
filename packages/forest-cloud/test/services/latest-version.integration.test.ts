import os from 'os';

import latestVersion from '../../src/services/latest-version';

describe('Services > Internal > latestVersion', () => {
  const userEnvironment = {
    variables: process.env,
    homeDirectory: os.homedir(),
    temporaryDirectory: os.tmpdir(),
  };

  describe('When the package exists', () => {
    it('should return a valid version number', async () => {
      const version = await latestVersion('@forestadmin/agent', userEnvironment);

      expect(version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    }, 30_000);
  });

  describe('When the package does not exist', () => {
    it('should throw an error', async () => {
      await expect(latestVersion('@forestadmin/does-not-exist', userEnvironment)).rejects.toThrow(
        'Error while retrieving the version:npm error code E404',
      );
    }, 30_000);
  });
});
