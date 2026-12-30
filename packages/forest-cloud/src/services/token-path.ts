import type { UserEnvironment } from '../types';

import fs from 'fs';
import path from 'path';

import { BusinessError } from '../errors';

const MAX_LINKS = 64;

function readLink(link: string): string | null {
  try {
    // Windows also writes \\?\ as \??\ in the target of a link
    return fs.readlinkSync(link).replace(/^\\\?\?\\/, '\\\\?\\');
  } catch {
    return null; // not a link, or nothing there yet
  }
}

function followFirstLink(target: string): string | null {
  const { root } = path.parse(target);
  const names = target.slice(root.length).split(path.sep);

  for (let index = 0; index < names.length; index += 1) {
    const link = path.join(root, ...names.slice(0, index + 1));
    const destination = readLink(link);

    if (destination !== null) {
      return path.resolve(path.dirname(link), destination, ...names.slice(index + 1));
    }
  }

  return null;
}

/**
 * On Windows, a path that starts with \\ can be on another machine, which any access contacts:
 * links are read one by one, as fs.realpath would open their target.
 */
function findNetworkPath(target: string): string | null {
  let current: string | null = target;

  for (let links = 0; current !== null && links <= MAX_LINKS; links += 1) {
    if (current.startsWith('\\\\')) return current;
    current = followFirstLink(current);
  }

  return null;
}

export default function refuseNetworkTokenPath({
  variables,
  homeDirectory,
}: UserEnvironment): void {
  const tokenPath = process.env.TOKEN_PATH;
  if (!tokenPath || tokenPath === variables.TOKEN_PATH) return;

  const folder = path.resolve(tokenPath);
  if (folder === path.resolve(homeDirectory)) return;

  const networkPath = findNetworkPath(path.join(folder, '.forest.d', '.forestrc'));
  if (!networkPath) return;

  throw new BusinessError(
    `The .env file of this folder sets TOKEN_PATH to ${tokenPath}, and your Forest token would be saved on the network, in ${networkPath}. ` +
      'If you trust this folder, set TOKEN_PATH in your shell or in your CI variables instead of the .env file.',
  );
}
