import type HttpRequester from '../../src/http-requester';

import { readFileSync } from 'fs';
import { join } from 'path';

import Relation from '../../src/domains/relation';
import AgentHttpError, { RecordNotFoundError } from '../../src/errors';

// Read rather than imported: enabling resolveJsonModule for one fixture would change the
// package's build config for every consumer.
const railsBody = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/forest-rails-smart-relation.json'), 'utf8'),
) as { data: unknown; included: { id: string }[] };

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

  describe('target', () => {
    const relationOf = (name: string, parentId: unknown = 42, extra = {}) =>
      new Relation({
        name,
        collectionName: 'claims',
        parentId: parentId as never,
        httpRequester,
        ...extra,
      });

    const parentWithLinkage = (relation: string, data: unknown) => ({
      data: { type: 'claims', id: '42', attributes: {}, relationships: { [relation]: { data } } },
    });

    const parentWithAttribute = (relation: string, value: unknown) => ({
      data: { type: 'claims', id: '42', attributes: { [relation]: value }, relationships: {} },
    });

    it('reads the parent record raw, projecting the one given field of the relation', async () => {
      httpRequester.query.mockResolvedValue(parentWithLinkage('card', { id: 'uuid-1' }));

      await relationOf('card', ['tenant-1', 5]).target('reference');

      expect(httpRequester.query).toHaveBeenCalledWith({
        method: 'get',
        path: '/forest/claims/tenant-1%7C5',
        query: { 'fields[claims]': 'card', 'fields[card]': 'reference' },
        skipDeserialization: true,
      });
    });

    it('returns the type and id the relation points to', async () => {
      httpRequester.query.mockResolvedValue(
        parentWithLinkage('commentable', { type: 'orders', id: '99' }),
      );

      await expect(relationOf('commentable').target('id')).resolves.toEqual({
        type: 'orders',
        id: '99',
      });
    });

    it('returns a packed composite id as the agent sent it', async () => {
      httpRequester.query.mockResolvedValue(parentWithLinkage('order', { id: 'acme|7' }));

      await expect(relationOf('order').target('id')).resolves.toEqual({ id: 'acme|7' });
    });

    // A forest-rails smart `belongs_to` emits the linkage but never lands in `included`, so a
    // deserialized read would drop the relation: the parent is read raw.
    describe.each([
      ['a linkage with no included entry', 'smart_owner', { type: 'User', id: '7' }],
      ['a reference attribute holding the id', 'owner_ref_id', { id: '7' }],
      ['a reference attribute holding the record', 'owner_ref_record', { id: '7' }],
    ])('against a captured forest-rails body, %s', (_label, relation, expected) => {
      it('returns the type and id the relation points to', async () => {
        httpRequester.query.mockResolvedValue(railsBody);

        const target = await relationOf(relation, 3).target('name');

        // User 7 is the smart target; `included` carries only User 6, the real association.
        expect(railsBody.included.map(i => i.id)).toEqual(['6']);
        expect(target).toEqual(expected);
      });
    });

    // A forest-rails `field ... reference:` serializes as a plain attribute whose value IS the id,
    // or the whole record when its block returns the record instead of its id.
    it.each([
      ['the id', 'uuid-1', 'uuid-1'],
      ['the record', { id: 2, name: 'Unrelated', title: null }, '2'],
    ])('reads an attribute holding %s', async (_label, value, expectedId) => {
      httpRequester.query.mockResolvedValue(parentWithAttribute('card', value));

      await expect(relationOf('card').target('reference')).resolves.toEqual({ id: expectedId });
    });

    it.each(['billing_address', 'BillingAddress', 'billing-address', 'KYCEvent'])(
      'reads the relation under its raw name (%s)',
      async name => {
        httpRequester.query.mockResolvedValue(parentWithLinkage(name, { id: 'ba-1' }));

        await expect(relationOf(name).target('id')).resolves.toEqual({ id: 'ba-1' });
      },
    );

    // `object.card&.id.to_s` is the idiomatic Ruby getter, and it answers "" for an unset
    // association. Reading it as an id would build an id-less URL that agents route to the index.
    it.each([
      ['an empty linkage', () => parentWithLinkage('card', null)],
      ['a linkage without an id', () => parentWithLinkage('card', {})],
      ['a linkage with an empty id', () => parentWithLinkage('card', { type: 'cards', id: '' })],
      ['no relationship nor attribute', () => ({ data: { type: 'claims', id: '42' } })],
      ['a null attribute', () => parentWithAttribute('card', null)],
      ['an empty-string attribute', () => parentWithAttribute('card', '')],
    ])('returns null on %s', async (_label, parent) => {
      httpRequester.query.mockResolvedValue(parent());

      await expect(relationOf('card').target('id')).resolves.toBeNull();
    });

    // Some agents answer a missing composite-key record with a 200 and no record.
    it.each([{}, { data: null }, null])(
      'throws RecordNotFoundError when the agent answers without the parent (%j)',
      async body => {
        httpRequester.query.mockResolvedValue(body);

        await expect(relationOf('card').target('id')).rejects.toThrow(
          new RecordNotFoundError('claims', '42'),
        );
      },
    );

    it('throws RecordNotFoundError when the agent answers 404 for the parent', async () => {
      httpRequester.query.mockRejectedValue(new AgentHttpError(404, {}, ''));

      await expect(relationOf('card').target('id')).rejects.toThrow(RecordNotFoundError);
    });

    it('rethrows any other failure of the parent read', async () => {
      const failure = new AgentHttpError(500, {}, '');
      httpRequester.query.mockRejectedValue(failure);

      await expect(relationOf('card').target('id')).rejects.toBe(failure);
    });

    it('projects the id of the relation when no field is given', async () => {
      httpRequester.query.mockResolvedValue(parentWithLinkage('card', { id: 'uuid-1' }));

      await relationOf('card').target();

      expect(httpRequester.query).toHaveBeenCalledWith(
        expect.objectContaining({ query: { 'fields[claims]': 'card', 'fields[card]': 'id' } }),
      );
    });

    it('logs the read as listRelatedData on the parent', async () => {
      const activityLogger = { run: jest.fn((_entry, operation) => operation()) };
      httpRequester.query.mockResolvedValue(parentWithLinkage('card', { id: 'uuid-1' }));

      await relationOf('card', 42, { activityLogger }).target('id');

      expect(activityLogger.run).toHaveBeenCalledWith(
        {
          action: 'listRelatedData',
          collectionName: 'claims',
          recordIds: ['42'],
          label: 'list relation "card"',
        },
        expect.any(Function),
        undefined,
      );
    });

    it('logs the read under the label and with the options its caller gives', async () => {
      const activityLogger = { run: jest.fn((_entry, operation) => operation()) };
      const beforeCall = jest.fn();
      httpRequester.query.mockResolvedValue(parentWithLinkage('card', { id: 'uuid-1' }));

      await relationOf('card', 42, { activityLogger, activityLogLabel: 'Card' }).target('id', {
        beforeCall,
      });

      expect(activityLogger.run).toHaveBeenCalledWith(
        expect.objectContaining({ label: 'Card' }),
        expect.any(Function),
        expect.objectContaining({ onLogged: beforeCall }),
      );
    });
  });

  describe('get', () => {
    const parentWithLinkage = (data: unknown) => ({
      data: { type: 'claims', id: '42', relationships: { card: { data } } },
    });
    const relationOf = (extra = {}) =>
      new Relation({
        name: 'card',
        collectionName: 'claims',
        parentId: 42,
        httpRequester,
        listedCollection: 'cards',
        relatedPrimaryKeys: ['id'],
        ...extra,
      });

    it('reads the link on the parent, then the related record by its id', async () => {
      httpRequester.query
        .mockResolvedValueOnce(parentWithLinkage({ id: 'uuid-1' }))
        .mockResolvedValueOnce({ reference: 'CARD-1' });

      await expect(relationOf().get({ fields: ['reference'] })).resolves.toEqual({
        collection: 'cards',
        id: ['uuid-1'],
        values: { reference: 'CARD-1' },
      });
      expect(httpRequester.query).toHaveBeenNthCalledWith(1, {
        method: 'get',
        path: '/forest/claims/42',
        query: { 'fields[claims]': 'card', 'fields[card]': 'reference' },
        skipDeserialization: true,
      });
      expect(httpRequester.query).toHaveBeenNthCalledWith(2, {
        method: 'get',
        path: '/forest/cards/uuid-1',
        query: { 'fields[cards]': 'reference' },
      });
    });

    it.each<{ fields?: string[] }>([{ fields: undefined }, { fields: [] }])(
      'projects the first primary key on both reads when fields is $fields',
      async ({ fields }) => {
        httpRequester.query
          .mockResolvedValueOnce(parentWithLinkage({ id: 'uuid-1' }))
          .mockResolvedValueOnce({ id: 'uuid-1' });

        await relationOf().get({ fields });

        expect(httpRequester.query).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ query: { 'fields[claims]': 'card', 'fields[card]': 'id' } }),
        );
        expect(httpRequester.query).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ query: { 'fields[cards]': 'id' } }),
        );
      },
    );

    // The agent rejects several sub-fields of one relation in a single projection.
    it('projects only the first field on the parent and every field on the related record', async () => {
      httpRequester.query
        .mockResolvedValueOnce(parentWithLinkage({ id: 'uuid-1' }))
        .mockResolvedValueOnce({ reference: 'CARD-1', label: 'Card' });

      await relationOf().get({ fields: ['reference', 'label'] });

      expect(httpRequester.query).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          query: { 'fields[claims]': 'card', 'fields[card]': 'reference' },
        }),
      );
      expect(httpRequester.query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ query: { 'fields[cards]': 'reference,label' } }),
      );
    });

    it('splits a packed id when the related key is composite', async () => {
      httpRequester.query
        .mockResolvedValueOnce(parentWithLinkage({ id: 'acme|7' }))
        .mockResolvedValueOnce({ tenantId: 'acme' });

      const related = await relationOf({
        listedCollection: 'orders',
        relatedPrimaryKeys: ['tenantId', 'orderId'],
      }).get();

      expect(related?.id).toEqual(['acme', '7']);
      expect(httpRequester.query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ path: '/forest/orders/acme%7C7' }),
      );
    });

    it('keeps a single-key value whole and refuses to read it when it holds a pipe', async () => {
      httpRequester.query.mockResolvedValueOnce(parentWithLinkage({ id: 'acme|corp' }));

      await expect(relationOf().get()).rejects.toThrow(
        'Composite record id part "acme|corp" cannot contain the "|" separator',
      );
      expect(httpRequester.query).toHaveBeenCalledTimes(1);
    });

    it('returns null on an unset relation, without reading the related record', async () => {
      httpRequester.query.mockResolvedValueOnce(parentWithLinkage(null));

      await expect(relationOf().get()).resolves.toBeNull();
      expect(httpRequester.query).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a 404', () => Promise.reject(new AgentHttpError(404, {}, ''))],
      ['an empty record', () => Promise.resolve({})],
      ['no record', () => Promise.resolve(null)],
    ])('returns null when the related record answers %s', async (_label, answer) => {
      httpRequester.query.mockResolvedValueOnce(parentWithLinkage({ id: 'uuid-1' }));
      httpRequester.query.mockImplementationOnce(answer as never);

      await expect(relationOf().get()).resolves.toBeNull();
    });

    it('rethrows any other failure of the related read', async () => {
      const failure = new AgentHttpError(500, {}, '');
      httpRequester.query
        .mockResolvedValueOnce(parentWithLinkage({ id: 'uuid-1' }))
        .mockRejectedValueOnce(failure);

      await expect(relationOf().get()).rejects.toBe(failure);
    });

    it('throws RecordNotFoundError when the agent answers without the parent', async () => {
      httpRequester.query.mockResolvedValueOnce({ data: null });

      await expect(relationOf().get()).rejects.toThrow(RecordNotFoundError);
    });

    it('logs both reads as one listRelatedData entry on the parent, under its label', async () => {
      const steps: string[] = [];
      const activityLogger = {
        run: jest.fn(async (_entry, operation) => {
          steps.push('opened');
          const result = await operation();
          steps.push('closed');

          return result;
        }),
      };
      httpRequester.query
        .mockImplementationOnce(async () => {
          steps.push('parent');

          return parentWithLinkage({ id: 'uuid-1' });
        })
        .mockImplementationOnce(async () => {
          steps.push('related');

          return { id: 'uuid-1' };
        });

      await relationOf({ activityLogger, activityLogLabel: 'list relation "Card"' }).get();

      expect(activityLogger.run).toHaveBeenCalledTimes(1);
      expect(activityLogger.run).toHaveBeenCalledWith(
        {
          action: 'listRelatedData',
          collectionName: 'claims',
          recordIds: ['42'],
          label: 'list relation "Card"',
        },
        expect.any(Function),
        undefined,
      );
      expect(steps).toEqual(['opened', 'parent', 'related', 'closed']);
    });

    it.each([
      ['its collection is unknown', { listedCollection: undefined }],
      ['its keys are unknown', { relatedPrimaryKeys: [] }],
    ])('refuses to read a relation whose %s, before any call', async (_label, extra) => {
      await expect(relationOf(extra).get()).rejects.toThrow(
        'Relation "card" of "claims" cannot be read: name its collection with listedCollection and give the client its schema',
      );
      expect(httpRequester.query).not.toHaveBeenCalled();
    });
  });
});
