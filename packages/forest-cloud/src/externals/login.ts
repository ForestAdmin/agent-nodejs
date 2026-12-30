import type { Logger, LoginVariables, UserEnvironment } from '../types';

import { execFile } from 'child_process';
import path from 'path';

import runInEmptyFolder from '../services/empty-folder';

function runForestCliLogin(logger: Logger, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let hasLoginSuccess = false;
    const pathForest = require.resolve('forest-cli/bin/run');
    const subProcess = execFile(process.execPath, [pathForest, 'login'], { cwd, env });

    subProcess.on('error', reject);

    subProcess.stderr.on('data', data => {
      logger.write(data, 'stderr');
    });

    subProcess.stdout.on('data', data => {
      if (data.includes('Login successful')) hasLoginSuccess = true;
      logger.write(data, 'stdout');
    });

    subProcess.on('close', () => {
      if (!hasLoginSuccess) return reject(new Error('Login failed'));
      resolve();
    });
  });
}

export default async function login(
  logger: Logger,
  variables: LoginVariables,
  { variables: userVariables, temporaryDirectory }: UserEnvironment,
) {
  await runInEmptyFolder(temporaryDirectory, folder =>
    runForestCliLogin(logger, folder, {
      ...userVariables,
      // forest-cli reads FOREST_URL first
      FOREST_URL: variables.FOREST_SERVER_URL,
      FOREST_SERVER_URL: variables.FOREST_SERVER_URL,
      TOKEN_PATH: path.resolve(variables.TOKEN_PATH),
      NODE_TLS_REJECT_UNAUTHORIZED: variables.NODE_TLS_REJECT_UNAUTHORIZED,
    }),
  );
}
