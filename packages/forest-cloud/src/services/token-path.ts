import type { UserEnvironment } from '../types';

import path from 'path';

import { BusinessError } from '../errors';

/** On Windows, reading or writing a path that starts with \\ can contact another machine. */
export default function refuseNetworkTokenPath({
  variables,
  homeDirectory,
}: UserEnvironment): void {
  const tokenPath = process.env.TOKEN_PATH;
  if (!tokenPath || tokenPath === variables.TOKEN_PATH) return;

  const folder = path.resolve(tokenPath);
  if (!folder.startsWith('\\\\') || folder === path.resolve(homeDirectory)) return;

  throw new BusinessError(
    `The .env file of this folder sets TOKEN_PATH to the network folder ${folder}, and your Forest token would be saved there. ` +
      'If you trust this folder, set TOKEN_PATH in your shell or in your CI variables instead of the .env file.',
  );
}
