import {
  ActionOutcomeUnknownError,
  AgentHttpError,
  AgentTimeoutError,
  AgentUnreachableError,
  InProcessStreamingUnsupportedError,
} from '@forestadmin/agent-client';

import { mapAgentError } from '../../src/http/agent-error-mapper';
import { BffHttpError } from '../../src/http/bff-http-error';

function jsonApiBody(error: {
  name?: string;
  detail?: string;
  message?: string;
  status?: number | string;
  data?: unknown;
}) {
  return { errors: [error] };
}

describe('mapAgentError', () => {
  let logger: jest.Mock;

  beforeEach(() => {
    logger = jest.fn();
  });

  it('returns a BFF-origin error unchanged instead of recategorizing it', () => {
    const local = new BffHttpError(422, 'relation_field_not_supported', 'nope', {
      details: { fields: ['a:b'] },
    });

    expect(mapAgentError(local, { logger })).toBe(local);
  });

  it('refuses a stream over the in-process transport with a 501', () => {
    expect(mapAgentError(new InProcessStreamingUnsupportedError(), { logger })).toMatchObject({
      name: 'BffHttpError',
      status: 501,
      type: 'streaming_unsupported',
      message: 'Streaming is not supported over the in-process transport',
    });
  });

  it('maps a JSON:API NotFoundError to not_found with its detail and data', () => {
    const error = new AgentHttpError(
      404,
      jsonApiBody({ name: 'NotFoundError', status: 404, detail: 'x', data: { id: 1 } }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({
      type: 'not_found',
      status: 404,
      message: 'x',
      details: { id: 1 },
    });
  });

  it.each([
    ['ValidationError', 'validation_error'],
    ['BadRequestError', 'invalid_request'],
    ['UnauthorizedError', 'unauthorized'],
    ['ForbiddenError', 'forbidden'],
    ['NotFoundError', 'not_found'],
    ['UnprocessableError', 'unprocessable_entity'],
    ['TooManyRequestsError', 'too_many_requests'],
  ])('maps agent name %s to type %s', (name, type) => {
    const status = 422;
    const error = new AgentHttpError(status, jsonApiBody({ name, status, detail: 'd' }));

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type, status });
  });

  it('coerces a spec-compliant string JSON:API status to a number', () => {
    const error = new AgentHttpError(
      404,
      jsonApiBody({ name: 'NotFoundError', status: '404', detail: 'x' }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'not_found', status: 404 });
    expect(typeof result.status).toBe('number');
  });

  it('uses the outer AgentHttpError status when the JSON:API error omits it', () => {
    const error = new AgentHttpError(403, jsonApiBody({ name: 'ForbiddenError', detail: 'no' }));

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'forbidden', status: 403 });
  });

  it('falls back to the JSON:API message when detail is absent', () => {
    const error = new AgentHttpError(
      404,
      jsonApiBody({ name: 'NotFoundError', status: 404, message: 'gone' }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'not_found', status: 404, message: 'gone' });
  });

  it('ignores a non-error JSON:API status and keeps the enclosing error status', () => {
    const error = new AgentHttpError(
      404,
      jsonApiBody({ name: 'NotFoundError', status: 200, detail: 'gone' }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'not_found', status: 404 });
  });

  it('reads a plain error whose message is JSON:API as a transport failure', () => {
    const error = new Error(
      JSON.stringify(jsonApiBody({ name: 'InternalServerError', status: 503, detail: 'down' })),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'network_error', status: 502 });
  });

  it('normalizes a 5xx JSON:API body inside an AgentHttpError whose outer status is not 5xx', () => {
    const error = new AgentHttpError(400, jsonApiBody({ name: 'X', status: 503, detail: 'down' }));

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'agent_unavailable', status: 503 });
  });

  it('maps a transport failure to network_error (502) with a generic message and logs the cause', () => {
    const result = mapAgentError(new Error('connect ECONNREFUSED 10.0.4.23:8080'), { logger });

    expect(result).toMatchObject({
      type: 'network_error',
      status: 502,
      message: 'The agent could not be reached',
    });
    expect(result.message).not.toContain('10.0.4.23');
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.any(String),
      expect.objectContaining({ cause: 'connect ECONNREFUSED 10.0.4.23:8080' }),
    );
  });

  it('maps a typed agent timeout to agent_timeout (504) with a generic message and logs the cause', () => {
    const result = mapAgentError(new AgentTimeoutError('Timeout of 1500ms exceeded'), { logger });

    expect(result).toMatchObject({
      type: 'agent_timeout',
      status: 504,
      message: 'The agent did not respond in time',
    });
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      'Agent timeout mapped to agent_timeout',
      expect.objectContaining({ cause: 'Timeout of 1500ms exceeded' }),
    );
  });

  it('keeps a connect timeout on network_error, since the agent never accepted the connection', () => {
    const connectTimeout = Object.assign(new Error('connect ETIMEDOUT 10.0.4.23:8080'), {
      code: 'ETIMEDOUT',
    });

    expect(mapAgentError(connectTimeout, { logger })).toMatchObject({
      type: 'network_error',
      status: 502,
    });
  });

  it('maps valid JSON without an errors array to network_error and logs it', () => {
    const result = mapAgentError(new Error('{"foo":"bar"}'), { logger });

    expect(result).toMatchObject({ type: 'network_error', status: 502 });
    expect(logger).toHaveBeenCalledWith('Warn', expect.any(String), expect.anything());
  });

  it('falls back to the enclosing status when the JSON:API status is non-numeric', () => {
    const error = new AgentHttpError(
      404,
      jsonApiBody({ name: 'NotFoundError', status: 'abc', detail: 'x' }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'not_found', status: 404 });
  });

  it('normalizes an agent 500 to agent_unavailable (503)', () => {
    const result = mapAgentError(new AgentHttpError(500, {}), { logger });

    expect(result).toMatchObject({ type: 'agent_unavailable', status: 503 });
  });

  it('normalizes an agent 503 to agent_unavailable (503)', () => {
    const result = mapAgentError(new AgentHttpError(503, {}), { logger });

    expect(result).toMatchObject({ type: 'agent_unavailable', status: 503 });
  });

  it('maps a flat native-action body to invalid_request (400) using body.error', () => {
    const result = mapAgentError(new AgentHttpError(400, { error: 'boom' }), { logger });

    expect(result).toMatchObject({ type: 'invalid_request', status: 400, message: 'boom' });
  });

  it('uses body.message when a flat body has no error field', () => {
    const result = mapAgentError(new AgentHttpError(400, { message: 'from message' }), { logger });

    expect(result).toMatchObject({ type: 'invalid_request', status: 400, message: 'from message' });
  });

  it('keeps responseText out of the client message when the agent body is not a JSON error object', () => {
    const result = mapAgentError(new AgentHttpError(400, 'oops', 'Bad things happened'), {
      logger,
    });

    expect(result).toMatchObject({
      type: 'invalid_request',
      status: 400,
      message: 'Unexpected error',
    });
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.any(String),
      expect.objectContaining({ httpStatus: 400, cause: 'Bad things happened' }),
    );
  });

  it('never surfaces an agent HTML error page, which is what a v1 liana answers on a missing route', () => {
    const html =
      '<!DOCTYPE html>\n<html lang="en">\n<pre>Cannot POST /forest/_internal/capabilities</pre>\n</html>';

    const result = mapAgentError(new AgentHttpError(404, {}, html), { logger });

    expect(result).toMatchObject({ type: 'not_found', status: 404, message: 'Unexpected error' });
    expect(result.message).not.toContain('<!DOCTYPE');
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.any(String),
      expect.objectContaining({ httpStatus: 404, cause: html }),
    );
  });

  it('maps an unmapped agent error name to the status-derived type (preserving status) and logs it', () => {
    const error = new AgentHttpError(
      400,
      jsonApiBody({
        name: 'MissingCollectionError',
        status: 400,
        detail: 'gone',
        data: { field: 'x' },
      }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({
      type: 'invalid_request',
      status: 400,
      message: 'gone',
      details: { field: 'x' },
    });
    expect(logger).toHaveBeenCalledWith(
      'Warn',
      expect.any(String),
      expect.objectContaining({ name: 'MissingCollectionError', httpStatus: 400 }),
    );
  });

  it('maps an unmapped agent error name with an unmapped status to invalid_request', () => {
    const error = new AgentHttpError(
      418,
      jsonApiBody({ name: 'TeapotError', status: 418, detail: 'nope' }),
    );

    const result = mapAgentError(error, { logger });

    expect(result).toMatchObject({ type: 'invalid_request', status: 418 });
  });

  describe('pins the answer and the logs of every agent failure', () => {
    const OUTCOME_UNKNOWN =
      'The action was sent but the agent gave no answer, so it may have run. Check whether it ' +
      'did before running it again.';

    const rows: [string, () => unknown, number, string, string, unknown[]][] = [
      [
        'the in-process transport refusing a stream',
        () => new InProcessStreamingUnsupportedError(),
        501,
        'streaming_unsupported',
        'Streaming is not supported over the in-process transport',
        [],
      ],
      [
        'an action outcome unknown after a 502',
        () => new ActionOutcomeUnknownError(new AgentHttpError(502, undefined, 'Bad Gateway')),
        502,
        'network_error',
        'The agent could not be reached',
        [['Warn', 'Agent transport failure mapped to network_error', { cause: OUTCOME_UNKNOWN }]],
      ],
      [
        'an action outcome unknown after a timeout',
        () =>
          new ActionOutcomeUnknownError(
            new AgentTimeoutError('Timeout of 30000ms exceeded', 30_000),
          ),
        504,
        'agent_timeout',
        'The agent did not respond in time',
        [['Warn', 'Agent timeout mapped to agent_timeout', { cause: OUTCOME_UNKNOWN }]],
      ],
      [
        'a timeout',
        () => new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000),
        504,
        'agent_timeout',
        'The agent did not respond in time',
        [
          [
            'Warn',
            'Agent timeout mapped to agent_timeout',
            { cause: 'Timeout of 10000ms exceeded' },
          ],
        ],
      ],
      [
        'a refused connection',
        () =>
          new AgentUnreachableError(
            Object.assign(new Error('ECONNREFUSED 10.0.0.4:3310'), { code: 'ECONNREFUSED' }),
          ),
        502,
        'network_error',
        'The agent could not be reached',
        [
          [
            'Warn',
            'Agent transport failure mapped to network_error',
            { cause: 'ECONNREFUSED 10.0.0.4:3310' },
          ],
        ],
      ],
      [
        'an HTTP status below the valid range',
        () => new AgentHttpError(0, undefined, 'socket hang up'),
        502,
        'network_error',
        'The agent could not be reached',
        [
          [
            'Warn',
            'Agent transport failure mapped to network_error',
            { cause: 'Agent responded with HTTP 0' },
          ],
        ],
      ],
      [
        'an HTTP status above the valid range',
        () => new AgentHttpError(600, undefined, 'weird'),
        502,
        'network_error',
        'The agent could not be reached',
        [
          [
            'Warn',
            'Agent transport failure mapped to network_error',
            { cause: 'Agent responded with HTTP 600' },
          ],
        ],
      ],
      [
        'an HTTP 502',
        () => new AgentHttpError(502, undefined, 'Bad Gateway'),
        503,
        'agent_unavailable',
        'The agent is unavailable',
        [
          [
            'Warn',
            'Agent 5xx mapped to agent_unavailable; client message is generic',
            { httpStatus: 502, cause: 'Bad Gateway' },
          ],
        ],
      ],
      [
        'an HTTP 504',
        () => new AgentHttpError(504, undefined, 'Gateway Timeout'),
        503,
        'agent_unavailable',
        'The agent is unavailable',
        [
          [
            'Warn',
            'Agent 5xx mapped to agent_unavailable; client message is generic',
            { httpStatus: 504, cause: 'Gateway Timeout' },
          ],
        ],
      ],
      [
        'an HTTP 500 with a JSON:API body',
        () => new AgentHttpError(500, jsonApiBody({ detail: 'hook crashed' })),
        503,
        'agent_unavailable',
        'The agent is unavailable',
        [
          [
            'Warn',
            'Agent 5xx mapped to agent_unavailable; client message is generic',
            { httpStatus: 500, cause: 'hook crashed' },
          ],
        ],
      ],
      [
        'an HTTP 400 whose body carries a 500',
        () => new AgentHttpError(400, jsonApiBody({ detail: 'boom', status: 500 })),
        503,
        'agent_unavailable',
        'The agent is unavailable',
        [
          [
            'Warn',
            'Agent 5xx mapped to agent_unavailable; client message is generic',
            { httpStatus: 500, cause: 'boom' },
          ],
        ],
      ],
      [
        'an HTTP 403 with a JSON:API body',
        () =>
          new AgentHttpError(
            403,
            jsonApiBody({ name: 'ForbiddenError', detail: 'Forbidden here', status: 403 }),
          ),
        403,
        'forbidden',
        'Forbidden here',
        [],
      ],
      [
        'an HTTP 404 with a flat body',
        () => new AgentHttpError(404, { message: 'missing' }),
        404,
        'not_found',
        'missing',
        [],
      ],
      [
        'an HTTP 429 with a text body',
        () => new AgentHttpError(429, 'Too Many Requests', 'Too Many Requests'),
        429,
        'too_many_requests',
        'Unexpected error',
        [
          [
            'Warn',
            'Agent 4xx carried no structured error; client message is generic',
            { httpStatus: 429, cause: 'Too Many Requests' },
          ],
        ],
      ],
      [
        'an HTTP 422 with a flat body',
        () => new AgentHttpError(422, { error: 'bad value' }),
        422,
        'unprocessable_entity',
        'bad value',
        [],
      ],
      [
        'a plain error',
        () => new Error('agent down'),
        502,
        'network_error',
        'The agent could not be reached',
        [['Warn', 'Agent transport failure mapped to network_error', { cause: 'agent down' }]],
      ],
      [
        'a connection reset',
        () =>
          new AgentUnreachableError(
            Object.assign(new Error('ECONNRESET 10.0.0.4:3310'), { code: 'ECONNRESET' }),
          ),
        502,
        'network_error',
        'The agent could not be reached',
        [
          [
            'Warn',
            'Agent transport failure mapped to network_error',
            { cause: 'ECONNRESET 10.0.0.4:3310' },
          ],
        ],
      ],
      [
        'a non-Error throw',
        () => 'boom',
        502,
        'network_error',
        'The agent could not be reached',
        [['Warn', 'Agent transport failure mapped to network_error', { cause: 'boom' }]],
      ],
    ];

    it.each(
      rows.map(([label, errorOf, status, type, message, logs]) => ({
        label,
        errorOf,
        status,
        type,
        message,
        logs,
      })),
    )('maps $label to $status $type', ({ errorOf, status, type, message, logs }) => {
      expect(mapAgentError(errorOf(), { logger })).toMatchObject({ status, type, message });
      expect(logger.mock.calls).toEqual(logs);
    });
  });
});
