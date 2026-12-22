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
});
