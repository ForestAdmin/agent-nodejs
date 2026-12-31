import type { ForestServerClient } from '../../src/http-client';
import type { Logger } from '../../src/server';

import CollectionNames, {
  COLLECTION_NAMES_RETRY_COOLDOWN_MS,
} from '../../src/utils/collection-names';
import { clearSchemaCache } from '../../src/utils/schema-fetcher';
import createMockForestServerClient from '../helpers/forest-server-client';

type Collections = Awaited<ReturnType<ForestServerClient['fetchSchema']>>;

const NO_SCHEMA = {} as unknown as Collections;
const USERS = [{ name: 'users', fields: [] }] as unknown as Collections;
const BOOT_TIME = 1_000_000;

function deferred() {
  let resolve: (collections: Collections) => void = () => undefined;
  const promise = new Promise<Collections>(done => {
    resolve = done;
  });

  return { promise, resolve };
}

describe('CollectionNames', () => {
  let forestServerClient: jest.Mocked<ForestServerClient>;
  let logger: jest.MockedFunction<Logger>;
  let names: CollectionNames;
  let now: jest.SpyInstance<number, []>;

  beforeEach(() => {
    clearSchemaCache();
    now = jest.spyOn(Date, 'now').mockReturnValue(BOOT_TIME);
    forestServerClient = createMockForestServerClient({
      fetchSchema: jest.fn().mockResolvedValue(USERS),
    });
    logger = jest.fn();
    names = new CollectionNames(forestServerClient, logger);
  });

  afterEach(() => {
    now.mockRestore();
  });

  it('should hold the collection names of the fetched schema', async () => {
    await names.fetch();

    expect(names.current).toEqual(['users']);
  });

  it('should not fetch again once the names are loaded, even after the schema cache expired', async () => {
    await names.fetch();
    clearSchemaCache();

    await names.fetchIfMissing();
    await names.fetchIfMissing();

    expect(forestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
  });

  it('should share one fetch between parallel requests', async () => {
    const pending = deferred();
    forestServerClient.fetchSchema.mockReturnValueOnce(pending.promise);

    const requests = Promise.all([names.fetchIfMissing(), names.fetchIfMissing()]);
    pending.resolve(USERS);
    await requests;

    expect(forestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
    expect(names.current).toEqual(['users']);
  });

  describe('after a failed fetch', () => {
    beforeEach(async () => {
      forestServerClient.fetchSchema.mockResolvedValue(NO_SCHEMA);
      await names.fetch();
    });

    it('should not fetch again during the cooldown', async () => {
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS - 1);

      await names.fetchIfMissing();

      expect(forestServerClient.fetchSchema).toHaveBeenCalledTimes(1);
    });

    it('should fetch again once the cooldown is over', async () => {
      forestServerClient.fetchSchema.mockResolvedValue(USERS);
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS);

      await names.fetchIfMissing();

      expect(forestServerClient.fetchSchema).toHaveBeenCalledTimes(2);
      expect(names.current).toEqual(['users']);
    });

    it('should log one warning for the whole failure streak', async () => {
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS);
      await names.fetchIfMissing();

      expect(forestServerClient.fetchSchema).toHaveBeenCalledTimes(2);
      expect(logger.mock.calls).toEqual([
        [
          'Warn',
          'Failed to fetch the Forest schema, so collection names are not validated until it is ' +
            'fetched again: Forest Admin has no schema for this environment, and will not until ' +
            'the developer starts the agent with schema upload enabled; this call works again ' +
            'once Forest Admin has the schema.',
        ],
      ]);
    });

    it('should log the recovery', async () => {
      forestServerClient.fetchSchema.mockResolvedValue(USERS);
      now.mockReturnValue(BOOT_TIME + COLLECTION_NAMES_RETRY_COOLDOWN_MS);

      await names.fetchIfMissing();

      expect(logger).toHaveBeenLastCalledWith(
        'Info',
        'Fetched the Forest schema: collection names are validated again',
      );
    });
  });
});
