import type { LoggerLevel } from './ports/logger-port';

export const DEFAULT_HTTP_PORT = 3400;
export const DEFAULT_FOREST_SERVER_URL = 'https://api.forestadmin.com';
export const DEFAULT_POLLING_INTERVAL_S = 30;
// Automated inboxes are a background sweep, not a dispatch loop: each cycle costs a segment read
// on the customer's database, so it runs an order of magnitude slower than the run poll.
export const DEFAULT_AUTOMATION_POLL_INTERVAL_S = 300;
// The orchestrator hands a run whose step has not reported for 7 minutes to another executor, and
// that budget also covers MCP loading and update-step retries: raising this can run a step twice.
export const DEFAULT_STEP_TIMEOUT_S = 5 * 60;
export const DEFAULT_AI_INVOKE_TIMEOUT_S = 30;
export const DEFAULT_STOP_TIMEOUT_S = 30;
export const DEFAULT_MAX_CHAIN_DEPTH = 50;
// The orchestrator refuses a `count` above 10 on `pending-run`: a higher value would fail every poll
// with a 400 and stop the executor from claiming anything.
export const MAX_CONCURRENT_RUNS = 10;
export const DEFAULT_SCHEMA_CACHE_TTL_S = 10 * 60;
export const DEFAULT_LOGGER_LEVEL: LoggerLevel = 'Info';
// Refresh an OAuth access token this many seconds before it actually expires, so a token never
// goes stale mid-request between the skew check and the downstream MCP call.
export const DEFAULT_OAUTH_EXPIRY_SKEW_S = 60;
// The agent relays the front's step reports verbatim under its own default body limit.
export const MAX_REQUEST_BODY_SIZE = '50mb';
