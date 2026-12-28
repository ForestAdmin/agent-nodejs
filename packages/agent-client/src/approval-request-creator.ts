import type { CreateApprovalRequest } from './approval-request';
import type { ActivityLogSource, ForestServerConnection } from '@forestadmin/forestadmin-client';

import {
  APPLICATION_SOURCE_HEADER,
  ServerUtils,
  resolveServerToken,
} from '@forestadmin/forestadmin-client';

import approvalRequestCreator from './approval-request';

export type {
  ApprovalRequestInput,
  ApprovalRequestPayload,
  CreateApprovalRequest,
} from './approval-request';

export default function makeCreateApprovalRequest(
  forestServer: ForestServerConnection & { source?: ActivityLogSource },
): CreateApprovalRequest {
  const forestServerUrl = forestServer.serverUrl;
  const headers = {
    'forest-rendering-id': String(forestServer.renderingId),
    ...(forestServer.source && { [APPLICATION_SOURCE_HEADER]: forestServer.source }),
  };

  return approvalRequestCreator(async () => {
    const bearerToken = await resolveServerToken(forestServer.serverToken);

    return (path, body) =>
      ServerUtils.queryWithBearerToken({
        forestServerUrl,
        bearerToken,
        method: 'post',
        path,
        headers,
        body: body as object,
      });
  });
}
