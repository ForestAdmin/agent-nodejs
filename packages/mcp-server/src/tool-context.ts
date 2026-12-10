import type { UploadOrigins } from './apps/upload-origins';
import type { ResolvedFileUploads } from './file-uploads/types';
import type { ForestServerClient } from './http-client';
import type { InProcessAgentDispatcher } from './in-process-agent-dispatcher';
import type { Logger } from './server';
import type { ForestAdminClient } from '@forestadmin/forestadmin-client';

export type PermissionService = ForestAdminClient['permissionService'];

export interface ToolContext {
  forestServerClient: ForestServerClient;
  logger: Logger;
  collectionNames: string[];
  agentDispatcher?: InProcessAgentDispatcher;
  fileUploads?: ResolvedFileUploads;
  enabledTools?: ReadonlySet<string>;
  recordsView?: boolean;
  uploadOrigins?: UploadOrigins;
  permissionService?: PermissionService;
}
