import type { UserEnvironment } from '../types';

import childProcess from 'child_process';

import runInEmptyFolder from './empty-folder';

// The commands wait for npm without any message. Its own --fetch-timeout does not cover the
// connection, so a network that drops the packets would block them for minutes.
const TIMEOUT_IN_MS = 15_000;

function runNpmView(packageName: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdOut = '';
    let stdErr = '';

    const npm = childProcess.spawn(
      'npm',
      // npm also reads the configuration of the parent folders, except with --global
      ['--global', '--loglevel=error', '--fetch-retries=0', 'view', packageName, 'version'],
      { cwd, env },
    );

    // The timeout option of spawn would keep the command open when npm cannot be started
    const timer = setTimeout(() => {
      npm.kill();
      // When npm is a wrapper, the program it started still holds the outputs
      npm.stdout.destroy();
      npm.stderr.destroy();
      reject(new Error('Error while retrieving the version: npm did not answer in time'));
    }, TIMEOUT_IN_MS);

    npm.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    npm.stderr.on('data', d => {
      stdErr += d.toString();
    });
    npm.stdout.on('data', d => {
      stdOut += d.toString();
    });

    npm.once('close', code => {
      clearTimeout(timer);

      if (code === 0) {
        resolve(stdOut.trim());
      } else {
        reject(new Error(`Error while retrieving the version:${stdErr.trim()}`));
      }
    });
  });
}

export default async function latestVersion(
  packageName: string,
  { variables, temporaryDirectory }: UserEnvironment,
): Promise<string> {
  return runInEmptyFolder(temporaryDirectory, folder => runNpmView(packageName, folder, variables));
}
