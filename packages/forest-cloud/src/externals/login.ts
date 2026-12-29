import type { Logger, LoginVariables } from '../types';

import { exec } from 'child_process';
import path from 'path';

export default async function login(
  logger: Logger,
  variables: LoginVariables,
  userVariables: NodeJS.ProcessEnv,
) {
  return new Promise<void>((resolve, reject) => {
    let hasLoginSuccess = false;
    const pathForest = require.resolve('forest-cli/bin/run');
    const subProcess = exec(`node ${pathForest} login`, {
      // forest-cli loads the .env file of its working folder: it must not be the project
      cwd: path.dirname(pathForest),
      env: {
        ...userVariables,
        // forest-cli reads FOREST_URL first
        FOREST_URL: variables.FOREST_SERVER_URL,
        FOREST_SERVER_URL: variables.FOREST_SERVER_URL,
        TOKEN_PATH: path.resolve(variables.TOKEN_PATH),
        NODE_TLS_REJECT_UNAUTHORIZED: variables.NODE_TLS_REJECT_UNAUTHORIZED,
      },
    });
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
