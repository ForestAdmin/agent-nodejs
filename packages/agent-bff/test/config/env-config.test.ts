import type { ConfigLabels } from '../../src/config/env-config';

import {
  DEFAULTS,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_AGENT_TIMEOUT_MS,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  MAX_RATE_LIMIT_REQUESTS,
  MAX_TIMEOUT_MS,
  MIN_RATE_LIMIT_WINDOW_MS,
  REQUIRED_KEYS,
  parseConfig,
} from '../../src/config/env-config';
import DEFAULT_BFF_PORT from '../../src/defaults';
import { ConfigurationError } from '../../src/errors';

const VALID_ENV = {
  FOREST_AUTH_SECRET: 'auth-secret',
  FOREST_ENV_SECRET: 'env-secret',
  FOREST_SERVER_URL: 'https://api.forestadmin.com',
  FOREST_APP_URL: 'https://app.forestadmin.com',
  AGENT_URL: 'https://agent.example.com',
  BFF_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
} satisfies NodeJS.ProcessEnv;

describe('parseConfig', () => {
  describe('absolute session lifetime', () => {
    it.each([
      [undefined, 86400],
      ['', 86400],
      ['  ', 86400],
      ['1', 1],
      ['172800', 172800],
      ['691200', 691200],
    ] as const)('should parse %s in seconds', (value, expected) => {
      expect(parseConfig({ ...VALID_ENV, BFF_SESSION_TTL_SECONDS: value })).toMatchObject({
        sessionTtlSeconds: expected,
      });
    });

    it.each(['0', '-1', '1.2', '1e3', 'NaN', 'Infinity', '691201'])(
      'should reject %s outside the session contract',
      value => {
        expect(() => parseConfig({ ...VALID_ENV, BFF_SESSION_TTL_SECONDS: value })).toThrow(
          'BFF_SESSION_TTL_SECONDS must be an integer between 1 and 691200',
        );
      },
    );
  });

  describe('when the agent runs in the same process', () => {
    const withoutAgentUrl = { ...VALID_ENV, AGENT_URL: undefined };

    it('should count the agent as configured without an AGENT_URL', () => {
      const config = parseConfig(withoutAgentUrl, {}, { agentInProcess: true });

      expect(config.presence.AGENT_URL).toBe(true);
      expect(config.hasAllRequired).toBe(true);
      expect(config.agentUrl).toBeUndefined();
    });

    it('should still miss AGENT_URL for an agent reached over HTTP', () => {
      expect(parseConfig(withoutAgentUrl).presence.AGENT_URL).toBe(false);
    });
  });

  describe('when all required vars are present', () => {
    it('should report every required key present and hasAllRequired true', () => {
      const config = parseConfig({ ...VALID_ENV });

      expect(config.hasAllRequired).toBe(true);
      expect(config.presence).toEqual({
        FOREST_AUTH_SECRET: true,
        FOREST_ENV_SECRET: true,
        FOREST_SERVER_URL: true,
        FOREST_APP_URL: true,
        AGENT_URL: true,
      });
    });
  });

  describe('when a defaulted URL var is unset, empty, or whitespace-only', () => {
    for (const [key, field] of [
      ['FOREST_SERVER_URL', 'forestServerUrl'],
      ['FOREST_APP_URL', 'forestAppUrl'],
    ] as const) {
      for (const [label, value] of [
        ['unset', undefined],
        ['empty', ''],
        ['whitespace', '   '],
      ] as const) {
        it(`should fall back to ${DEFAULTS[key]} and stay present when ${key} is ${label}`, () => {
          const config = parseConfig({ ...VALID_ENV, [key]: value });

          expect(config.presence[key]).toBe(true);
          expect(config.hasAllRequired).toBe(true);
          expect(config[field]).toBe(DEFAULTS[key]);
        });
      }
    }

    it('should keep an explicit value over the default', () => {
      const config = parseConfig({
        ...VALID_ENV,
        FOREST_SERVER_URL: 'https://api.eu.forestadmin.com',
        FOREST_APP_URL: 'https://app.eu.forestadmin.com',
      });

      expect(config.forestServerUrl).toBe('https://api.eu.forestadmin.com');
      expect(config.forestAppUrl).toBe('https://app.eu.forestadmin.com');
    });
  });

  describe('when a required var is unset, empty, or whitespace-only', () => {
    for (const key of REQUIRED_KEYS.filter(candidate => !(candidate in DEFAULTS))) {
      for (const [label, value] of [
        ['unset', undefined],
        ['empty', ''],
        ['whitespace', '   '],
      ] as const) {
        it(`should mark ${key} false and hasAllRequired false when ${label}`, () => {
          const config = parseConfig({ ...VALID_ENV, [key]: value });

          expect(config.presence[key]).toBe(false);
          expect(config.hasAllRequired).toBe(false);
        });
      }
    }
  });

  describe('when a value is malformed', () => {
    for (const key of ['FOREST_SERVER_URL', 'FOREST_APP_URL', 'AGENT_URL'] as const) {
      it(`should throw ConfigurationError when ${key} is not a valid URL`, () => {
        expect(() => parseConfig({ ...VALID_ENV, [key]: 'not-a-url' })).toThrow(ConfigurationError);
      });

      for (const scheme of ['mailto:a@b.com', 'ftp://host/file', 'ws://host'] as const) {
        it(`should throw when ${key} is a non-http(s) scheme (${scheme})`, () => {
          expect(() => parseConfig({ ...VALID_ENV, [key]: scheme })).toThrow(ConfigurationError);
        });
      }

      for (const spaced of [' https://a.com', 'https://a.com ', 'https://a.com/a b'] as const) {
        it(`should throw when ${key} contains whitespace ("${spaced}")`, () => {
          expect(() => parseConfig({ ...VALID_ENV, [key]: spaced })).toThrow(ConfigurationError);
        });
      }
    }

    for (const value of ['abc', '-1', '99999', '0x10', '1e3', '3.5'] as const) {
      it(`should throw ConfigurationError when HTTP_PORT is "${value}"`, () => {
        expect(() => parseConfig({ ...VALID_ENV, HTTP_PORT: value })).toThrow(ConfigurationError);
      });
    }

    it('should not echo the offending value in the error message', () => {
      expect(() => parseConfig({ ...VALID_ENV, AGENT_URL: 'super-secret-bad-value' })).toThrow(
        /must be a valid http\(s\) URL/,
      );
      expect(() => parseConfig({ ...VALID_ENV, AGENT_URL: 'super-secret-bad-value' })).not.toThrow(
        /super-secret-bad-value/,
      );
    });
  });

  describe('when resolving HTTP_PORT', () => {
    it('should default to 3450 when unset', () => {
      expect(parseConfig({ ...VALID_ENV }).httpPort).toBe(DEFAULT_BFF_PORT);
    });

    it('should default to 3450 when empty or whitespace-only', () => {
      expect(parseConfig({ ...VALID_ENV, HTTP_PORT: '' }).httpPort).toBe(DEFAULT_BFF_PORT);
      expect(parseConfig({ ...VALID_ENV, HTTP_PORT: '   ' }).httpPort).toBe(DEFAULT_BFF_PORT);
    });

    it('should use the provided value when valid', () => {
      expect(parseConfig({ ...VALID_ENV, HTTP_PORT: '8080' }).httpPort).toBe(8080);
    });

    it('should trim surrounding whitespace before parsing', () => {
      expect(parseConfig({ ...VALID_ENV, HTTP_PORT: '  8080  ' }).httpPort).toBe(8080);
    });

    it('should accept 0 (OS-assigned ephemeral port)', () => {
      expect(parseConfig({ ...VALID_ENV, HTTP_PORT: '0' }).httpPort).toBe(0);
    });
  });

  describe('when a secret has surrounding whitespace', () => {
    it('should keep the secret value verbatim, not trimmed', () => {
      const config = parseConfig({ ...VALID_ENV, FOREST_AUTH_SECRET: '  abc  ' });

      expect(config.presence.FOREST_AUTH_SECRET).toBe(true);
      expect(config.forestAuthSecret).toBe('  abc  ');
    });
  });

  describe('when resolving BFF_TOKEN_ENCRYPTION_KEY', () => {
    const validKey = Buffer.alloc(32).toString('base64');

    it('should not be part of REQUIRED_KEYS (it gates OAuth, not boot)', () => {
      expect(REQUIRED_KEYS).not.toContain('BFF_TOKEN_ENCRYPTION_KEY');
    });

    it('should leave the key undefined but keep hasAllRequired true when absent', () => {
      const { BFF_TOKEN_ENCRYPTION_KEY, ...envWithoutKey } = VALID_ENV;
      const config = parseConfig(envWithoutKey);

      expect(config.tokenEncryptionKey).toBeUndefined();
      expect(config.hasAllRequired).toBe(true);
    });

    it('should expose the key when a valid base64 32-byte value is provided', () => {
      const config = parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: validKey });

      expect(config.tokenEncryptionKey).toBe(validKey);
    });

    it('should throw ConfigurationError when the key is too short (< 32 bytes)', () => {
      const shortKey = Buffer.alloc(16).toString('base64');

      expect(() => parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: shortKey })).toThrow(
        ConfigurationError,
      );
    });

    it('should throw ConfigurationError when the key is longer than 32 bytes (AES-256 needs exactly 32)', () => {
      const longKey = Buffer.alloc(48).toString('base64');

      expect(() => parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: longKey })).toThrow(
        ConfigurationError,
      );
    });

    it('should throw ConfigurationError when the key is not valid base64', () => {
      expect(() =>
        parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: 'not-base64-!!!' }),
      ).toThrow(ConfigurationError);
    });

    it('should not echo the key value in the error message', () => {
      const badKey = 'too-short-secret-key-value';

      expect(() => parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: badKey })).not.toThrow(
        new RegExp(badKey),
      );
    });
  });

  describe('when resolving BFF_ALLOWED_ORIGINS', () => {
    const ZENDESK_APP_ORIGIN = 'https://*.apps.zdusercontent.com';
    const FORMAT_HELP =
      'Each entry is an origin: scheme, host and optional port, e.g. https://client.com or ' +
      'https://*.client.com. See https://docs.forest.app/product/embed/gateway#cross-origin-access.';

    it('should allow only the Zendesk app origin when unset', () => {
      const config = parseConfig({ ...VALID_ENV });

      expect(config.allowedOrigins).toEqual([ZENDESK_APP_ORIGIN]);
    });

    it('should normalize valid comma-separated origins and keep the Zendesk app origin', () => {
      const config = parseConfig({
        ...VALID_ENV,
        BFF_ALLOWED_ORIGINS: 'https://app.example.com:443, https://*.client.example.com',
      });

      expect(config.allowedOrigins).toEqual([
        'https://app.example.com',
        'https://*.client.example.com',
        ZENDESK_APP_ORIGIN,
      ]);
    });

    it('should not duplicate the Zendesk app origin when it is configured', () => {
      const config = parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: ZENDESK_APP_ORIGIN });

      expect(config.allowedOrigins).toEqual([ZENDESK_APP_ORIGIN]);
    });

    it('should keep the exact Zendesk app origin beside the built-in wildcard', () => {
      const config = parseConfig({
        ...VALID_ENV,
        BFF_ALLOWED_ORIGINS: 'https://1231469.apps.zdusercontent.com',
      });

      expect(config.allowedOrigins).toEqual([
        'https://1231469.apps.zdusercontent.com',
        ZENDESK_APP_ORIGIN,
      ]);
    });

    it('should reject an origin without a scheme, suggesting the https form', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'client.com' })).toThrow(
        new ConfigurationError(
          'Invalid configuration: BFF_ALLOWED_ORIGINS has malformed entries: "client.com" ' +
            `(did you mean "https://client.com"?). ${FORMAT_HELP}`,
        ),
      );
    });

    it('should list every malformed entry and suggest nothing that would still be invalid', () => {
      expect(() =>
        parseConfig({
          ...VALID_ENV,
          BFF_ALLOWED_ORIGINS: 'https://app.example.com, *, null, https://a.*.example.com',
        }),
      ).toThrow(
        new ConfigurationError(
          'Invalid configuration: BFF_ALLOWED_ORIGINS has malformed entries: "*", "null", ' +
            `"https://a.*.example.com". ${FORMAT_HELP}`,
        ),
      );
    });

    it.each(['http//client.com', 'client.com:443', 'client.com/path'])(
      'should not suggest an origin that would not reproduce %s',
      entry => {
        expect(() => parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: entry })).toThrow(
          `has malformed entries: "${entry}". Each entry is an origin`,
        );
      },
    );

    it('should suggest the http form for a local development host', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'localhost:4200' })).toThrow(
        '"localhost:4200" (did you mean "http://localhost:4200"?)',
      );
    });

    it('should mask credentials carried by a malformed entry', () => {
      let message = '';

      try {
        parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'https://user:token@*.host' });
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain('has malformed entries: "https://***@*.host".');
      expect(message).not.toContain('token');
    });

    it.each([
      ['an @ in the password', 'https://u:p@ss@*.host', 'https://***@*.host'],
      ['a / in the password', 'https://u:pa/ss@*.host', 'https://***@*.host'],
      ['no scheme', 'u:p@ss@client.com:80', '***@client.com:80'],
      ['a line break in the password', 'https://u:p\nss@*.host', 'https://***@*.host'],
    ])('should mask the whole userinfo with %s', (_case, entry, shown) => {
      let message = '';

      try {
        parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: entry });
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain(`has malformed entries: "${shown}"`);
      expect(message).not.toMatch(/ss@|p@/);
    });

    it('should reject a wildcard over a host of fewer than two labels', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'https://*.com' })).toThrow(
        'BFF_ALLOWED_ORIGINS has malformed entries: "https://*.com".',
      );
    });

    it('should name the labeled key in the malformed-entry error', () => {
      expect(() =>
        parseConfig(
          { ...VALID_ENV, BFF_ALLOWED_ORIGINS: 'client.com' },
          { BFF_ALLOWED_ORIGINS: 'api.allowedOrigins' },
        ),
      ).toThrow('Invalid configuration: api.allowedOrigins has malformed entries: "client.com"');
    });
  });

  describe('when resolving BFF_DEFAULT_TIMEZONE', () => {
    it('should leave it undefined when unset', () => {
      expect(parseConfig({ ...VALID_ENV }).defaultTimezone).toBeUndefined();
    });

    it('should expose a valid IANA timezone', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_DEFAULT_TIMEZONE: 'Europe/Paris' }).defaultTimezone,
      ).toBe('Europe/Paris');
    });

    it('should throw ConfigurationError for a non-IANA timezone', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_DEFAULT_TIMEZONE: 'Mars/Phobos' })).toThrow(
        ConfigurationError,
      );
    });
  });

  describe('BFF_AGENT_TIMEOUT_MS', () => {
    it('should default to 10 seconds when unset', () => {
      expect(parseConfig({ ...VALID_ENV }).agentTimeoutMs).toBe(DEFAULT_AGENT_TIMEOUT_MS);
      expect(DEFAULT_AGENT_TIMEOUT_MS).toBe(10_000);
    });

    it('should expose a configured value', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: '2000' }).agentTimeoutMs).toBe(2000);
    });

    it('should treat a blank value as unset', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: '   ' }).agentTimeoutMs).toBe(
        DEFAULT_AGENT_TIMEOUT_MS,
      );
    });

    it('should accept the largest value Node can hold in a timer', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: String(MAX_TIMEOUT_MS) }).agentTimeoutMs,
      ).toBe(MAX_TIMEOUT_MS);
    });

    it.each([
      ['zero', '0'],
      ['negative', '-1'],
      ['non-numeric', 'soon'],
      ['fractional', '1.5'],
      ['past the Node timer ceiling', String(MAX_TIMEOUT_MS + 1)],
    ])('should throw ConfigurationError for a %s value', (_label, value) => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: value })).toThrow(
        ConfigurationError,
      );
    });
  });

  describe('BFF_ACTION_TIMEOUT_MS', () => {
    it('should default to 30 seconds when neither timeout is set', () => {
      expect(parseConfig({ ...VALID_ENV }).actionTimeoutMs).toBe(DEFAULT_ACTION_TIMEOUT_MS);
      expect(DEFAULT_ACTION_TIMEOUT_MS).toBe(30_000);
    });

    it('should treat a blank value as unset', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_ACTION_TIMEOUT_MS: '   ' }).actionTimeoutMs).toBe(
        DEFAULT_ACTION_TIMEOUT_MS,
      );
    });

    it('should keep 30 seconds when unset and the agent timeout is shorter', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: '5000' }).actionTimeoutMs).toBe(
        30_000,
      );
    });

    it('should follow a longer agent timeout when unset, so raising it still covers execute', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: '60000' }).actionTimeoutMs).toBe(
        60_000,
      );
    });

    it('should let an explicit value win, even below the agent timeout', () => {
      const config = parseConfig({
        ...VALID_ENV,
        BFF_AGENT_TIMEOUT_MS: '60000',
        BFF_ACTION_TIMEOUT_MS: '1000',
      });

      expect(config.actionTimeoutMs).toBe(1000);
      expect(config.agentTimeoutMs).toBe(60_000);
    });

    it('should not change the agent timeout', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_ACTION_TIMEOUT_MS: '45000' }).agentTimeoutMs).toBe(
        DEFAULT_AGENT_TIMEOUT_MS,
      );
    });

    it.each([
      ['zero', '0'],
      ['negative', '-1'],
      ['non-numeric', 'soon'],
      ['fractional', '1.5'],
      ['past the Node timer ceiling', String(MAX_TIMEOUT_MS + 1)],
    ])('should throw ConfigurationError for a %s value', (_label, value) => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_ACTION_TIMEOUT_MS: value })).toThrow(
        'Invalid configuration: BFF_ACTION_TIMEOUT_MS must be an integer between 1 and 2147483647.',
      );
    });

    it('should still refuse an invalid agent timeout when the action timeout is explicit', () => {
      expect(() =>
        parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: 'soon', BFF_ACTION_TIMEOUT_MS: '1000' }),
      ).toThrow(
        'Invalid configuration: BFF_AGENT_TIMEOUT_MS must be an integer between 1 and 2147483647.',
      );
    });
  });

  describe('BFF_AI_TIMEOUT_MS', () => {
    it('should default to 2 minutes when unset, since an AI generation is slow', () => {
      expect(parseConfig({ ...VALID_ENV }).aiTimeoutMs).toBe(DEFAULT_AI_TIMEOUT_MS);
    });

    it('should expose a configured value', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: '45000' }).aiTimeoutMs).toBe(45_000);
    });

    it('should treat a blank value as unset', () => {
      expect(parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: '   ' }).aiTimeoutMs).toBe(
        DEFAULT_AI_TIMEOUT_MS,
      );
    });

    it('should not affect the agent timeout, which keeps its own default', () => {
      const config = parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: '45000' });

      expect(config.agentTimeoutMs).toBe(DEFAULT_AGENT_TIMEOUT_MS);
    });

    it.each([
      ['zero', '0'],
      ['negative', '-1'],
      ['non-numeric', 'never'],
      ['fractional', '1.5'],
      ['past the Node timer ceiling', String(MAX_TIMEOUT_MS + 1)],
    ])('should throw ConfigurationError for a %s value', (_label, value) => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: value })).toThrow(
        ConfigurationError,
      );
    });

    it('should name the offending variable in the error, not the agent one', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: '0' })).toThrow(
        /BFF_AI_TIMEOUT_MS/,
      );
    });
  });

  describe('BFF_OPENAPI_ENABLED', () => {
    it('should default to true when unset, empty, or whitespace-only', () => {
      expect(parseConfig({ ...VALID_ENV }).openapiEnabled).toBe(true);
      expect(parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: '' }).openapiEnabled).toBe(true);
      expect(parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: '   ' }).openapiEnabled).toBe(true);
    });

    it.each(['true', 'TRUE', ' True '])('should enable OpenAPI HTTP serving for %j', value => {
      expect(parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: value }).openapiEnabled).toBe(true);
    });

    it.each(['false', 'FALSE', ' False '])('should disable OpenAPI HTTP serving for %j', value => {
      expect(parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: value }).openapiEnabled).toBe(false);
    });

    it.each(['1', '0', 'yes', 'no', 'on', 'off'])('should reject the alias %j', value => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: value })).toThrow(
        /BFF_OPENAPI_ENABLED must be a boolean/,
      );
    });

    it('should throw ConfigurationError for a non-boolean value without echoing it', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: 'maybe-secret' })).toThrow(
        ConfigurationError,
      );
      expect(() => parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: 'maybe-secret' })).toThrow(
        /BFF_OPENAPI_ENABLED must be a boolean/,
      );
      expect(() => parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: 'maybe-secret' })).not.toThrow(
        /maybe-secret/,
      );
    });
  });

  describe('BFF_RATE_LIMIT_MAX_REQUESTS', () => {
    it('should default to 300 per window when unset or blank', () => {
      expect(parseConfig({ ...VALID_ENV }).rateLimitMaxRequests).toBe(
        DEFAULT_RATE_LIMIT_MAX_REQUESTS,
      );
      expect(
        parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_MAX_REQUESTS: '   ' }).rateLimitMaxRequests,
      ).toBe(DEFAULT_RATE_LIMIT_MAX_REQUESTS);
    });

    it('should expose a configured value', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_MAX_REQUESTS: '42' }).rateLimitMaxRequests,
      ).toBe(42);
    });

    it.each([
      ['zero', '0'],
      ['negative', '-5'],
      ['non-numeric', 'many'],
      ['fractional', '2.5'],
      ['past the ceiling', String(MAX_RATE_LIMIT_REQUESTS + 1)],
    ])('should throw ConfigurationError for a %s value', (_label, value) => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_MAX_REQUESTS: value })).toThrow(
        /BFF_RATE_LIMIT_MAX_REQUESTS/,
      );
    });
  });

  describe('BFF_RATE_LIMIT_WINDOW_MS', () => {
    it('should default to one minute when unset or blank', () => {
      expect(parseConfig({ ...VALID_ENV }).rateLimitWindowMs).toBe(DEFAULT_RATE_LIMIT_WINDOW_MS);
      expect(parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_WINDOW_MS: '' }).rateLimitWindowMs).toBe(
        DEFAULT_RATE_LIMIT_WINDOW_MS,
      );
    });

    it('should expose a configured value', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_WINDOW_MS: '5000' }).rateLimitWindowMs,
      ).toBe(5_000);
    });

    it.each([
      ['zero', '0'],
      ['below the floor', String(MIN_RATE_LIMIT_WINDOW_MS - 1)],
      ['non-numeric', 'minute'],
      ['fractional', '1.5'],
      ['past the Node timer ceiling', String(MAX_TIMEOUT_MS + 1)],
    ])('should throw ConfigurationError for a %s value', (_label, value) => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_RATE_LIMIT_WINDOW_MS: value })).toThrow(
        /BFF_RATE_LIMIT_WINDOW_MS/,
      );
    });
  });

  describe('BFF_PUBLIC_URL', () => {
    it('should stay undefined when unset, empty, or whitespace-only', () => {
      expect(parseConfig({ ...VALID_ENV }).publicUrl).toBeUndefined();
      expect(parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: '' }).publicUrl).toBeUndefined();
      expect(parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: '   ' }).publicUrl).toBeUndefined();
    });

    it('should keep a valid http(s) URL as-is', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'https://bff.example.com' }).publicUrl,
      ).toBe('https://bff.example.com');
      expect(
        parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'http://localhost:3450/bff' }).publicUrl,
      ).toBe('http://localhost:3450/bff');
    });

    it('should strip trailing slashes, which a client would otherwise concatenate into //', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'https://bff.example.com/' }).publicUrl,
      ).toBe('https://bff.example.com');
      expect(
        parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'https://bff.example.com/bff//' }).publicUrl,
      ).toBe('https://bff.example.com/bff');
    });

    it('should normalise scheme and host case through the URL parser', () => {
      expect(
        parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'HTTPS://BFF.Example.COM' }).publicUrl,
      ).toBe('https://bff.example.com');
    });

    it.each(['/', 'bff.example.com', 'ftp://bff.example.com', 'https://bff example.com'])(
      'should reject %j',
      value => {
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          ConfigurationError,
        );
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          /BFF_PUBLIC_URL must be a valid http\(s\) URL/,
        );
      },
    );

    it.each([
      'https://bff.example.com?tenant=1',
      'https://bff.example.com/#dashboard',
      'https://bff.example.com?',
      'https://bff.example.com#',
    ])(
      'should reject the query or fragment in %j, which the client path concatenation would swallow',
      value => {
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          ConfigurationError,
        );
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          /BFF_PUBLIC_URL must not carry a query string or fragment/,
        );
      },
    );

    it.each([
      'https://user:password@bff.example.com',
      'https://user@bff.example.com',
      'HTTPS://user:password@bff.example.com',
    ])(
      'should reject the credentials in %j, which every reader of the document would receive',
      value => {
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          ConfigurationError,
        );
        expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
          /BFF_PUBLIC_URL must not carry credentials/,
        );
      },
    );

    it.each([
      'https:/user:password@bff.example.com',
      'https:user:password@bff.example.com',
      String.raw`https:\\user:password@bff.example.com`,
    ])('should reject the malformed credentialed URL %j as an invalid URL', value => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
        ConfigurationError,
      );
      expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: value })).toThrow(
        /BFF_PUBLIC_URL must be a valid http\(s\) URL/,
      );
    });

    it('should not echo the offending value', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_PUBLIC_URL: 'not-a-url-secret' })).not.toThrow(
        /not-a-url-secret/,
      );
    });
  });

  describe('when resolving the AI provider', () => {
    const OWN = { BFF_AI_PROVIDER: 'anthropic', BFF_AI_MODEL: 'claude', BFF_AI_API_KEY: 'own-key' };
    const RUNTIME = { AI_PROVIDER: 'openai', AI_MODEL: 'gpt-4.1', AI_API_KEY: 'runtime-key' };

    it('should leave ai unset when neither the Gateway nor the runtime sets one', () => {
      expect(parseConfig({ ...VALID_ENV }).ai).toBeUndefined();
    });

    it("should use the Gateway's own setting", () => {
      expect(parseConfig({ ...VALID_ENV, ...OWN }).ai).toEqual({
        name: 'default',
        provider: 'anthropic',
        model: 'claude',
        apiKey: 'own-key',
      });
    });

    it("should fall back to the runtime's setting when the Gateway sets none", () => {
      expect(parseConfig({ ...VALID_ENV, ...RUNTIME }).ai).toEqual({
        name: 'default',
        provider: 'openai',
        model: 'gpt-4.1',
        apiKey: 'runtime-key',
      });
    });

    it("should prefer the Gateway's own setting over the runtime's", () => {
      expect(parseConfig({ ...VALID_ENV, ...RUNTIME, ...OWN }).ai).toMatchObject({
        provider: 'anthropic',
        apiKey: 'own-key',
      });
    });

    it("should refuse a partial own setting rather than fall back to the runtime's", () => {
      expect(() => parseConfig({ ...VALID_ENV, ...RUNTIME, BFF_AI_PROVIDER: 'anthropic' })).toThrow(
        ConfigurationError,
      );
      expect(() => parseConfig({ ...VALID_ENV, ...RUNTIME, BFF_AI_PROVIDER: 'anthropic' })).toThrow(
        'BFF_AI_PROVIDER and BFF_AI_MODEL',
      );
    });

    it('should refuse an invalid runtime setting at boot', () => {
      expect(() => parseConfig({ ...VALID_ENV, AI_PROVIDER: 'bogus', AI_MODEL: 'm' })).toThrow(
        'Invalid configuration: AI_PROVIDER must be "anthropic", "openai" or "bedrock"',
      );
    });

    it('should let an error reading the AI setting through, not relabel it a configuration error', () => {
      const failure = new Error('environment unreadable');
      const env = new Proxy(
        { ...VALID_ENV },
        {
          get: (target, key) => {
            if (key === 'AI_PROVIDER') throw failure;

            return target[key as keyof typeof target];
          },
        },
      );

      expect(() => parseConfig(env)).toThrow(failure);
    });

    it('should take a bedrock region from AWS_REGION', () => {
      expect(
        parseConfig({
          ...VALID_ENV,
          BFF_AI_PROVIDER: 'bedrock',
          BFF_AI_MODEL: 'anthropic.claude-sonnet-4',
          AWS_REGION: 'eu-west-3',
        }).ai,
      ).toMatchObject({ provider: 'bedrock', region: 'eu-west-3' });
    });

    it('should name the label of the variable in error messages', () => {
      expect(() =>
        parseConfig(
          { ...VALID_ENV, BFF_AI_PROVIDER: 'anthropic' },
          {
            BFF_AI_PROVIDER: 'api.ai.provider',
            BFF_AI_MODEL: 'api.ai.model',
          },
        ),
      ).toThrow('api.ai.provider and api.ai.model');
    });

    it('should trim padded values like every other variable', () => {
      expect(
        parseConfig({
          ...VALID_ENV,
          BFF_AI_PROVIDER: ' anthropic ',
          BFF_AI_MODEL: 'claude ',
          BFF_AI_API_KEY: ' own-key',
        }).ai,
      ).toEqual({ name: 'default', provider: 'anthropic', model: 'claude', apiKey: 'own-key' });
    });

    it.each([
      ['empty', { BFF_AI_PROVIDER: '', BFF_AI_MODEL: '', BFF_AI_API_KEY: '' }],
      ['whitespace-only', { BFF_AI_PROVIDER: ' ', BFF_AI_MODEL: '  ', BFF_AI_API_KEY: '\t' }],
    ])("should use the runtime's setting when the Gateway's own lines are %s", (_label, own) => {
      expect(parseConfig({ ...VALID_ENV, ...RUNTIME, ...own }).ai).toEqual({
        name: 'default',
        provider: 'openai',
        model: 'gpt-4.1',
        apiKey: 'runtime-key',
      });
    });

    it('should read a whitespace-only runtime setting as unset', () => {
      expect(parseConfig({ ...VALID_ENV, AI_PROVIDER: '  ', AI_MODEL: ' ' }).ai).toBeUndefined();
    });

    it('should refuse at boot a model the provider client refuses, naming its variable', () => {
      const env = {
        ...VALID_ENV,
        BFF_AI_PROVIDER: 'bedrock',
        BFF_AI_MODEL: 'amazon.titan-text-express-v1',
        AWS_REGION: 'eu-west-3',
      };

      expect(() => parseConfig(env)).toThrow(ConfigurationError);
      expect(() => parseConfig(env, { BFF_AI_MODEL: 'api.ai.model' })).toThrow(
        'Invalid configuration: api.ai.model:',
      );
    });

    it('should name the region label when bedrock has no region', () => {
      expect(() =>
        parseConfig(
          { ...VALID_ENV, BFF_AI_PROVIDER: 'bedrock', BFF_AI_MODEL: 'anthropic.claude-sonnet-4' },
          { BFF_AI_PROVIDER: 'api.ai.provider', AWS_REGION: 'the ai region or AWS_REGION' },
        ),
      ).toThrow(
        'api.ai.provider=bedrock requires the ai region or AWS_REGION (or AWS_DEFAULT_REGION).',
      );
    });
  });

  describe('with the addGateway({ api }) label map', () => {
    const LABELS: ConfigLabels = {
      FOREST_AUTH_SECRET: 'authSecret',
      FOREST_ENV_SECRET: 'envSecret',
      FOREST_SERVER_URL: 'forestServerUrl',
      FOREST_APP_URL: 'forestAppUrl',
      BFF_TOKEN_ENCRYPTION_KEY: 'api.tokenEncryptionKey',
      BFF_ALLOWED_ORIGINS: 'api.allowedOrigins',
      BFF_DEFAULT_TIMEZONE: 'api.defaultTimezone',
      BFF_AGENT_TIMEOUT_MS: 'api.agentTimeoutMs',
      BFF_ACTION_TIMEOUT_MS: 'api.actionTimeoutMs',
      BFF_AI_TIMEOUT_MS: 'api.aiTimeoutMs',
      BFF_OPENAPI_ENABLED: 'api.openapiEnabled',
    };

    it('should name api.tokenEncryptionKey on an invalid key', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: 'zz' }, LABELS)).toThrow(
        'Invalid configuration: api.tokenEncryptionKey must be base64-encoded and exactly 32 bytes (AES-256).',
      );
    });

    it('should name api.defaultTimezone on an invalid timezone', () => {
      expect(() =>
        parseConfig({ ...VALID_ENV, BFF_DEFAULT_TIMEZONE: 'Nowhere/None' }, LABELS),
      ).toThrow('Invalid configuration: api.defaultTimezone must be a valid IANA timezone.');
    });

    it('should name api.agentTimeoutMs on an invalid timeout', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_AGENT_TIMEOUT_MS: 'abc' }, LABELS)).toThrow(
        'Invalid configuration: api.agentTimeoutMs must be an integer between 1 and 2147483647.',
      );
    });

    it('should name api.actionTimeoutMs on an invalid timeout', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_ACTION_TIMEOUT_MS: 'abc' }, LABELS)).toThrow(
        'Invalid configuration: api.actionTimeoutMs must be an integer between 1 and 2147483647.',
      );
    });

    it('should name api.aiTimeoutMs on an invalid timeout', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_AI_TIMEOUT_MS: 'abc' }, LABELS)).toThrow(
        'Invalid configuration: api.aiTimeoutMs must be an integer between 1 and 2147483647.',
      );
    });

    it('should name api.openapiEnabled on an invalid boolean', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_OPENAPI_ENABLED: 'maybe' }, LABELS)).toThrow(
        'Invalid configuration: api.openapiEnabled must be a boolean (true/false).',
      );
    });

    it('should name forestServerUrl on an invalid url', () => {
      expect(() => parseConfig({ ...VALID_ENV, FOREST_SERVER_URL: 'not-a-url' }, LABELS)).toThrow(
        'Invalid configuration: forestServerUrl must be a valid http(s) URL.',
      );
    });

    it('should name a neutral label on an invalid public url, uncovered by the gateway map', () => {
      expect(() =>
        parseConfig(
          { ...VALID_ENV, BFF_PUBLIC_URL: 'not-a-url' },
          { BFF_PUBLIC_URL: 'x.publicUrl' },
        ),
      ).toThrow('Invalid configuration: x.publicUrl must be a valid http(s) URL.');
    });

    it('should name a neutral label on an invalid rate limit, uncovered by the gateway map', () => {
      expect(() =>
        parseConfig(
          { ...VALID_ENV, BFF_RATE_LIMIT_MAX_REQUESTS: 'abc' },
          { BFF_RATE_LIMIT_MAX_REQUESTS: 'x.rateLimitMaxRequests' },
        ),
      ).toThrow(
        'Invalid configuration: x.rateLimitMaxRequests must be an integer between 1 and 10000.',
      );
    });

    it('should name a neutral label on an invalid port, uncovered by the gateway map', () => {
      expect(() =>
        parseConfig({ ...VALID_ENV, HTTP_PORT: '99999' }, { HTTP_PORT: 'x.port' }),
      ).toThrow('Invalid configuration: x.port must be an integer between 0 and 65535.');
    });

    it('should keep the env key in every message when no map is given', () => {
      expect(() => parseConfig({ ...VALID_ENV, BFF_TOKEN_ENCRYPTION_KEY: 'zz' })).toThrow(
        'Invalid configuration: BFF_TOKEN_ENCRYPTION_KEY must be base64-encoded and exactly 32 bytes (AES-256).',
      );
      expect(() => parseConfig({ ...VALID_ENV, HTTP_PORT: '99999' })).toThrow(
        'Invalid configuration: HTTP_PORT must be an integer between 0 and 65535.',
      );
    });
  });
});
