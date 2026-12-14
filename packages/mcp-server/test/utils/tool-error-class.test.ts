import { AgentHttpError, AgentTimeoutError } from '@forestadmin/agent-client';
import { ActivityLogBlockedError, HttpError } from '@forestadmin/forestadmin-client';

import toToolError from '../../src/utils/tool-error';
import toolErrorClassOf, { ToolRefusalError } from '../../src/utils/tool-error-class';
import toModelSafeError from '../../src/utils/workflow-error';

const logger = jest.fn();

describe('toolErrorClassOf', () => {
  it("names a Forest error by its class, the agent client's and the Forest client's alike", () => {
    expect(toolErrorClassOf(new AgentHttpError(500, {}))).toBe('AgentHttpError');
    expect(toolErrorClassOf(new AgentTimeoutError('timed out'))).toBe('AgentTimeoutError');
    expect(toolErrorClassOf(new HttpError('Not found', 404))).toBe('HttpError');
  });

  it("names a tool's own refusal as expected", () => {
    expect(toolErrorClassOf(new ToolRefusalError('The workflow is not open to MCP.'))).toBe(
      'ToolRefusalError',
    );
  });

  it('keeps the class of the agent error a tool rewrapped for the model', async () => {
    const rewrapped = await toToolError(new AgentHttpError(503, {}), { logger });

    expect(toolErrorClassOf(rewrapped)).toBe('AgentHttpError');
  });

  it('keeps the class of a blocked activity log a tool rewrapped for the model', async () => {
    const blocked = new ActivityLogBlockedError('unavailable', new HttpError('down', 503));
    const rewrapped = await toToolError(blocked, { logger });

    expect(toolErrorClassOf(rewrapped)).toBe('ActivityLogBlockedError');
  });

  it('keeps the class of a workflow failure a tool rewrapped for the model', () => {
    const rewrapped = toModelSafeError(new HttpError('Workflow not found', 404), {
      logger,
      context: 'Listing workflows failed',
      unavailableMessage: 'unavailable',
    });

    expect(toolErrorClassOf(rewrapped)).toBe('HttpError');
  });

  it('calls anything else Unexpected, a built-in error or a thrown value included', async () => {
    expect(toolErrorClassOf(new Error('boom'))).toBe('Unexpected');
    expect(toolErrorClassOf(new TypeError('x is undefined'))).toBe('Unexpected');
    expect(toolErrorClassOf('a string')).toBe('Unexpected');
    expect(toolErrorClassOf(undefined)).toBe('Unexpected');
    expect(toolErrorClassOf(await toToolError(new RangeError('bad'), { logger }))).toBe(
      'Unexpected',
    );
  });

  it('calls a client class sharing no name with Forest Unexpected', () => {
    class PaymentGatewayError extends Error {}

    expect(toolErrorClassOf(new PaymentGatewayError('card declined'))).toBe('Unexpected');
  });
});
