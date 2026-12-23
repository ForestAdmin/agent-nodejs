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

  it.each([
    ['another one', { label: 'b', owner: null }, null],
    ['the same one edited', { label: 'a', note: 'n', owner: null }, 'eve'],
  ])('should tell whether the only element sent without its id is %s', (_name, sent, owner) => {
    expect(
      restoreHiddenKeys(
        [{ _id: 1, label: 'a', owner: 'eve' }],
        [{ _id: 1, label: 'a', owner: null }],
        [sent],
      ),
    ).toEqual([{ ...sent, owner }]);
  });

  it('should follow an element sent without its id that shares what every other holds', () => {
    const stored = ['eve', 'bob', 'ann'].map((owner, index) => ({
      _id: index + 1,
      label: `l${index}`,
      status: 'open',
      owner,
    }));
    const sent = ['new', 'other', 'l2'].map(label => ({ label, status: 'open', owner: null }));

    expect(
      restoreHiddenKeys(
        stored,
        stored.map(element => ({ ...element, owner: null })),
        sent,
      ),
    ).toEqual([
      { ...sent[0], owner: 'eve' },
      { ...sent[1], owner: 'bob' },
      { ...sent[2], owner: 'ann' },
    ]);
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

  describe('among elements alike', () => {
    const rowsOf = (text: string) =>
      text
        .split(' ')
        .filter(Boolean)
        .map(row => {
          const [label, owner = null] = row.split('/');

          return { label, owner };
        });

    const restore = (before: string, sent: string) => {
      const stored = rowsOf(before);

      return (
        restoreHiddenKeys(
          stored,
          stored.map(row => ({ ...row, owner: null })),
          rowsOf(sent),
        ) as Array<{ label: string; owner: string | null }>
      ).map(({ label, owner }) => (owner ? `${label}/${owner}` : label));
    };

    it.each([
      ['one removed and one added', 'same/A u/B same/C', 'u same new', 'u/B same/C new'],
      ['one of several in a row removed', 'same/A same/C u/B', 'same u new', 'same u/B new'],
      ['one of several in a row removed only', 'same/A same/C u/B', 'same u', 'same u/B'],
      ['one of several holding the same key removed', 'same/A same/A u/B', 'same u', 'same/A u/B'],
      ['another one moved', 'same/A u/B same/C v/D', 'same same v u', 'same/A same/C v/D u/B'],
      ['one moved past others', 'same/A u/B same/C v/D', 'u same v same', 'u/B same/C v/D same'],
      ['one edited in place', 'same/A same/B same/C', 'same new same', 'same/A new/B same/C'],
      ['one added alike', 'same/A u/B', 'same u same', 'same/A u/B same'],
      ['one moved past others holding the same key', 'x/A x/A u/B', 'x u x', 'x/A u/B x/A'],
      ['one repeated', 'x/A u/B', 'x x u', 'x/A x u/B'],
      ['one removed, another repeated', 'x/A u/B x/C', 'u x x', 'u/B x x'],
      ['one edited to read as the next', 'x/A y/B', 'y y', 'y/A y/B'],
      ['one edited to read as the one before', 'x/A y/B y/C', 'x x y', 'x/A x/B y/C'],
      ['one edited to read as the last', 'x/A y/B x/C', 'y y x', 'y/A y/B x/C'],
      [
        'one removed, another edited to read as it',
        'x/A x/A b/Q y/C c/R',
        'x b x c',
        'x/A b/Q x/C c/R',
      ],
      ['one added, the next edited to read as the last', 'y/C w/B', 'n w w', 'n w w'],
      ['one repeated, another edited to read as the last', 'x/B v/C u/A', 'x x u u', 'x x u u'],
    ])('should follow those the request tells apart: %s', (_name, before, sent, expected) => {
      expect(restore(before, sent)).toEqual(expected.split(' '));
    });

    it('should never put a key back on another one when a block moves in a long list', () => {
      const stored = Array.from({ length: 2500 }, (_, index) => ({
        label: index % 2 ? 'same' : `l${index}`,
        owner: `o${index}`,
      }));
      const hidden = (row: object) => ({ ...row, owner: null });
      const moved = [...stored.slice(401, 2400), ...stored.slice(2401), ...stored.slice(0, 401)];

      const restored = restoreHiddenKeys(
        stored,
        stored.map(hidden),
        moved.map(hidden),
      ) as typeof stored;

      restored.forEach(({ owner }, at) => expect([null, moved[at].owner]).toContain(owner));
      expect(restored.filter(({ owner }) => !owner).length).toBeLessThan(420);
    });
  });

  describe('in a long list', () => {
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
    [
      'message, as PostgreSQL writes it,',
      () => new BusinessError('Refused for {"2026-01-02 03:04:05.678+00"}'),
    ],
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
    ['a binary, in base64', Buffer.from('0aff', 'hex'), 'data:image/png;base64,Cv8='],
    ['a text, as JSON', 'a"b', JSON.stringify({ key: 'a"b' })],
  ])('should not name %s', async (_name, key, text) => {
    const save = () => Promise.reject(new Error(`Refused ${text} here`));

    await expect(
      saveWithoutNamingHiddenKeys({ files: [key] }, { files: [] }, save),
    ).rejects.toThrow('The value of "files" could not be saved.');
  });
});
