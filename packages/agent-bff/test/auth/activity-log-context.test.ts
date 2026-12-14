import type { Context } from 'koa';

import { createActivityLogger } from '@forestadmin/forestadmin-client';

import activityLoggerOf, { readActivityLoggerOf } from '../../src/auth/activity-log-context';

jest.mock('@forestadmin/forestadmin-client', () => ({
  ...jest.requireActual('@forestadmin/forestadmin-client'),
  createActivityLogger: jest.fn(
    jest.requireActual('@forestadmin/forestadmin-client').createActivityLogger,
  ),
}));

const createActivityLoggerMock = createActivityLogger as jest.Mock;

const FOREST_SERVER_URL = 'https://api.forestadmin.com';
const RENDERING_ID = 42;
const SERVER_TOKEN = 'api-key-server-token';

function apiKeyCtx(state: Record<string, unknown> = {}): Context {
  return {
    state: {
      authMode: 'api-key',
      apiKeyIdentity: { renderingId: RENDERING_ID },
      resolveForestServerToken: async () => SERVER_TOKEN,
      ...state,
    },
  } as unknown as Context;
}

describe('activity logger of a request', () => {
  beforeEach(() => createActivityLoggerMock.mockClear());

  it('should write to the Forest server under the BFF source with the request logger', () => {
    const logger = jest.fn();

    activityLoggerOf(apiKeyCtx(), FOREST_SERVER_URL, logger);

    expect(createActivityLoggerMock).toHaveBeenCalledWith({
      serverUrl: FOREST_SERVER_URL,
      serverToken: expect.any(Function),
      renderingId: RENDERING_ID,
      source: 'BFF',
      logger,
      onExpiredCredential: expect.any(Function),
    });
  });

  it('should resolve the server token of the request only when it is asked for', async () => {
    const resolveForestServerToken = jest.fn(async () => SERVER_TOKEN);

    const { forestServer } = activityLoggerOf(
      apiKeyCtx({ resolveForestServerToken }),
      FOREST_SERVER_URL,
      jest.fn(),
    );

    expect(resolveForestServerToken).not.toHaveBeenCalled();
    await expect((forestServer.serverToken as () => Promise<string>)()).resolves.toBe(SERVER_TOKEN);
  });

  it('should refuse with session_expired when the request carries no rendering', () => {
    expect(() =>
      activityLoggerOf(apiKeyCtx({ apiKeyIdentity: undefined }), FOREST_SERVER_URL, jest.fn()),
    ).toThrow(expect.objectContaining({ status: 401, type: 'session_expired' }));
  });

  it('should drop the cached api key identity when the credential expired', () => {
    const invalidateApiKeyIdentity = jest.fn();

    activityLoggerOf(apiKeyCtx({ invalidateApiKeyIdentity }), FOREST_SERVER_URL, jest.fn());
    createActivityLoggerMock.mock.calls[0][0].onExpiredCredential();

    expect(invalidateApiKeyIdentity).toHaveBeenCalledTimes(1);
  });

  describe('for a read', () => {
    it('should log under the same options as a write when the request carries a rendering', () => {
      const logger = jest.fn();

      expect(readActivityLoggerOf(apiKeyCtx(), FOREST_SERVER_URL, logger)?.forestServer).toEqual({
        serverUrl: FOREST_SERVER_URL,
        serverToken: expect.any(Function),
        renderingId: RENDERING_ID,
        source: 'BFF',
      });
      expect(logger).not.toHaveBeenCalled();
    });

    it('should turn logging off with a warning when the request carries no rendering', () => {
      const logger = jest.fn();

      const config = readActivityLoggerOf(
        apiKeyCtx({ apiKeyIdentity: undefined }),
        FOREST_SERVER_URL,
        logger,
      );

      expect(config).toBeUndefined();
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'This request carries no usable rendering: the read runs without an activity log',
      );
    });
  });
});
