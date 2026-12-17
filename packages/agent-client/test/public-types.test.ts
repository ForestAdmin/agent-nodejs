import type * as Api from '../src/index';

describe('public types', () => {
  it('leaves out the types no package imports', () => {
    const dropped: [
      // @ts-expect-error no package imports it
      Api.ActionFormFieldDescription,
      // @ts-expect-error no package imports it
      Api.ActivityLogCallOptions,
      // @ts-expect-error no package imports it
      Api.AgentFailureKind,
      // @ts-expect-error no package imports it
      Api.AgentSchemaCollection,
      // @ts-expect-error no package imports it
      Api.AgentToken,
      // @ts-expect-error no package imports it
      Api.AgentTokenClaims,
      // @ts-expect-error no package imports it
      Api.AgentTokenUser,
      // @ts-expect-error no package imports it
      Api.AllowedValue,
      // @ts-expect-error no package imports it
      Api.ApprovalRequestPayload,
      // @ts-expect-error no package imports it
      Api.CreateApprovalRequest,
      // @ts-expect-error no package imports it
      Api.InvalidActionValue,
      // @ts-expect-error no package imports it
      Api.RecordId,
      // @ts-expect-error no package imports it
      Api.RelationOptions,
      // @ts-expect-error no package imports it
      Api.RelationTarget,
      // @ts-expect-error no package imports it
      Api.SchemaActions,
      // @ts-expect-error no package imports it
      Api.SchemaField,
    ] = undefined;

    expect(dropped).toBeUndefined();
  });
});
