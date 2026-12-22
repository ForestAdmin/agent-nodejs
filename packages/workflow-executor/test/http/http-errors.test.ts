import {
  InvalidPendingDataError,
  RunAlreadyInFlightError,
  RunNotFoundError,
  RunStorePortError,
  UserMismatchError,
  WorkflowPortError,
} from '../../src/errors';
import {
  BadRequestHttpError,
  BaseHttpError,
  ForbiddenHttpError,
  NotFoundHttpError,
  PayloadTooLargeHttpError,
  ServiceUnavailableHttpError,
  UnauthorizedHttpError,
  bodyParserHttpError,
  toHttpError,
} from '../../src/http/http-errors';

describe('http status classes', () => {
  it.each([
    [new BadRequestHttpError('bad'), 400, 'bad'],
    [new UnauthorizedHttpError(), 401, 'Unauthorized'],
    [new ForbiddenHttpError(), 403, 'Forbidden'],
    [new NotFoundHttpError('gone'), 404, 'gone'],
    [new ServiceUnavailableHttpError('down'), 503, 'down'],
  ] as const)('%s carries its status and userMessage', (err, status, message) => {
    expect(err).toBeInstanceOf(BaseHttpError);
    expect(err.status).toBe(status);
    expect(err.userMessage).toBe(message);
    expect(err.name).toBe(err.constructor.name);
  });

  it('defaults log to false and omits an unset cause', () => {
    const err = new NotFoundHttpError('gone');

    expect(err.log).toBe(false);
    expect(err.cause).toBeUndefined();
  });

  it('carries log and cause when provided', () => {
    const cause = new Error('boom');
    const err = new ServiceUnavailableHttpError('down', { log: true, cause });

    expect(err.log).toBe(true);
    expect(err.cause).toBe(cause);
  });
});

describe('toHttpError', () => {
  it('passes through an already-typed HttpError unchanged', () => {
    const err = new NotFoundHttpError('gone');

    expect(toHttpError(err)).toBe(err);
  });

  it('maps koa-jwt 401 errors (status property) to a 401 Unauthorized', () => {
    const result = toHttpError(Object.assign(new Error('jwt expired'), { status: 401 }));

    expect(result).toBeInstanceOf(UnauthorizedHttpError);
    expect(result?.status).toBe(401);
    expect(result?.userMessage).toBe('Unauthorized');
  });

  it.each([400, 413])('returns null for a %s that does not come from the body parser', status => {
    expect(toHttpError(Object.assign(new Error('upstream'), { status }))).toBeNull();
  });

  it('maps a NotFoundError category to 404 with its userMessage (not logged)', () => {
    const domainError = new RunNotFoundError('run-1');
    const result = toHttpError(domainError);

    expect(result).toBeInstanceOf(NotFoundHttpError);
    expect(result?.status).toBe(404);
    expect(result?.userMessage).toBe('Run not found or unavailable');
    expect(result?.log).toBe(false);
    expect(result?.cause).toBe(domainError);
  });

  it('maps RunAlreadyInFlightError to 400 with its message, not logged (expected churn)', () => {
    const domainError = new RunAlreadyInFlightError('run-1');
    const result = toHttpError(domainError);

    expect(result).toBeInstanceOf(BadRequestHttpError);
    expect(result?.status).toBe(400);
    expect(result?.userMessage).toBe('This step is already running.');
    expect(result?.log).toBe(false);
    expect(result?.cause).toBe(domainError);
  });

  it('maps an AccessDeniedError category to a logged 403 Forbidden (opaque body, no id leak)', () => {
    const domainError = new UserMismatchError('run-1', 7, 42);
    const result = toHttpError(domainError);

    expect(result).toBeInstanceOf(ForbiddenHttpError);
    expect(result?.status).toBe(403);
    expect(result?.userMessage).toBe('Forbidden');
    expect(result?.log).toBe(true);
    expect(result?.cause).toBe(domainError);
  });

  it.each([
    ['RunStorePortError', new RunStorePortError('getStepExecutions', new Error('db down'))],
    ['WorkflowPortError', new WorkflowPortError('getAvailableRun', new Error('http 502'))],
  ])(
    'maps an UnavailableError category (%s) to a logged 503 with its userMessage',
    (_, domainError) => {
      const result = toHttpError(domainError);

      expect(result).toBeInstanceOf(ServiceUnavailableHttpError);
      expect(result?.status).toBe(503);
      expect(result?.userMessage).toBe(domainError.userMessage);
      expect(result?.log).toBe(true);
      expect(result?.cause).toBe(domainError);
    },
  );

  it('maps any uncategorized WorkflowExecutorError to a logged 400 with its userMessage', () => {
    const domainError = new InvalidPendingDataError([]);
    const result = toHttpError(domainError);

    expect(result).toBeInstanceOf(BadRequestHttpError);
    expect(result?.status).toBe(400);
    expect(result?.userMessage).toBe('The request body is invalid.');
    expect(result?.log).toBe(true);
    expect(result?.cause).toBe(domainError);
  });

  it('returns null for errors with no HTTP translation', () => {
    expect(toHttpError(new Error('boom'))).toBeNull();
    expect(toHttpError('not even an error')).toBeNull();
    expect(toHttpError(undefined)).toBeNull();
  });
});

describe('bodyParserHttpError', () => {
  it('maps a body over the size limit to a logged 413 keeping the cause', () => {
    const cause = Object.assign(new Error('request entity too large'), { status: 413 });

    const result = bodyParserHttpError(cause);

    expect(result).toBeInstanceOf(PayloadTooLargeHttpError);
    expect(result?.status).toBe(413);
    expect(result?.userMessage).toBe('Request body too large');
    expect(result?.log).toBe(true);
    expect(result?.cause).toBe(cause);
  });

  it('maps an upload cut off by the client to a logged 400 keeping the cause', () => {
    const cause = Object.assign(new Error('request aborted'), {
      status: 400,
      type: 'request.aborted',
    });

    const result = bodyParserHttpError(cause);

    expect(result).toBeInstanceOf(BadRequestHttpError);
    expect(result?.status).toBe(400);
    expect(result?.userMessage).toBe('Invalid request body');
    expect(result?.log).toBe(true);
    expect(result?.cause).toBe(cause);
  });

  it.each([
    ['malformed JSON', Object.assign(new SyntaxError('Unexpected token'), { status: 400 })],
    [
      'an unsupported encoding',
      Object.assign(new Error('Unsupported Content-Encoding'), { status: 415 }),
    ],
  ])('maps %s to an unlogged 400 without the cause', (_, error) => {
    const result = bodyParserHttpError(error);

    expect(result).toBeInstanceOf(BadRequestHttpError);
    expect(result?.status).toBe(400);
    expect(result?.userMessage).toBe('Invalid request body');
    expect(result?.log).toBe(false);
    expect(result?.cause).toBeUndefined();
  });

  it.each([
    ['a decompression error carrying no status', new Error('incorrect header check')],
    [
      'a server-side stream error',
      Object.assign(new Error('stream is not readable'), { status: 500 }),
    ],
  ])('returns null for %s', (_, error) => {
    expect(bodyParserHttpError(error)).toBeNull();
  });
});
