import type { ActionEndpointsByCollection } from '../../src/domains/action';
import type { RelationOptions } from '../../src/domains/relation';
import type HttpRequester from '../../src/http-requester';

import { PassThrough } from 'stream';

import FieldFormStates from '../../src/action-fields/field-form-states';
import Collection from '../../src/domains/collection';
import agentSchemaOf from '../../src/schema/agent-schema';

jest.mock('../../src/action-fields/field-form-states');

describe('Collection', () => {
  let httpRequester: jest.Mocked<HttpRequester>;
  let collection: Collection;
  const actionEndpoints = {
    users: {
      sendEmail: {
        name: 'Send Email',
        endpoint: '/forest/actions/send-email',
        id: 'Send@@@Email',
        hooks: { load: false, change: [] },
        fields: [],
      },
    },
  } as ActionEndpointsByCollection;

  beforeEach(() => {
    jest.clearAllMocks();
    httpRequester = {
      query: jest.fn(),
      stream: jest.fn(),
    } as any;
    collection = new Collection({ name: 'users', httpRequester, actionEndpoints });
  });

  describe('list', () => {
    it('should call httpRequester.query with correct parameters', async () => {
      const expectedData = [{ id: 1, name: 'John' }];
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await collection.list();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users',
        query: expect.any(Object),
      });
      expect(result).toEqual(expectedData);
    });

    it('should pass options to query serializer', async () => {
      httpRequester.query.mockResolvedValue([]);

      await collection.list({ search: 'john', pagination: { size: 10 } });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users',
        query: expect.objectContaining({ search: 'john' }),
      });
    });
  });

  describe('search', () => {
    it('should call list with search option', async () => {
      const expectedData = [{ id: 1, name: 'John' }];
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await collection.search('john');

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users',
        query: expect.objectContaining({ search: 'john' }),
      });
      expect(result).toEqual(expectedData);
    });
  });

  describe('count', () => {
    it('should return the count from the response', async () => {
      httpRequester.query.mockResolvedValue({ count: 42 });

      const result = await collection.count();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/count',
        query: expect.any(Object),
        skipDeserialization: true,
      });
      expect(result).toBe(42);
    });

    it('should return null when the agent answers that count is deactivated', async () => {
      httpRequester.query.mockResolvedValue({ meta: { count: 'deactivated' } });

      await expect(collection.count()).resolves.toBeNull();
    });

    it('should return NaN when the agent answers neither a count nor the deactivated marker', async () => {
      httpRequester.query.mockResolvedValue({});

      await expect(collection.count()).resolves.toBeNaN();
    });

    it.each([[''], [false], [[]], [null], ['5']])(
      'should return NaN rather than a number the agent did not answer, for a count of %j',
      async count => {
        httpRequester.query.mockResolvedValue({ count });

        await expect(collection.count()).resolves.toBeNaN();
      },
    );

    it('should send the time zone of the call', async () => {
      httpRequester.query.mockResolvedValue({ count: 1 });

      await collection.count({ timezone: 'Asia/Tokyo' });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { timezone: 'Asia/Tokyo' } }),
      );
    });

    it('should pass options to query serializer', async () => {
      httpRequester.query.mockResolvedValue({ count: 10 });

      await collection.count({ search: 'john' });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/count',
        query: expect.objectContaining({ search: 'john' }),
        skipDeserialization: true,
      });
    });
  });

  describe('create', () => {
    it('should call httpRequester.query with POST method and correct body', async () => {
      const attributes = { name: 'John', email: 'john@example.com' };
      const expectedData = { id: 1, ...attributes };
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await collection.create(attributes);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'post',
        path: '/forest/users',
        body: {
          data: {
            attributes,
            type: 'users',
          },
        },
      });
      expect(result).toEqual(expectedData);
    });
  });

  describe('update', () => {
    it('should call httpRequester.query with PUT method and correct body', async () => {
      const attributes = { name: 'John Updated' };
      const expectedData = { id: 1, name: 'John Updated' };
      httpRequester.query.mockResolvedValue(expectedData);

      const result = await collection.update(1, attributes);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'put',
        path: '/forest/users/1',
        body: {
          data: {
            attributes,
            type: 'users',
            id: '1',
          },
        },
      });
      expect(result).toEqual(expectedData);
    });

    it('should handle string id', async () => {
      httpRequester.query.mockResolvedValue({});

      await collection.update('abc-123', { name: 'Test' });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'put',
        path: '/forest/users/abc-123',
        body: expect.objectContaining({
          data: expect.objectContaining({ id: 'abc-123' }),
        }),
      });
    });

    it('should pipe-encode composite primary keys', async () => {
      httpRequester.query.mockResolvedValue({});

      await collection.update([1, 'abc'], { name: 'Test' });

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'put',
        path: '/forest/users/1%7Cabc',
        body: expect.objectContaining({
          data: expect.objectContaining({ id: '1|abc' }),
        }),
      });
    });
  });

  describe('getOne', () => {
    it('deserializes by default (skipDeserialization not set)', async () => {
      httpRequester.query.mockResolvedValue({ id: 7, name: 'Alice' });

      const result = await collection.getOne(7);

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'get',
          path: '/forest/users/7',
          skipDeserialization: false,
        }),
      );
      expect(result).toEqual({ id: 7, name: 'Alice' });
    });

    it('returns the raw JSON:API body when skipDeserialization is set', async () => {
      const body = {
        data: { relationships: { commentable: { data: { type: 'orders', id: '99' } } } },
      };
      httpRequester.query.mockResolvedValue(body);

      const result = await collection.getOne(
        7,
        { fields: ['commentable@@@id'] },
        { skipDeserialization: true },
      );

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ skipDeserialization: true }),
      );
      expect(result).toEqual(body);
    });
  });

  describe('delete', () => {
    it('should call httpRequester.query with DELETE method and correct body', async () => {
      httpRequester.query.mockResolvedValue({});

      await collection.delete([1, 2, 3]);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/users',
        body: {
          data: {
            attributes: {
              collection_name: 'users',
              ids: ['1', '2', '3'],
            },
            type: 'action-requests',
          },
        },
      });
    });

    it('should handle string ids', async () => {
      httpRequester.query.mockResolvedValue({});

      await collection.delete(['abc', 'def']);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/users',
        body: {
          data: {
            attributes: {
              collection_name: 'users',
              ids: ['abc', 'def'],
            },
            type: 'action-requests',
          },
        },
      });
    });

    it('should pipe-encode composite primary keys', async () => {
      httpRequester.query.mockResolvedValue({});

      await collection.delete([
        [1, 'abc'],
        [2, 'def'],
      ]);

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'delete',
        path: '/forest/users',
        body: {
          data: {
            attributes: {
              collection_name: 'users',
              ids: ['1|abc', '2|def'],
            },
            type: 'action-requests',
          },
        },
      });
    });
  });

  describe('exportCsv', () => {
    it('should call httpRequester.stream with correct parameters', async () => {
      const mockStream = new PassThrough() as any;
      httpRequester.stream.mockResolvedValue(undefined);

      await collection.exportCsv(mockStream);

      expect(httpRequester.stream).toHaveBeenCalledWith({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        query: expect.any(Object),
        stream: mockStream,
      });
    });

    it('should include fields in header query param', async () => {
      const mockStream = new PassThrough() as any;
      httpRequester.stream.mockResolvedValue(undefined);

      await collection.exportCsv(mockStream, { fields: ['id', 'name'] });

      expect(httpRequester.stream).toHaveBeenCalledWith({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        query: expect.objectContaining({
          header: JSON.stringify(['id', 'name']),
        }),
        stream: mockStream,
      });
    });
  });

  describe('segment', () => {
    it('should return a Segment instance', () => {
      const segment = collection.segment('active-users');
      expect(segment).toBeDefined();
    });
  });

  describe('liveQuerySegment', () => {
    it('should return a Segment instance with live query options', () => {
      const segment = collection.liveQuerySegment({
        connectionName: 'main',
        query: 'SELECT * FROM users WHERE active = true',
      });
      expect(segment).toBeDefined();
    });
  });

  describe('relation', () => {
    it('should return a Relation instance', () => {
      const relation = collection.relation('posts', 1);
      expect(relation).toBeDefined();
    });

    it('should project a relation list on the listed collection it is given', async () => {
      httpRequester.query.mockResolvedValue([]);

      await collection
        .relation('articles', 1, { listedCollection: 'posts' })
        .list({ fields: ['title'] });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { 'fields[posts]': 'title' } }),
      );
    });

    describe('with the schema of the agent', () => {
      const schema = agentSchemaOf([
        {
          name: 'users',
          fields: [
            { field: 'articles', reference: 'posts.id' },
            {
              field: 'subject',
              reference: null,
              polymorphicReferencedModels: ['posts', 'comments'],
            },
          ],
          actions: [],
        },
        {
          name: 'posts',
          fields: [
            { field: 'tenantId', isPrimaryKey: true },
            { field: 'postId', isPrimaryKey: true },
            { field: 'title' },
          ],
          actions: [],
        },
      ]);

      it('should read a related record on the collection and keys the schema gives', async () => {
        httpRequester.query
          .mockResolvedValueOnce({
            data: { relationships: { articles: { data: { id: 'acme|7' } } } },
          })
          .mockResolvedValueOnce({ title: 'Hello' });

        await expect(
          new Collection({ name: 'users', httpRequester, schema })
            .relation('articles', 1)
            .get({ fields: ['title'] }),
        ).resolves.toEqual({ collection: 'posts', id: ['acme', '7'], values: { title: 'Hello' } });
        expect(httpRequester.query).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            path: '/forest/posts/acme%7C7',
            query: { 'fields[posts]': 'title' },
          }),
        );
      });

      it('should read a polymorphic related record on the collection the caller names', async () => {
        httpRequester.query
          .mockResolvedValueOnce({
            data: { relationships: { subject: { data: { id: 'acme|7' } } } },
          })
          .mockResolvedValueOnce({ title: 'Hello' });

        const related = await new Collection({ name: 'users', httpRequester, schema })
          .relation('subject', 1, { listedCollection: 'posts' })
          .get({ fields: ['title'] });

        expect(related?.id).toEqual(['acme', '7']);
      });

      it.each([
        ['a polymorphic relation with no collection named', 'subject', undefined],
        ['a collection the schema does not hold', 'articles', { listedCollection: 'drafts' }],
      ])('should refuse to read %s, before any call', async (_label, name, options) => {
        await expect(
          new Collection({ name: 'users', httpRequester, schema }).relation(name, 1, options).get(),
        ).rejects.toThrow(
          'cannot be read: name its collection with listedCollection and give the client its schema',
        );
        expect(httpRequester.query).not.toHaveBeenCalled();
      });

      it('should project a relation list on the target the schema gives', async () => {
        httpRequester.query.mockResolvedValue([]);

        await new Collection({ name: 'users', httpRequester, schema })
          .relation('articles', 1)
          .list({ fields: ['title'] });

        expect(httpRequester.query).toHaveBeenCalledWith(
          expect.objectContaining({ query: { 'fields[posts]': 'title' } }),
        );
      });

      it('should prefer the listed collection given as a plain third argument', async () => {
        httpRequester.query.mockResolvedValue([]);

        await new Collection({ name: 'users', httpRequester, schema })
          .relation('articles', 1, 'drafts')
          .list({ fields: ['title'] });

        expect(httpRequester.query).toHaveBeenCalledWith(
          expect.objectContaining({ query: { 'fields[drafts]': 'title' } }),
        );
      });

      it('should project a polymorphic relation on its name', async () => {
        httpRequester.query.mockResolvedValue([]);

        await new Collection({ name: 'users', httpRequester, schema })
          .relation('subject', 1)
          .list({ fields: ['title'] });

        expect(httpRequester.query).toHaveBeenCalledWith(
          expect.objectContaining({ query: { 'fields[subject]': 'title' } }),
        );
      });

      it('should take a listed collection held as a string or as options', async () => {
        httpRequester.query.mockResolvedValue([]);
        const options = { listedCollection: 'drafts' } as string | RelationOptions;

        await new Collection({ name: 'users', httpRequester, schema })
          .relation('articles', 1, options)
          .list({ fields: ['title'] });

        expect(httpRequester.query).toHaveBeenCalledWith(
          expect.objectContaining({ query: { 'fields[drafts]': 'title' } }),
        );
      });

      it('should prefer the listed collection the caller gives', async () => {
        httpRequester.query.mockResolvedValue([]);

        await new Collection({ name: 'users', httpRequester, schema })
          .relation('articles', 1, { listedCollection: 'drafts' })
          .list({ fields: ['title'] });

        expect(httpRequester.query).toHaveBeenCalledWith(
          expect.objectContaining({ query: { 'fields[drafts]': 'title' } }),
        );
      });
    });

    it('should take the listed collection as a plain third argument', async () => {
      httpRequester.query.mockResolvedValue([]);

      await collection.relation('articles', 1, 'posts').list({ fields: ['title'] });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { 'fields[posts]': 'title' } }),
      );
    });

    it('should project on the relation name when nothing names its target', async () => {
      httpRequester.query.mockResolvedValue([]);

      await collection.relation('articles', 1).list({ fields: ['title'] });

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { 'fields[articles]': 'title' } }),
      );
    });

    it('should pipe-encode composite parent ids when querying the relationship', async () => {
      httpRequester.query.mockResolvedValue([]);

      await collection.relation('posts', [1, 'abc']).list();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/users/1%7Cabc/relationships/posts',
        query: expect.any(Object),
      });
    });
  });

  describe('action', () => {
    beforeEach(() => {
      jest.mocked(FieldFormStates).prototype.getFields.mockReturnValue([]);
    });

    it('should refuse an action of a client built without a schema', async () => {
      const schemaless = new Collection({ name: 'users', httpRequester });

      await expect(schemaless.action('sendEmail')).rejects.toThrow(
        'Action sendEmail cannot run: the client was built without a schema',
      );
    });

    it('should throw error if collection not found in action endpoints', async () => {
      const collectionWithoutActions = new Collection({
        name: 'unknown',
        httpRequester,
        actionEndpoints: {},
      });

      await expect(collectionWithoutActions.action('test')).rejects.toThrow(
        'Collection unknown not found in schema',
      );
    });

    it('should throw error if action not found in collection', async () => {
      await expect(collection.action('unknownAction')).rejects.toThrow(
        'Action unknownAction not found in collection users',
      );
    });

    it('should throw error if action has no endpoint', async () => {
      const endpointsWithNoEndpoint = {
        users: {
          noEndpointAction: { name: 'No Endpoint Action' },
        },
      } as any;
      const collectionWithBadAction = new Collection({
        name: 'users',
        httpRequester,
        actionEndpoints: endpointsWithNoEndpoint,
      });

      await expect(collectionWithBadAction.action('noEndpointAction')).rejects.toThrow(
        'Action noEndpointAction not found in collection users',
      );
    });

    it('should return an Action instance when action is found', async () => {
      const result = await collection.action('sendEmail');

      expect(result).toBeDefined();
    });

    it('should handle recordId in action context', async () => {
      const result = await collection.action('sendEmail', { recordId: '123' });

      expect(result).toBeDefined();
    });

    it('should handle recordIds array in action context', async () => {
      const result = await collection.action('sendEmail', { recordIds: ['1', '2', '3'] });

      expect(result).toBeDefined();
    });

    it('should handle numeric recordId in action context', async () => {
      const result = await collection.action('sendEmail', { recordId: 456 });

      expect(result).toBeDefined();
    });

    it('should handle empty action context', async () => {
      const result = await collection.action('sendEmail', {});

      expect(result).toBeDefined();
    });

    it('should forward the action context timezone to the form states', async () => {
      await collection.action('sendEmail', { recordIds: ['1'], timezone: 'America/New_York' });

      expect(FieldFormStates).toHaveBeenCalledWith({
        actionName: 'sendEmail',
        actionPath: '/forest/actions/send-email',
        collectionName: 'users',
        httpRequester,
        ids: ['1'],
        hooks: { load: false, change: [] },
        fallbackFields: [],
        fallbackLayout: undefined,
        timezone: 'America/New_York',
        actionId: 'Send@@@Email',
      });
    });

    it('should forward no timezone when the action context omits it', async () => {
      await collection.action('sendEmail', { recordIds: ['1'] });

      expect(FieldFormStates).toHaveBeenCalledWith({
        actionName: 'sendEmail',
        actionPath: '/forest/actions/send-email',
        collectionName: 'users',
        httpRequester,
        ids: ['1'],
        hooks: { load: false, change: [] },
        fallbackFields: [],
        fallbackLayout: undefined,
        timezone: undefined,
        actionId: 'Send@@@Email',
      });
    });

    it('should pipe-encode composite recordIds when executing the action', async () => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (
        await collection.action('sendEmail', {
          recordIds: [
            [1, 'abc'],
            [2, 'def'],
          ],
        })
      ).execute();

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'post',
          path: '/forest/actions/send-email',
          body: expect.objectContaining({
            data: expect.objectContaining({
              attributes: expect.objectContaining({ ids: ['1|abc', '2|def'] }),
            }),
          }),
        }),
      );
    });

    it.each([
      ['recordId', { recordId: 0 }],
      ['recordIds', { recordIds: [0] }],
    ])('should send a numeric id 0 given as %s', async (_, context) => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (await collection.action('sendEmail', context)).execute();

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            data: expect.objectContaining({
              attributes: expect.objectContaining({ ids: ['0'] }),
            }),
          }),
        }),
      );
    });

    it('should send no id for an empty recordId', async () => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (await collection.action('sendEmail', { recordId: '' })).execute();

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            data: expect.objectContaining({
              attributes: expect.objectContaining({ ids: [] }),
            }),
          }),
        }),
      );
    });

    it('should execute in the action context timezone', async () => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (
        await collection.action('sendEmail', {
          recordIds: ['1'],
          timezone: 'America/New_York',
        })
      ).execute();

      expect(httpRequester.query).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: 'post', query: { timezone: 'America/New_York' } }),
      );
    });

    it("should execute in the requester's timezone when the action context sets none", async () => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (await collection.action('sendEmail', { recordIds: ['1'] })).execute();

      expect(httpRequester.query.mock.calls.at(-1)[0]).not.toHaveProperty('query');
    });

    it('should pipe-encode a composite recordId when executing the action', async () => {
      httpRequester.query.mockResolvedValue({ success: 'ok' });

      await (await collection.action('sendEmail', { recordId: [42, 'x'] })).execute();

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            data: expect.objectContaining({
              attributes: expect.objectContaining({ ids: ['42|x'] }),
            }),
          }),
        }),
      );
    });
  });

  describe('capabilities', () => {
    it('should call POST /forest/_internal/capabilities with collection name', async () => {
      httpRequester.query.mockResolvedValue({
        collections: [
          {
            name: 'users',
            fields: [{ name: 'id', type: 'Number', operators: ['Equal', 'NotEqual'] }],
          },
        ],
      });

      const result = await collection.capabilities();

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'post',
        path: '/forest/_internal/capabilities',
        body: { collectionNames: ['users'] },
      });
      expect(result.fields).toEqual([
        { name: 'id', type: 'Number', operators: ['Equal', 'NotEqual'] },
      ]);
    });

    it('should return fields from the matching collection', async () => {
      httpRequester.query.mockResolvedValue({
        collections: [
          { name: 'other', fields: [{ name: 'x', type: 'String', operators: [] }] },
          {
            name: 'users',
            fields: [
              { name: 'id', type: 'Number', operators: ['Equal'] },
              { name: 'email', type: 'String', operators: ['Contains'] },
            ],
          },
        ],
      });

      const result = await collection.capabilities();

      expect(result.fields).toHaveLength(2);
      expect(result.fields[0].name).toBe('id');
      expect(result.fields[1].name).toBe('email');
    });

    it('should throw error when collection not found in response', async () => {
      httpRequester.query.mockResolvedValue({
        collections: [{ name: 'other', fields: [] }],
      });

      await expect(collection.capabilities()).rejects.toThrow(
        'Collection "users" not found in capabilities response. Available: other',
      );
    });

    it('should throw error with empty available list when no collections in response', async () => {
      httpRequester.query.mockResolvedValue({
        collections: [],
      });

      await expect(collection.capabilities()).rejects.toThrow(
        'Collection "users" not found in capabilities response. Available: none',
      );
    });
  });
});
