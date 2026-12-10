// The only attributes allowed to leave the client. Values must be Forest enums: nothing typed by
// the client (workflow, step or tool names), no record data, no user identity.
const TELEMETRY_CATALOG = {
  step: ['step_type', 'execution_mode', 'outcome', 'error_kind'],
  mcp_tool: ['tool', 'outcome', 'error_kind'],
} as const;

export type TelemetryEvent = keyof typeof TELEMETRY_CATALOG;

export default TELEMETRY_CATALOG;
