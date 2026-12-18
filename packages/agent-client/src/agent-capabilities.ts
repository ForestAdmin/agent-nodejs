import type HttpRequester from './http-requester';

import AgentHttpError, { UnexpectedAgentAnswerError } from './errors';

export type AgentCapabilities = {
  nativeQuery: boolean;
  auditTrail: boolean;
  auditTrailTimeline: boolean;
  auditTrailTimelineSort: boolean;
};

type CapabilitiesAnswer = {
  collections?: unknown[];
  nativeQueryConnections?: unknown[];
  agentCapabilities?: {
    canUseAuditTrail?: boolean;
    canUseAuditTrailTimeline?: boolean;
    canSortAuditTrailTimeline?: boolean;
  };
};

const ROUTE_ABSENT_STATUSES = new Set([404, 405, 501]);
const NONE_ANNOUNCED: AgentCapabilities = {
  nativeQuery: false,
  auditTrail: false,
  auditTrailTimeline: false,
  auditTrailTimelineSort: false,
};

const announcedByRequester = new WeakMap<HttpRequester, Promise<AgentCapabilities>>();

async function readCapabilities(httpRequester: HttpRequester): Promise<AgentCapabilities> {
  try {
    const answer = await httpRequester.query<CapabilitiesAnswer | null>({
      method: 'post',
      path: '/forest/_internal/capabilities',
      body: { collectionNames: [] },
      skipDeserialization: true,
    });

    if (!Array.isArray(answer?.collections)) {
      throw new UnexpectedAgentAnswerError(
        'The agent answered its capabilities with no list of collections: check its URL and any proxy in front of it.',
      );
    }

    return {
      nativeQuery: Boolean(answer?.nativeQueryConnections?.length),
      auditTrail: Boolean(answer?.agentCapabilities?.canUseAuditTrail),
      auditTrailTimeline: Boolean(answer?.agentCapabilities?.canUseAuditTrailTimeline),
      auditTrailTimelineSort: Boolean(answer?.agentCapabilities?.canSortAuditTrailTimeline),
    };
  } catch (error) {
    if (error instanceof AgentHttpError && ROUTE_ABSENT_STATUSES.has(error.status)) {
      return NONE_ANNOUNCED;
    }

    throw error;
  }
}

export default function agentCapabilitiesOf(
  httpRequester: HttpRequester,
): Promise<AgentCapabilities> {
  if (!announcedByRequester.has(httpRequester)) {
    const announced = readCapabilities(httpRequester);
    announcedByRequester.set(httpRequester, announced);
    announced.catch(() => announcedByRequester.delete(httpRequester));
  }

  return announcedByRequester.get(httpRequester);
}
