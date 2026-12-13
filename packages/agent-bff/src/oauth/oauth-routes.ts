import type { AuthorizationCodeClaims } from './authorization-code-claims';
import type { EnvironmentIdResolver } from './environment-id';
import type ForestServerClient from './forest-server-client';
import type { ServerTokens } from './forest-server-client';
import type { SessionState, SessionTokenCodec } from './session-token';
import type { Logger } from '../ports/logger-port';
import type { FixedWindowLimiter } from '../rate-limit/fixed-window-limiter';
import type { UserInfo } from '@forestadmin/forestadmin-client';
import type { Context, Middleware } from 'koa';

import { isClientAllowed } from '@forestadmin/forestadmin-client';
import crypto from 'crypto';
import jsonwebtoken from 'jsonwebtoken';

import { BFF_ACCESS_TOKEN_MAX_EXPIRES_IN, issueBffAccessToken } from './bff-token';
import { OAuthExchangeError } from './forest-server-client';
import {
  OAuthRequestError,
  forestIdentityNotAllowed,
  invalidClient,
  invalidGrant,
  invalidRequest,
  isPlanFeatureMissingRefusal,
  planFeatureMissing,
  serverError,
  sessionExpired,
  toErrorBody,
  tooManyRequests,
  unsupportedGrantType,
} from './oauth-error';
import { createSid } from './session-token';
import createFixedWindowLimiter from '../rate-limit/fixed-window-limiter';

function hashPresentedToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('base64url');
}

export interface OAuthRoutesOptions {
  serverClient: ForestServerClient;
  sessionTokens: SessionTokenCodec;
  authorizationCodes: AuthorizationCodeClaims;
  forestAppUrl: string;
  /** Signs the `bff_access` tokens: `deriveBffAccessKey(tokenEncryptionKey)`. */
  accessTokenKey: Buffer;
  resolveEnvironmentId: EnvironmentIdResolver;
  logger: Logger;
  allowedOAuthClients?: string[];
  refreshLimiter?: FixedWindowLimiter;
}

const MAX_AUTHORIZATION_CODE_LENGTH = 512;
const REFRESH_LIMIT_PER_SESSION = 10;
const REFRESH_LIMIT_WINDOW_MS = 60_000;

const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const S256_CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SAFE_EXCHANGE_ERRORS = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
]);

const REFRESH_REJECTION_ERRORS = new Set([
  'invalid_grant',
  'invalid_request',
  'invalid_client',
  'unauthorized_client',
]);

function getQueryParam(ctx: Context, key: string): string | undefined {
  const value = ctx.query[key];

  if (Array.isArray(value)) {
    throw invalidRequest(`Parameter must appear at most once: ${key}`);
  }

  return value;
}

function requireBodyString(body: Record<string, unknown>, key: string): string {
  const value = body[key];

  if (typeof value !== 'string' || value === '') {
    throw invalidRequest(`Missing required parameter: ${key}`);
  }

  return value;
}

function assertValidCodeVerifier(codeVerifier: string): void {
  if (!CODE_VERIFIER_PATTERN.test(codeVerifier)) {
    throw invalidRequest('code_verifier is malformed');
  }
}

function assertRegisteredRedirectUri(
  redirectUris: string[] | undefined,
  redirectUri: string,
  onMismatch: (message: string) => OAuthRequestError,
): void {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    throw invalidRequest('Client has no registered redirect_uri');
  }

  if (!redirectUris.includes(redirectUri)) {
    throw onMismatch('redirect_uri does not match the registered client');
  }
}

const CLIENT_NOT_APPROVED_MESSAGE =
  'This API only accepts approved client applications. Contact your Forest Admin administrator.';

function assertClientIsAllowed(
  clientId: string,
  redirectUris: string[] | undefined,
  options: OAuthRoutesOptions,
): void {
  const { allowedOAuthClients } = options;

  if (!allowedOAuthClients || isClientAllowed(redirectUris, allowedOAuthClients)) return;

  options.logger('Info', 'Rejected OAuth client: redirect URIs are not all on an allowed domain', {
    clientId,
    redirectUris: redirectUris ?? [],
  });

  throw invalidClient(CLIENT_NOT_APPROVED_MESSAGE);
}

function toSafeExchangeError(saasError: OAuthExchangeError): OAuthRequestError {
  if (isPlanFeatureMissingRefusal(saasError)) return planFeatureMissing();

  if (SAFE_EXCHANGE_ERRORS.has(saasError.error)) {
    return new OAuthRequestError(400, saasError.error, 'Authorization code exchange failed');
  }

  return new OAuthRequestError(
    502,
    'server_error',
    'Forest server rejected the authorization code',
  );
}

