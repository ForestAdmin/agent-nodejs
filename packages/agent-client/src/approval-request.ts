export type ApprovalRequestInput = { name: string; type: string | string[]; value: unknown };

export type ApprovalRequestPayload = {
  collectionName: string;
  actionName: string;
  recordIds: (string | number)[];
  inputs: ApprovalRequestInput[];
  message?: string;
};

export type CreateApprovalRequest = (
  payload: ApprovalRequestPayload,
) => Promise<{ id: string } | undefined>;

export type ForestServerPost = <T>(path: string, body: unknown) => Promise<T>;

const APPROVAL_REQUEST_PATH = '/api/action-approvals';

export default function approvalRequestCreator(
  connect: () => Promise<ForestServerPost>,
): CreateApprovalRequest {
  return async payload => {
    const post = await connect();

    // JSON:API create response — the created approval's id is the resource id (data.id).
    const body = await post<{ data?: { id?: string | number } }>(APPROVAL_REQUEST_PATH, {
      data: {
        type: 'action-approvals',
        attributes: {
          // Required null on create: the Forest server assigns the pending status itself.
          status: null,
          action_name: payload.actionName,
          collection_name: payload.collectionName,
          record_ids: payload.recordIds,
          inputs: payload.inputs,
        },
      },
    });

    const id = body?.data?.id ? String(body.data.id) : undefined;

    // Best-effort: the approval already exists, so a comment failure must not fail the request.
    if (id && payload.message) {
      try {
        await post(`${APPROVAL_REQUEST_PATH}/${id}/comments`, {
          data: { attributes: { comment: payload.message } },
        });
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(
          `Approval request ${id} created, but posting the reasoning comment failed`,
          error,
        );
      }
    }

    return id ? { id } : undefined;
  };
}
