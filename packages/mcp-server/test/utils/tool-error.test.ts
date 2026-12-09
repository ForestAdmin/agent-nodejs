import {
  ActionOutcomeUnknownError,
  ActionValuesNotExecutableError,
  AgentHttpError,
  AgentTimeoutError,
  AgentUnreachableError,
  InProcessStreamingUnsupportedError,
} from '@forestadmin/agent-client';
import {
  ActivityLogBlockedError,
  ForbiddenError,
  HttpError,
} from '@forestadmin/forestadmin-client';

import toToolError, { AUDIT_UNAVAILABLE_MESSAGE } from '../../src/utils/tool-error';

describe('toToolError', () => {
  const logger = jest.fn();

  beforeEach(() => {
    logger.mockReset();
  });

  describe('when the operation was blocked by its activity log', () => {
    it.each([
      ['a server failure', new HttpError('Forest is in maintenance for a few minutes.', 503)],
      ['a rejected request', new HttpError('collectionModelName is required', 400)],
    ])('should say the operation was not performed, with the reason of %s', async (_, cause) => {
      await expect(
        toToolError(new ActivityLogBlockedError('unavailable', cause), { logger }),
      ).resolves.toEqual(
        new Error(
          `The activity log could not be written, so the operation was not performed: ${cause.message}`,
        ),
      );
    });

    it.each([
      ['a 401 rejection', new HttpError('Unauthorized', 401)],
      ['a 403 rejection', new ForbiddenError('Forbidden')],
    ])('should say the operation was not performed, with %s', async (_label, cause) => {
      await expect(
        toToolError(new ActivityLogBlockedError('notAuthorized', cause), { logger }),
      ).resolves.toEqual(
        new Error(
          `The activity log could not be written, so the operation was not performed: ${cause.message}`,
        ),
      );
    });

    it.each([
      ['a transport failure', new Error('connect ECONNREFUSED 10.0.0.4:5432')],
      [
        'a timeout',
        new HttpError('Timeout of 10000ms exceeded on https://api.forestadmin.com/liana', 408),
      ],
    ])('should replace %s with a sanitized message', async (_label, cause) => {
      const error = await toToolError(new ActivityLogBlockedError('unavailable', cause), {
        logger,
      });

      expect(error).toEqual(new Error(AUDIT_UNAVAILABLE_MESSAGE));
    });

    it('should say the audit store dropped the write when the server stored nothing', async () => {
      await expect(
        toToolError(new ActivityLogBlockedError('dropped'), { logger }),
      ).resolves.toEqual(
        new Error(
          'Failed to create activity log: the server returned no activity log id. ' +
            'Blocking the operation to preserve the audit trail.',
        ),
      );
    });
  });

  describe('when the operation itself failed', () => {
    it('should log the detail of an agent 5xx it does not show', async () => {
      const error = new AgentHttpError(500, { errors: [{ detail: 'hook crashed' }] });

      await expect(toToolError(error, { logger })).resolves.toEqual(
        new Error('Agent responded with HTTP 500'),
      );
      expect(logger).toHaveBeenCalledWith('Warn', 'Agent answered HTTP 500: hook crashed');
    });

    it('should log at most 500 characters of an agent 5xx body', async () => {
      const page = `<html>${'x'.repeat(2000)}</html>`;

      await toToolError(new AgentHttpError(502, page, page), { logger });

      expect(logger).toHaveBeenCalledWith('Warn', `Agent answered HTTP 502: ${page.slice(0, 500)}`);
    });

    it('should log why an action may have run', async () => {
      await toToolError(new ActionOutcomeUnknownError(new AgentTimeoutError('Timeout', 30_000)), {
        logger,
      });

      expect(logger).toHaveBeenCalledWith('Warn', 'Action execute got no answer: Timeout');
    });

    it('should list the fields that keep an action from running', async () => {
      const error = new ActionValuesNotExecutableError(
        ['reason'],
        [{ field: 'amount', expected: 'a number' }],
      );

      await expect(toToolError(error, { logger })).resolves.toEqual(
        new Error(
          'The action cannot run: required fields left empty: reason; invalid values: amount ' +
            '(expected a number).',
        ),
      );
    });

    it('should say an action that got no answer may have run', async () => {
      const error = new ActionOutcomeUnknownError(new AgentTimeoutError('Timeout', 30_000));

      await expect(toToolError(error, { logger })).resolves.toEqual(
        new Error(
          'The action was sent but the agent gave no answer, so it may have run. Check whether ' +
            'it did before running it again.',
        ),
      );
    });

    it.each([
      [
        'a refused connection',
        new AgentUnreachableError(
          Object.assign(new Error('connect ECONNREFUSED 10.0.0.4:3310'), { code: 'ECONNREFUSED' }),
        ),
        'The agent could not be reached.',
      ],
      [
        'a timeout',
        new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000),
        'The agent did not answer in time.',
      ],
      [
        'an answer without a valid HTTP status',
        new AgentHttpError(0, undefined, 'socket hang up at 10.0.0.4:3310'),
        'The agent could not be reached.',
      ],
    ])('should name %s without its host', async (_label, cause, message) => {
      await expect(toToolError(cause, { logger })).resolves.toEqual(new Error(message));
    });

    describe('when a write got no answer', () => {
      const mayHaveRun =
        'The request was sent, so it may have run. Check whether it did before running it again.';
      const connectionError = (code: string) =>
        new AgentUnreachableError(Object.assign(new Error(`${code} 10.0.0.4:3310`), { code }));

      it.each([
        [
          'a connection reset once sent',
          connectionError('ECONNRESET'),
          `The agent gave no answer. ${mayHaveRun}`,
        ],
        [
          'a timeout',
          new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000),
          `The agent did not answer in time. ${mayHaveRun}`,
        ],
        [
          'a gateway timeout in front of the agent',
          new AgentHttpError(504, undefined, 'Gateway Timeout'),
          `The agent gave no answer. ${mayHaveRun}`,
        ],
        [
          'a bad gateway in front of the agent',
          new AgentHttpError(502, undefined, 'Bad Gateway'),
          `The agent gave no answer. ${mayHaveRun}`,
        ],
      ])('should say it may have run after %s', async (_label, cause, message) => {
        await expect(toToolError(cause, { logger, isWrite: true })).resolves.toEqual(
          new Error(message),
        );
      });

      it('should say a refused connection could not reach the agent', async () => {
        await expect(
          toToolError(connectionError('ECONNREFUSED'), { logger, isWrite: true }),
        ).resolves.toEqual(new Error('The agent could not be reached.'));
      });

      it('should not say a write refused with a 503 may have run', async () => {
        await expect(
          toToolError(new AgentHttpError(503, undefined, 'Service Unavailable'), {
            logger,
            isWrite: true,
          }),
        ).resolves.toEqual(new Error('Agent responded with HTTP 503'));
      });

      it('should not say a read may have run', async () => {
        await expect(toToolError(connectionError('ECONNRESET'), { logger })).resolves.toEqual(
          new Error('The agent could not be reached.'),
        );
      });
    });

    it('should use the agent error detail as the message', async () => {
      const error = new AgentHttpError(400, { errors: [{ detail: 'Invalid sort' }] });

      await expect(toToolError(error, { logger })).resolves.toEqual(
        new Error('Invalid sort (HTTP 400)'),
      );
    });

    it('should handle a non-Error throw', async () => {
      await expect(toToolError('boom', { logger })).resolves.toEqual(new Error('boom'));
    });

    it('should pass the parsed detail and the original error to the enhancer', async () => {
      const error = new AgentHttpError(400, { errors: [{ detail: 'Invalid sort' }] });
      const errorEnhancer = jest.fn(async () => 'Sortable fields are: id');

      await expect(toToolError(error, { logger, errorEnhancer })).resolves.toEqual(
        new Error('Sortable fields are: id'),
      );
      expect(errorEnhancer).toHaveBeenCalledWith('Invalid sort (HTTP 400)', error);
    });

    it('should keep the parsed message when the enhancer throws', async () => {
      const errorEnhancer = jest.fn(async () => {
        throw new Error('schema unavailable');
      });

      await expect(
        toToolError(new Error('agent down'), { logger, errorEnhancer }),
      ).resolves.toEqual(new Error('agent down'));
      expect(logger).toHaveBeenCalledWith(
        'Warn',
        'Error enhancement failed (using original error message): schema unavailable',
      );
    });
  });

  describe('pins the answer and the logs of every agent failure', () => {
    const OUTCOME_UNKNOWN =
      'The action was sent but the agent gave no answer, so it may have run. Check whether it ' +
      'did before running it again.';
    const MAY_HAVE_RUN =
      'The request was sent, so it may have run. Check whether it did before running it again.';
    const unreachable = (code: string) =>
      new AgentUnreachableError(Object.assign(new Error(`${code} 10.0.0.4:3310`), { code }));

    const rows: [string, boolean, () => unknown, string, unknown[]][] = [
      [
        'an action outcome unknown after a 502',
        false,
        () => new ActionOutcomeUnknownError(new AgentHttpError(502, undefined, 'Bad Gateway')),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: Agent responded with HTTP 502']],
      ],
      [
        'an action outcome unknown after a 502',
        true,
        () => new ActionOutcomeUnknownError(new AgentHttpError(502, undefined, 'Bad Gateway')),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: Agent responded with HTTP 502']],
      ],
      [
        'an action outcome unknown after a timeout',
        false,
        () =>
          new ActionOutcomeUnknownError(
            new AgentTimeoutError('Timeout of 30000ms exceeded', 30_000),
          ),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: Timeout of 30000ms exceeded']],
      ],
      [
        'an action outcome unknown after a timeout',
        true,
        () =>
          new ActionOutcomeUnknownError(
            new AgentTimeoutError('Timeout of 30000ms exceeded', 30_000),
          ),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: Timeout of 30000ms exceeded']],
      ],
      [
        'an action outcome unknown after a reset',
        false,
        () => new ActionOutcomeUnknownError(unreachable('ECONNRESET')),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: ECONNRESET 10.0.0.4:3310']],
      ],
      [
        'an action outcome unknown after a reset',
        true,
        () => new ActionOutcomeUnknownError(unreachable('ECONNRESET')),
        OUTCOME_UNKNOWN,
        [['Warn', 'Action execute got no answer: ECONNRESET 10.0.0.4:3310']],
      ],
      [
        'a timeout',
        false,
        () => new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000),
        'The agent did not answer in time.',
        [['Warn', 'Agent call failed without an answer: Timeout of 10000ms exceeded']],
      ],
      [
        'a timeout',
        true,
        () => new AgentTimeoutError('Timeout of 10000ms exceeded', 10_000),
        `The agent did not answer in time. ${MAY_HAVE_RUN}`,
        [['Warn', 'Agent call failed without an answer: Timeout of 10000ms exceeded']],
      ],
      [
        'a refused connection',
        false,
        () => unreachable('ECONNREFUSED'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: ECONNREFUSED 10.0.0.4:3310']],
      ],
      [
        'a refused connection',
        true,
        () => unreachable('ECONNREFUSED'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: ECONNREFUSED 10.0.0.4:3310']],
      ],
      [
        'a connection reset',
        false,
        () => unreachable('ECONNRESET'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: ECONNRESET 10.0.0.4:3310']],
      ],
      [
        'a connection reset',
        true,
        () => unreachable('ECONNRESET'),
        `The agent gave no answer. ${MAY_HAVE_RUN}`,
        [['Warn', 'Agent call failed without an answer: ECONNRESET 10.0.0.4:3310']],
      ],
      [
        'an HTTP status out of range',
        false,
        () => new AgentHttpError(0, undefined, 'socket hang up'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: Agent responded with HTTP 0']],
      ],
      [
        'an HTTP status out of range',
        true,
        () => new AgentHttpError(0, undefined, 'socket hang up'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: Agent responded with HTTP 0']],
      ],
      [
        'an HTTP 502',
        false,
        () => new AgentHttpError(502, undefined, 'Bad Gateway'),
        'Agent responded with HTTP 502',
        [['Warn', 'Agent answered HTTP 502: Bad Gateway']],
      ],
      [
        'an HTTP 502',
        true,
        () => new AgentHttpError(502, undefined, 'Bad Gateway'),
        `The agent gave no answer. ${MAY_HAVE_RUN}`,
        [['Warn', 'Agent answered HTTP 502: Bad Gateway']],
      ],
      [
        'an HTTP 503',
        false,
        () => new AgentHttpError(503, { errors: [{ detail: 'down' }] }),
        'Agent responded with HTTP 503',
        [['Warn', 'Agent answered HTTP 503: down']],
      ],
      [
        'an HTTP 503',
        true,
        () => new AgentHttpError(503, { errors: [{ detail: 'down' }] }),
        'Agent responded with HTTP 503',
        [['Warn', 'Agent answered HTTP 503: down']],
      ],
      [
        'an HTTP 504',
        false,
        () => new AgentHttpError(504, undefined, 'Gateway Timeout'),
        'Agent responded with HTTP 504',
        [['Warn', 'Agent answered HTTP 504: Gateway Timeout']],
      ],
      [
        'an HTTP 504',
        true,
        () => new AgentHttpError(504, undefined, 'Gateway Timeout'),
        `The agent gave no answer. ${MAY_HAVE_RUN}`,
        [['Warn', 'Agent answered HTTP 504: Gateway Timeout']],
      ],
      [
        'an HTTP 500',
        false,
        () => new AgentHttpError(500, { errors: [{ detail: 'hook crashed' }] }),
        'Agent responded with HTTP 500',
        [['Warn', 'Agent answered HTTP 500: hook crashed']],
      ],
      [
        'an HTTP 500',
        true,
        () => new AgentHttpError(500, { errors: [{ detail: 'hook crashed' }] }),
        'Agent responded with HTTP 500',
        [['Warn', 'Agent answered HTTP 500: hook crashed']],
      ],
      [
        'an HTTP 403',
        false,
        () => new AgentHttpError(403, { errors: [{ detail: 'Forbidden here' }] }),
        'Forbidden here (HTTP 403)',
        [],
      ],
      [
        'an HTTP 403',
        true,
        () => new AgentHttpError(403, { errors: [{ detail: 'Forbidden here' }] }),
        'Forbidden here (HTTP 403)',
        [],
      ],
      [
        'an HTTP 404',
        false,
        () => new AgentHttpError(404, { errors: [{ detail: 'Not found' }] }),
        'Not found (HTTP 404)',
        [],
      ],
      [
        'an HTTP 404',
        true,
        () => new AgentHttpError(404, { errors: [{ detail: 'Not found' }] }),
        'Not found (HTTP 404)',
        [],
      ],
      [
        'an HTTP 429',
        false,
        () => new AgentHttpError(429, undefined, 'Too Many Requests'),
        'Agent responded with HTTP 429',
        [],
      ],
      [
        'an HTTP 429',
        true,
        () => new AgentHttpError(429, undefined, 'Too Many Requests'),
        'Agent responded with HTTP 429',
        [],
      ],
      [
        'an HTTP 422 with a flat body',
        false,
        () => new AgentHttpError(422, { error: 'bad value' }),
        'bad value (HTTP 422)',
        [],
      ],
      [
        'an HTTP 422 with a flat body',
        true,
        () => new AgentHttpError(422, { error: 'bad value' }),
        'bad value (HTTP 422)',
        [],
      ],
      ['a plain error', false, () => new Error('agent down'), 'agent down', []],
      ['a plain error', true, () => new Error('agent down'), 'agent down', []],
      [
        'an HTTP status above the valid range',
        false,
        () => new AgentHttpError(600, undefined, 'weird'),
        'The agent could not be reached.',
        [['Warn', 'Agent call failed without an answer: Agent responded with HTTP 600']],
      ],
      [
        'the in-process transport refusing a stream',
        false,
        () => new InProcessStreamingUnsupportedError(),
        'Streaming is not supported over the in-process transport',
        [],
      ],
    ];

    it.each(
      rows.map(([label, isWrite, errorOf, message, logs]) => ({
        label,
        isWrite,
        errorOf,
        message,
        logs,
      })),
    )(
      'answers $label (write: $isWrite) with "$message"',
      async ({ isWrite, errorOf, message, logs }) => {
        await expect(toToolError(errorOf(), { logger, isWrite })).resolves.toEqual(
          new Error(message),
        );
        expect(logger.mock.calls).toEqual(logs);
      },
    );
  });
});
