import { asQueried, keysAt, textOf, withoutKeys } from '../../src/utils/held-keys';

describe('held keys', () => {
  it.each([
    ['a raw binary', Buffer.from('0aff', 'hex')],
    ['a data URI', 'data:application/octet-stream;base64,Cv8='],
  ])('should ask for %s with a buffer, and compare it in hexadecimal', (_name, key) => {
    expect(asQueried(key)).toEqual(Buffer.from('0aff', 'hex'));
    expect(textOf(key)).toBe('0aff');
  });

  it('should find and hide the keys at any depth, those of the first level included', () => {
    const value = { owner: 'eve', items: [{ owner: 'ann', sub: { owner: 'eve' } }] };

    expect(keysAt(value, ['**', 'owner'])).toEqual(['eve', 'ann', 'eve']);
    expect(withoutKeys(value, ['**', 'owner'], key => key === 'eve')).toEqual({
      owner: null,
      items: [{ owner: 'ann', sub: { owner: null } }],
    });
  });

  it('should find and hide a key that is itself what any depth leads to', () => {
    const value = ['eve', { one: 'eve', two: ['ann'] }];

    expect(keysAt(value, ['**'])).toEqual(expect.arrayContaining(['eve', 'ann']));
    expect(withoutKeys(value, ['**'], key => key === 'eve')).toEqual([
      null,
      { one: null, two: ['ann'] },
    ]);
  });

  it('should hide a key held by an instance of a class', () => {
    class Item {
      constructor(readonly owner: string) {}
    }

    const value = { item: new Item('eve'), other: new Item('ann') };

    expect(keysAt(value, ['**', 'owner'])).toEqual(['eve', 'ann']);
    expect(withoutKeys(value, ['item', 'owner'], () => true)).toEqual({
      item: { owner: null },
      other: value.other,
    });
    expect(withoutKeys(value, ['**', 'owner'], key => key === 'eve')).toEqual({
      item: { owner: null },
      other: value.other,
    });
  });

  it('should cross the changes captured in nested lists once by level', () => {
    const isListChange = jest.fn(value => typeof value === 'object' && '0' in value);
    let value: unknown = { owner: 'eve' };
    for (let depth = 0; depth < 14; depth += 1) value = { 0: value };

    expect([...new Set(keysAt(value, ['**', 'owner'], isListChange))]).toEqual(['eve']);
    expect(JSON.stringify(withoutKeys(value, ['**', 'owner'], () => true, isListChange))).toContain(
      '"owner":null',
    );
    expect(isListChange.mock.calls.length).toBeLessThan(2000);
  });

  it('should leave the dates and the binaries it crosses as they are', () => {
    const value = { owner: 'eve', at: new Date(0), file: Buffer.from('0aff', 'hex') };

    expect(withoutKeys(value, ['**', 'owner'], () => true)).toEqual({ ...value, owner: null });
  });
});