function mapIdentityError(error: unknown): OAuthRequestError {
  const name = error instanceof Error ? error.name : '';

  if (name === 'ForbiddenError') {
    return forestIdentityNotAllowed('Caller is not an active user for this rendering');
  }

  return new OAuthRequestError(502, 'identity_resolution_failed', 'Failed to resolve identity');
}

/**
 * The id is only needed once the redirect_uri is trusted, so a resolution failure travels back to
 * the client as `server_error` (RFC 6749 §4.1.2.1) instead of a bare 500. Logged at `Error` whatever
 * the cause: the route still answers 302, so no status-code alert can fire, and every login is
 * broken until the id resolves.
 */
async function resolveEnvironmentId(options: OAuthRoutesOptions): Promise<number> {
  try {
    return await options.resolveEnvironmentId();
  } catch (error) {
    options.logger('Error', 'Could not resolve the Forest environment id', {
      cause: error instanceof Error ? error.message : String(error),
    });

    throw serverError('Could not resolve the Forest environment', error);
  }
}

function redirectAuthorizeError(
  ctx: Context,
  redirectUri: string,
  state: string | undefined,
  error: OAuthRequestError,
): void {
  const target = new URL(redirectUri);
  target.searchParams.set('error', error.type);
  target.searchParams.set('error_description', error.message);
  if (state !== undefined && state !== '') target.searchParams.set('state', state);

  ctx.redirect(target.toString());
}

