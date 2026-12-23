import type { ApiKeyAuthenticator, AuthenticatedApiKey } from './api-key-authenticator';
import type { Logger } from '../ports/logger-port';
import type { Context, Middleware } from 'koa';

import { EndUserRefusedError } from '@forestadmin/agent-client';

import { fingerprintApiKey } from './api-key';
import { ApiKeyError } from './api-key-error';
import endUserErrorOf from '../end-user/end-user-error';
import readEndUser from '../end-user/read-end-user';
import { ambiguousCredentials } from '../http/bff-http-error';

export const GATEWAY_KEY_HEADER = 'X-Forest-Gateway-Key';
export const BFF_KEY_HEADER = 'X-Forest-Bff-Key';

const CONFLICTING_KEYS_MESSAGE = `${GATEWAY_KEY_HEADER} and ${BFF_KEY_HEADER} carry different keys`;

export function readApiKey(ctx: Context): string {
  const gatewayKey = ctx.get(GATEWAY_KEY_HEADER);
  const bffKey = ctx.get(BFF_KEY_HEADER);

  if (gatewayKey && bffKey && gatewayKey !== bffKey) {
    throw ambiguousCredentials(CONFLICTING_KEYS_MESSAGE);
  }

  return gatewayKey || bffKey;
}

export type ApiKeyIdentityInvalidator = () => void;

export interface ApiKeyMiddlewareOptions {
  authenticator: ApiKeyAuthenticator;
  logger: Logger;
}

// On authentication failure this middleware rethrows `ApiKeyError` rather than
// writing the response itself; it must be mounted behind an error middleware
// that serializes the structured body (see `createErrorMiddleware`).
export default function createApiKeyMiddleware({
  authenticator,
  logger,
}: ApiKeyMiddlewareOptions): Middleware {
  return async function apiKeyMiddleware(ctx, next) {
    const rawKey = readApiKey(ctx);

    if (!rawKey) {
      await next();

      return;
    }

    let authenticated: AuthenticatedApiKey;
    let endUserId: string | undefined;
    let headerRefusal: unknown;

    try {
      endUserId = readEndUser(ctx, { acceptsEndUser: true });
    } catch (error) {
      headerRefusal = error;
    }

    try {
      authenticated = await authenticator.authenticate(rawKey, endUserId);

      // Thrown only now: a caller whose key is refused must learn that first.
      if (headerRefusal) throw headerRefusal;
    } catch (error) {
      if (error instanceof EndUserRefusedError) {
        logger('Warn', 'Request for an end user refused', {
          keyHash: fingerprintApiKey(rawKey),
          reason: error.reason,
        });

        throw endUserErrorOf(error);
      }

      if (error instanceof ApiKeyError) {
        logger('Warn', 'BFF API key rejected', {
          keyHash: fingerprintApiKey(rawKey),
          type: error.type,
        });
      } else {
        logger('Error', 'BFF API key middleware failure', {
          keyHash: fingerprintApiKey(rawKey),
          cause: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
      }

      throw error;
    }

    // Bound to the token this request was authenticated with: the cache uses it to tell a repeat
    // refusal of the same credential from the refusal of the one it just went and fetched.
    const invalidateIdentity: ApiKeyIdentityInvalidator = () =>
      authenticator.invalidate(rawKey, authenticated.forestServerToken);

    ctx.state.invalidateApiKeyIdentity = invalidateIdentity;
    ctx.state.agentToken = authenticated.agentToken;
    ctx.state.apiKeyIdentity = authenticated.identity;
    ctx.state.endUserId = endUserId;
    ctx.state.forestServerToken = authenticated.forestServerToken;
    ctx.set('Cache-Control', 'no-store');
    logger('Info', 'Resolved BFF API key', {
      keyHash: fingerprintApiKey(rawKey),
      renderingId: authenticated.identity.renderingId,
    });

    await next();
  };
}

/**
 * Forgets the identity this request was authenticated with. Called when the Forest server refuses
 * the token that came with it: the token is cached with the identity, so the next request must
 * resolve the key again instead of replaying the refused one for the rest of the cache window.
 *
 * A no-op outside api-key mode — nothing else lands an invalidator.
 */
export function invalidateApiKeyIdentity(ctx: Context): void {
  const invalidate = ctx.state.invalidateApiKeyIdentity as ApiKeyIdentityInvalidator | undefined;

  invalidate?.();
}
