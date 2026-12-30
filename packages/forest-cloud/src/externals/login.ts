import type { Logger, LoginVariables } from '../types';

import { exec } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

function runForestCliLogin(logger: Logger, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let hasLoginSuccess = false;
    const pathForest = require.resolve('forest-cli/bin/run');
    const subProcess = exec(`node ${pathForest} login`, { cwd, env });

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
  userVariables: NodeJS.ProcessEnv,
) {
  // forest-cli loads the .env file of its working folder, so it gets an empty one. The folder of
  // its package would not do: with Yarn Plug'n'Play, it is inside a zip archive.
  const emptyFolder = await mkdtemp(path.join(tmpdir(), 'forest-cloud-login-'));

  try {
    await runForestCliLogin(logger, emptyFolder, {
      ...userVariables,
      // forest-cli reads FOREST_URL first
      FOREST_URL: variables.FOREST_SERVER_URL,
      FOREST_SERVER_URL: variables.FOREST_SERVER_URL,
      TOKEN_PATH: path.resolve(variables.TOKEN_PATH),
      NODE_TLS_REJECT_UNAUTHORIZED: variables.NODE_TLS_REJECT_UNAUTHORIZED,
    });
  } finally {
    await rm(emptyFolder, { recursive: true, force: true });
  }
}
