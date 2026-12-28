import type { SchemaCollection } from './schema/agent-schema';

export {
  default as AgentHttpError,
  ActionFormValidationError,
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  ActionValuesNotExecutableError,
  AgentCallError,
  AgentTimeoutError,
  AgentUnreachableError,
  ApprovalRequestCreationError,
  AuditTrailUnavailableError,
  ChartRouteVariableError,
  EndUserRefusedError,
  InvalidActionFileValueError,
  RecordNotFoundError,
  UnexpectedAgentAnswerError,
  UnknownActionFieldError,
} from './errors';
export { default as RemoteAgentClient } from './domains/remote-agent-client';
export { default as serializeRecordId, deserializeRecordId } from './record-id';
export * as schemaHelpers from './schema/helpers';
export { isApprovalRequested } from './approval-requested';
export type { AgentErrorPayload, EndUserRefusalReason } from './errors';
export type { AgentSchema } from './schema/agent-schema';
export type { SchemaCollection };
export type { SchemaAction, SchemaCollectionWithActions } from './schema/action-endpoints';
export type { PublishedRecordKey } from './record-key';
export type { FieldType, PrimitiveShape } from './schema/field-type';
export type { ApprovalRequestedResult } from './approval-requested';
export type { ActionExecuteResult } from './domains/action';
export type {
  AuditOperation,
  AuditTrailEntry,
  AuditTrailOptions,
  AuditTrailUser,
  RecordAuditTrailCursor,
  ProjectAuditTrailCursor,
  ProjectAuditTrailOptions,
  ProjectAuditTrailPage,
  RecordAuditTrailOptions,
  RecordAuditTrailPage,
} from './domains/audit-trail';
export type { default as RecordAuditTrail } from './domains/record-audit-trail';
export type { default as ProjectAuditTrail } from './domains/project-audit-trail';
export type {
  ApiRouteChartDefinition,
  ChartKey,
  ChartOptions,
  ChartValue,
  CollectionChartDefinition,
  QueryChartDefinition,
  QueryChartValue,
} from './domains/stats';
export type { default as Action } from './domains/action';
export type { ActionFormDescription } from './action-fields/form-description';
export type { SelectOptions } from './types';
