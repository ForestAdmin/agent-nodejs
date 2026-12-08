import createActivityLogger, { drainActivityLogs } from '../../src/activity-logs/activity-logger';
import { ActivityLogSource } from '../../src/activity-logs/activity-logger-types';
import ServerUtils from '../../src/utils/server';

const SERVER_URL = 'https://api.forestadmin.com';
const ACTIVITY_LOG = { id: 'log-1', attributes: { index: 'idx' } };

describe('createActivityLogger', () => {
  const query = jest.spyOn(ServerUtils, 'queryWithBearerToken');

  afterAll(() => query.mockRestore());

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ data: ACTIVITY_LOG });
  });

  function loggerOf(serverToken: string | (() => Promise<string>) = 'server-token') {
    return createActivityLogger({
      serverUrl: SERVER_URL,
      serverToken,
      renderingId: 42,
      source: ActivityLogSource.MCP,
      logger: jest.fn(),
    });
  }

  it('writes the entry to the Forest server under its source, with the resolved token', async () => {
    await loggerOf(async () => 'resolved-token').run(
      { action: 'index', collectionName: 'users' },
      async () => 'done',
    );

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        forestServerUrl: SERVER_URL,
        bearerToken: 'resolved-token',
        method: 'post',
        headers: { 'Forest-Application-Source': ActivityLogSource.MCP },
      }),
    );
  });

  it('exposes the Forest server connection it writes to', () => {
    expect(loggerOf().forestServer).toEqual({
      serverUrl: SERVER_URL,
      serverToken: 'server-token',
      renderingId: 42,
      source: ActivityLogSource.MCP,
    });
  });

  it('drains a transition a logger built for another request left running', async () => {
    let release: () => void = () => undefined;
    query.mockResolvedValueOnce({ data: ACTIVITY_LOG }).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve(undefined);
        }),
    );

    await loggerOf().run({ action: 'index', collectionName: 'users' }, async () => 'done');

    await expect(drainActivityLogs(10)).resolves.toEqual([
      "'completed' transition of the activity log log-1",
    ]);

    release();
    await drainActivityLogs();
  });

  it('blocks a write whose server token cannot be resolved, with the resolution failure as cause', async () => {
    const cause = new Error('session expired');
    const operation = jest.fn();

    const error = await loggerOf(async () => {
      throw cause;
    })
      .run({ action: 'update', collectionName: 'users' }, operation)
      .catch(e => e);

    expect(error).toMatchObject({ name: 'ActivityLogBlockedError', reason: 'unavailable', cause });
    expect(operation).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
