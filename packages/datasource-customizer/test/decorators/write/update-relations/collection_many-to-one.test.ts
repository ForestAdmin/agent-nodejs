/* eslint-disable no-plusplus */
import type { Collection } from '@forestadmin/datasource-toolkit';

import {
  ConditionTreeLeaf,
  DataSourceDecorator,
  Filter,
  Projection,
} from '@forestadmin/datasource-toolkit';
import * as factories from '@forestadmin/datasource-toolkit/dist/test/__factories__';

import UpdateRelationCollectionDecorator from '../../../../src/decorators/write/update-relations/collection';

const caller = factories.caller.build();
const filter = factories.filter.build();

let authorIdSequence = 0;
let bookIdSequence = 0;

describe('UpdateRelationCollectionDecorator > Many to one relation', () => {
  let books: Collection;
  let authors: Collection;
  let decoratedBooks: UpdateRelationCollectionDecorator;

  beforeEach(() => {
    authorIdSequence = bookIdSequence = 0; // eslint-disable-line no-multi-assign

    // Books has a many to one relation with authors
    const dataSource = factories.dataSource.buildWithCollections([
      factories.collection.build({
        name: 'authors',
        schema: factories.collectionSchema.build({
          fields: {
            authorPk: factories.columnSchema.numericPrimaryKey().build(),
            firstName: factories.columnSchema.build(),
            lastName: factories.columnSchema.build(),
            contact: factories.columnSchema.build({ columnType: 'Json' }),
            mentorId: factories.columnSchema.build({ columnType: 'Number' }),
            mentor: factories.manyToOneSchema.build({
              foreignCollection: 'authors',
              foreignKey: 'mentorId',
              foreignKeyTarget: 'authorPk',
            }),
          },
        }),
        create: jest
          .fn()
          .mockImplementation((_, records) =>
            records.map(r => ({ ...r, authorPk: ++authorIdSequence })),
          ),
      }),
      factories.collection.build({
        name: 'books',
        schema: factories.collectionSchema.build({
          fields: {
            bookPk: factories.columnSchema.numericPrimaryKey().build(),
            authorId: factories.columnSchema.build({ columnType: 'Number' }),
            author: factories.manyToOneSchema.build({
              foreignCollection: 'authors',
              foreignKey: 'authorId',
              foreignKeyTarget: 'authorPk',
            }),
            title: factories.columnSchema.build({ columnType: 'String' }),
          },
        }),
        create: jest
          .fn()
          .mockImplementation((_, records) =>
            records.map(r => ({ ...r, bookPk: ++bookIdSequence })),
          ),
      }),
    ]);

    authors = dataSource.getCollection('authors');
    books = dataSource.getCollection('books');

    const decorated = new DataSourceDecorator(dataSource, UpdateRelationCollectionDecorator);
    decoratedBooks = decorated.getCollection('books');
  });

  test('should pass the call down without changes if no relations are used', async () => {
    await decoratedBooks.update(caller, filter, { title: 'New title' });

    expect(books.update).toHaveBeenCalledWith(caller, filter, { title: 'New title' });
  });

  test.each([
    ['is empty', { author: null }],
    ['is left out', {}],
  ])('should create the related record when it does not exist and %s', async (_name, absent) => {
    const bookList = books.list as jest.Mock;
    bookList.mockResolvedValueOnce([{ bookPk: 1, ...absent }]);

    await decoratedBooks.update(caller, filter, {
      title: 'New title',
      author: { firstName: 'John' },
    });

    // Check that the decorator listed the authors to update
    expect(books.list).toHaveBeenCalledWith(
      caller,
      filter,
      new Projection('bookPk', 'author:authorPk'),
    );

    // Check that the normal update was made
    expect(books.update).toHaveBeenCalledWith(caller, filter, { title: 'New title' });

    // Check that the author was created and the book updated with the new author id
    expect(authors.create).toHaveBeenCalledWith(caller, [{ firstName: 'John' }]);
    expect(books.update).toHaveBeenCalledWith(
      caller,
      new Filter({ conditionTree: new ConditionTreeLeaf('bookPk', 'Equal', 1) }),
      { authorId: 1 },
    );
  });

  test.each([
    { firstName: null },
    { firstName: '' },
    { mentor: { firstName: null } },
    { contact: [] },
    { contact: {} },
    { contact: { city: null, phones: [] } },
  ])('should create no related record when all that is given is %j', async author => {
    (books.list as jest.Mock).mockResolvedValueOnce([{ bookPk: 1, author: null }]);

    await decoratedBooks.update(caller, filter, { title: 'New title', author });

    expect(authors.create).not.toHaveBeenCalled();
    expect((books.update as jest.Mock).mock.calls).toEqual([
      [caller, filter, { title: 'New title' }],
    ]);
  });

  test.each([
    { mentor: { firstName: 'Ann' } },
    { firstName: null, contact: { city: 'Paris' } },
    { contact: [0] },
    { contact: false },
    { contact: new Date(0) },
  ])('should create the related record when it is given %j', async author => {
    (books.list as jest.Mock).mockResolvedValueOnce([{ bookPk: 1, author: null }]);

    await decoratedBooks.update(caller, filter, { author });

    expect(authors.create).toHaveBeenCalledWith(caller, [author]);
  });

  test('should update the related record when it exists', async () => {
    const bookList = books.list as jest.Mock;
    bookList.mockResolvedValueOnce([{ bookPk: 1, author: { authorPk: 1 } }]);

    await decoratedBooks.update(caller, filter, {
      title: 'New title',
      author: { firstName: 'John' },
    });

    // Check that the decorator listed the authors to update
    expect(books.list).toHaveBeenCalledWith(
      caller,
      filter,
      new Projection('bookPk', 'author:authorPk'),
    );

    // Check that the update was made on both collections
    expect(books.update).toHaveBeenCalledWith(caller, filter, { title: 'New title' });
    expect(authors.update).toHaveBeenCalledWith(
      caller,
      new Filter({ conditionTree: new ConditionTreeLeaf('authorPk', 'Equal', 1) }),
      { firstName: 'John' },
    );
  });
});
