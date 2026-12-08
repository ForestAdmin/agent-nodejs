import AgentHttpError, {
  ActionOutcomeUnknownError,
  AgentTimeoutError,
  AgentUnreachableError,
} from '../src/errors';

const answered = (status: number, body: unknown = {}) => new AgentHttpError(status, body, '');
const unreachable = (code: string) =>
  new AgentUnreachableError(Object.assign(new Error(`agent failure: ${code}`), { code }));

describe('agent call errors', () => {
  it.each([
    ['a 401', answered(401), 'forbidden', false, 401],
    ['a 403', answered(403), 'forbidden', false, 403],
    ['a 502', answered(502), 'unreachable', true, 502],
    ['a 503', answered(503), 'unreachable', true, 503],
    ['a 504', answered(504), 'unreachable', true, 504],
    ['a 408', answered(408), 'overloaded', true, 408],
    ['a 429', answered(429), 'overloaded', true, 429],
    ['a 500', answered(500), 'failed', false, 500],
    ['a 400', answered(400), 'failed', false, 400],
    ['a response without a status', answered(0), 'unreachable', true, undefined],
    ['a status past the HTTP range', answered(600), 'unreachable', true, undefined],
    ['a timeout', new AgentTimeoutError('Timeout', 10), 'timeout', true, undefined],
    ['a refused connection', unreachable('ECONNREFUSED'), 'unreachable', true, undefined],
  ])('should classify %s', (_, error, kind, retryable, httpStatus) => {
    expect({ kind: error.kind, retryable: error.retryable, httpStatus: error.httpStatus }).toEqual({
      kind,
      retryable,
      httpStatus,
    });
  });

  it("should carry the agent's message of a structured 4xx", () => {
    expect(answered(422, { errors: [{ detail: 'Email is invalid' }] }).agentMessage).toBe(
      'Email is invalid',
    );
  });

  it('should leave out the message of a 5xx, and keep its detail', () => {
    const error = answered(500, { errors: [{ detail: 'at Object.<anonymous> (index.js:1:1)' }] });

    expect(error.agentMessage).toBeUndefined();
    expect(error.detail).toBe('at Object.<anonymous> (index.js:1:1)');
  });

  it('should leave out the message of a status past the HTTP range', () => {
    expect(answered(0, { errors: [{ detail: 'x' }] }).agentMessage).toBeUndefined();
  });

  it('should read the detail from the first non-empty message of a JSON:API error body', () => {
    const error = answered(500, {
      errors: [{ detail: '  ', message: 'hook crashed' }],
      error: 'x',
    });

    expect(error.detail).toBe('hook crashed');
  });

  it('should read the detail from the top-level error of a flat body', () => {
    expect(answered(500, { error: 'hook crashed' }).detail).toBe('hook crashed');
  });

  it('should read no detail from a body that is not a JSON error, such as an HTML page', () => {
    expect(answered(502, '<html>bad gateway</html>').detail).toBeUndefined();
  });

  it('should leave out an unstructured body', () => {
    const error = new AgentHttpError(400, '<html>Bad Request</html>', '<html>Bad Request</html>');

    expect(error.agentMessage).toBeUndefined();
  });
});

describe('the agent error of an HTTP answer', () => {
  it('should read the first JSON:API error as the agent sent it', () => {
    const error = new AgentHttpError(422, {
      errors: [
        {
          name: 'ValidationError',
          detail: ' bad amount ',
          status: '422',
          data: { field: 'amount' },
        },
        { name: 'Ignored' },
      ],
    });

    expect(error.agentError).toEqual({
      name: 'ValidationError',
      detail: ' bad amount ',
      status: '422',
      data: { field: 'amount' },
    });
  });

  it.each([
    ['a flat body', { error: 'bad' }],
    ['a text body', '<html>502</html>'],
    ['no body', undefined],
    ['an errors field that is not a list', { errors: 'bad' }],
  ])('should give no agent error for %s', (_, body) => {
    expect(new AgentHttpError(400, body).agentError).toBeUndefined();
  });
});

describe('a refused form value', () => {
  it.each([
    [400, true],
    [422, true],
    [401, false],
    [403, false],
    [404, false],
    [429, false],
    [500, false],
  ])('should tell whether a %s refuses the submitted value', (status, expected) => {
    expect(answered(status).refusesFormValue).toBe(expected);
  });
});

describe('may have run', () => {
  it.each([
    ['a timeout', new AgentTimeoutError('Timeout', 10), true],
    ['a reset connection', unreachable('ECONNRESET'), true],
    ['a 502', answered(502), true],
    ['a 504', answered(504), true],
    ['a refused connection', unreachable('ECONNREFUSED'), false],
    ['a 503', answered(503), false],
  ])('should tell whether %s may have run', (_, error, expected) => {
    expect(error.mayHaveRun).toBe(expected);
  });

  it('should read an execute that got no answer as its cause did, and as one that may have run', () => {
    const error = new ActionOutcomeUnknownError(answered(504));

    expect({
      kind: error.kind,
      httpStatus: error.httpStatus,
      mayHaveRun: error.mayHaveRun,
      retryable: error.retryable,
    }).toEqual({
      kind: 'unreachable',
      httpStatus: 504,
      mayHaveRun: true,
      retryable: false,
    });
  });
});
