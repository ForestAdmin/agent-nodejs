import type { Logger } from './server';
import type { PermissionService } from './tool-context';
import type { TokenTtlOptions } from './utils/token-ttl';
import type { EndUserHeader } from '@forestadmin/agent-client';
import type { ForestAdminClient, ParsedGatewayApiKey } from '@forestadmin/forestadmin-client';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';

import { EndUserRefusedError, resolveEndUser, toAgentTokenClaims } from '@forestadmin/agent-client';
import createForestAdminClient, {
  GatewayApiKeyClient,
  isClientAllowed,
  parseGatewayApiKey,
} from '@forestadmin/forestadmin-client';
import {
  CustomOAuthError,
  InvalidClientError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTokenError,
  OAuthError,
  UnsupportedTokenTypeError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import jsonwebtoken from 'jsonwebtoken';
import { z } from 'zod';

import GatewayApiKeyAuthenticator, {
  SERVICE_ACCOUNT_SCOPES,
} from './gateway-api-key-authenticator';
import { sessionRemainingSeconds } from './utils/token-ttl';

const DecodedRefreshTokenSchema = z.object({
  type: z.literal('refresh'),
  clientId: z.string(),
  userId: z.number(),
  renderingId: z.number(),
  serverRefreshToken: z.string(),
  sessionStartedAt: z.number().optional(),
  iat: z.number().optional(),
});

const DecodedAccessTokenSchema = z.object({
  type: z.undefined().optional(),
  id: z.number(),
  email: z.string(),
  renderingId: z.number(),
  serverToken: z.string(),
  scopes: z.array(z.string()),
  exp: z.number(),
});

// `sessionStartedAt` is required on the write side so dropping or renaming it — in the schema or in
// the signed payload — is a compile error, not a silent fallback to `iat`, which is re-stamped on
// every rotation and would slide the window forever.
type RefreshTokenClaims = Omit<z.infer<typeof DecodedRefreshTokenSchema>, 'iat'> &
  Required<Pick<z.infer<typeof DecodedRefreshTokenSchema>, 'sessionStartedAt'>>;

export interface ForestOAuthProviderOptions {
  forestServerUrl: string;
  forestAppUrl: string;
  envSecret: string;
  authSecret: string;
  logger: Logger;
  // Pre-normalized by the caller (ForestMCPServer); not re-validated here.
  agentUrl?: string;
  tokenTtl?: TokenTtlOptions;
  allowedOAuthClients?: string[];
}

/**
 * OAuth Server Provider that integrates with Forest Admin authentication
 */
export default class ForestOAuthProvider implements OAuthServerProvider {
  private forestServerUrl: string;
  private forestAppUrl: string;
  private envSecret: string;
  private authSecret: string;
  private forestClient: ForestAdminClient;
  private gatewayApiKeyAuthenticator: GatewayApiKeyAuthenticator;
  private environmentId?: number;
  private environmentApiEndpoint?: string;
  private agentUrl?: string;
  private tokenTtl?: TokenTtlOptions;
  private allowedOAuthClients?: string[];
  private warnedAccessCapInert = false;
  private logger: Logger;

  constructor({
    forestServerUrl,
    forestAppUrl,
    envSecret,
    authSecret,
    logger,
    agentUrl,
    tokenTtl,
    allowedOAuthClients,
  }: ForestOAuthProviderOptions) {
    this.forestServerUrl = forestServerUrl;
    this.forestAppUrl = forestAppUrl;
    this.envSecret = envSecret;
    this.authSecret = authSecret;
    this.logger = logger;
    this.agentUrl = agentUrl;
    this.tokenTtl = tokenTtl;
    this.allowedOAuthClients = allowedOAuthClients;
    this.forestClient = createForestAdminClient({
      forestServerUrl: this.forestServerUrl,
      envSecret: this.envSecret,
      instantCacheRefresh: false,
    });
    this.gatewayApiKeyAuthenticator = new GatewayApiKeyAuthenticator({
      client: new GatewayApiKeyClient({
        forestServerUrl: this.forestServerUrl,
        envSecret: this.envSecret,
        service: 'mcp',
      }),
      authSecret: this.authSecret,
    });
  }

  get permissionService(): PermissionService {
    return this.forestClient.permissionService;
  }

  async initialize(): Promise<void> {
    try {
      await this.fetchEnvironmentId();
    } catch (error) {
      // Log warning but don't throw - the MCP server can still partially function
      // The authorize method will return an appropriate error when environmentId is missing
      this.logger('Warn', `Failed to fetch environmentId from Forest Admin API: ${error}`);
    }
  }

  private async fetchEnvironmentId(): Promise<void> {
    if (!this.envSecret) {
      throw new Error('FOREST_ENV_SECRET is required to fetch environment ID');
    }

    // Call Forest Admin API to get environment information
    const response = await fetch(`${this.forestServerUrl}/liana/environment`, {
      method: 'GET',
      headers: {
        'forest-secret-key': this.envSecret,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to fetch environment from Forest Admin API: ${response.status} ${response.statusText}. ${errorText}`,
      );
    }

    const data = (await response.json()) as unknown as {
      data: { id: string; attributes: { api_endpoint: string } };
    };

    this.environmentId = parseInt(data.data.id, 10);
    this.environmentApiEndpoint = data.data.attributes.api_endpoint;
  }

  /**
   * Get the base URL for the MCP server from the environment's api_endpoint.
   * Returns undefined if the environment info hasn't been fetched yet.
   */
  getBaseUrl(): URL | undefined {
    if (!this.environmentApiEndpoint) {
      return undefined;
    }

    return new URL(this.environmentApiEndpoint);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: async (clientId: string) => {
        // Call Forest Admin API to get client information
        const response = await fetch(`${this.forestServerUrl}/oauth/register/${clientId}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
        });

        // Log and return undefined for other errors (don't expose internal errors)
        if (!response.ok) {
          console.error(
            `[ForestOAuthProvider] Failed to fetch client ${clientId}: ${response.status} ${response.statusText}`,
          );

          return undefined;
        }

        const client = (await response.json()) as OAuthClientInformationFull;
        this.assertClientIsAllowed(client);

        return client;
      },
    };
  }

  private assertClientIsAllowed(client: OAuthClientInformationFull): void {
    const allowedDomains = this.allowedOAuthClients;

    if (!allowedDomains || isClientAllowed(client.redirect_uris, allowedDomains)) return;

    const redirectUris = client.redirect_uris ?? [];

    this.logger(
      'Info',
      `[ForestOAuthProvider] Rejected OAuth client ${client.client_id}: ` +
        `redirect URIs [${redirectUris.join(', ')}] are not all on an allowed domain`,
    );

    // The description names no allowed domain on purpose; it is served to arbitrary clients.
    throw new InvalidClientError(
      'This MCP server only accepts approved client applications. ' +
        'Contact your Forest Admin administrator.',
    );
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    try {
      // Ensure environmentId is available
      if (!this.environmentId) {
        throw new Error(
          'Environment ID not available. Make sure initialize() was called and the Forest Admin API is reachable.',
        );
      }

      // Redirect to Forest Admin agent for actual authentication
      const agentAuthUrl = new URL('/oauth/authorize', this.forestAppUrl);

      agentAuthUrl.searchParams.set('redirect_uri', params.redirectUri);
      agentAuthUrl.searchParams.set('code_challenge', params.codeChallenge);
      agentAuthUrl.searchParams.set('code_challenge_method', 'S256');
      agentAuthUrl.searchParams.set('response_type', 'code');
      agentAuthUrl.searchParams.set('client_id', client.client_id);
      agentAuthUrl.searchParams.set('state', params.state);
      agentAuthUrl.searchParams.set('scope', params.scopes.join(' '));

      if (params.resource?.href) {
        agentAuthUrl.searchParams.set('resource', params.resource.href);
      }

      agentAuthUrl.searchParams.set('environmentId', this.environmentId.toString());

      res.redirect(agentAuthUrl.toString());
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger('Error', `[ForestOAuthProvider] Authorization error:: ${errorMessage}`);

      // Don't expose internal error details to the client - use a generic message
      // The actual error is logged above for debugging
      res.redirect(
        `${params.redirectUri}?error=server_error&error_description=${encodeURIComponent(
          'Authorization failed. Please try again or contact support.',
        )}`,
      );
    }
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    // This is never called but required by TS !
    return authorizationCode;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const sessionStartedAt = Math.floor(Date.now() / 1000);

    try {
      return await this.generateAccessToken(
        client,
        {
          grant_type: 'authorization_code',
          code: authorizationCode,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: codeVerifier,
        },
        sessionStartedAt,
      );
    } catch (error) {
      if (error instanceof OAuthError) throw error;

      const message = error instanceof Error ? error.message : String(error);
      throw new InvalidRequestError(`Failed to exchange authorization code: ${message}`);
    }
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    // Verify and decode the refresh token
    let verified: unknown;

    try {
      verified = jsonwebtoken.verify(refreshToken, this.authSecret);
    } catch (error) {
      if (error instanceof jsonwebtoken.TokenExpiredError) {
        this.logger(
          'Error',
          `[ForestOAuthProvider] Refresh token expired: expiredAt=${error.expiredAt?.toISOString()}, ` +
            `message=${error.message}`,
        );
        throw new InvalidGrantError('Refresh token has expired');
      }

      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorName = error instanceof Error ? error.name : 'Unknown';
      this.logger(
        'Error',
        `[ForestOAuthProvider] Invalid refresh token: name=${errorName}, message=${errorMessage}`,
      );
      throw new InvalidGrantError('Invalid refresh token');
    }

    const parsed = DecodedRefreshTokenSchema.safeParse(verified);

    if (!parsed.success) {
      this.logger(
        'Error',
        `[ForestOAuthProvider] Unexpected refresh token payload: ${parsed.error.message}`,
      );
      throw new UnsupportedTokenTypeError('Invalid token type');
    }

    const decoded = parsed.data;

    // Validate client_id matches
    if (decoded.clientId !== client.client_id) {
      throw new InvalidClientError('Token was not issued to this client');
    }

    const nowInSeconds = Math.floor(Date.now() / 1000);
    const sessionStartedAt = decoded.sessionStartedAt ?? decoded.iat ?? nowInSeconds;
    const { refreshTokenSeconds } = this.tokenTtl ?? {};

    // Checked again after the Forest round trips; this one only spares them when already expired.
    if (sessionRemainingSeconds({ refreshTokenSeconds, sessionStartedAt, nowInSeconds }) <= 0) {
      // Info, not Error: a session reaching its limit is this option working.
      this.logger(
        'Info',
        `[ForestOAuthProvider] Session reached tokenTtl.refreshTokenSeconds=${refreshTokenSeconds}, ` +
          `re-authentication required: sessionStartedAt=${sessionStartedAt}, ` +
          `clientId=${client.client_id}, userId=${decoded.userId}`,
      );
      throw new InvalidGrantError('Refresh token has expired');
    }

    // Exchange the Forest refresh token for new tokens
    try {
      return await this.generateAccessToken(
        client,
        {
          grant_type: 'refresh_token',
          refresh_token: decoded.serverRefreshToken,
          client_id: client.client_id,
          // No scope: clients ask for more than the login granted (mcp-remote asks mcp:write on an
          // mcp:read grant), which Forest refuses with an invalid_scope they never recover from.
        },
        sessionStartedAt,
      );
    } catch (error) {
      // Preserve the OAuth code: the client only re-authenticates on invalid_grant (and
      // invalid_client), and invalid_request is the one code it treats as unrecoverable.
      if (error instanceof OAuthError) throw error;

      const message = error instanceof Error ? error.message : String(error);
      const errorName = error instanceof Error ? error.name : 'Unknown';
      this.logger(
        'Error',
        `[ForestOAuthProvider] Failed to refresh token with Forest Admin server: ` +
          `name=${errorName}, message=${message}, clientId=${client.client_id}, userId=${decoded.userId}`,
      );
      throw new InvalidRequestError(`Failed to refresh token: ${message}`);
    }
  }

  private warnIfAccessCapIsInert(capSeconds: number | undefined, upstreamTtlSeconds: number): void {
    if (capSeconds === undefined || upstreamTtlSeconds <= 0) return;
    if (capSeconds <= upstreamTtlSeconds || this.warnedAccessCapInert) return;

    this.warnedAccessCapInert = true;
    this.logger(
      'Warn',
      `[ForestOAuthProvider] tokenTtl.accessTokenSeconds=${capSeconds} exceeds the ` +
        `${upstreamTtlSeconds}s lifetime granted by Forest and has no effect: this option can ` +
        `only shorten a token lifetime, never extend it.`,
    );
  }

  private async generateAccessToken(
    client: OAuthClientInformationFull,
    tokenPayload: Record<string, unknown>,
    sessionStartedAt: number,
  ): Promise<OAuthTokens> {
    const requestStartedAt = Math.floor(Date.now() / 1000);
    const response = await fetch(`${this.forestServerUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'forest-secret-key': this.envSecret,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tokenPayload),
    });

    if (!response.ok) {
      const errorBody = await response.json();
      throw new CustomOAuthError(
        errorBody.error || 'server_error',
        errorBody.error_description || 'Failed to exchange authorization code',
      );
    }

    const { access_token: forestServerAccessToken, refresh_token: forestServerRefreshToken } =
      (await response.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        token_type: string;
        scope: string;
      };

    // Get updated user info
    // Cast, not parsed: malformed shapes already fail loudly (missing `meta` throws here, missing
    // `exp` makes sign() reject the NaN), and a stricter schema risks refusing a valid token.
    const decodedAccessToken = jsonwebtoken.decode(forestServerAccessToken) as {
      meta: { renderingId: number };
      exp: number;
      scope: string;
    } | null;

    if (!decodedAccessToken) {
      throw new Error('Failed to decode access token from Forest');
    }

    const {
      meta: { renderingId },
      exp: expirationDate,
      scope,
    } = decodedAccessToken;

    const decodedRefreshToken = jsonwebtoken.decode(forestServerRefreshToken) as {
      exp: number;
    } | null;

    if (!decodedRefreshToken) {
      throw new Error('Failed to decode refresh token from Forest');
    }

    const { exp: refreshTokenExpirationDate } = decodedRefreshToken;
    const user = await this.forestClient.authService.getUserInfo(
      renderingId,
      forestServerAccessToken,
    );

    const nowInSeconds = Math.floor(Date.now() / 1000);
    // Only the access cap can be inert. `refreshTokenSeconds` bounds the whole session, which Forest
    // otherwise re-extends on every refresh, so any value binds however large it is.
    this.warnIfAccessCapIsInert(this.tokenTtl?.accessTokenSeconds, expirationDate - nowInSeconds);

    // Re-read after the Forest round trips, which can outlast the session. Bounds the access token
    // too, which would otherwise extend the session by its own lifetime.
    const sessionRemaining = sessionRemainingSeconds({
      refreshTokenSeconds: this.tokenTtl?.refreshTokenSeconds,
      sessionStartedAt,
      nowInSeconds,
    });

    if (sessionRemaining <= 0) {
      // The pre-flight check passed, so the round trips consumed the last of the window.
      this.logger(
        'Warn',
        `[ForestOAuthProvider] Session lapsed while calling Forest: ` +
          `sessionStartedAt=${sessionStartedAt}, ` +
          `roundTripSeconds=${nowInSeconds - requestStartedAt}`,
      );
      throw new InvalidGrantError('Refresh token has expired');
    }

    // Computed before signing so the `expires_in` returned below reports the same value.
    const expiresIn = Math.min(
      expirationDate - nowInSeconds,
      sessionRemaining,
      this.tokenTtl?.accessTokenSeconds ?? Infinity,
    );
    const tokenScopes = scope ? scope.split(' ') : ['mcp:read'];
    const accessToken = jsonwebtoken.sign(
      {
        ...toAgentTokenClaims(user),
        serverToken: forestServerAccessToken,
        scopes: tokenScopes,
      },
      this.authSecret,
      { expiresIn },
    );

    // Create new refresh token (token rotation for security)
    const refreshClaims: RefreshTokenClaims = {
      type: 'refresh',
      clientId: client.client_id,
      userId: user.id,
      renderingId,
      serverRefreshToken: forestServerRefreshToken,
      sessionStartedAt,
    };
    const refreshToken = jsonwebtoken.sign(refreshClaims, this.authSecret, {
      expiresIn: Math.min(refreshTokenExpirationDate - nowInSeconds, sessionRemaining),
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      // Only reachable when the Forest token is already expired; a cap cannot reach zero.
      expires_in: expiresIn > 0 ? expiresIn : 3600,
      refresh_token: refreshToken,
      scope: scope || client.scope,
    };
  }

  /**
   * `endUserHeader` is this request's `X-Forest-End-User`: optional with a service account key,
   * refused with any other credential (`EndUserRefusedError`).
   */
  async verifyAccessToken(
    token: string,
    { endUserHeader }: { endUserHeader?: EndUserHeader } = {},
  ): Promise<AuthInfo> {
    const parsedApiKey = parseGatewayApiKey(token);

    if (parsedApiKey) return this.verifyGatewayApiKey(parsedApiKey, endUserHeader);

    if (endUserHeader) resolveEndUser({ acceptsEndUser: false, header: endUserHeader });

    try {
      const verified = jsonwebtoken.verify(token, this.authSecret, { algorithms: ['HS256'] });

      if ((verified as { type?: unknown }).type === 'refresh') {
        throw new UnsupportedTokenTypeError('Cannot use refresh token as access token');
      }

      const parsed = DecodedAccessTokenSchema.safeParse(verified);

      if (!parsed.success) {
        this.logger(
          'Error',
          `[ForestOAuthProvider] Not an MCP access token: ${parsed.error.message}`,
        );
        throw new InvalidTokenError('Invalid access token');
      }

      const decoded = parsed.data;

      return {
        token,
        clientId: decoded.id.toString(),
        expiresAt: decoded.exp,
        scopes: decoded.scopes,
        extra: {
          userId: decoded.id,
          email: decoded.email,
          renderingId: decoded.renderingId,
          environmentId: this.environmentId,
          // Tools call back into the agent at this URL. Prefer the configured internal agentUrl
          // (self-hosted) and fall back to the environment's public api_endpoint.
          environmentApiEndpoint: this.agentUrl ?? this.environmentApiEndpoint,
          forestServerToken: decoded.serverToken,
        },
      };
    } catch (error) {
      this.logger('Error', `Error verifying token: ${error}`);

      if (error instanceof jsonwebtoken.TokenExpiredError) {
        throw new InvalidTokenError('Access token has expired');
      }

      if (error instanceof jsonwebtoken.JsonWebTokenError) {
        throw new InvalidTokenError('Invalid access token');
      }

      throw error;
    }
  }

  private async verifyGatewayApiKey(
    parsedApiKey: ParsedGatewayApiKey,
    endUserHeader: EndUserHeader | undefined,
  ): Promise<AuthInfo> {
    try {
      const { identity, agentToken, expiresAt, endUserId } =
        await this.gatewayApiKeyAuthenticator.authenticate(parsedApiKey, { endUserHeader });

      return {
        token: agentToken,
        clientId: `service-account-key:${parsedApiKey.keyId}`,
        expiresAt,
        scopes: [...SERVICE_ACCOUNT_SCOPES],
        extra: {
          userId: identity.user.id,
          email: identity.user.email,
          renderingId: identity.renderingId,
          environmentId: this.environmentId,
          environmentApiEndpoint: this.agentUrl ?? this.environmentApiEndpoint,
          forestServerToken: identity.saasAccessToken,
          ...(endUserId !== undefined && { endUserId }),
        },
      };
    } catch (error) {
      // A refused end-user header is the client's mistake: the route answers it and logs a Warn.
      if (error instanceof EndUserRefusedError) throw error;

      const { cause } = error as { cause?: unknown };

      this.logger(
        'Error',
        `[ForestOAuthProvider] Service account credential ${parsedApiKey.keyId} refused: ${error}${
          cause ? ` (${cause})` : ''
        }`,
      );

      throw error;
    }
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    // Token revocation is not currently implemented.
    // Per RFC 7009, the revocation endpoint should return success even if the token
    // is already invalid or unknown, so we silently succeed here.
    // TODO: Implement actual token revocation with Forest Admin server when supported.
    void client;
    void request;
  }

  // Skip PKCE validation to match original implementation
  skipLocalPkceValidation = true;
}
