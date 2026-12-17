import type { ActivityLoggerOptions } from '@forestadmin/forestadmin-client';

import {
  ActivityLogSource,
  ServerUtils,
  createActivityLogger,
  drainActivityLogs,
} from '@forestadmin/forestadmin-client';

import { createRemoteAgentClient } from '../../src/index';

const queryWithBearerToken = jest.spyOn(ServerUtils, 'queryWithBearerToken');
const SERVER_URL = 'https://api.forestadmin.com';
const ACTIVITY_LOG = { id: 'log-1', attributes: { index: 'idx' } };

function clientWith(
  options: Pick<ActivityLoggerOptions, 'source'> & Partial<ActivityLoggerOptions>,
) {
  return createRemoteAgentClient({
    agent: { dispatcher: { request: async () => ({ status: 200, body: [] }) } },
    activityLogger: createActivityLogger({
      serverUrl: SERVER_URL,
      serverToken: async () => 'resolved-token',
      renderingId: 42,
      logger: jest.fn(),
      ...options,
    }),
  });
}

describe('activity log of a client built with an activity logger', () => {
  afterAll(() => queryWithBearerToken.mockRestore());

  beforeEach(() => {
    queryWithBearerToken.mockReset();
    queryWithBearerToken.mockResolvedValue({ data: ACTIVITY_LOG });
  });

  afterEach(async () => {
    await drainActivityLogs();
  });

  it('writes the entry by collection name under the declared source', async () => {
    await clientWith({ source: ActivityLogSource.MCP }).collection('users').list();
    await drainActivityLogs();

    expect(queryWithBearerToken).toHaveBeenNthCalledWith(1, {
      forestServerUrl: SERVER_URL,
      method: 'post',
      path: '/api/activity-logs-requests/mcp',
      bearerToken: 'resolved-token',
      headers: { 'Forest-Application-Source': 'MCP' },
      body: expect.objectContaining({
        action: 'index',
        renderingId: '42',
        collectionModelName: 'users',
      }),
    });
    expect(queryWithBearerToken).toHaveBeenNthCalledWith(2, {
      forestServerUrl: SERVER_URL,
      method: 'patch',
      path: '/api/activity-logs-requests/idx/log-1/status',
      bearerToken: 'resolved-token',
      headers: { 'Forest-Application-Source': 'MCP' },
      body: { status: 'completed' },
    });
  });

  it('writes the entry by collection id with its workflow when collectionIdOf is given', async () => {
    const workflow = { runId: 'run-1', name: 'Triage', stepName: 'Read' };

    await clientWith({
      source: ActivityLogSource.WorkflowExecutor,
      workflow,
      collectionIdOf: async () => 'col-7',
    })
      .collection('users')
      .list();

    expect(queryWithBearerToken).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        path: '/api/activity-logs-requests',
        headers: { 'Forest-Application-Source': 'WorkflowExecutor' },
        body: {
          data: expect.objectContaining({
            attributes: expect.objectContaining({ action: 'index', workflow }),
            relationships: {
              rendering: { data: { id: '42', type: 'renderings' } },
              collection: { data: { id: 'col-7', type: 'collections' } },
            },
          }),
        },
      }),
    );
  });
});
