/* eslint-disable max-classes-per-file */
import type { RecordData } from '@forestadmin/datasource-toolkit';

import { BusinessError, ValidationError } from '@forestadmin/datasource-toolkit';

import {
  restoreHiddenKeys,
  restoreHiddenKeysAt,
  saveWithoutNamingHiddenKeys,
} from '../../src/utils/hidden-keys';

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

  it.each([null, undefined, {}, { owner: null }])(
    'should put back the key of an object that shows nothing, sent back as %p',
    sent => {
      const restore = (value: unknown, hidden: unknown, back: unknown) =>
        restoreHiddenKeys('column', value, hidden, back);
      const stored = { owner: 'eve' };
      const served = { owner: null as string };

      expect(restore(stored, served, sent)).toEqual(stored);
      expect(
        restore(
          [{ _id: 1, place: stored }],
          [{ _id: 1, place: served }],
          [{ _id: 1, place: sent }],
        ),
      ).toEqual([{ _id: 1, place: stored }]);
    },
  );

  describe('of an object that has a kind', () => {
    const REFUSED = 'because you changed "kind"';
    const REFUSAL =
      'Your changes to "events" were not saved, because you changed "kind" where it holds data ' +
      'you cannot see, which would be lost. Put "kind" back to what it was, or ask someone with ' +
      'more access.';
    const stored = [
      { _id: 1, kind: 'Owned', label: 'a', at: { owner: 'eve' } },
      { _id: 2, kind: 'Owned', label: 'b', at: { owner: 'ann' } },
    ];
    const served = [{ ...stored[0], at: { owner: null as string } }, stored[1]];
    const toOwner = (path: string[], ...depths: number[]) => ({
      path,
      foreignCollection: 'people',
      foreignKeyTarget: '_id',
      kindFields: depths.map(depth => ({ name: 'kind', depth })),
    });
    const references = [toOwner(['at', 'owner'], 2)];
    const restore = (sent: unknown) =>
      restoreHiddenKeys('events', stored, served, sent, references);

    it.each(['Bare', null, undefined])('should refuse its kind changed to %p', kind => {
      expect(() => restore([{ ...served[0], kind }, served[1]])).toThrow(
        new ValidationError(REFUSAL),
      );
      expect(() =>
        restoreHiddenKeysAt('events', stored, served, 0, { ...served[0], kind }, references),
      ).toThrow(new ValidationError(REFUSAL));
    });

    it('should save another change, the kind of one that hides nothing, and its removal', () => {
      expect(restore([{ ...served[0], label: 'edited' }, served[1]])).toEqual([
        { ...stored[0], label: 'edited' },
        stored[1],
      ]);
      expect(restore([served[0], { _id: 2, kind: 'Bare' }])).toEqual([
        stored[0],
        { _id: 2, kind: 'Bare' },
      ]);
      expect(restore([served[1]])).toEqual([stored[1]]);
    });

    it('should save another property of the same name, on an object that holds it or beside', () => {
      const value = {
        kind: 'note',
        event: { kind: 'Owned', kinds: [{ kind: 'a' }], owner: 'eve' },
      };
      const { owner, ...event } = value.event;
      const change = (sent: unknown) =>
        restoreHiddenKeys('meta', value, { ...value, event }, sent, [
          toOwner(['event', 'owner'], 1),
        ]);

      expect(change({ kind: 'memo', event: { ...event, kinds: [{ kind: 'b' }] } })).toEqual({
        kind: 'memo',
        event: { kind: 'Owned', kinds: [{ kind: 'b' }], owner },
      });
      expect(() => change({ kind: 'note', event: { ...event, kind: 'Bare' } })).toThrow(REFUSED);
    });

    it('should save it changed when what it would lose was served', () => {
      const value = { kind: 'Owned', owner: 'ann', author: 'eve' };
      const author = { path: ['author'], foreignCollection: 'people', foreignKeyTarget: '_id' };

      expect(
        restoreHiddenKeys('meta', value, { kind: 'Owned', owner: 'ann' }, { kind: 'Bare' }, [
          toOwner(['owner'], 1),
          author,
        ]),
      ).toEqual({ kind: 'Bare', author: 'eve' });
    });

    it('should refuse it changed on an object that others of its kind hold, at any depth', () => {
      const tree = (kind: string, owner?: string) => ({
        kind: 'Group',
        children: [{ _id: 1, kind, children: [{ _id: 2, kind: 'Card', ...(owner && { owner }) }] }],
      });
      const change = (sent: unknown) =>
        restoreHiddenKeys('meta', tree('Group', 'eve'), tree('Group'), sent, [
          toOwner(['children', 'owner'], 2),
          toOwner(['children', '**', 'children', 'owner'], 4, 2),
        ]);

      expect(change(tree('Group'))).toEqual(tree('Group', 'eve'));
      expect(() => change(tree('Bare'))).toThrow(REFUSED);
      expect(() => change({ ...tree('Group'), kind: 'Bare' })).toThrow(REFUSED);
    });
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

  it('should put back the keys of a list of lists sent back unchanged, and refuse any change', () => {
    const stored = [['eve', 'ann'], ['bob']];
    const restore = (sent: unknown) => restoreHiddenKeys('column', stored, [['ann'], []], sent);

    expect(restore([['ann'], []])).toEqual(stored);
    expect(() => restore([['ann', 'carl'], []])).toThrow(/have no id to tell them apart/);
  });

  it.each<[string, unknown, unknown]>([
    ['keys', ['eve', 'ann'], ['ann']],
    ['elements', [{ _id: 1, owner: 'eve' }], [{ _id: 1, owner: null }]],
  ])('should refuse anything else in place of a list of %s', (_name, stored, served) => {
    ['carl', { owner: 'carl' }].forEach(sent =>
      expect(() => restoreHiddenKeys('column', stored, served, sent)).toThrow(
        new ValidationError(
          'Your changes to "column" were not saved, because it holds data you cannot see, and ' +
            'what was sent in its place is not a list.',
        ),
      ),
    );
    expect(restoreHiddenKeys('column', served, served, 'carl')).toBe('carl');
  });

  it('should refuse an element edited where another one now is, when one holds a hidden key', () => {
    const stored = [
      { _id: 1, owner: 'eve' },
      { _id: 2, owner: 'ann' },
    ];
    const served = [{ _id: 1, owner: null }, stored[1]];
    const sent = { _id: '2', owner: 'carl' };

    expect(() => restoreHiddenKeysAt('column', stored, served, 0, sent)).toThrow(
      new ValidationError(
        'Your changes to "column" were not saved, because another row is now at this place. ' +
          'Reload the record, then edit the row again.',
      ),
    );
    expect(restoreHiddenKeysAt('column', stored, served, 1, sent)).toEqual([stored[0], sent]);
    expect(restoreHiddenKeysAt('column', stored, stored, 0, sent)).toEqual([sent, stored[1]]);
  });

  describe('in a list', () => {
    const REFUSED =
      'Your changes to "lines" were not saved, because some of its rows hold data you cannot see, ' +
      'and those rows have no id to tell them apart. You can still edit one row at a time from the ' +
      'list. To add or remove a row, ask someone with more access.';

    const hide = (rows: Row[]): Row[] => rows.map(row => ({ ...row, owner: null }));
    const restore = (stored: Row[], sent: unknown[], served = hide(stored)) =>
      restoreHiddenKeys('lines', stored, served, sent);

    describe('of elements with an id', () => {
      const [A, B, C] = ['a', 'b', 'c'].map((label, index) => ({
        _id: index + 1,
        label,
        owner: label.toUpperCase(),
      }));
      const NEW = { label: 'new', owner: null as string };

      it.each<[string, (rows: Row[]) => Row[], Row[]]>([
        ['one edited', ([a, b, c]) => [a, { ...b, label: 'x' }, c], [A, { ...B, label: 'x' }, C]],
        ['one removed, one added at its place', ([a, , c]) => [a, NEW, c], [A, NEW, C]],
        [
          'one removed, another edited, the others moved',
          ([a, , c]) => [c, { ...a, label: 'x' }],
          [C, { ...A, label: 'x' }],
        ],
        ['all removed', () => [], []],
        [
          'one no longer there sent back',
          ([a]) => [a, { ...NEW, _id: 9 }],
          [A, { ...NEW, _id: 9 }],
        ],
      ])('should keep the keys of each: %s', (_name, change, expected) => {
        expect(restore([A, B, C], change(hide([A, B, C])))).toEqual(expected);
      });

      it('should say how to replace every row, when none comes back with its id', () => {
        expect(() => restore([A, B], [NEW])).toThrow(
          new ValidationError(
            'Your changes to "lines" were not saved, because it holds data you cannot see, and ' +
              'none of its rows came back with its id. To replace every row, remove them all and ' +
              'save, then add the new ones.',
          ),
        );
        expect(restore([A, B], [])).toEqual([]);
      });

      it('should put back the keys of elements that read the same', () => {
        const alike = [A, { ...B, label: 'a' }];

        expect(restore(alike, hide(alike).slice(1))).toEqual([alike[1]]);
      });

      it('should tell an id from its text', () => {
        expect(restore([A, B], [{ _id: '2', label: 'b', owner: null }])).toEqual([
          { ...B, _id: '2' },
        ]);
      });

      it('should match a long list quickly', () => {
        const long = [...Array(20000).keys()].map(_id => ({ _id: `${_id}`, owner: `o${_id}` }));
        const start = performance.now();

        expect(restore(long, hide(long).reverse())).toEqual([...long].reverse());
        expect(performance.now() - start).toBeLessThan(2000);
      });
    });

    describe('of elements that no id tells apart', () => {
      const [A, B] = ['a', 'b'].map(label => ({ label, owner: label.toUpperCase() }));

      it.each<[string, (rows: Row[]) => Row[]]>([
        ['edited', ([a, b]) => [{ ...a, label: 'x' }, b]],
        ['added', rows => [...rows, { label: 'x', owner: null }]],
        ['removed', ([, b]) => [b]],
        ['given another key', ([a, b]) => [{ ...a, owner: 'C' }, b]],
        ['moved', ([a, b]) => [b, a]],
      ])('should refuse one %s', (_name, change) => {
        expect(() => restore([A, B], change(hide([A, B])))).toThrow(new ValidationError(REFUSED));
      });

      it('should refuse all of them removed', () => {
        expect(() => restore([A, B], [])).toThrow(REFUSED);
      });

      it.each<[string, Row, (row: Row) => Row]>([
        ['as they are', {}, row => row],
        ['with the ids left out', { _id: 1 }, ({ _id, ...row }) => row],
        ['with a missing list sent empty', {}, row => ({ ...row, tags: [] })],
        ['with a missing object sent empty', {}, row => ({ ...row, place: { city: null } })],
        ['with an empty field left out', { note: null }, ({ note, ...row }) => row],
      ])('should keep the keys of those sent back unchanged: %s', (_name, more, send) => {
        const stored = [A, B].map((row, index) => ({
          ...row,
          ...more,
          ...('_id' in more && { _id: index }),
        }));
        const saved = restore(stored, hide(stored).map(send)) as Row[];

        expect(saved.map(({ owner }) => owner)).toEqual(['A', 'B']);
      });

      it.each<[string, unknown]>([
        ['as they are', { label: 'a', rank: 1, place: { owner: null } }],
        ['with the object holding the key empty', { label: 'a', rank: 1, place: null }],
        ['with that object left out', { label: 'a', rank: 1 }],
        ['with a number as a text', { label: 'a', rank: '1', place: {} }],
        ['as JSON', '{"label":"a","rank":1,"place":{"owner":null}}'],
      ])('should keep as they are stored those sent back %s', (_name, sent) => {
        const stored = [{ label: 'a', rank: 1, place: { owner: 'A' } }];
        const served = [{ label: 'a', rank: 1, place: { owner: null as string } }];

        expect(restore(stored, [sent], served)).toEqual(stored);
      });

      it('should save any change when none of them holds a hidden key', () => {
        const stored = [A, { _id: 1, label: 'b', owner: 'B' }];
        const served = [A, { _id: 1, label: 'b', owner: null }];

        expect(restore(stored, [{ label: 'x' }, { label: 'y' }, served[1]], served)).toEqual([
          { label: 'x' },
          { label: 'y' },
          stored[1],
        ]);
      });

      it('should refuse one added when another without an id holds a hidden key', () => {
        const stored = [A, { ...B, _id: 1 }];

        expect(() => restore(stored, [...hide(stored), { label: 'x' }])).toThrow(REFUSED);
      });

      it('should not tell apart those stored with the same id', () => {
        const stored = [A, B].map(row => ({ ...row, _id: 1 }));

        expect(restore(stored, hide(stored))).toEqual(stored);
        expect(() => restore(stored, hide(stored).slice(1))).toThrow(REFUSED);
      });

      it('should refuse them moved when only the ids of the elements they hold tell', () => {
        const stored = [1, 2].map(_id => ({ parts: [{ _id, label: 'a' }], owner: `o${_id}` }));
        const [one, two] = hide(stored);

        expect(() => restore(stored, [two, one])).toThrow(REFUSED);
        expect(restore(stored, [one, two])).toEqual(stored);
      });
    });
  });

  it('should keep a list without ids holding a date, sent back as text', () => {
    const at = new Date('2026-01-02T03:04:05.678Z');
    const stored = [{ at, owner: 'eve' }];
    const restore = (sent: unknown) =>
      restoreHiddenKeys('lines', stored, [{ at, owner: null }], [{ at: sent, owner: null }]);

    expect(restore(at.toISOString())).toEqual(stored);
    expect(() => restore('2026-01-02T03:04:06.678Z')).toThrow(ValidationError);
  });

  it('should put back many keys in a list of keys in a time that follows their number', () => {
    const keysOf = (name: string) => Array.from({ length: 100000 }, (_, at) => `${name}${at}`);
    const [hidden, sent] = [keysOf('a'), keysOf('b')];
    const start = Date.now();

    expect(restoreHiddenKeys('friends', hidden, [], sent)).toHaveLength(200000);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('should put each key back at its place, or last when the list is now shorter', () => {
    const stored = ['h0', 'a', 'h1', 'b', 'c', 'h2'];
    const restore = (sent: string[]) => restoreHiddenKeys('friends', stored, ['a', 'b', 'c'], sent);

    expect(restore(['a', 'b', 'c'])).toEqual(stored);
    expect(restore(['c', 'b', 'a', 'd'])).toEqual(['h0', 'c', 'h1', 'b', 'a', 'h2', 'd']);
    expect(restore(['a'])).toEqual(['h0', 'a', 'h1', 'h2']);
  });

  it.each([
    ['a text against other letters', 'eve', 'people_eve', true],
    ['a number against letters', 8, 'people8', true],
    ['a longer number', 8, 'at most 80', false],
  ])('should look in the message of a refused save for %s', async (_name, owner, text, isNamed) => {
    const thrown = await saveWithoutNamingHiddenKeys(
      { owner },
      { owner: null },
      () => [],
      () => Promise.reject(new BusinessError(`Refused ${text}`)),
    ).catch(rewritten => rewritten);

    expect(thrown.message.includes(text)).toBe(!isNamed);
  });

  it.each<[string, string[], RecordData, string, boolean]>([
    ['a declared property', ['owner'], { owner: 'eve' }, 'Each owner needs a label', true],
    ['one deeper', ['**', 'owner'], { a: { owner: 'eve' } }, 'Each owner needs a label', true],
    ['a key written as its property', ['owner'], { owner: 'owner' }, 'No owner found', false],
    ['an entry of a map', ['*'], { eve: 'x1' }, 'Bad entry eve', false],
    ['an entry of a map deeper', ['**', '*'], { a: { eve: 'x1' } }, 'Bad entry eve', false],
  ])(
    'should let a refused save name what was left out only if it is no data: %s',
    async (_name, path, stored, message, isNamed) => {
      const reference = { path, foreignCollection: 'people', foreignKeyTarget: 'id' };

      const thrown = await saveWithoutNamingHiddenKeys(
        { place: stored },
        { place: {} },
        () => [reference],
        () => Promise.reject(new BusinessError(message)),
      ).catch(error => error);

      expect(thrown.message === message).toBe(isNamed);
    },
  );

  describe('of an object with an id', () => {
    const reference = { path: ['owner'], foreignCollection: 'people', foreignKeyTarget: 'id' };
    const stored = { _id: 1, kind: 'a', owner: 'eve', rows: [{ by: 'eve' }] };
    const served = { _id: 1, kind: 'a', rows: [{}] };

    it.each([
      ['of a column', (value: unknown) => value],
      ['inside another', (value: unknown) => ({ place: value })],
      ['inside an element', (value: unknown) => [{ _id: 9, place: value }]],
    ])('should refuse one %s that comes back with another id', (_name, hold) => {
      const restore = (sent: unknown) =>
        restoreHiddenKeys('column', hold(stored), hold(served), hold(sent));

      expect(restore({ ...served, label: 'new' })).toEqual(hold({ ...stored, label: 'new' }));
      expect(() => restore({ ...served, _id: 2 })).toThrow(/came back with another "_id"/);
      expect(() => restore({ _id: 2, kind: 'b' })).toThrow(ValidationError);
      expect(restore(null)).toEqual(hold(null));
    });

    it('should save one with another id when it holds no hidden key', () => {
      expect(restoreHiddenKeys('column', served, served, { _id: 2 })).toEqual({ _id: 2 });
    });

    it('should put back what is hidden in the id itself', () => {
      const parted = { _id: { tenant: 'eve', n: 1 }, label: 'a', owner: 'eve' };
      const shown = { _id: { n: 1 }, label: 'a' };

      expect(restoreHiddenKeys('column', parted, shown, { ...shown, label: 'b' })).toEqual({
        ...parted,
        label: 'b',
      });
      expect(restoreHiddenKeys('column', [parted], [shown], [shown])).toEqual([parted]);
    });

    it('should not take an entry of a map for an id', () => {
      const entries = { ...reference, path: ['*'] };

      expect(
        restoreHiddenKeys('column', { _id: 'ann', b: 'eve' }, { _id: 'ann' }, { _id: 'cid' }, [
          entries,
        ]),
      ).toEqual({ _id: 'cid', b: 'eve' });
    });
  });

  it('should not pass for the error of a library it no longer holds the details of', async () => {
    class DriverError extends Error {
      override readonly name = 'DriverError';
      readonly details = ['eve'];
    }

    const error = new DriverError('Duplicate eve');
    const thrown = await saveWithoutNamingHiddenKeys(
      { owner: 'eve' },
      { owner: null },
      () => [],
      () => Promise.reject(error),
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
      saveWithoutNamingHiddenKeys(
        { keys: [key] },
        { keys: [] },
        () => [],
        () => Promise.reject(errorOn(key)),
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

    const thrown = await saveWithoutNamingHiddenKeys(
      { owner: 'eve' },
      { owner: null },
      () => [],
      () => Promise.reject(new ComputedError('Refused eve')),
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
    ['a number', 8, 'Duplicate 8,'],
  ])('should not name %s', async (_name, key, text) => {
    const save = () => Promise.reject(new Error(`Refused ${text} here`));

    await expect(
      saveWithoutNamingHiddenKeys({ files: [key] }, { files: [] }, () => [], save),
    ).rejects.toThrow('The reason is not shown');
  });
});
