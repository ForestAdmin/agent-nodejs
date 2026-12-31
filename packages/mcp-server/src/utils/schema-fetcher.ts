import type {
  ForestSchemaAction,
  ForestSchemaCollection,
  ForestSchemaField,
  ForestServerClient,
} from '../http-client';

/**
 * Schema Fetcher Utility
 *
 * Fetches the Forest Admin schema from the `/liana/forest-schema` endpoint
 * and caches it for 24 hours.
 */

// Re-export types for backwards compatibility
export type ForestField = ForestSchemaField;
export type ForestAction = ForestSchemaAction;
export type ForestCollection = ForestSchemaCollection;

export interface ForestSchema {
  collections: ForestCollection[];
}

interface SchemaCache {
  schema: ForestSchema;
  fetchedAt: number;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

let schemaCache: SchemaCache | null = null;
// Concurrent callers on a cold cache share one request.
let pendingFetch: Promise<ForestSchema> | null = null;

/**
 * Fetches the Forest Admin schema from the server.
 * The schema is cached for 24 hours to reduce API calls.
 *
 * @param forestServerClient - The Forest server client to use for fetching the schema
 * @returns The Forest Admin schema containing collections
 */
export async function fetchForestSchema(
  forestServerClient: ForestServerClient,
): Promise<ForestSchema> {
  const now = Date.now();

  // Return cached schema if it's still valid (less than 24 hours old)
  if (schemaCache && now - schemaCache.fetchedAt < ONE_DAY_MS) {
    return schemaCache.schema;
  }

  pendingFetch ??= (async () => {
    const collections = await forestServerClient.fetchSchema();

    if (!Array.isArray(collections)) {
      throw new Error(
        'Forest Admin has no schema for this environment, and will not until the developer ' +
          'starts the agent with schema upload enabled; this call works again once Forest Admin ' +
          'has the schema.',
      );
    }

    schemaCache = { schema: { collections }, fetchedAt: now };

    return { collections };
  })().finally(() => {
    pendingFetch = null;
  });

  return pendingFetch;
}

/**
 * Extracts collection names from the Forest Admin schema.
 *
 * @param schema - The Forest Admin schema
 * @returns Array of collection names
 */
export function getCollectionNames(schema: ForestSchema): string[] {
  return schema.collections.map(collection => collection.name);
}

// A collection out of the caller's role must be refused exactly like a missing one.
export function collectionNotFoundError(collectionName: string): Error {
  return new Error(`Collection "${collectionName}" not found in schema`);
}

export function getFieldsOfCollection(schema: ForestSchema, collectionName: string): ForestField[] {
  const collection = schema.collections.find(col => col.name === collectionName);

  if (!collection) {
    throw collectionNotFoundError(collectionName);
  }

  return collection.fields;
}

/**
 * Clears the schema cache. Useful for testing.
 */
export function clearSchemaCache(): void {
  schemaCache = null;
  pendingFetch = null;
}

/**
 * Sets the schema cache. Useful for testing.
 */
export function setSchemaCache(schema: ForestSchema, fetchedAt?: number): void {
  schemaCache = {
    schema,
    fetchedAt: fetchedAt ?? Date.now(),
  };
}

/**
 * Extracts actions from a collection in the Forest Admin schema.
 */
export function getActionsOfCollection(
  schema: ForestSchema,
  collectionName: string,
): ForestAction[] {
  const collection = schema.collections.find(col => col.name === collectionName);

  if (!collection) {
    throw collectionNotFoundError(collectionName);
  }

  return collection.actions || [];
}
