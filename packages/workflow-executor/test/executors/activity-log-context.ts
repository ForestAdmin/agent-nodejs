import type { ActivityLogger } from '@forestadmin/forestadmin-client';

import { ActivityLogSource, createActivityLogger } from '@forestadmin/forestadmin-client';

export default function activityLogContext(): ActivityLogger {
  return createActivityLogger({
    serverUrl: 'https://api.forestadmin.com',
    serverToken: 'forest-token',
    renderingId: 1,
    source: ActivityLogSource.WorkflowExecutor,
    logger: jest.fn(),
    collectionIdOf: async collectionName => `${collectionName}-id`,
  });
}
