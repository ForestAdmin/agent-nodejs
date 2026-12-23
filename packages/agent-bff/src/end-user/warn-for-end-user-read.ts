import type { ResolvedApiKeyIdentity } from '../api-key/api-key-client';
import type { EndUserRead, EndUserScopeWarner } from '@forestadmin/agent-client';
import type { Context } from 'koa';

export type WarnForEndUserRead = (ctx: Context, read: EndUserRead) => void;

/** Tells the operator what a request made for an end user reads unscoped, without waiting for it. */
export default function createWarnForEndUserRead(warner: EndUserScopeWarner): WarnForEndUserRead {
  return (ctx, read) => {
    if (ctx.state.endUserId === undefined) return;

    const { renderingId } = ctx.state.apiKeyIdentity as ResolvedApiKeyIdentity;

    // Its promise never rejects.
    void warner.warnForRead(renderingId, read);
  };
}
