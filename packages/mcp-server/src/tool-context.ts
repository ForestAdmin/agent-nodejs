import type { ResolvedFileUploads } from './file-uploads/types';
import type { ForestServerClient } from './http-client';
import type { InProcessAgentDispatcher } from './in-process-agent-dispatcher';
import type { Logger } from './server';
import type { ToolCallRecorder } from './telemetry/tool-call-metrics-aggregator';

export interface ToolContext {
  forestServerClient: ForestServerClient;
  logger: Logger;
  collectionNames: string[];
  agentDispatcher?: InProcessAgentDispatcher;
  fileUploads?: ResolvedFileUploads;
  enabledTools?: ReadonlySet<string>;
  toolCallRecorder?: ToolCallRecorder;
}
