import type HttpRequester from '../../src/http-requester';

import Relation from '../../src/domains/relation';

describe('Relation', () => {
  let httpRequester: jest.Mocked<HttpRequester>;

  beforeEach(() => {
    jest.clearAllMocks();
    httpRequester = {
      query: jest.fn(),
      stream: jest.fn(),
    } as any;
  });

  describe('list', () => {
    it('should call httpRequester.query with correct relationship path', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      const expectedData = [{ id: 1, title: 'Post 1' }];
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await relation.list();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/posts',
        query: expect.any(Object),
      });
      expect(result).toEqual(expectedData);
    });

    it('should handle string parent id', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 'abc-123',
        httpRequester,
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/abc-123/relationships/posts',
        query: expect.any(Object),
      });
    });

    it('should pipe-encode composite parent id', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: [1, 'abc'],
        httpRequester,
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1%7Cabc/relationships/posts',
        query: expect.any(Object),
      });
    });

    it('should pass options to query serializer', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list({ search: 'title', pagination: { size: 5 } });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/posts',
        query: expect.objectContaining({ search: 'title' }),
      });
    });

    it('should key the projection on the listed collection', async () => {
      const relation = new Relation({
        name: 'articles',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
        listedCollection: 'posts',
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list({ fields: ['id', 'title'] });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/articles',
        query: { 'fields[posts]': 'id,title' },
      });
    });

    it('should key the projection on the relation name when the listed collection is not given', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list({ fields: ['id'] });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { 'fields[posts]': 'id' } }),
      );
    });

    it('should send the time zone of the call', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue([]);

      await relation.list({ timezone: 'Asia/Tokyo' });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { timezone: 'Asia/Tokyo' } }),
      );
    });

    it('should return typed data', async () => {
      interface Post {
        id: number;
        title: string;
      }
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      const expectedData: Post[] = [{ id: 1, title: 'Post 1' }];
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await relation.list<Post>();

      expect(result).toEqual(expectedData);
    });
  });

  describe('count', () => {
    it('should call httpRequester.query with correct relationship count path', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue({ count: 42 });

      const result = await relation.count();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/posts/count',
        query: expect.any(Object),
        skipDeserialization: true,
      });
      expect(result).toBe(42);
    });

    it('should handle string parent id for count', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 'abc-123',
        httpRequester,
      });
      httpRequester.query.mockResolvedValue({ count: 10 });

      const result = await relation.count();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/abc-123/relationships/posts/count',
        query: expect.any(Object),
        skipDeserialization: true,
      });
      expect(result).toBe(10);
    });

    it('should return null when the agent answers that count is deactivated', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue({ meta: { count: 'deactivated' } });

      await expect(relation.count()).resolves.toBeNull();
    });

    it('should read the raw count payload and send the time zone of the call', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue({ count: 5 });

      await relation.count({ timezone: 'Asia/Tokyo' });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/posts/count',
        query: { timezone: 'Asia/Tokyo' },
        skipDeserialization: true,
      });
    });

    it('should pass options to query serializer for count', async () => {
      const relation = new Relation({
        name: 'posts',
        collectionName: 'users',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue({ count: 5 });

      await relation.count({ search: 'draft' });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1/relationships/posts/count',
        query: expect.objectContaining({ search: 'draft' }),
        skipDeserialization: true,
      });
    });
  });

  describe('associate', () => {
    it('should call httpRequester.query with POST method and correct body', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.associate(42);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'post',
        path: '/forest/posts/1/relationships/tags',
        body: {
          data: [{ id: '42', type: 'tags' }],
        },
      });
    });

    it('should handle string target record id', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: 'abc',
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.associate('xyz-123');

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'post',
        path: '/forest/posts/abc/relationships/tags',
        body: {
          data: [{ id: 'xyz-123', type: 'tags' }],
        },
      });
    });

    it('should pipe-encode composite target record id', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: [1, 'abc'],
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.associate([42, 'x']);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'post',
        path: '/forest/posts/1%7Cabc/relationships/tags',
        body: {
          data: [{ id: '42|x', type: 'tags' }],
        },
      });
    });
  });

  describe('dissociate', () => {
    it('should call httpRequester.query with DELETE method and correct body', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.dissociate([42, 43]);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/posts/1/relationships/tags',
        body: {
          data: {
            attributes: {
              ids: ['42', '43'],
              collection_name: 'tags',
              all_records: false,
              all_records_ids_excluded: [],
            },
            type: 'action-requests',
          },
        },
      });
    });

    it('should handle string target record ids', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: 'abc',
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.dissociate(['xyz', 'def']);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/posts/abc/relationships/tags',
        body: {
          data: {
            attributes: {
              ids: ['xyz', 'def'],
              collection_name: 'tags',
              all_records: false,
              all_records_ids_excluded: [],
            },
            type: 'action-requests',
          },
        },
      });
    });

    it('should handle single record dissociation', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: 1,
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.dissociate([99]);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/posts/1/relationships/tags',
        body: {
          data: {
            attributes: {
              ids: ['99'],
              collection_name: 'tags',
              all_records: false,
              all_records_ids_excluded: [],
            },
            type: 'action-requests',
          },
        },
      });
    });

    it('should pipe-encode composite target record ids', async () => {
      const relation = new Relation({
        name: 'tags',
        collectionName: 'posts',
        parentId: [1, 'abc'],
        httpRequester,
      });
      httpRequester.query.mockResolvedValue(undefined);

      await relation.dissociate([
        [42, 'x'],
        [43, 'y'],
      ]);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/posts/1%7Cabc/relationships/tags',
        body: {
          data: {
            attributes: {
              ids: ['42|x', '43|y'],
              collection_name: 'tags',
              all_records: false,
              all_records_ids_excluded: [],
            },
            type: 'action-requests',
          },
        },
      });
    });
  });
});
