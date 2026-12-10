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
    {
      name: 'User',
      fields: [
        field('id'),
        field('name'),
        field('address', 'User.address.id'),
        field('location@@@city'),
        { ...field('commentable'), polymorphicReferencedModels: ['posts'] },
      ],
    },
    { name: 'User.address', fields: [field('id'), field('city')] },
    { name: 'posts', fields: [field('id'), field('author', 'User.id')] },
  ],
} as unknown as ForestSchema;

const noLiveField = async (): Promise<string[]> => [];

describe('splitKnownFields', () => {
  it('resolves a dotted target collection by dropping only the trailing key', async () => {
    const result = await splitKnownFields(
      schema,
      'User',
      ['address@@@city', 'address@@@zip'],
      noLiveField,
    );

    expect(result).toEqual({ known: ['address@@@city'], unknown: ['address@@@zip'] });
  });

  it('keeps a column whose own name contains the relation separator', async () => {
    const result = await splitKnownFields(schema, 'User', ['location@@@city'], noLiveField);

    expect(result).toEqual({ known: ['location@@@city'], unknown: [] });
  });

  it('keeps a subfield of a polymorphic relation, whose target it cannot tell', async () => {
    const result = await splitKnownFields(schema, 'User', ['commentable@@@title'], noLiveField);

    expect(result).toEqual({ known: ['commentable@@@title'], unknown: [] });
  });

  it('ignores whitespace around field names and relation subfields', async () => {
    const result = await splitKnownFields(
      schema,
      'User',
      ['id', ' name ', 'address @@@ city'],
      noLiveField,
    );

    expect(result).toEqual({ known: ['id', ' name ', 'address @@@ city'], unknown: [] });
  });

  it('leaves out empty names, which the agent skips anyway', async () => {
    const result = await splitKnownFields(schema, 'User', ['name', '', '  '], noLiveField);

    expect(result).toEqual({ known: ['name'], unknown: [] });
  });

  it('keeps a field the agent exposes beyond the schema, such as a foreign key', async () => {
    const live = jest.fn(async (name: string) => (name === 'posts' ? ['authorId'] : []));

    const result = await splitKnownFields(schema, 'posts', ['authorId', 'ghost'], live);

    expect(result).toEqual({ known: ['authorId'], unknown: ['ghost'] });
  });

  it("reads the agent's field list of a collection once", async () => {
    const live = jest.fn(async () => []);

    await splitKnownFields(schema, 'posts', ['ghost', 'phantom'], live);

    expect(live).toHaveBeenCalledTimes(1);
  });

  it('keeps a relation subfield the related collection exposes beyond the schema', async () => {
    const live = async (name: string) => (name === 'User.address' ? ['zip'] : []);

    const result = await splitKnownFields(schema, 'User', ['address@@@zip'], live);

    expect(result).toEqual({ known: ['address@@@zip'], unknown: [] });
  });

  it("fails when the agent's field list cannot be read", async () => {
    const live = jest.fn().mockRejectedValue(new Error('Agent down'));

    await expect(splitKnownFields(schema, 'posts', ['author', 'authorId'], live)).rejects.toThrow(
      'Agent down',
    );
  });

  it('drops a relation subfield when the field points to no collection', async () => {
    const result = await splitKnownFields(schema, 'User', ['name@@@city'], noLiveField);

    expect(result).toEqual({ known: [], unknown: ['name@@@city'] });
  });

  it('keeps every field when the collection is not in the schema', async () => {
    const result = await splitKnownFields(schema, 'nope', ['a', 'b'], noLiveField);

    expect(result).toEqual({ known: ['a', 'b'], unknown: [] });
  });
});
