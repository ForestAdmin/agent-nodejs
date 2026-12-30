import type { MakeCommands } from '../types';
import type { Command } from 'commander';

import actionRunner from '../dialogs/action-runner';
import checkLatestVersion from '../dialogs/check-latest-version';

export default (program: Command, context: MakeCommands) => {
  const {
    logger,
    getCurrentVersion,
    getLatestVersion,
    getEnvironmentVariables,
    login,
    serverTrust,
  } = context;
  const { spinner } = logger;
  program
    .command('login')
    .description('Login to your project')
    .action(
      actionRunner(spinner, async () => {
        await checkLatestVersion(spinner, getCurrentVersion(), getLatestVersion);

        spinner.start('Logging in');
        const vars = await getEnvironmentVariables();
        await serverTrust.ensureTrusted({ FOREST_SERVER_URL: vars.FOREST_SERVER_URL });
        spinner.stop();
        await login(vars);
        spinner.succeed('You are now logged in');
      }),
    );
};
