/* eslint-disable max-classes-per-file */
import type { ColumnType } from '@forestadmin/datasource-toolkit';

import { BusinessError, ValidationError } from '@forestadmin/datasource-toolkit';

import { restoreHiddenKeys, saveWithoutNamingHiddenKeys } from '../../src/utils/hidden-keys';

type Row = Record<string, unknown>;

describe('hidden keys', () => {
  it('should put back a key held by an instance of a class', () => {
    class Item {
      constructor(readonly owner: string) {}
    }

    expect(
      restoreHiddenKeys(
        'column',
        { item: new Item('eve') },
        { item: { owner: null } },
        { item: { owner: null } },
      ),
    ).toEqual({ item: { owner: 'eve' } });
  });

  it('should put back the entry of a map named as a property every object has', () => {
    expect(
      restoreHiddenKeys(
        'column',
        { roles: { constructor: 'eve', toString: 'ann' } },
        { roles: { constructor: null, toString: 'ann' } },
        { roles: { other: 'carl' } },
      ),
    ).toEqual({ roles: { constructor: 'eve', other: 'carl' } });
  });

  describe('in a list whose elements have no id', () => {
    // Each row is label/owner, the owner being hidden, or label:owner when it is shown.
    const rowsOf = (text: string) =>
      text
        .split(' ')
        .filter(Boolean)
        .map(row => {
          const [, label, separator, owner = null] = row.match(/^(\w+)([/:])?(\w+)?$/);

          return { row: { label, owner }, isHidden: separator === '/' };
        });

    const restore = (before: string, sent: string) => {
      const rows = rowsOf(before);

      return restoreHiddenKeys(
        'lines',
        rows.map(({ row }) => row),
        rows.map(({ row, isHidden }) => (isHidden ? { ...row, owner: null } : row)),
        rowsOf(sent).map(({ row }) => row),
      );
    };

    it.each([
      ['one edited', 'a/A b/B c/C', 'a new c', 'a:A new:B c:C'],
      ['the only one edited', 'a/A', 'new', 'new:A'],
      ['one edited to read as another', 'a/A b/B', 'b b', 'b:A b:B'],
      ['one given another key', 'a/A b/B', 'a b:C', 'a:A b:C'],
      ['some added', 'a/A b/B', 'new a other b', 'new a:A other b:B'],
      ['one repeated', 'a/A b/B', 'a a b', 'a:A a b:B'],
      ['all moved', 'a/A b/B c/C', 'c a b', 'c:C a:A b:B'],
      ['some removed', 'a/A b/B c/C', 'b', 'b:B'],
      ['all removed', 'a/A b/B', '', ''],
      ['one removed, the others moved', 'a/A b/B c/C', 'c a', 'c:C a:A'],
      ['shown ones removed, others added', 'a/A b:B', 'new a other', 'new a:A other'],
      ['one removed, one alike being shown', 'x/A x:B', 'x:B', 'x:B'],
      ['the shown one removed, one alike being hidden', 'x/A x:B', 'x', 'x:A'],
      ['one of several alike holding the same key removed', 'x/A x/A b/B', 'x b', 'x:A b:B'],
      ['one alike removed, its place telling which', 'x/A b/B x/C', 'b x', 'b:B x:C'],
      ['all those alike removed', 'x/A x/C b/B', 'b', 'b:B'],
      ['another removed, those alike left', 'x/A x/C b/B', 'x x', 'x:A x:C'],
    ])('should keep the keys of each: %s', (_name, before, sent, expected) => {
      expect(restore(before, sent)).toEqual(rowsOf(expected).map(({ row }) => row));
    });

    it.each([
      ['two edited', 'a/A b/B', 'new other'],
      ['one removed, another edited', 'a/A b/B', 'new'],
      ['one removed, one added', 'a/A b/B c/C', 'b c new'],
      ['one edited, one added', 'a/A b/B', 'new b other'],
    ])('should refuse several changes that do not tell which is which: %s', (_n, before, sent) => {
      expect(() => restore(before, sent)).toThrow(
        new ValidationError(
          'Your changes to "lines" were not saved, because there are too many at once or ' +
            'someone else changed the list. Reload the page, then make one change at a time: edit, ' +
            'add or remove a row, and save before the next change.',
        ),
      );
    });

    it.each([
      ['holding different keys', 'x/A x/C b/B', 'x b'],
      ['one of them holding none', 'x/A x b/B', 'x b'],
      ['the others having moved', 'x/A b/B c/C x/D', 'c x b'],
    ])('should refuse to remove one that reads as another: %s', (_name, before, sent) => {
      expect(() => restore(before, sent)).toThrow(
        /^The row was not removed from "lines", because another row looks the same .* Reload the page/,
      );
    });

    it('should ignore the ids and the empty properties a client leaves out', () => {
      const stored = [
        { _id: 1, label: 'a', owner: 'eve' },
        { _id: 2, label: 'b', owner: 'bob' },
        { _id: 3, label: 'b', owner: 'bob' },
      ];

      expect(
        restoreHiddenKeys(
          'lines',
          stored,
          stored.map(row => ({ ...row, owner: null })),
          [{ label: 'b' }, { label: 'a' }],
        ),
      ).toEqual([
        { label: 'b', owner: 'bob' },
        { label: 'a', owner: 'eve' },
      ]);
    });

    describe('as the interface sends them back', () => {
      const type = [
        {
          label: 'String',
          owner: 'String',
          tags: ['String'],
          price: 'Number',
          at: 'Date',
          paid: 'Boolean',
          place: { city: 'String' },
          extra: 'Json',
        },
      ] as unknown as ColumnType;
      const [A, B, C] = ['a', 'b', 'c'].map(label => ({ label, owner: label.toUpperCase() }));

      describe.each<[string, object[], (row: Row) => Row]>([
        ['a missing list sent empty', [A, B, C], row => ({ tags: [], ...row })],
        [
          'a missing object sent with empty fields',
          [A, B, C],
          row => ({
            place: { city: null },
            ...row,
          }),
        ],
        [
          'a field that is not declared left out',
          [{ ...A, legacy: 1 }, B, { ...C, legacy: 2 }],
          ({ legacy, ...row }) => row,
        ],
        [
          'one named as a field declared deeper left out',
          [{ ...A, city: 1, place: { city: 'x' } }, { ...B, city: 2, place: { city: 'x' } }, C],
          ({ city, ...row }) => row,
        ],
        [
          'a number declared as a text',
          [1, 2, 3].map(label => ({ label, owner: `${label}` })),
          row => ({ ...row, label: String(row.label) }),
        ],
        [
          'a text declared as a number',
          [{ ...A, price: '12.50' }, B, C],
          row => ({ ...row, ...(row.price && { price: 12.5 }) }),
        ],
        [
          'a text with a dot that is no number',
          [{ ...A, price: 'N.A.' }, B, C],
          ({ price, ...row }) => ({ ...row, price: null }),
        ],
        [
          'a number declared as a boolean',
          [{ ...A, paid: 1 }, { ...B, paid: 0 }, C],
          row => ({ ...row, ...('paid' in row && { paid: row.paid === 1 }) }),
        ],
        [
          'a text declared as a date that is none',
          [{ ...A, at: 'soon' }, B, C],
          ({ at, ...row }) => ({ ...row, at: null }),
        ],
        [
          'a binary in a free field',
          [{ ...A, extra: Buffer.from('x') }, B, C],
          row => JSON.parse(JSON.stringify(row)),
        ],
        [
          'a text declared as a date',
          [{ ...A, at: '2020-01-01' }, B, C],
          row => ({ ...row, ...(row.at && { at: '2020-01-01T00:00:00.000Z' }) }),
        ],
      ])('with %s', (_name, stored: Row[], send) => {
        const owners = stored.map(({ owner }) => owner);

        it.each<[string, (rows: Row[]) => Row[], unknown[]]>([
          ['edited', ([one, ...rest]) => [{ ...one, label: 'new' }, ...rest], owners],
          ['added', rows => [...rows, { label: 'new', owner: null }], [...owners, null]],
          ['removed', ([, ...rest]) => rest, owners.slice(1)],
        ])('should follow the others when one is %s', (_change, change, expected) => {
          const served = stored.map(row => ({ ...row, owner: null }));
          const saved = restoreHiddenKeys('lines', stored, served, change(served.map(send)), type);

          expect((saved as Row[]).map(({ owner }) => owner)).toEqual(expected);
        });
      });

      it.each<[string, object, object]>([
        ['two large numbers', { price: '9007199254740992' }, { price: '9007199254740993' }],
        ['a number and its text', { label: 1 }, { label: '1' }],
        ['an empty list and none', { tags: [] }, {}],
        ['a field that is not declared', { legacy: 1 }, { legacy: 2 }],
      ])('should follow elements moved that differ by %s', (_name, one, other) => {
        const stored = [
          { ...one, owner: 'A' },
          { ...other, owner: 'B' },
        ];
        const [first, second] = stored.map(row => ({ ...row, owner: null }));

        expect(restoreHiddenKeys('lines', stored, [first, second], [second, first], type)).toEqual([
          stored[1],
          stored[0],
        ]);
      });

      it.each([
        ['', ''],
        ['12 kg', 12],
        ['none', 'none'],
      ])('should follow the others when one holds "%s" as a number', (price, asSent) => {
        const stored = [{ ...A, price }, B, C];
        const served = stored.map(row => ({ ...row, owner: null }));
        const sent = [{ ...served[0], price: asSent }, served[2]];

        expect(restoreHiddenKeys('lines', stored, served, sent, type)).toEqual([
          { ...A, price: asSent },
          C,
        ]);
      });

      it('should refuse to remove one of two alike whose keys read as the same number', () => {
        const stored = ['cus_A', 'cus_B'].map(owner => ({ label: 'a', owner }));
        const served = stored.map(row => ({ ...row, owner: null }));
        const numbered = [{ label: 'String', owner: 'Number' }] as unknown as ColumnType;

        expect(() => restoreHiddenKeys('lines', stored, served, [served[0]], numbered)).toThrow(
          /another row looks the same/,
        );
      });

      it('should compare quickly rows holding many names under a very long one', () => {
        const stored = [A, B];
        const served = stored.map(row => ({ ...row, owner: null }));
        const names = Object.fromEntries([...Array(8000).keys()].map(name => [`k${name}`, 1]));
        const start = performance.now();
        restoreHiddenKeys(
          'lines',
          stored,
          served,
          [...served, { label: 'z', ['p'.repeat(20000)]: names }],
          type,
        );

        expect(performance.now() - start).toBeLessThan(2000);
      });

      it('should refuse to remove one that differs by a field that is not declared only', () => {
        const stored = [
          { ...A, legacy: 1 },
          { ...A, owner: 'other' },
        ];
        const served = stored.map(row => ({ ...row, owner: null }));

        expect(() =>
          restoreHiddenKeys('lines', stored, served, [{ label: 'a', owner: null }], type),
        ).toThrow(/another row looks the same/);
      });
    });

    it('should follow the ids of the elements they hold, when they are sent back', () => {
      const stored = [
        { parts: [{ _id: 1, label: 'a' }], owner: 'eve' },
        { parts: [{ _id: 2, label: 'a' }], owner: 'bob' },
      ];
      const [one, two] = stored.map(row => ({ ...row, owner: null }));

      expect(restoreHiddenKeys('lines', stored, [one, two], [two, one])).toEqual([
        stored[1],
        stored[0],
      ]);
      expect(restoreHiddenKeys('lines', stored, [one, two], [two])).toEqual([stored[1]]);
    });

    it('should not refuse several changes to elements with an id', () => {
      const stored = [
        { _id: 1, label: 'a', owner: 'eve' },
        { _id: 2, label: 'b', owner: 'bob' },
      ];

      expect(
        restoreHiddenKeys(
          'lines',
          stored,
          stored.map(row => ({ ...row, owner: null })),
          [
            { _id: 2, label: 'edited', owner: null },
            { label: 'new', owner: null },
          ],
        ),
      ).toEqual([
        { _id: 2, label: 'edited', owner: 'bob' },
        { label: 'new', owner: null },
      ]);
    });
  });

  it('should tell apart elements whose names hold what separates them', () => {
    const [one, two] = [
      { 'a:1,b': 2, owner: 'eve' },
      { a: 1, b: 2, owner: 'bob' },
    ];
    const hidden = (element: object) => ({ ...element, owner: null });

    expect(
      restoreHiddenKeys(
        'lines',
        [one, two],
        [hidden(one), hidden(two)],
        [hidden(two), hidden(one)],
      ),
    ).toEqual([two, one]);
  });

  it('should not pass for the error of a library it no longer holds the details of', async () => {
    class DriverError extends Error {
      override readonly name = 'DriverError';
      readonly details = ['eve'];
    }

    const error = new DriverError('Duplicate eve');
    const thrown = await saveWithoutNamingHiddenKeys({ owner: 'eve' }, { owner: null }, {}, () =>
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
      saveWithoutNamingHiddenKeys({ keys: [key] }, { keys: [] }, {}, () =>
        Promise.reject(errorOn(key)),
      ),
    ).rejects.toMatchObject({ message: expect.not.stringContaining('2026'), data: undefined });
  });

  it.each([
    ['the key put back', 'FR-1'],
    ['another id, made of parts the user is shown', 'DE-2'],
    ['another id, written in lower case', 'IT-3'],
  ])('should answer alike when the value refused is %s', async (_case, guess) => {
    const keys = ['FR-2', 'DE-1'];
    const save = () => Promise.reject(new Error(`Cast failed for "${guess.toLowerCase()}"`));

    await expect(
      saveWithoutNamingHiddenKeys({ keys: ['FR-1', ...keys] }, { keys }, { keys: [guess] }, save),
    ).rejects.toThrow('The reason is not shown');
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

    const thrown = await saveWithoutNamingHiddenKeys({ owner: 'eve' }, { owner: null }, {}, () =>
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
      saveWithoutNamingHiddenKeys({ files: [key] }, { files: [] }, {}, save),
    ).rejects.toThrow('The reason is not shown');
  });
});
