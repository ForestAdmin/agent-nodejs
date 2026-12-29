import type ApiKeyClient from './api-key-client';
import type { ResolvedApiKeyIdentity } from './api-key-client';
import type { ApiKeyError } from './api-key-error';
import type { ResolveCache } from './resolve-cache';

import { issueAgentToken } from './agent-token';
import { hashApiKey, parseApiKey } from './api-key';
import { ApiKeyResolveError } from './api-key-client';
import {
  forestIdentityNotAllowed,
  invalidApiKey,
  invalidRequest,
  keyResolutionUnavailable,
  planFeatureMissing,
} from './api-key-error';

const UNAVAILABLE_RETRY_AFTER_SECONDS = 5;
const NEGATIVE_CACHE_STATUSES = new Set([401, 403]);

export interface ApiKeyAuthenticatorOptions {
  client: ApiKeyClient;
  cache: ResolveCache;
  authSecret: string;
}

export interface AuthenticatedApiKey {
  agentToken: string;
  identity: ResolvedApiKeyIdentity;
  /** The Forest server token the resolve response carried, cached with the identity. */
  forestServerToken?: string;
}

export interface ApiKeyAuthenticator {
  /** `endUserId` goes in the token of this call alone, never in what is cached for the key. */
  authenticate(rawKey: string, endUserId?: string): Promise<AuthenticatedApiKey>;
  /**
   * Forgets what a key resolved to, so the next request resolves it against the Forest server
   * again. The resolution carries a short-lived server token the BFF caches with the identity:
   * once that token is refused, the whole entry has to go.
   *
   * `credential` is the refused token, which tells a repeat refusal of the same one from the
   * refusal of the token the previous invalidation went and fetched.
   */
  invalidate(rawKey: string, credential?: string): void;
}

function mapResolveError(error: ApiKeyResolveError): ApiKeyError {
  if (error.unreachable) return keyResolutionUnavailable(UNAVAILABLE_RETRY_AFTER_SECONDS);

  switch (error.status) {
    case 401:
      return invalidApiKey();
    case 403:
      return error.code === 'plan_feature_missing'
        ? planFeatureMissing()
        : forestIdentityNotAllowed();
    case 400:
      return invalidRequest();
    case 429:
      return keyResolutionUnavailable(error.retryAfter ?? UNAVAILABLE_RETRY_AFTER_SECONDS);
    default:
      return keyResolutionUnavailable(UNAVAILABLE_RETRY_AFTER_SECONDS);
  }
}

export default function createApiKeyAuthenticator({
  client,
  cache,
  authSecret,
}: ApiKeyAuthenticatorOptions): ApiKeyAuthenticator {
  function mint(identity: ResolvedApiKeyIdentity, endUserId?: string): AuthenticatedApiKey {
    return {
      agentToken: issueAgentToken({ identity, authSecret, endUserId }),
      identity,
      forestServerToken: identity.saasAccessToken,
    };
  }

  return {
    async authenticate(rawKey, endUserId) {
      const parsed = parseApiKey(rawKey);

      if (!parsed) throw invalidApiKey();

      const hash = hashApiKey(parsed.keyId, parsed.secret);

      const cachedIdentity = cache.getPositive(hash);
      if (cachedIdentity) return mint(cachedIdentity, endUserId);

      const cachedError = cache.getNegative(hash);
      if (cachedError) throw cachedError;

      let identity: ResolvedApiKeyIdentity;

      try {
        identity = await client.resolveApiKey(parsed);
      } catch (error) {
        if (error instanceof ApiKeyResolveError) {
          const mapped = mapResolveError(error);
          if (NEGATIVE_CACHE_STATUSES.has(mapped.status)) cache.setNegative(hash, mapped);

          throw mapped;
        }

        throw error;
      }

      const authenticated = mint(identity, endUserId);
      cache.setPositive(hash, identity);

      return authenticated;
    },

    invalidate(rawKey, credential) {
      const parsed = parseApiKey(rawKey);

      if (!parsed) return;

      cache.invalidate(hashApiKey(parsed.keyId, parsed.secret), credential);
    },
  };
}
