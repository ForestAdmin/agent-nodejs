import type { ActionEndpointsByCollection } from './domains/action';
import type {
  CollectionPermissionsOverride,
  PermissionsOverride,
  SmartActionPermissionsOverride,
} from './domains/remote-agent-client';
import type { AgentToken } from './http-requester';
import type { AgentDispatcher } from './in-process-http-requester';
import type { SchemaCollection } from './schema/agent-schema';
import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import makeCreateApprovalRequest from './approval-request-creator';
import RemoteAgentClient from './domains/remote-agent-client';
import AgentHttpError, {
  ActionFormValidationError,
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  ActionValuesNotExecutableError,
  AgentCallError,
  AgentTimeoutError,
  AgentUnreachableError,
  ApprovalRequestCreationError,
  InvalidActionFileValueError,
  UnknownActionFieldError,
} from './errors';
import HttpRequester from './http-requester';
import InProcessHttpRequester from './in-process-http-requester';
import agentSchemaOf from './schema/agent-schema';

export {
  RemoteAgentClient,
  HttpRequester,
  AgentHttpError,
  ActionRequiresApprovalError,
  ActionFormValidationError,
  ActionOutcomeUnknownError,
  ActionValuesNotExecutableError,
  AgentCallError,
  AgentTimeoutError,
  AgentUnreachableError,
  ApprovalRequestCreationError,
  InvalidActionFileValueError,
  UnknownActionFieldError,
};
export type {
  ActionEndpointsByCollection,
  CollectionPermissionsOverride,
  PermissionsOverride,
  SmartActionPermissionsOverride,
};
export type { ApprovalRequestPayload, CreateApprovalRequest } from './approval-request-creator';

/** Where the agent answers: over HTTP at `url`, or in the same process through `dispatcher`. */
export type AgentConnection =
  | { url: string; dispatcher?: never }
  | { dispatcher: AgentDispatcher; url?: never };

function requesterOf(params: {
  agent: AgentConnection;
  token?: AgentToken;
  timeoutMs?: number;
  timezone?: string;
}): HttpRequester {
  const { agent, token, timeoutMs, timezone } = params;

  if (agent.dispatcher) {
    return new InProcessHttpRequester(token, agent.dispatcher, {
      timezone,
      defaultTimeoutMs: timeoutMs,
    });
  }

  return new HttpRequester(token, { url: agent.url, timezone, defaultTimeoutMs: timeoutMs });
}

export function createRemoteAgentClient(params: {
  agent: AgentConnection;
  overridePermissions?: (permissions: PermissionsOverride) => Promise<void>;
  schema?: readonly SchemaCollection[];
  token?: AgentToken;
  timeoutMs?: number;
  /** Default timezone sent on every agent request. Defaults to `Europe/Paris`. */
  timezone?: string;
  /**
   * Logs each call to the Forest server it was built for, which approval requests are also filed
   * with. Without it, nothing is logged and an action that needs an approval cannot request one.
   */
  activityLogger?: ActivityLogger;
}) {
  const { activityLogger } = params;
  const forestServer = activityLogger?.forestServer;

  return new RemoteAgentClient({
    schema: params.schema && agentSchemaOf(params.schema),
    httpRequester: requesterOf(params),
    overridePermissions: params.overridePermissions,
    activityLogger,
    createApprovalRequest: forestServer
      ? makeCreateApprovalRequest({
          forestServerUrl: forestServer.serverUrl,
          forestServerToken: forestServer.serverToken,
          renderingId: forestServer.renderingId,
          source: forestServer.source,
        })
      : undefined,
  });
}

export { default as toAgentTokenClaims } from './agent-token-claims';
export type { AgentTokenClaims, AgentTokenUser } from './agent-token-claims';
export { AGENT_DISPATCH_TIMEOUT_CODE } from './in-process-http-requester';
export { InProcessStreamingUnsupportedError } from './errors';
export type {
  AgentDispatcher,
  AgentDispatchRequest,
  AgentDispatchResponse,
} from './in-process-http-requester';
export type { AgentFailureKind } from './errors';
export { default as toWireFilter, toWireOperator } from './filter-wire-format';
export type { RelationTarget } from './schema/relation-target';
export { default as agentSchemaOf } from './schema/agent-schema';
export type {
  AgentSchema,
  AgentSchemaCollection,
  SchemaActions,
  SchemaCollection,
  SchemaField,
} from './schema/agent-schema';
export type { SchemaAction, SchemaCollectionWithActions } from './schema/action-endpoints';
export { default as serializeRecordId, deserializeRecordId } from './record-id';
export { default as recordKey, groupByRecordKey, publishedRecordKeys } from './record-key';
export type { PublishedRecordKey } from './record-key';
export type { AgentToken } from './http-requester';
export type { RecordId, SelectOptions } from './types';
export type { ActionExecuteResult } from './domains/action';
export type { InvalidActionValue } from './action-fields/action-values-check';
export { enumOptionsOf, normalizeFieldType, primitiveShapeOf } from './schema/field-type';
export type { FieldType, PrimitiveShape } from './schema/field-type';
export type {
  ActionFormDescription,
  ActionFormFieldDescription,
  AllowedValue,
} from './action-fields/form-description';
export type { default as Action } from './domains/action';
export type { ExecuteActionOptions } from './domains/collection';
export { isApprovalRequested } from './approval-requested';
export type { ApprovalRequestedResult } from './approval-requested';
export type { ActivityLogCallOptions } from './activity-log';
export type { RelationOptions } from './domains/relation';
export type { File } from '@forestadmin/datasource-toolkit';
