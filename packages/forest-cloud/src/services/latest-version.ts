import childProcess from 'child_process';

// The commands wait for npm without any message. Its own --fetch-timeout does not cover the
// connection, so a network that drops the packets would block them for minutes.
const TIMEOUT_IN_MS = 15_000;

export default async function latestVersion(
  packageName: string,
  userVariables: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdOut = '';
    let stdErr = '';

    const result = childProcess.spawn(
      'npm',
      ['--loglevel=error', '--fetch-retries=0', 'view', packageName, 'version'],
      { env: userVariables, timeout: TIMEOUT_IN_MS },
    );

    result.on('error', reject);
    result.stderr.on('data', d => {
      stdErr += d.toString();
    });
    result.stdout.on('data', d => {
      stdOut += d.toString();
    });

    result.once('close', code => {
      // the code is null when npm was stopped by the timeout
      if (code === 0) {
        resolve(stdOut.trim());
      } else {
        reject(new Error(`Error while retrieving the version:${stdErr.trim()}`));
      }
    });
  });
}
