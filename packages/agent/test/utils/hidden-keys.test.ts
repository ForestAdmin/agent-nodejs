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
