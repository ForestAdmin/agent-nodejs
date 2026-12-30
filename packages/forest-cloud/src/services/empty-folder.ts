import { mkdtemp, rm } from 'fs/promises';
import path from 'path';

import { BusinessError } from '../errors';

/** Runs a program out of the project, whose files (.env, .npmrc) would change what it does. */
export default async function runInEmptyFolder<Result>(
  temporaryDirectory: string,
  run: (folder: string) => Promise<Result>,
): Promise<Result> {
  let folder: string;

  try {
    folder = await mkdtemp(path.join(temporaryDirectory, 'forest-cloud-'));
  } catch (error) {
    throw new BusinessError(
      `Could not create a temporary folder in ${temporaryDirectory}: ${error.message}`,
    );
  }

  try {
    return await run(folder);
  } finally {
    // An empty folder left behind must not hide the result: Windows keeps the ones still in use
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
