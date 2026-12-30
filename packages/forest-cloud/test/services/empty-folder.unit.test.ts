import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';

import { BusinessError } from '../../src/errors';
import runInEmptyFolder from '../../src/services/empty-folder';

describe('runInEmptyFolder', () => {
  let parent: string;

  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'forest-cloud-parent-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(parent, { recursive: true });
  });

  it('should return the result, then remove the folder', async () => {
    const result = await runInEmptyFolder(parent, async folder => {
      expect(path.dirname(folder)).toBe(parent);

      return fs.readdirSync(folder);
    });

    expect(result).toEqual([]);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('should keep the result when the folder cannot be removed', async () => {
    jest.spyOn(fsPromises, 'rm').mockRejectedValue(new Error('EBUSY'));

    await expect(runInEmptyFolder(parent, async () => 'done')).resolves.toBe('done');
  });

  it('should name the temporary folder that cannot be used', async () => {
    const run = jest.fn();
    const missing = path.join(parent, 'missing');

    const refusal = runInEmptyFolder(missing, run);

    await expect(refusal).rejects.toThrow(BusinessError);
    await expect(refusal).rejects.toThrow(`Could not create a temporary folder in ${missing}`);
    expect(run).not.toHaveBeenCalled();
  });
});
