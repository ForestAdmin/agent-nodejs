import type { ForestServerClient } from '../http-client';
import type { Logger } from '../server';

import { fetchForestSchema, getCollectionNames } from './schema-fetcher';

export const COLLECTION_NAMES_RETRY_COOLDOWN_MS = 5_000;

export default class CollectionNames {
  private names: string[] = [];

  private pendingFetch?: Promise<void>;

  private retryAt = 0;

  private isFailing = false;

  constructor(
    private readonly forestServerClient: ForestServerClient,
    private readonly logger: Logger,
  ) {}

  get current(): string[] {
    return this.names;
  }

  fetch(): Promise<void> {
    if (!this.pendingFetch) {
      this.pendingFetch = this.fetchOnce().finally(() => {
        this.pendingFetch = undefined;
      });
    }

    return this.pendingFetch;
  }

  async fetchIfMissing(): Promise<void> {
    if (this.names.length > 0 || Date.now() < this.retryAt) return;

    await this.fetch();
  }

  private async fetchOnce(): Promise<void> {
    try {
      this.names = getCollectionNames(await fetchForestSchema(this.forestServerClient));
    } catch (error) {
      this.retryAt = Date.now() + COLLECTION_NAMES_RETRY_COOLDOWN_MS;
      this.logFailure(error);

      return;
    }

    if (this.isFailing) {
      this.isFailing = false;
      this.logger('Info', 'Fetched the Forest schema: collection names are validated again');
    }
  }

  private logFailure(error: unknown): void {
    if (this.isFailing) return;

    this.isFailing = true;
    this.logger(
      'Warn',
      'Failed to fetch the Forest schema, so collection names are not validated until it is ' +
        `fetched again: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