async function handleAuthorize(ctx: Context, options: OAuthRoutesOptions): Promise<void> {
  // Validate client_id and redirect_uri first: until redirect_uri is confirmed
  // against the registered client, errors must not redirect (RFC 6749 §10.15).
  const clientId = getQueryParam(ctx, 'client_id');

  if (clientId === undefined || clientId === '') {
    throw invalidRequest('Missing required parameter: client_id');
  }

  const redirectUri = getQueryParam(ctx, 'redirect_uri');

  if (redirectUri === undefined || redirectUri === '') {
    throw invalidRequest('Missing required parameter: redirect_uri');
  }

  const client = await options.serverClient.getRegisteredClient(clientId);

  if (!client) {
    throw invalidRequest('Unknown client_id');
  }

  assertClientIsAllowed(clientId, client.redirect_uris, options);
  assertRegisteredRedirectUri(client.redirect_uris, redirectUri, invalidRequest);

  // redirect_uri is now trusted: remaining validation errors redirect back to
  // the client with error + state (RFC 6749 §4.1.2.1).
  let state: string | undefined;

  try {
    state = getQueryParam(ctx, 'state');
    const responseType = getQueryParam(ctx, 'response_type');

    if (responseType !== 'code') {
      throw invalidRequest('response_type must be "code"');
    }

    if (getQueryParam(ctx, 'code_challenge_method') !== 'S256') {
      throw invalidRequest('code_challenge_method must be S256');
    }

    const codeChallenge = getQueryParam(ctx, 'code_challenge');

    if (codeChallenge === undefined || !S256_CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
      throw invalidRequest('code_challenge is missing or malformed');
    }

    if (state === undefined || state === '') {
      throw invalidRequest('Missing required parameter: state');
    }

    const appBase = new URL(options.forestAppUrl);
    const authorizeUrl = new URL(`${appBase.pathname.replace(/\/$/, '')}/oauth/authorize`, appBase);
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('code_challenge', codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('environmentId', String(await resolveEnvironmentId(options)));

    ctx.redirect(authorizeUrl.toString());
  } catch (error) {
    if (error instanceof OAuthRequestError) {
      redirectAuthorizeError(ctx, redirectUri, state, error);

      return;
    }

    throw error;
  }
}

function serverAccessRemaining(serverTokens: ServerTokens, issuedAt: number): number {
  const saasRemaining = serverTokens.expiresAt - issuedAt;

  if (saasRemaining <= 0) {
    throw invalidGrant('The Forest server access token is already expired');
  }

  return saasRemaining;
}

function computeExpiresIn(
  serverTokens: ServerTokens,
  session: SessionState,
  issuedAt: number,
): number {
  const saasRemaining = serverAccessRemaining(serverTokens, issuedAt);
  const remaining = Math.floor(session.expiresAt / 1000) - issuedAt;

  if (remaining <= 0) {
    throw invalidGrant('The session expired during sign-in');
  }

  return Math.min(BFF_ACCESS_TOKEN_MAX_EXPIRES_IN, saasRemaining, remaining);
}

interface TokenRequest {
  code: string;
  clientId: string;
  codeVerifier: string;
  redirectUri: string;
}

function parseBody(ctx: Context): Record<string, unknown> {
  const { body } = ctx.request as { body?: unknown };

  if (typeof body !== 'object' || body === null) {
    throw invalidRequest('Missing request body');
  }

  return body as Record<string, unknown>;
}

async function parseTokenRequest(ctx: Context, options: OAuthRoutesOptions): Promise<TokenRequest> {
  const params = parseBody(ctx);

  const request: TokenRequest = {
    code: requireBodyString(params, 'code'),
    clientId: requireBodyString(params, 'client_id'),
    codeVerifier: requireBodyString(params, 'code_verifier'),
    redirectUri: requireBodyString(params, 'redirect_uri'),
  };

  if (request.code.length > MAX_AUTHORIZATION_CODE_LENGTH) {
    throw invalidRequest(`code exceeds ${MAX_AUTHORIZATION_CODE_LENGTH} characters`);
  }

  assertValidCodeVerifier(request.codeVerifier);

  const client = await options.serverClient.getRegisteredClient(request.clientId);

  if (!client) {
    throw invalidClient('Unknown client_id');
  }

  assertClientIsAllowed(request.clientId, client.redirect_uris, options);
  assertRegisteredRedirectUri(client.redirect_uris, request.redirectUri, invalidGrant);

  return request;
}

async function exchangeForServerTokens(
  request: TokenRequest,
  options: OAuthRoutesOptions,
): Promise<ServerTokens> {
  try {
    return await options.serverClient.exchangeCode(request);
  } catch (error) {
    if (error instanceof OAuthExchangeError) {
      options.logger('Warn', 'Forest server code exchange rejected', {
        saasError: error.error,
        reason: error.reason,
      });
      throw toSafeExchangeError(error);
    }

    throw error;
  }
}

function shouldReleaseClaim(error: unknown): boolean {
  if (!(error instanceof OAuthRequestError)) return true;

  return error.status >= 500 || error.type === 'invalid_grant';
}

async function resolveIdentity(
  renderingId: number,
  saasAccessToken: string,
  options: OAuthRoutesOptions,
): Promise<UserInfo> {
  try {
    return await options.serverClient.getUserInfo(renderingId, saasAccessToken);
  } catch (error) {
    options.logger('Warn', 'Failed to resolve user info after exchange', { renderingId });
    throw mapIdentityError(error);
  }
}

function writeTokenResponse(
  ctx: Context,
  accessToken: string,
  expiresInSeconds: number,
  refreshToken: string,
): void {
  ctx.set('Cache-Control', 'no-store');
  ctx.set('Pragma', 'no-cache');
  ctx.status = 200;
  ctx.body = {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresInSeconds,
    refresh_token: refreshToken,
  };
}

function isRotationEnforcedGrant(saasRefreshToken: string): boolean {
  const decoded = jsonwebtoken.decode(saasRefreshToken) as {
    meta?: { service?: unknown; gatewayGrantId?: unknown };
  } | null;

  return decoded?.meta?.service === 'api' && typeof decoded.meta.gatewayGrantId === 'string';
}

interface SessionAccess {
  sid: string;
  user: UserInfo;
  renderingId: number;
  saasAccessToken: string;
  expiresInSeconds: number;
  issuedAt: number;
}

function issueSessionAccessToken(
  { sid, user, renderingId, saasAccessToken, expiresInSeconds, issuedAt }: SessionAccess,
  options: OAuthRoutesOptions,
): string {
  return issueBffAccessToken({
    sid,
    serverAccess: options.sessionTokens.sealServerAccess(
      { sid, userId: user.id, renderingId },
      saasAccessToken,
    ),
    user,
    renderingId,
    signingKey: options.accessTokenKey,
    expiresInSeconds,
    issuedAt,
  });
}

async function handleAuthorizationCodeGrant(
  ctx: Context,
  options: OAuthRoutesOptions,
): Promise<void> {
  const request = await parseTokenRequest(ctx, options);

  if (!options.authorizationCodes.claim(request.code)) {
    throw invalidGrant('Authorization code has already been used');
  }

  let serverTokens: ServerTokens;

  try {
    serverTokens = await exchangeForServerTokens(request, options);
  } catch (error) {
    if (shouldReleaseClaim(error)) {
      options.authorizationCodes.release(request.code);
    }

    throw error;
  }

  // Reject expired grants before the identity request. Recheck after the round trip.
  serverAccessRemaining(serverTokens, Math.floor(Date.now() / 1000));
  const user = await resolveIdentity(
    serverTokens.renderingId,
    serverTokens.saasAccessToken,
    options,
  );

  if (!isRotationEnforcedGrant(serverTokens.saasRefreshToken)) {
    options.logger(
      'Warn',
      'The Forest server issued a grant without refresh reuse detection: a stolen refresh token stays usable until the session expires',
      { renderingId: serverTokens.renderingId, userId: user.id },
    );
  }

  const sid = createSid();
  const state: SessionState = {
    sid,
    saasRefreshToken: serverTokens.saasRefreshToken,
    renderingId: serverTokens.renderingId,
    userId: user.id,
    clientId: request.clientId,
    expiresAt: options.sessionTokens.newSessionExpiresAt(),
  };
  // Use the same whole-second timestamp for the deadline and the JWT's iat.
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresInSeconds = computeExpiresIn(serverTokens, state, issuedAt);
  const refreshToken = options.sessionTokens.sealRefreshToken(state);

  const accessToken = issueSessionAccessToken(
    {
      sid,
      user,
      renderingId: serverTokens.renderingId,
      saasAccessToken: serverTokens.saasAccessToken,
      expiresInSeconds,
      issuedAt,
    },
    options,
  );

  options.logger('Info', 'Issued BFF session token', {
    renderingId: serverTokens.renderingId,
    userId: user.id,
  });

  writeTokenResponse(ctx, accessToken, expiresInSeconds, refreshToken);
}

function expiresInFromAccessToken(saasAccessToken: string): number {
  const decoded = jsonwebtoken.decode(saasAccessToken) as { exp?: number } | null;

  if (typeof decoded?.exp !== 'number' || !Number.isFinite(decoded.exp)) {
    return BFF_ACCESS_TOKEN_MAX_EXPIRES_IN;
  }

  const saasRemaining = decoded.exp - Math.floor(Date.now() / 1000);

  if (saasRemaining <= 0) {
    throw sessionExpired('The Forest server access token is already expired');
  }

  return Math.min(BFF_ACCESS_TOKEN_MAX_EXPIRES_IN, saasRemaining);
}

interface RefreshGrantResult {
  sid: string;
  accessToken: string;
  expiresInSeconds: number;
  refreshToken: string;
}

type RuntimeOptions = OAuthRoutesOptions & {
  inFlightRefreshByPresentedHash: Map<string, Promise<RefreshGrantResult>>;
  refreshLimiter: FixedWindowLimiter;
};

async function rotateServerTokens(
  state: SessionState,
  options: OAuthRoutesOptions,
): Promise<ServerTokens> {
  const sessionContext = { renderingId: state.renderingId, userId: state.userId };

  try {
    return await options.serverClient.refreshServerToken({
      refreshToken: state.saasRefreshToken,
      clientId: state.clientId,
    });
  } catch (error) {
    if (error instanceof OAuthExchangeError && isPlanFeatureMissingRefusal(error)) {
      options.logger(
        'Warn',
        'The Forest server refused the session refresh: the plan lacks the Gateway API',
        sessionContext,
      );

      throw planFeatureMissing();
    }

    if (error instanceof OAuthExchangeError && REFRESH_REJECTION_ERRORS.has(error.error)) {
      options.logger('Warn', 'The Forest server rejected the session refresh', {
        ...sessionContext,
        error: error.error,
        errorDescription: error.message,
      });

      throw invalidGrant('The Forest server rejected the refresh token');
    }

    throw serverError('Failed to reach the Forest server to refresh the session', error);
  }
}

async function assertSessionClientIsAllowed(
  clientId: string,
  options: OAuthRoutesOptions,
): Promise<void> {
  if (!options.allowedOAuthClients) return;

  const client = await options.serverClient.getRegisteredClient(clientId);

  if (!client) {
    throw invalidClient('Unknown client_id');
  }

  assertClientIsAllowed(clientId, client.redirect_uris, options);
}

function warnOnUnrotatedRefreshToken(
  state: SessionState,
  rotated: ServerTokens,
  options: OAuthRoutesOptions,
): void {
  if (rotated.saasRefreshToken !== state.saasRefreshToken) return;

  options.logger(
    'Warn',
    'The Forest server did not rotate the refresh token: the session keeps presenting the same one',
    { renderingId: state.renderingId, userId: state.userId },
  );
}

function assertSessionRefreshAllowed(sid: string, options: RuntimeOptions): void {
  const refusal = options.refreshLimiter.hit(sid);

  if (!refusal) return;

  if (refusal.saturated) {
    throw tooManyRequests(
      refusal.retryAfterSeconds,
      'Too many sessions are refreshing at once: retry shortly',
    );
  }

  throw tooManyRequests(
    refusal.retryAfterSeconds,
    `Too many refreshes: the limit is ${REFRESH_LIMIT_PER_SESSION} per ${
      REFRESH_LIMIT_WINDOW_MS / 1000
    }s per session`,
  );
}

async function refreshSession(
  presentedToken: string,
  options: RuntimeOptions,
): Promise<RefreshGrantResult> {
  const state = options.sessionTokens.openRefreshToken(presentedToken);

  if (!state) {
    throw invalidGrant('Unknown, malformed or expired refresh token');
  }

  assertSessionRefreshAllowed(state.sid, options);

  await assertSessionClientIsAllowed(state.clientId, options);

  const rotated = await rotateServerTokens(state, options);
  warnOnUnrotatedRefreshToken(state, rotated, options);
  const user = await resolveIdentity(state.renderingId, rotated.saasAccessToken, options);

  if (user.id !== state.userId) {
    throw invalidGrant('The refresh token belongs to another user');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const remainingSeconds = options.sessionTokens.remainingSeconds(state);

  if (remainingSeconds <= 0) {
    throw invalidGrant('The session expired during the refresh');
  }

  const expiresInSeconds = Math.min(
    expiresInFromAccessToken(rotated.saasAccessToken),
    remainingSeconds,
  );

  return {
    sid: state.sid,
    accessToken: issueSessionAccessToken(
      {
        sid: state.sid,
        user,
        renderingId: state.renderingId,
        saasAccessToken: rotated.saasAccessToken,
        expiresInSeconds,
        issuedAt,
      },
      options,
    ),
    expiresInSeconds,
    refreshToken: options.sessionTokens.sealRefreshToken({
      ...state,
      saasRefreshToken: rotated.saasRefreshToken,
    }),
  };
}

async function handleRefreshGrant(ctx: Context, options: RuntimeOptions): Promise<void> {
  const params = parseBody(ctx);
  const presentedToken = requireBodyString(params, 'refresh_token');
  const presentedHash = hashPresentedToken(presentedToken);
  const inFlight = options.inFlightRefreshByPresentedHash;

  let pending = inFlight.get(presentedHash);

  if (!pending) {
    pending = refreshSession(presentedToken, options).finally(() => {
      inFlight.delete(presentedHash);
    });
    inFlight.set(presentedHash, pending);
  }

  const result = await pending;

  options.logger('Info', 'Refreshed BFF session token', { sid: result.sid });
  writeTokenResponse(ctx, result.accessToken, result.expiresInSeconds, result.refreshToken);
}

async function handleToken(ctx: Context, options: RuntimeOptions): Promise<void> {
  const params = parseBody(ctx);

  if (params.grant_type === 'refresh_token') {
    await handleRefreshGrant(ctx, options);

    return;
  }

  if (params.grant_type === 'authorization_code') {
    await handleAuthorizationCodeGrant(ctx, options);

    return;
  }

  throw unsupportedGrantType('Only authorization_code and refresh_token are supported');
}

type RouteHandler = (ctx: Context, options: RuntimeOptions) => Promise<void>;

function matchRoute(ctx: Context): RouteHandler | undefined {
  if (ctx.method === 'GET' && ctx.path === '/oauth/authorize') return handleAuthorize;
  if (ctx.method === 'POST' && ctx.path === '/oauth/token') return handleToken;

  return undefined;
}

function writeError(ctx: Context, error: unknown, options: OAuthRoutesOptions): void {
  if (error instanceof OAuthRequestError) {
    if (error.retryAfter !== undefined) {
      ctx.set('Retry-After', String(error.retryAfter));
    }

    ctx.status = error.status;
    ctx.body = toErrorBody(error);

    return;
  }

  options.logger('Error', 'OAuth route failure', {
    path: ctx.path,
    cause: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  });
  ctx.status = 500;
  ctx.body = { error: 'server_error', error_description: 'OAuth processing failed' };
}

export default function createOAuthRoutes(options: OAuthRoutesOptions): Middleware {
  const runtimeOptions: RuntimeOptions = {
    ...options,
    inFlightRefreshByPresentedHash: new Map(),
    refreshLimiter:
      options.refreshLimiter ??
      createFixedWindowLimiter({
        windowMs: REFRESH_LIMIT_WINDOW_MS,
        maxRequests: REFRESH_LIMIT_PER_SESSION,
      }),
  };

  return async function oauthRoutes(ctx, next) {
    const handler = matchRoute(ctx);

    if (!handler) {
      await next();

      return;
    }

    try {
      await handler(ctx, runtimeOptions);
    } catch (error) {
      writeError(ctx, error, runtimeOptions);
    }
  };
}
