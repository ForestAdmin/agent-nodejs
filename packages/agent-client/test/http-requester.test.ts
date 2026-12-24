import superagent from 'superagent';

import AgentHttpError, { AgentTimeoutError, AgentUnreachableError } from '../src/errors';
import HttpRequester from '../src/http-requester';

jest.mock('superagent');

describe('HttpRequester', () => {
  const mockSuperagent = superagent as jest.Mocked<typeof superagent>;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should create an instance with token and options', () => {
      const requester = new HttpRequester('test-token', { url: 'https://api.example.com' });
      expect(requester).toBeInstanceOf(HttpRequester);
    });

    it('should create an instance with prefix', () => {
      const requester = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        prefix: 'api/v1',
      });
      expect(requester).toBeInstanceOf(HttpRequester);
    });
  });

  describe('escapeUrlSlug', () => {
    it('should keep a plus or a star as the agent route reads it', () => {
      expect(HttpRequester.escapeUrlSlug('/path+with+plus')).toBe('/path+with+plus');
      expect(HttpRequester.escapeUrlSlug('/path*with*asterisk')).toBe('/path*with*asterisk');
    });

    it('should encode URI components', () => {
      expect(HttpRequester.escapeUrlSlug('/path with spaces')).toBe('/path%20with%20spaces');
    });

    it('should return normal paths unchanged', () => {
      expect(HttpRequester.escapeUrlSlug('/normal/path')).toBe('/normal/path');
    });
  });

  describe('is404Error', () => {
    it('should return true for a 404 AgentHttpError', () => {
      expect(HttpRequester.is404Error(new AgentHttpError(404, null))).toBe(true);
    });

    it('should return false for a non-404 AgentHttpError', () => {
      expect(HttpRequester.is404Error(new AgentHttpError(500, null))).toBe(false);
    });

    it('should return false for a non-Error', () => {
      expect(HttpRequester.is404Error('not an error')).toBe(false);
    });

    it('should return false for a plain Error', () => {
      expect(HttpRequester.is404Error(new Error('plain text error'))).toBe(false);
    });
  });

  describe('query', () => {
    let requester: HttpRequester;
    let mockRequest: any;

    beforeEach(() => {
      requester = new HttpRequester('test-token', { url: 'https://api.example.com' });

      mockRequest = {
        timeout: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        query: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
      };

      mockSuperagent.get = jest.fn().mockReturnValue(mockRequest);
      mockSuperagent.post = jest.fn().mockReturnValue(mockRequest);
      mockSuperagent.put = jest.fn().mockReturnValue(mockRequest);
      mockSuperagent.delete = jest.fn().mockReturnValue(mockRequest);
    });

    it('should ask a token function for a fresh token on every request', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => Promise.resolve(onFulfilled({ body: {} })));
      const tokens = ['first', 'second'];
      const refreshing = new HttpRequester(() => tokens.shift() as string, {
        url: 'https://api.example.com',
      });

      await refreshing.query({ method: 'get', path: '/forest/users' });
      await refreshing.query({ method: 'get', path: '/forest/users' });

      expect(mockRequest.set).toHaveBeenCalledWith('Authorization', 'Bearer first');
      expect(mockRequest.set).toHaveBeenCalledWith('Authorization', 'Bearer second');
    });

    it('should make a GET request with correct headers', async () => {
      const responseBody = { data: { id: '1', type: 'test', attributes: { name: 'Test' } } };
      // Make the mockRequest act as a thenable with the resolved body
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: responseBody }));
      });

      await requester.query({ method: 'get', path: '/forest/users' });

      expect(mockSuperagent.get).toHaveBeenCalledWith('https://api.example.com/forest/users');
      expect(mockRequest.timeout).toHaveBeenCalledWith(10_000);
      expect(mockRequest.set).toHaveBeenCalledWith('Authorization', 'Bearer test-token');
      expect(mockRequest.set).toHaveBeenCalledWith('Content-Type', 'application/json');
      expect(mockRequest.set).toHaveBeenCalledWith('Accept', 'application/json');
      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'Europe/Paris' });
    });

    it('should set Accept header matching content type', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'get', path: '/forest/users', contentType: 'text/csv' });

      expect(mockRequest.set).toHaveBeenCalledWith('Content-Type', 'text/csv');
      expect(mockRequest.set).toHaveBeenCalledWith('Accept', 'text/csv');
    });

    it('should make a POST request with body', async () => {
      const body = { data: { attributes: { name: 'Test' } } };
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'post', path: '/forest/users', body });

      expect(mockSuperagent.post).toHaveBeenCalled();
      expect(mockRequest.send).toHaveBeenCalledWith(body);
    });

    it('should make a PUT request', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'put', path: '/forest/users/1' });

      expect(mockSuperagent.put).toHaveBeenCalled();
    });

    it('should make a DELETE request', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'delete', path: '/forest/users/1' });

      expect(mockSuperagent.delete).toHaveBeenCalled();
    });

    it('should use custom timeout if provided', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'get', path: '/forest/users', maxTimeAllowed: 5000 });

      expect(mockRequest.timeout).toHaveBeenCalledWith(5000);
    });

    it("should fall back on the client's default timeout when the call sets none", async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });
      const bounded = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        defaultTimeoutMs: 2500,
      });

      await bounded.query({ method: 'get', path: '/forest/users' });
      await bounded.query({ method: 'get', path: '/forest/users', maxTimeAllowed: 5000 });

      expect(mockRequest.timeout.mock.calls).toEqual([[2500], [5000]]);
    });

    it('should use custom content type if provided', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'get', path: '/forest/users', contentType: 'text/csv' });

      expect(mockRequest.set).toHaveBeenCalledWith('Content-Type', 'text/csv');
    });

    it('should include custom query parameters', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({
        method: 'get',
        path: '/forest/users',
        query: { page: 1, limit: 10 },
      });

      expect(mockRequest.query).toHaveBeenCalledWith({
        timezone: 'Europe/Paris',
        page: 1,
        limit: 10,
      });
    });

    it('should send the configured timezone instead of the default', async () => {
      const requesterWithTimezone = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        timezone: 'Asia/Tokyo',
      });

      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requesterWithTimezone.query({ method: 'get', path: '/forest/users' });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'Asia/Tokyo' });
    });

    it('should let an explicit query timezone override the configured one', async () => {
      const requesterWithTimezone = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        timezone: 'Asia/Tokyo',
      });

      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requesterWithTimezone.query({
        method: 'get',
        path: '/forest/users',
        query: { timezone: 'America/New_York' },
      });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'America/New_York' });
    });

    it('should let an explicit query timezone override the default', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({
        method: 'post',
        path: '/forest/_actions/users/0/approve/hooks/load',
        query: { timezone: 'America/New_York' },
      });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'America/New_York' });
    });

    it('should normalize path without leading slash', async () => {
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requester.query({ method: 'get', path: 'forest/actions/my-action' });

      expect(mockSuperagent.get).toHaveBeenCalledWith(
        'https://api.example.com/forest/actions/my-action',
      );
    });

    it('should handle URL with prefix', async () => {
      const requesterWithPrefix = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        prefix: 'api/v1',
      });

      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: {} }));
      });

      await requesterWithPrefix.query({ method: 'get', path: '/forest/users' });

      expect(mockSuperagent.get).toHaveBeenCalledWith(
        'https://api.example.com/api/v1/forest/users',
      );
    });

    it('should throw error with response details on HTTP error', async () => {
      const error = {
        response: {
          error: { message: 'Not Found', status: 404 },
        },
      };
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) => {
        if (onRejected) {
          return Promise.resolve(onRejected(error));
        }

        return Promise.reject(error);
      });

      await expect(requester.query({ method: 'get', path: '/forest/users' })).rejects.toThrow();
    });

    it('should rethrow error if no response', async () => {
      const error = new Error('Network error');
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) => {
        if (onRejected) {
          return Promise.resolve(onRejected(error));
        }

        return Promise.reject(error);
      });

      await expect(requester.query({ method: 'get', path: '/forest/users' })).rejects.toThrow(
        'Network error',
      );
    });

    it('should throw a typed AgentTimeoutError when the request runs out of time', async () => {
      const error = Object.assign(new Error('Timeout of 1500ms exceeded'), {
        code: 'ECONNABORTED',
        timeout: 1500,
      });
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      const caught = await requester
        .query({ method: 'get', path: '/forest/users' })
        .catch(failure => failure);

      expect(caught).toBeInstanceOf(AgentTimeoutError);
      expect(caught).toMatchObject({
        message: 'Timeout of 1500ms exceeded',
        code: 'ECONNABORTED',
        timeoutMs: 1500,
      });
    });

    it.each([
      'ECONNREFUSED',
      'ECONNRESET',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENOTFOUND',
      'EPIPE',
      'ETIMEDOUT',
    ])('should throw a typed AgentUnreachableError on %s', async code => {
      const error = Object.assign(new Error(`agent failure: ${code}`), { code });
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      const caught = await requester
        .query({ method: 'get', path: '/forest/users' })
        .catch(failure => failure);

      expect(caught).toBeInstanceOf(AgentUnreachableError);
      expect(caught).toMatchObject({ code, kind: 'unreachable', cause: error });
    });

    it('should throw a typed AgentUnreachableError when a browser request never got an answer', async () => {
      const error = Object.assign(new Error('Request has been terminated'), { crossDomain: true });
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      const caught = await requester
        .query({ method: 'get', path: '/forest/users' })
        .catch(failure => failure);

      expect(caught).toBeInstanceOf(AgentUnreachableError);
      expect(caught).toMatchObject({ code: 'ERR_NETWORK', kind: 'unreachable', mayHaveRun: true });
    });

    it('should send the browser credentials when asked to', async () => {
      mockRequest.withCredentials = jest.fn().mockReturnThis();
      mockRequest.then = jest.fn((onFulfilled: any) => Promise.resolve(onFulfilled({ body: {} })));
      const withCredentials = new HttpRequester('token', {
        url: 'https://api.example.com',
        withCredentials: true,
      });

      await withCredentials.query({ method: 'get', path: '/forest/users' });
      await requester.query({ method: 'get', path: '/forest/users' });

      expect(mockRequest.withCredentials.mock.calls).toEqual([[]]);
    });

    it('should leave an aborted request without timeout untouched', async () => {
      const error = Object.assign(new Error('Aborted'), { code: 'ECONNABORTED' });
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      await expect(requester.query({ method: 'get', path: '/forest/users' })).rejects.toBe(error);
    });

    it('should parse the JSON body from the response text when body is empty', async () => {
      const error = { response: { status: 422, text: '{"errors":[{"detail":"bad"}]}' } };
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      await expect(requester.query({ method: 'get', path: '/forest/users' })).rejects.toMatchObject(
        { status: 422, body: { errors: [{ detail: 'bad' }] }, responseText: error.response.text },
      );
    });

    it('should fall back to the raw text when it is not valid JSON', async () => {
      const error = { response: { status: 500, text: 'Internal Server Error' } };
      mockRequest.then = jest.fn((_onFulfilled: any, onRejected: any) =>
        Promise.resolve(onRejected(error)),
      );

      await expect(requester.query({ method: 'get', path: '/forest/users' })).rejects.toMatchObject(
        { status: 500, body: 'Internal Server Error' },
      );
    });

    it('should deserialize JSON API response', async () => {
      const responseBody = {
        data: {
          id: '1',
          type: 'users',
          attributes: { name: 'John', email: 'john@example.com' },
        },
      };
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: responseBody }));
      });

      const result = await requester.query<any>({ method: 'get', path: '/forest/users' });

      expect(result).toHaveProperty('name', 'John');
      expect(result).toHaveProperty('email', 'john@example.com');
    });

    it('should return raw body if deserialization fails', async () => {
      const responseBody = { customData: 'value' };
      mockRequest.then = jest.fn((onFulfilled: any) => {
        return Promise.resolve(onFulfilled({ body: responseBody }));
      });

      const result = await requester.query<any>({ method: 'get', path: '/forest/users' });

      expect(result).toEqual({ customData: 'value' });
    });
  });

  describe('stream', () => {
    let requester: HttpRequester;
    let mockRequest: any;
    let mockPipeResult: any;

    beforeEach(() => {
      requester = new HttpRequester('test-token', { url: 'https://api.example.com' });

      mockPipeResult = {
        on: jest.fn().mockImplementation(function (this: any, event: string, callback: () => void) {
          if (event === 'finish') {
            setImmediate(callback);
          }

          return this;
        }),
      };

      mockRequest = {
        timeout: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        query: jest.fn().mockReturnThis(),
        on: jest.fn().mockReturnThis(),
        pipe: jest.fn().mockReturnValue(mockPipeResult),
        abort: jest.fn(),
      };

      mockSuperagent.get = jest.fn().mockReturnValue(mockRequest);
    });

    it('should stream data to the provided stream', async () => {
      const mockStream = {} as any;

      await requester.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
      });

      expect(mockSuperagent.get).toHaveBeenCalledWith('https://api.example.com/forest/users.csv');
      expect(mockRequest.set).toHaveBeenCalledWith('Authorization', 'Bearer test-token');
      expect(mockRequest.set).toHaveBeenCalledWith('Accept', 'text/csv');
      expect(mockRequest.pipe).toHaveBeenCalledWith(mockStream);
    });

    it('should reject with the agent error when the agent refuses the export', async () => {
      mockRequest.on.mockImplementation(function (this: any, event: string, callback: any) {
        if (event === 'response') callback({ status: 403 });

        return this;
      });

      await expect(
        requester.stream({ path: '/forest/users.csv', contentType: 'text/csv', stream: {} as any }),
      ).rejects.toMatchObject({ name: 'AgentHttpError', status: 403 });
    });

    it('should reject with no agent text when a compressed refusal does not decode', async () => {
      mockRequest.on.mockImplementation(function (this: any, event: string, callback: any) {
        if (event !== 'response') return this;

        const listeners: Record<string, (chunk?: unknown) => void> = {};
        callback({
          status: 403,
          headers: { 'content-encoding': 'gzip' },
          on: (name: string, listener: (chunk?: unknown) => void) => {
            listeners[name] = listener;
          },
        });
        listeners.data(Buffer.from('not gzip'));
        listeners.end();

        return this;
      });

      await expect(
        requester.stream({ path: '/forest/users.csv', contentType: 'text/csv', stream: {} as any }),
      ).rejects.toMatchObject({ status: 403, body: undefined, responseText: undefined });
    });

    it('should use custom timeout if provided', async () => {
      const mockStream = {} as any;

      await requester.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
        maxTimeAllowed: 5000,
      });

      expect(mockRequest.timeout).toHaveBeenCalledWith(5000);
    });

    it("should arm no timeout on a stream that sets none, whatever the client's default", async () => {
      const bounded = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        defaultTimeoutMs: 2500,
      });

      await bounded.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: {} as any,
      });

      expect(mockRequest.timeout).toHaveBeenCalledWith(0);
    });

    it('should include query parameters', async () => {
      const mockStream = {} as any;

      await requester.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
        query: { filter: 'active' },
      });

      expect(mockRequest.query).toHaveBeenCalledWith({
        timezone: 'Europe/Paris',
        filter: 'active',
      });
    });

    it('should send the default timezone when none is configured', async () => {
      const mockStream = {} as any;

      await requester.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
      });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'Europe/Paris' });
    });

    it('should send the configured timezone instead of the default', async () => {
      const requesterWithTimezone = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        timezone: 'Asia/Tokyo',
      });
      const mockStream = {} as any;

      await requesterWithTimezone.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
      });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'Asia/Tokyo' });
    });

    it('should let an explicit query timezone override the configured one', async () => {
      const requesterWithTimezone = new HttpRequester('test-token', {
        url: 'https://api.example.com',
        timezone: 'Asia/Tokyo',
      });
      const mockStream = {} as any;

      await requesterWithTimezone.stream({
        path: '/forest/users.csv',
        contentType: 'text/csv',
        stream: mockStream,
        query: { timezone: 'America/New_York' },
      });

      expect(mockRequest.query).toHaveBeenCalledWith({ timezone: 'America/New_York' });
    });

    it('should reject and abort the download when the stream fails', async () => {
      const mockStream = {} as any;
      const error = new Error('Stream error');

      mockPipeResult.on = jest
        .fn()
        .mockImplementation(function (this: any, event: string, callback: (err?: Error) => void) {
          if (event === 'error') {
            setImmediate(() => callback(error));
          }

          return this;
        });

      await expect(
        requester.stream({
          path: '/forest/users.csv',
          contentType: 'text/csv',
          stream: mockStream,
        }),
      ).rejects.toThrow('Stream error');
      expect(mockRequest.abort).toHaveBeenCalled();
    });
  });
});
