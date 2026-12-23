import type { ForestServerClient } from '../../src/http-client';
import type { ForestSchemaCollection } from '@forestadmin/forestadmin-client';

import {
  type ForestSchema,
  clearSchemaCache,
  fetchForestSchema,
  getActionsOfCollection,
  getCollectionNames,
  getFieldsOfCollection,
  setSchemaCache,
} from '../../src/utils/schema-fetcher';
import createMockForestServerClient from '../helpers/forest-server-client';

describe('schema-fetcher', () => {
  let mockForestServerClient: jest.Mocked<ForestServerClient>;

  beforeEach(() => {
    mockForestServerClient = createMockForestServerClient();
    clearSchemaCache();
  });

  describe('fetchForestSchema', () => {
    const mockCollections = [
      { name: 'users', fields: [{ field: 'id', type: 'Number' }] },
      { name: 'products', fields: [{ field: 'name', type: 'String' }] },
    ];

    it('should fetch schema from http client and return collections', async () => {
      mockForestServerClient.fetchSchema.mockResolvedValue(mockCollections as any);

      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).toHaveBeenCalled();
      expect(result.collections).toHaveLength(2);
      expect(result.collections[0].name).toBe('users');
      expect(result.collections[1].name).toBe('products');
    });

    it('shares one request between callers on a cold cache, and asks again after it fails', async () => {
      mockForestServerClient.fetchSchema
        .mockRejectedValueOnce(new Error('unreachable'))
        .mockResolvedValue(mockCollections as any);

      const failed = await Promise.allSettled([
        fetchForestSchema(mockForestServerClient),
        fetchForestSchema(mockForestServerClient),
      ]);
      const [first, second] = await Promise.all([
        fetchForestSchema(mockForestServerClient),
        fetchForestSchema(mockForestServerClient),
      ]);

      expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(2);
      expect(first.collections).toEqual(mockCollections);
      expect(second).toBe(first);
    });

    it('should use cached schema on subsequent calls', async () => {
      mockForestServerClient.fetchSchema.mockResolvedValue(mockCollections as any);

      const result1 = await fetchForestSchema(mockForestServerClient);
      const result2 = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
      expect(result1).toEqual(result2);
    });

    it('should refetch schema after cache expires (24 hours)', async () => {
      const oldSchema: ForestSchema = {
        collections: [{ name: 'old_collection', fields: [] }],
      };
      const newCollections = [{ name: 'new_collection', fields: [] }];

      // Set cache with an old timestamp (more than 24 hours ago)
      const oneDayAgo = Date.now() - 25 * 60 * 60 * 1000;
      setSchemaCache(oldSchema, oneDayAgo);

      mockForestServerClient.fetchSchema.mockResolvedValue(newCollections as any);

      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
      expect(result.collections).toHaveLength(1);
      expect(result.collections[0].name).toBe('new_collection');
    });

    it('should not refetch schema before cache expires', async () => {
      const cachedSchema: ForestSchema = {
        collections: [{ name: 'cached_collection', fields: [] }],
      };

      // Set cache with a recent timestamp (less than 24 hours ago)
      const recentTime = Date.now() - 1 * 60 * 60 * 1000; // 1 hour ago
      setSchemaCache(cachedSchema, recentTime);

      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).not.toHaveBeenCalled();
      expect(result).toEqual(cachedSchema);
    });

    it('should throw error when http client fetchSchema fails', async () => {
      mockForestServerClient.fetchSchema.mockRejectedValue(
        new Error('Failed to fetch forest schema: Server error message'),
      );

      await expect(fetchForestSchema(mockForestServerClient)).rejects.toThrow(
        'Failed to fetch forest schema: Server error message',
      );
    });

    it('fetches again on the next call when the server returned no collections yet', async () => {
      mockForestServerClient.fetchSchema
        .mockResolvedValueOnce({} as unknown as ForestSchemaCollection[])
        .mockResolvedValueOnce(mockCollections as unknown as ForestSchemaCollection[]);

      await expect(fetchForestSchema(mockForestServerClient)).rejects.toThrow(
        'Forest Admin has no schema for this environment, and will not until the developer ' +
          'starts the agent with schema upload enabled; this call works again once Forest Admin ' +
          'has the schema.',
      );
      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(2);
      expect(result.collections.map(collection => collection.name)).toEqual(['users', 'products']);
    });
  });

  describe('getCollectionNames', () => {
    it('should extract collection names from schema', () => {
      const schema: ForestSchema = {
        collections: [
          { name: 'users', fields: [] },
          { name: 'products', fields: [] },
          { name: 'orders', fields: [] },
        ],
      };

      const result = getCollectionNames(schema);

      expect(result).toEqual(['users', 'products', 'orders']);
    });

    it('should return empty array for empty collections', () => {
      const schema: ForestSchema = {
        collections: [],
      };

      const result = getCollectionNames(schema);

      expect(result).toEqual([]);
    });
  });

  describe('clearSchemaCache', () => {
    it('should clear the cache so next fetch makes API call', async () => {
      const collections = [{ name: 'test', fields: [] }];

      mockForestServerClient.fetchSchema.mockResolvedValue(collections as any);

      // First fetch
      await fetchForestSchema(mockForestServerClient);
      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(1);

      // Clear cache
      clearSchemaCache();

      // Second fetch should make API call
      await fetchForestSchema(mockForestServerClient);
      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(2);
    });
  });

  describe('setSchemaCache', () => {
    it('should set cache with current timestamp by default', async () => {
      const schema: ForestSchema = {
        collections: [{ name: 'cached', fields: [] }],
      };

      setSchemaCache(schema);

      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).not.toHaveBeenCalled();
      expect(result).toEqual(schema);
    });

    it('should set cache with custom timestamp', async () => {
      const schema: ForestSchema = {
        collections: [{ name: 'old_cached', fields: [] }],
      };
      const newCollections = [{ name: 'new', fields: [] }];

      // Set cache with old timestamp
      const oldTime = Date.now() - 25 * 60 * 60 * 1000;
      setSchemaCache(schema, oldTime);

      mockForestServerClient.fetchSchema.mockResolvedValue(newCollections as any);

      const result = await fetchForestSchema(mockForestServerClient);

      expect(mockForestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
      expect(result.collections).toHaveLength(1);
      expect(result.collections[0].name).toBe('new');
    });
  });

  describe('a collection missing from the schema', () => {
    const schema = { collections: [] } as ForestSchema;

    it('is refused with the same error when reading its fields', () => {
      expect(() => getFieldsOfCollection(schema, 'ghost')).toThrow(
        'Collection "ghost" not found in schema',
      );
    });

    it('is refused with the same error when reading its actions', () => {
      expect(() => getActionsOfCollection(schema, 'ghost')).toThrow(
        'Collection "ghost" not found in schema',
      );
    });
  });
});
