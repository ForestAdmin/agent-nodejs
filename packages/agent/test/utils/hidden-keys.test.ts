/* eslint-disable max-classes-per-file */
import { BusinessError } from '@forestadmin/datasource-toolkit';

import { restoreHiddenKeys, saveWithoutNamingHiddenKeys } from '../../src/utils/hidden-keys';

describe('hidden keys', () => {
  it('should put back a key held by an instance of a class', () => {
    class Item {
      constructor(readonly owner: string) {}
    }

    expect(
      restoreHiddenKeys(
        { item: new Item('eve') },
        { item: { owner: null } },
        { item: { owner: null } },
      ),
    ).toEqual({ item: { owner: 'eve' } });
  });

  it('should put back the entry of a map named as a property every object has', () => {
    expect(
      restoreHiddenKeys(
        { roles: { constructor: 'eve', toString: 'ann' } },
        { roles: { constructor: null, toString: 'ann' } },
        { roles: { other: 'carl' } },
      ),
    ).toEqual({ roles: { constructor: 'eve', other: 'carl' } });
  });

  it('should follow the only element left with the same fields filled', () => {
    const stored = [
      { label: 'a', note: null, owner: 'eve' },
      { label: 'b', note: 'n', owner: 'bob' },
    ];

    expect(
      restoreHiddenKeys(
        stored,
        stored.map(element => ({ ...element, owner: null })),
        [{ label: 'edited', note: 'other', owner: null }],
      ),
    ).toEqual([{ label: 'edited', note: 'other', owner: 'bob' }]);
  });

  it('should follow elements in their order when one alike was added before them', () => {
    const [first, second] = [
      { label: 'a', owner: 'eve' },
      { label: 'b', owner: 'bob' },
    ];
    const [one, two] = [first, second].map(element => ({ ...element, owner: null }));

    expect(restoreHiddenKeys([first, second], [one, two], [two, one, two])).toEqual([
      two,
      first,
      second,
    ]);
  });

  describe('in a list too long for every element to be compared with every other', () => {
    const hidden = (element: object) => ({ ...element, owner: null });
    // Every other one has the same label.
    const stored = Array.from({ length: 2500 }, (_, index) => ({
      label: index % 2 ? 'same' : `l${index}`,
      owner: `o${index}`,
    }));
    const restore = (sent: object[]) =>
      restoreHiddenKeys(stored, stored.map(hidden), sent) as typeof stored;

    it.each([
      ['removed far apart', [1, 2401], []],
      ['removed first and last', [0, 2499], []],
      ['removed, others being added', [1, 700, 2401], [3, 1500]],
    ])('should follow the elements around those %s', (_name, removed, added) => {
      const expected: object[] = stored.filter((_, index) => !removed.includes(index));
      added.forEach(at => expected.splice(at, 0, { label: `new${at}`, owner: null }));

      expect(restore(expected.map(hidden))).toEqual(expected);
    });

    it('should follow those before and after all that changed, however much did', () => {
      const alike = (length: number, owner: string) =>
        Array.from({ length }, (_, index) => ({ label: 'same', owner: `${owner}${index}` }));
      const distinct = (length: number, label: string) =>
        Array.from({ length }, (_, index) => ({ label: `${label}${index}`, owner: null }));
      const [start, end] = [alike(1500, 's'), alike(1500, 'e')];
      const long = [...start, ...distinct(1000, 'old'), ...end];
      const expected = [...start, ...distinct(1050, 'new'), ...end];

      expect(restoreHiddenKeys(long, long.map(hidden), expected.map(hidden))).toEqual(expected);
    });

    it('should put back only the keys of the elements the request tells apart', () => {
      const moved = [...stored].reverse().slice(1);
      const restored = restore(moved.map(hidden));

      expect(restored.filter(({ label }) => label !== 'same')).toEqual(
        moved.filter(({ label }) => label !== 'same'),
      );
      restored.forEach(({ owner }, at) => expect([null, moved[at].owner]).toContain(owner));
    });
  });

  it('should tell apart elements whose names hold what separates them', () => {
    const [one, two] = [
      { 'a:1,b': 2, owner: 'eve' },
      { a: 1, b: 2, owner: 'bob' },
    ];
    const hidden = (element: object) => ({ ...element, owner: null });

    expect(
      restoreHiddenKeys([one, two], [hidden(one), hidden(two)], [hidden(two), hidden(one)]),
    ).toEqual([two, one]);
  });

  it('should not pass for the error of a library it no longer holds the details of', async () => {
    class DriverError extends Error {
      override readonly name = 'DriverError';
      readonly details = ['eve'];
    }

    const error = new DriverError('Duplicate eve');
    const thrown = await saveWithoutNamingHiddenKeys({ owner: 'eve' }, { owner: null }, () =>
      Promise.reject(error),
    ).catch(rewritten => rewritten);

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(DriverError);
    expect(thrown).toMatchObject({ name: 'Error', cause: error });
  });

  it.each([
    ['message', (key: Date) => new BusinessError(`Refused for ${key.toISOString()}`)],
    ['data', (key: Date) => new BusinessError('Refused', { key })],
  ])('should not name in its %s a key that is a date', async (_part, errorOn) => {
    const key = new Date('2026-01-02T03:04:05.678Z');

    await expect(
      saveWithoutNamingHiddenKeys({ keys: [key] }, { keys: [] }, () =>
        Promise.reject(errorOn(key)),
      ),
    ).rejects.toMatchObject({ message: expect.not.stringContaining('2026'), data: undefined });
  });

  it('should not read the data of an error that computes it', async () => {
    class ComputedError extends BusinessError {
      private readonly own = { key: 'eve' };
    }

    Object.defineProperty(ComputedError.prototype, 'data', {
      configurable: true,
      get() {
        return this.own.key;
      },
      set() {},
    });

    const thrown = await saveWithoutNamingHiddenKeys({ owner: 'eve' }, { owner: null }, () =>
      Promise.reject(new ComputedError('Refused eve')),
    ).catch(rewritten => rewritten);

    expect(thrown).toBeInstanceOf(ComputedError);
    expect(thrown.data).toBeUndefined();
  });

  it.each([
    ['a data URI', 'data:image/png;base64,Cv8=', 'data:image/png;base64,Cv8='],
    ['a data URI, in hexadecimal', 'data:image/png;base64,Cv8=', '0aff'],
    ['a binary', Buffer.from('0aff', 'hex'), '0aff'],
  ])('should not name %s', async (_name, key, text) => {
    const save = () => Promise.reject(new Error(`Refused ${text} here`));

    await expect(
      saveWithoutNamingHiddenKeys({ files: [key] }, { files: [] }, save),
    ).rejects.toThrow('The value of "files" could not be saved.');
  });
});
