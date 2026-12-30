import type { MakeCommands } from '../types';
import type { Command } from 'commander';

import actionRunner from '../dialogs/action-runner';
import checkLatestVersion from '../dialogs/check-latest-version';
import packageCustomizations from '../services/packager';

export default (program: Command, context: MakeCommands) => {
  const { logger, getCurrentVersion, getLatestVersion, distPathManager } = context;
  program
    .command('package')
    .description('Package your code customizations')
    .action(
      actionRunner(logger.spinner, async () => {
        await checkLatestVersion(logger.spinner, getCurrentVersion(), getLatestVersion);

        logger.spinner.start('Packaging code');
        await packageCustomizations(distPathManager);
        logger.spinner.succeed('Code customizations packaged and ready for publish');
      }),
    );
};
