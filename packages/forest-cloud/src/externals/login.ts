import type { Logger } from '../types';

import { exec } from 'child_process';

export default async function login(
  logger: Logger,
  serverUrl: string,
  userVariables: NodeJS.ProcessEnv,
) {
  return new Promise<void>((resolve, reject) => {
    let hasLoginSuccess = false;
    const pathForest = require.resolve('forest-cli/bin/run');
    const subProcess = exec(`node ${pathForest} login`, {
      // forest-cli loads the .env file itself and reads FOREST_URL first:
      // both variables are set so that it uses the server that was checked
      env: { ...userVariables, FOREST_URL: serverUrl, FOREST_SERVER_URL: serverUrl },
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
