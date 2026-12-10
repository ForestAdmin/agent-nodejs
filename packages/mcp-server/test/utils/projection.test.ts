import type { ForestSchema } from '../../src/utils/schema-fetcher';

import { splitKnownFields } from '../../src/utils/projection';

const field = (name: string, reference: string | null = null) => ({
  field: name,
  type: 'String',
  isSortable: true,
  enums: null,
  reference,
  isReadOnly: false,
  isRequired: false,
  isPrimaryKey: name === 'id',
});

const schema = {
  collections: [
    { name: 'User', fields: [field('id'), field('name'), field('address', 'User.address.id')] },
    { name: 'User.address', fields: [field('id'), field('city')] },
    { name: 'posts', fields: [field('id'), field('author', 'User.id')] },
  ],
} as unknown as ForestSchema;

describe('splitKnownFields', () => {
  it('resolves a dotted target collection by dropping only the trailing key', async () => {
    const result = await splitKnownFields(schema, 'User', ['address@@@city', 'address@@@zip']);

    expect(result).toEqual({ known: ['address@@@city'], unknown: ['address@@@zip'] });
  });

  it('ignores whitespace around field names and relation subfields', async () => {
    const result = await splitKnownFields(schema, 'User', ['id', ' name ', 'address @@@ city']);

    expect(result.known).toEqual(['id', ' name ', 'address @@@ city']);
    expect(result.unknown).toEqual([]);
  });

  it('keeps a field the agent exposes beyond the schema, such as a foreign key', async () => {
    const extra = jest.fn(async (name: string) => (name === 'posts' ? ['authorId'] : []));

    const result = await splitKnownFields(schema, 'posts', ['authorId', 'ghost'], extra);

    expect(result).toEqual({ known: ['authorId'], unknown: ['ghost'] });
  });

  it('keeps a relation subfield the related collection exposes beyond the schema', async () => {
    const extra = async (name: string) => (name === 'posts' ? ['authorId'] : []);
    const result = await splitKnownFields(schema, 'User', ['address@@@city'], extra);

    expect(result.known).toEqual(['address@@@city']);
  });

  it('drops guessed fields when the capabilities lookup fails', async () => {
    const extra = jest.fn().mockRejectedValue(new Error('boom'));

    const result = await splitKnownFields(schema, 'posts', ['author', 'authorId'], extra);

    expect(result).toEqual({ known: ['author'], unknown: ['authorId'] });
  });

  it('drops a relation subfield when the field points to no collection', async () => {
    const result = await splitKnownFields(schema, 'User', ['name@@@city']);

    expect(result).toEqual({ known: [], unknown: ['name@@@city'] });
  });

  it('keeps every field when the collection is not in the schema', async () => {
    const result = await splitKnownFields(schema, 'nope', ['a', 'b']);

    expect(result).toEqual({ known: ['a', 'b'], unknown: [] });
  });
});
