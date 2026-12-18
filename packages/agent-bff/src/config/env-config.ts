import type { AiConfiguration, AiEnvKeys } from '@forestadmin/ai-proxy';

import {
  AI_ENV_KEYS,
  AiEnvConfigurationError,
  parseAiEnv,
  validateAiConfigurations,
} from '@forestadmin/ai-proxy';
import { z } from 'zod';

import {
  ZENDESK_APP_ORIGIN,
  maskCredentials,
  parseAllowedOrigins,
  suggestedOrigin,
} from '../cors/origin';
import DEFAULT_BFF_PORT from '../defaults';
import { ConfigurationError } from '../errors';
import { isValidTimezone } from '../timezone/timezone';

export const REQUIRED_KEYS = [
  'FOREST_AUTH_SECRET',
  'FOREST_ENV_SECRET',
  'FOREST_SERVER_URL',
  'FOREST_APP_URL',
  'AGENT_URL',
] as const;

export type RequiredKey = (typeof REQUIRED_KEYS)[number];

export const CONFIG_KEYS = [
  ...REQUIRED_KEYS,
  'BFF_PUBLIC_URL',
  'BFF_TOKEN_ENCRYPTION_KEY',
  'BFF_ALLOWED_ORIGINS',
  'BFF_SESSION_TTL_SECONDS',
  'BFF_DEFAULT_TIMEZONE',
  'BFF_AGENT_TIMEOUT_MS',
  'BFF_ACTION_TIMEOUT_MS',
  'BFF_AI_TIMEOUT_MS',
  'BFF_AI_PROVIDER',
  'BFF_AI_MODEL',
  'BFF_AI_API_KEY',
  'AI_PROVIDER',
  'AI_MODEL',
  'AI_API_KEY',
  'AWS_REGION',
  'BFF_OPENAPI_ENABLED',
  'BFF_RATE_LIMIT_MAX_REQUESTS',
  'BFF_RATE_LIMIT_WINDOW_MS',
  'HTTP_PORT',
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

export type ConfigLabels = Partial<Record<ConfigKey, string>>;

export const labeler =
  (labels: ConfigLabels): ((key: ConfigKey) => string) =>
  key =>
    labels[key] ?? key;

export const DEFAULTS: Partial<Record<RequiredKey, string>> = {
  FOREST_SERVER_URL: 'https://api.forestadmin.com',
  FOREST_APP_URL: 'https://app.forestadmin.com',
};

const URL_KEYS = ['FOREST_SERVER_URL', 'FOREST_APP_URL', 'AGENT_URL'] as const;

export type PresenceMap = Record<RequiredKey, boolean>;

export interface BFFConfig {
  forestAuthSecret?: string;
  forestEnvSecret?: string;
  forestServerUrl?: string;
  forestAppUrl?: string;
  agentUrl?: string;
  publicUrl?: string;
  tokenEncryptionKey?: string;
  allowedOrigins: string[];
  sessionTtlSeconds?: number;
  defaultTimezone?: string;
  agentTimeoutMs?: number;
  /**
   * Bounds the action execute call only; every other agent call keeps `agentTimeoutMs`. Unset, it
   * never drops below the agent timeout, so a deployment that raised that one keeps its margin.
   */
  actionTimeoutMs: number;
  aiTimeoutMs: number;
  /** The customer's AI provider; unset, AI queries go to Forest's AI server. */
  ai?: AiConfiguration;
  openapiEnabled: boolean;
  rateLimitMaxRequests: number;
  rateLimitWindowMs: number;
  httpPort: number;
  presence: PresenceMap;
  hasAllRequired: boolean;
}

const DECIMAL_INTEGER = /^\d+$/;
export const DEFAULT_SESSION_TTL_SECONDS = 24 * 60 * 60;
// The Forest server's refresh lifetime is the upper bound for an absolute API session.
const MAX_SESSION_TTL_SECONDS = 8 * DEFAULT_SESSION_TTL_SECONDS;
export const DEFAULT_AGENT_TIMEOUT_MS = 10_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
export const DEFAULT_AI_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 300;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_RATE_LIMIT_REQUESTS = 10_000;
export const MIN_RATE_LIMIT_WINDOW_MS = 1_000;
const MAX_PORT = 65535;
const ENCRYPTION_KEY_BYTES = 32;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const HTTP_URL_SCHEMA = z.url({ protocol: /^https?$/ });

function normalize(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

function parseBoundedInteger(
  raw: string | undefined,
  envName: string,
  { min, max, fallback }: { min: number; max: number; fallback: number },
): number {
  const value = normalize(raw);
  if (value === undefined) return fallback;

  const parsed = DECIMAL_INTEGER.test(value.trim()) ? Number(value.trim()) : NaN;

  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
    throw new ConfigurationError(
      `Invalid configuration: ${envName} must be an integer between ${min} and ${max}.`,
    );
  }

  return parsed;
}

function parsePort(raw: string | undefined, label: string): number {
  return parseBoundedInteger(raw, label, {
    min: 0,
    max: MAX_PORT,
    fallback: DEFAULT_BFF_PORT,
  });
}

function isHttpUrl(value: string): boolean {
  return !/\s/.test(value) && HTTP_URL_SCHEMA.safeParse(value).success;
}

export function parsePublicUrl(raw: string | undefined, label: string): string | undefined {
  const value = normalize(raw);

  if (value === undefined) return undefined;

  if (!isHttpUrl(value)) {
    throw new ConfigurationError(`Invalid configuration: ${label} must be a valid http(s) URL.`);
  }

  if (value.includes('?') || value.includes('#')) {
    throw new ConfigurationError(
      `Invalid configuration: ${label} must not carry a query string or fragment.`,
    );
  }

  const url = new URL(value);

  if (url.username !== '' || url.password !== '') {
    throw new ConfigurationError(`Invalid configuration: ${label} must not carry credentials.`);
  }

  return url.href.replace(/\/+$/, '');
}

function isValidEncryptionKey(value: string): boolean {
  return BASE64_PATTERN.test(value) && Buffer.from(value, 'base64').length === ENCRYPTION_KEY_BYTES;
}

function parseEncryptionKey(raw: string | undefined, label: string): string | undefined {
  const value = normalize(raw);

  if (value !== undefined && !isValidEncryptionKey(value)) {
    throw new ConfigurationError(
      `Invalid configuration: ${label} must be base64-encoded and exactly ${ENCRYPTION_KEY_BYTES} bytes (AES-256).`,
    );
  }

  return value;
}

function parseTimeoutMs(raw: string | undefined, envName: string, defaultMs: number): number {
  return parseBoundedInteger(raw, envName, { min: 1, max: MAX_TIMEOUT_MS, fallback: defaultMs });
}

function parseDefaultTimezone(raw: string | undefined, label: string): string | undefined {
  const value = normalize(raw);

  if (value !== undefined && !isValidTimezone(value)) {
    throw new ConfigurationError(`Invalid configuration: ${label} must be a valid IANA timezone.`);
  }

  return value;
}

function parseOpenApiEnabled(raw: string | undefined, label: string): boolean {
  const value = normalize(raw)?.trim().toLowerCase();
  if (value === undefined || value === 'true') return true;
  if (value === 'false') return false;

  throw new ConfigurationError(`Invalid configuration: ${label} must be a boolean (true/false).`);
}

const CROSS_ORIGIN_DOC = 'https://docs.forest.app/product/embed/gateway#cross-origin-access';

function describeMalformedOrigin(entry: string): string {
  const shown = maskCredentials(entry);
  const suggestion = suggestedOrigin(entry);

  return suggestion ? `"${shown}" (did you mean "${maskCredentials(suggestion)}"?)` : `"${shown}"`;
}

function resolveAllowedOrigins(raw: string | undefined, label: string): string[] {
  const { origins, invalid } = parseAllowedOrigins(raw);

  if (invalid.length > 0) {
    throw new ConfigurationError(
      `Invalid configuration: ${label} has malformed entries: ` +
        `${invalid.map(describeMalformedOrigin).join(', ')}. ` +
        'Each entry is an origin: scheme, host and optional port, e.g. https://client.com or ' +
        `https://*.client.com. See ${CROSS_ORIGIN_DOC}.`,
    );
  }

  return origins.includes(ZENDESK_APP_ORIGIN) ? origins : [...origins, ZENDESK_APP_ORIGIN];
}

const GATEWAY_AI_ENV_KEYS = {
  provider: 'BFF_AI_PROVIDER',
  model: 'BFF_AI_MODEL',
  apiKey: 'BFF_AI_API_KEY',
} as const satisfies AiEnvKeys;

/** The Gateway's own setting wins; without one, it shares the runtime's `AI_*` setting. */
function parseAi(
  env: NodeJS.ProcessEnv,
  label: (key: ConfigKey) => string,
): AiConfiguration | undefined {
  const ownIsSet = Object.values(GATEWAY_AI_ENV_KEYS).some(key => normalize(env[key]));
  const keys = ownIsSet ? GATEWAY_AI_ENV_KEYS : AI_ENV_KEYS;
  let ai: AiConfiguration | undefined;

  try {
    ai = parseAiEnv(env, keys, key => label(key as ConfigKey));
  } catch (error) {
    if (error instanceof AiEnvConfigurationError) {
      throw new ConfigurationError(`Invalid configuration: ${error.message}`);
    }

    throw error;
  }

  // Checked here, not when the model is built: an embedded Gateway builds it after the agent mounted.
  try {
    if (ai) validateAiConfigurations([ai]);
  } catch (error) {
    throw new ConfigurationError(
      `Invalid configuration: ${label(keys.model as ConfigKey)}: ${(error as Error).message}`,
    );
  }

  return ai;
}

export function parseConfig(
  env: NodeJS.ProcessEnv,
  labels: ConfigLabels = {},
  { agentInProcess = false }: { agentInProcess?: boolean } = {},
): BFFConfig {
  const label = labeler(labels);
  const normalized = Object.fromEntries(
    REQUIRED_KEYS.map(key => [key, normalize(env[key]) ?? DEFAULTS[key]]),
  ) as Record<RequiredKey, string | undefined>;

  for (const key of URL_KEYS) {
    const value = normalized[key];

    if (value !== undefined && !isHttpUrl(value)) {
      throw new ConfigurationError(
        `Invalid configuration: ${label(key)} must be a valid http(s) URL.`,
      );
    }
  }

  const presence = Object.fromEntries(
    REQUIRED_KEYS.map(key => [
      key,
      normalized[key] !== undefined || (key === 'AGENT_URL' && agentInProcess),
    ]),
  ) as PresenceMap;

  const tokenEncryptionKey = parseEncryptionKey(
    env.BFF_TOKEN_ENCRYPTION_KEY,
    label('BFF_TOKEN_ENCRYPTION_KEY'),
  );
  const allowedOrigins = resolveAllowedOrigins(
    env.BFF_ALLOWED_ORIGINS,
    label('BFF_ALLOWED_ORIGINS'),
  );
  const defaultTimezone = parseDefaultTimezone(
    env.BFF_DEFAULT_TIMEZONE,
    label('BFF_DEFAULT_TIMEZONE'),
  );
  const agentTimeoutMs = parseTimeoutMs(
    env.BFF_AGENT_TIMEOUT_MS,
    label('BFF_AGENT_TIMEOUT_MS'),
    DEFAULT_AGENT_TIMEOUT_MS,
  );

  return {
    forestAuthSecret: normalized.FOREST_AUTH_SECRET,
    forestEnvSecret: normalized.FOREST_ENV_SECRET,
    forestServerUrl: normalized.FOREST_SERVER_URL,
    forestAppUrl: normalized.FOREST_APP_URL,
    agentUrl: normalized.AGENT_URL,
    publicUrl: parsePublicUrl(env.BFF_PUBLIC_URL, label('BFF_PUBLIC_URL')),
    tokenEncryptionKey,
    allowedOrigins,
    sessionTtlSeconds: parseBoundedInteger(
      env.BFF_SESSION_TTL_SECONDS,
      label('BFF_SESSION_TTL_SECONDS'),
      { min: 1, max: MAX_SESSION_TTL_SECONDS, fallback: DEFAULT_SESSION_TTL_SECONDS },
    ),
    defaultTimezone,
    agentTimeoutMs,
    actionTimeoutMs: parseTimeoutMs(
      env.BFF_ACTION_TIMEOUT_MS,
      label('BFF_ACTION_TIMEOUT_MS'),
      Math.max(agentTimeoutMs, DEFAULT_ACTION_TIMEOUT_MS),
    ),
    aiTimeoutMs: parseTimeoutMs(
      env.BFF_AI_TIMEOUT_MS,
      label('BFF_AI_TIMEOUT_MS'),
      DEFAULT_AI_TIMEOUT_MS,
    ),
    ai: parseAi(env, label),
    openapiEnabled: parseOpenApiEnabled(env.BFF_OPENAPI_ENABLED, label('BFF_OPENAPI_ENABLED')),
    rateLimitMaxRequests: parseBoundedInteger(
      env.BFF_RATE_LIMIT_MAX_REQUESTS,
      label('BFF_RATE_LIMIT_MAX_REQUESTS'),
      {
        min: 1,
        max: MAX_RATE_LIMIT_REQUESTS,
        fallback: DEFAULT_RATE_LIMIT_MAX_REQUESTS,
      },
    ),
    rateLimitWindowMs: parseBoundedInteger(
      env.BFF_RATE_LIMIT_WINDOW_MS,
      label('BFF_RATE_LIMIT_WINDOW_MS'),
      {
        min: MIN_RATE_LIMIT_WINDOW_MS,
        max: MAX_TIMEOUT_MS,
        fallback: DEFAULT_RATE_LIMIT_WINDOW_MS,
      },
    ),
    httpPort: parsePort(env.HTTP_PORT, label('HTTP_PORT')),
    presence,
    // The encryption key is deliberately not part of this: it gates OAuth, not boot, so a
    // key-only deployment is fully operational and must not report degraded — `/health` would
    // otherwise have a load balancer restart a process that serves its api-key and bearer traffic
    // fine. Which optional surfaces are on is what `configured` reports.
    hasAllRequired: REQUIRED_KEYS.every(key => presence[key]),
  };
}
