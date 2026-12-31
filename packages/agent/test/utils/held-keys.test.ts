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
      items: [{ owner: 'ann', sub: {} }],
    });
  });

  it('should show null in place of a key hidden in a change of the audit trail', () => {
    expect(withoutKeys({ owner: 'eve' }, ['owner'], () => true, true)).toEqual({ owner: null });
    expect(withoutKeys({ boss: 'eve' }, ['**'], () => true, true)).toEqual({ boss: null });
  });

  it('should find and hide a key that is itself what any depth leads to', () => {
    const value = ['eve', { one: 'eve', two: ['ann'] }];

    expect(keysAt(value, ['**'])).toEqual(expect.arrayContaining(['eve', 'ann']));
    expect(withoutKeys(value, ['**'], key => key === 'eve')).toEqual([null, { two: ['ann'] }]);
  });

  it('should hide a key held by an instance of a class', () => {
    class Item {
      constructor(readonly owner: string) {}
    }

    const value = { item: new Item('eve'), other: new Item('ann') };

    expect(keysAt(value, ['**', 'owner'])).toEqual(['eve', 'ann']);
    expect(withoutKeys(value, ['item', 'owner'], () => true)).toEqual({
      item: {},
      other: value.other,
    });
    expect(withoutKeys(value, ['**', 'owner'], key => key === 'eve')).toEqual({
      item: {},
      other: value.other,
    });
  });

  it('should serve a deep value in a time that follows its size', () => {
    const items = Array.from({ length: 20000 }, () => ({ owner: 'ann' }));
    let value: unknown = { owner: 'eve', items };
    for (let depth = 0; depth < 200; depth += 1) value = { owner: 'ann', next: value };
    const start = Date.now();
    const served = withoutKeys(value, ['**', 'owner'], key => key === 'eve');

    expect(Date.now() - start).toBeLessThan(2000);
    expect(keysAt(served, ['**', 'owner'])).not.toContain('eve');
  });

  it('should cross each level of nested places once', () => {
    let value: unknown = { owner: 'eve' };
    // Crossed twice by level, it would not end.
    for (let depth = 0; depth < 40; depth += 1) value = { 0: value };

    expect([...new Set(keysAt(value, ['**', 'owner']))]).toEqual(['eve']);
    expect(
      keysAt(
        withoutKeys(value, ['**', 'owner'], () => true),
        ['**', 'owner'],
      ),
    ).toEqual([]);
  });

  it('should cross the places of a list stored as an object', () => {
    const isHidden = (key: unknown) => key === 'eve';

    expect(withoutKeys({ 0: { owner: 'eve' } }, ['owner'], isHidden)).toEqual({
      0: {},
    });
    // A key is no object: only a change captured by the audit trail holds keys by place.
    expect(withoutKeys({ 0: 'eve', 1: 'ann' }, [], isHidden, true)).toEqual({ 1: 'ann' });
    expect(withoutKeys({ 0: 'eve', 1: 'ann' }, [], () => true)).toBeNull();
  });

  it('should serve a binary key whole', () => {
    const value = { boss: Buffer.from('ann'), other: Buffer.from('eve') };
    const isHidden = (key: unknown) => textOf(key) === textOf(Buffer.from('eve'));

    expect(withoutKeys(value, ['*'], isHidden)).toEqual({ boss: value.boss });
  });

  it('should leave the dates and the binaries it crosses as they are', () => {
    const others = { at: new Date(0), file: Buffer.from('0aff', 'hex') };

    expect(withoutKeys({ owner: 'eve', ...others }, ['**', 'owner'], () => true)).toEqual(others);
  });
});
