import type { CallLogger } from './activity-log';
import type { CreateApprovalRequest } from './approval-request';
import type { PermissionsOverride } from './domains/remote-agent-client';
import type HttpRequester from './http-requester';
import type { ClientOptions } from './types';

import RemoteAgentClient from './domains/remote-agent-client';
import agentSchemaOf from './schema/agent-schema';

export type RequesterOptions = { timezone?: string; defaultTimeoutMs?: number };

export default function remoteAgentClientOf(
  params: ClientOptions & {
    overridePermissions?: (permissions: PermissionsOverride) => Promise<void>;
    activityLogger?: CallLogger;
  },
  entry: {
    requesterOf: (token: ClientOptions['token'], options: RequesterOptions) => HttpRequester;
    defaultTimeoutMs?: number;
    createApprovalRequest?: CreateApprovalRequest;
  },
): RemoteAgentClient {
  return new RemoteAgentClient({
    schema: params.schema && agentSchemaOf(params.schema),
    httpRequester: entry.requesterOf(params.token, {
      timezone: params.timezone,
      defaultTimeoutMs: params.timeoutMs ?? entry.defaultTimeoutMs,
    }),
    overridePermissions: params.overridePermissions,
    activityLogger: params.activityLogger,
    actionTimeoutMs: params.actionTimeoutMs ?? entry.defaultTimeoutMs,
    createApprovalRequest: entry.createApprovalRequest,
  });
}
