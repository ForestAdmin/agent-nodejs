import type { UserEnvironment } from '../types';

import fs from 'fs';
import path from 'path';

import { BusinessError } from '../errors';

const MAX_LINKS = 64;

/** The files that a login reads or writes in the token folder. */
const TOKEN_FILES = [path.join('.forest.d', '.forestrc'), '.forestrc'];

/**
 * On Windows, a path that starts with two slashes can be on another machine, unless it names a
 * drive. Both the written and the resolved path are checked: path.resolve makes \\server a local
 * folder, Windows does not, and a relative path can lead to a share.
 */
function isRemote(anyPath: string): boolean {
  const normalized = anyPath.replace(/\//g, '\\');

  return /^\\(\\|\?\?\\)/.test(normalized) && !/^\\\\[?.]\\[a-z]:(\\|$)/i.test(normalized);
}

function readLink(link: string): string | null {
  try {
    return fs.readlinkSync(link);
  } catch {
    return null; // not a link, or nothing there yet
  }
}

function findFirstLink(target: string) {
  const { root } = path.parse(target);
  const names = target.slice(root.length).split(path.sep);

  for (let index = 0; index < names.length; index += 1) {
    const link = path.join(root, ...names.slice(0, index + 1));
    const destination = readLink(link);

    if (destination !== null) {
      return { folder: path.dirname(link), destination, rest: names.slice(index + 1) };
    }
  }

  return null;
}

/** Links are read one by one: fs.realpath would contact the other machine. */
function findRemotePath(target: string): string | null {
  let current = target;

  for (let links = 0; links <= MAX_LINKS; links += 1) {
    if (isRemote(current)) return current;

    const link = findFirstLink(current);
    if (!link) return null;
    if (isRemote(link.destination)) return link.destination;

    current = path.resolve(link.folder, link.destination, ...link.rest);
  }

  return current;
}

export default function refuseNetworkTokenPath({
  variables,
  homeDirectory,
}: UserEnvironment): void {
  const tokenPath = process.env.TOKEN_PATH;
  if (path.sep !== '\\' || !tokenPath || tokenPath === variables.TOKEN_PATH) return;

  const folder = path.resolve(tokenPath);
  if (folder === path.resolve(homeDirectory)) return;

  const remotePath = isRemote(tokenPath)
    ? tokenPath
    : TOKEN_FILES.map(file => findRemotePath(path.join(folder, file))).find(Boolean);
  if (!remotePath) return;

  throw new BusinessError(
    `The .env file of this folder sets TOKEN_PATH to ${tokenPath}, and your Forest token could be saved on another machine, in ${remotePath}. ` +
      'If you trust this folder, set TOKEN_PATH in your shell or in your CI variables instead of the .env file.',
  );
}
