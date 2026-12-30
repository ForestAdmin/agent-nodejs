import fs from 'fs';
import os from 'os';
import path from 'path';

import buildCommands from '../src/build-commands';

jest.mock('../src/build-commands', () => jest.fn(() => ({ parseAsync: jest.fn() })));

describe('command', () => {
  const initialFolder = process.cwd();
  const initialEnv = process.env;
  let folder: string;

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-'));
    process.env = { ...initialEnv, FOREST_URL: 'https://from.shell' };
    delete process.env.HOME;
    delete process.env.TMPDIR;
    delete process.env.SSL_CERT_FILE;
    delete process.env.SSL_CERT_DIR;
    jest.spyOn(os, 'homedir').mockImplementation(() => process.env.HOME ?? '/home/user');
    jest.spyOn(os, 'tmpdir').mockImplementation(() => process.env.TMPDIR ?? '/tmp');
    process.chdir(folder);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(initialFolder);
    process.env = initialEnv;
    fs.rmSync(folder, { recursive: true });
  });

  it('should not present the variables of the .env file as variables of the user', () => {
    fs.writeFileSync(
      '.env',
      'FOREST_SERVER_URL=https://from.project\nHOME=/project\nTMPDIR=/project',
    );

    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      require('../src/command');
    });

    expect(process.env.FOREST_SERVER_URL).toBe('https://from.project');
    const [{ variables, homeDirectory, temporaryDirectory }] =
      jest.mocked(buildCommands).mock.calls[0];
    expect(variables).not.toHaveProperty('FOREST_SERVER_URL');
    expect(variables.FOREST_URL).toBe('https://from.shell');
    expect(homeDirectory).toBe('/home/user');
    expect(temporaryDirectory).toBe('/tmp');
  });

  it.each(['SSL_CERT_FILE', 'SSL_CERT_DIR'])(
    'should only keep %s when the shell sets it',
    variable => {
      const load = () =>
        jest.isolateModules(() => {
          // eslint-disable-next-line global-require
          require('../src/command');
        });
      fs.writeFileSync('.env', `${variable}=/from/project`);

      load();
      expect(process.env).not.toHaveProperty(variable);

      process.env[variable] = '/from/shell';
      load();
      expect(process.env[variable]).toBe('/from/shell');
    },
  );
});
