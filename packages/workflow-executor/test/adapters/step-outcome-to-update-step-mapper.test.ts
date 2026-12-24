import type { StepOutcome } from '../../src/types/validated/step-outcome';

import toUpdateStepRequest from '../../src/adapters/step-outcome-to-update-step-mapper';

describe('toUpdateStepRequest', () => {
  it('maps a condition success outcome with selectedOption', () => {
    const outcome: StepOutcome = {
      type: 'condition',
      stepId: 'step-1',
      stepIndex: 2,
      status: 'success',
      selectedOption: 'optionA',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body).toEqual({
      runId: 42,
      stepUpdate: {
        stepIndex: 2,
        attributes: {
          done: true,
          context: { status: 'success', selectedOption: 'optionA' },
        },
      },
      executionStatus: { type: 'success' },
    });
  });

  it('maps a condition error outcome with an error message', () => {
    const outcome: StepOutcome = {
      type: 'condition',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'error',
      error: 'AI gateway unreachable',
    };

    const body = toUpdateStepRequest('7', outcome);

    expect(body).toEqual({
      runId: 7,
      stepUpdate: {
        stepIndex: 0,
        attributes: {
          done: true,
          context: { status: 'error', error: 'AI gateway unreachable' },
        },
      },
      executionStatus: { type: 'error', message: 'AI gateway unreachable' },
    });
  });

  it('falls back to "Unknown error" when an error outcome has no error message', () => {
    const outcome: StepOutcome = {
      type: 'condition',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'error',
    };

    const body = toUpdateStepRequest('7', outcome);

    expect(body.executionStatus).toEqual({ type: 'error', message: 'Unknown error' });
    expect(body.stepUpdate.attributes.context).toEqual({ status: 'error' });
  });

  it('falls back to "Unknown error" when an error outcome has an empty string message', () => {
    const outcome: StepOutcome = {
      type: 'condition',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'error',
      error: '',
    };

    const body = toUpdateStepRequest('7', outcome);

    expect(body.executionStatus).toEqual({ type: 'error', message: 'Unknown error' });
  });

  it('maps a record awaiting-input outcome (done=false, no selectedOption)', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 3,
      status: 'awaiting-input',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body).toEqual({
      runId: 42,
      stepUpdate: {
        stepIndex: 3,
        attributes: {
          done: false,
          context: { status: 'awaiting-input' },
        },
      },
      executionStatus: { type: 'awaiting-input' },
    });
  });

  it('maps a record success outcome (done=true, no selectedOption in context)', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'success',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: true,
      context: { status: 'success' },
    });
    expect(body.executionStatus).toEqual({ type: 'success' });
  });

  it('forwards approvalRequest in the context for a pending-approval record outcome', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'success',
      approvalRequest: { id: 'req_42' },
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).toEqual({
      status: 'success',
      approvalRequest: { id: 'req_42' },
    });
  });

  it('sends the record count of a Multiple step in the context', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'load-ubos',
      stepIndex: 1,
      status: 'success',
      loadedRecordCount: 3,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).toEqual({
      status: 'success',
      loadedRecordCount: 3,
    });
  });

  // PRD-2790: a count of zero is what makes the orchestrator skip a Sub-workflow on the load.
  it('sends a count of zero for a load that loaded no record', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'load-ubos',
      stepIndex: 1,
      status: 'success',
      loadedRecordCount: 0,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).toEqual({
      status: 'success',
      loadedRecordCount: 0,
    });
  });

  // PRD-2790: the orchestrator carries a skipped step on without waiting for a confirmation.
  it('marks a step skipped for an empty load in the context', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'get-ubo',
      stepIndex: 2,
      status: 'success',
      skippedForNoRecord: true,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: true,
      context: { status: 'success', skippedForNoRecord: true },
    });
  });

  it('reports a pause on approval requests with its reason and the requests it waits for', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'awaiting-input',
      awaitingInputReason: 'pending-approval',
      approvalRequests: [{ id: '12' }],
      actionTarget: { collectionName: 'cards', actionName: 'block_card', recordId: '1|a' },
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.executionStatus).toEqual({ type: 'awaiting-input' });
    expect(body.stepUpdate.attributes).toEqual({
      done: false,
      context: {
        status: 'awaiting-input',
        awaitingInputReason: 'pending-approval',
        approvalRequests: [{ id: '12' }],
        actionTarget: { collectionName: 'cards', actionName: 'block_card', recordId: '1|a' },
      },
    });
  });

  it('reports the branch of a reviewed approval and its reviewer', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'success',
      selectedOption: 'rejected',
      approverId: 3,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).toEqual({
      status: 'success',
      selectedOption: 'rejected',
      approverId: 3,
    });
  });

  it('omits approvalRequest from the context when the record outcome has none', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 1,
      status: 'success',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).not.toHaveProperty('approvalRequest');
  });

  it('maps an mcp awaiting-input outcome like a record', () => {
    const outcome: StepOutcome = {
      type: 'mcp',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'awaiting-input',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: false,
      context: { status: 'awaiting-input' },
    });
    expect(body.executionStatus).toEqual({ type: 'awaiting-input' });
  });

  it('maps a guidance success outcome (done=true)', () => {
    const outcome: StepOutcome = {
      type: 'guidance',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'success',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: true,
      context: { status: 'success' },
    });
    expect(body.executionStatus).toEqual({ type: 'success' });
  });

  it('reports the options chosen on a guidance success', () => {
    const outcome: StepOutcome = {
      type: 'guidance',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'success',
      selectedOptions: [
        { id: 'opt-passport', label: 'Passport' },
        { id: 'opt-rib', label: 'RIB' },
      ],
      generatedByAi: false,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: true,
      context: {
        status: 'success',
        selectedOptions: [
          { id: 'opt-passport', label: 'Passport' },
          { id: 'opt-rib', label: 'RIB' },
        ],
        generatedByAi: false,
      },
    });
  });

  it('reports a guidance choice the AI made', () => {
    const outcome: StepOutcome = {
      type: 'guidance',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'success',
      selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
      generatedByAi: true,
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes.context).toEqual({
      status: 'success',
      selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
      generatedByAi: true,
    });
  });

  it('reports no selected options on a guidance step awaiting input', () => {
    const outcome: StepOutcome = {
      type: 'guidance',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'awaiting-input',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.attributes).toEqual({
      done: false,
      context: { status: 'awaiting-input' },
    });
  });

  it('converts the runId string to a number', () => {
    const outcome: StepOutcome = {
      type: 'guidance',
      stepId: 'step-1',
      stepIndex: 0,
      status: 'success',
    };

    const body = toUpdateStepRequest('1337', outcome);

    expect(body.runId).toBe(1337);
    expect(typeof body.runId).toBe('number');
  });

  it('preserves stepIndex in the stepUpdate', () => {
    const outcome: StepOutcome = {
      type: 'record',
      stepId: 'step-1',
      stepIndex: 7,
      status: 'success',
    };

    const body = toUpdateStepRequest('42', outcome);

    expect(body.stepUpdate.stepIndex).toBe(7);
  });

  describe('awaitingInputReason propagation', () => {
    it('puts awaitingInputReason in the update-step context (done=false) when an mcp step pauses for reauth', () => {
      const outcome: StepOutcome = {
        type: 'mcp',
        stepId: 'step-1',
        stepIndex: 4,
        status: 'awaiting-input',
        awaitingInputReason: 'needs-oauth-reauth',
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes).toEqual({
        done: false,
        context: { status: 'awaiting-input', awaitingInputReason: 'needs-oauth-reauth' },
      });
      expect(body.executionStatus).toEqual({ type: 'awaiting-input' });
    });

    it('omits awaitingInputReason for an awaiting-input pause without a reason', () => {
      const outcome: StepOutcome = {
        type: 'mcp',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'awaiting-input',
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({ status: 'awaiting-input' });
    });

    it('omits awaitingInputReason for a success outcome', () => {
      const outcome: StepOutcome = {
        type: 'mcp',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'success',
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({ status: 'success' });
    });
  });

  describe('errorKind propagation', () => {
    it('writes errorKind beside error in the update-step context', () => {
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'step-1',
        stepIndex: 2,
        status: 'error',
        error: 'The record no longer exists. It may have been deleted.',
        errorKind: 'operator',
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes).toEqual({
        done: true,
        context: {
          status: 'error',
          error: 'The record no longer exists. It may have been deleted.',
          errorKind: 'operator',
        },
      });
      expect(body.executionStatus).toEqual({
        type: 'error',
        message: 'The record no longer exists. It may have been deleted.',
      });
    });

    // Only 'operator' drives a UI branch today, but all three cross the wire — widening the enum
    // later must not require another cross-service change.
    it.each(['operator', 'configuration', 'system'] as const)('forwards the %s kind', kind => {
      const outcome: StepOutcome = {
        type: 'mcp',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'error',
        error: 'The tool failed to execute.',
        errorKind: kind,
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({
        status: 'error',
        error: 'The tool failed to execute.',
        errorKind: kind,
      });
    });

    it('writes errorSourceStepIndex alongside the kind', () => {
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'step-3',
        stepIndex: 3,
        status: 'error',
        error:
          'This step uses "Load the order" as its source, but that step didn\'t load any record.',
        errorKind: 'operator',
        errorSourceStepIndex: 2,
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({
        status: 'error',
        error:
          'This step uses "Load the order" as its source, but that step didn\'t load any record.',
        errorKind: 'operator',
        errorSourceStepIndex: 2,
      });
    });

    // Index 0 is a real step, so a falsy-value check in the mapper would drop the first step of a run.
    it('writes errorSourceStepIndex 0', () => {
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'step-1',
        stepIndex: 1,
        status: 'error',
        error: 'boom',
        errorKind: 'operator',
        errorSourceStepIndex: 0,
      };

      const body = toUpdateStepRequest('42', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({
        status: 'error',
        error: 'boom',
        errorKind: 'operator',
        errorSourceStepIndex: 0,
      });
    });

    it('sends the payload unchanged for an unclassified error', () => {
      const outcome: StepOutcome = {
        type: 'condition',
        stepId: 'step-1',
        stepIndex: 0,
        status: 'error',
        error: 'AI gateway unreachable',
      };

      const body = toUpdateStepRequest('7', outcome);

      expect(body.stepUpdate.attributes.context).toEqual({
        status: 'error',
        error: 'AI gateway unreachable',
      });
      expect(body.stepUpdate.attributes.context).not.toHaveProperty('errorKind');
    });
  });

  describe('a step dispatched while it carried an error', () => {
    const outcome = (status: 'success' | 'awaiting-input' | 'error'): StepOutcome => ({
      type: 'record',
      stepId: 'step-1',
      stepIndex: 3,
      status,
      ...(status === 'error' && { error: '1 of 3 records failed.' }),
    });

    it.each(['success', 'awaiting-input'] as const)(
      'reports the error cleared, as null, when the step now ends in %s',
      status => {
        const body = toUpdateStepRequest('42', outcome(status), { clearsError: true });

        expect(body.stepUpdate.attributes.context).toStrictEqual({
          status,
          error: null,
          errorKind: null,
          errorSourceStepIndex: null,
        });
      },
    );

    it("clears the old error's classification when a new error carries none", () => {
      const body = toUpdateStepRequest('42', outcome('error'), { clearsError: true });

      expect(body.stepUpdate.attributes.context).toStrictEqual({
        status: 'error',
        error: '1 of 3 records failed.',
        errorKind: null,
        errorSourceStepIndex: null,
      });
    });

    it('reports the classification a new error carries', () => {
      const body = toUpdateStepRequest(
        '42',
        { ...outcome('error'), errorKind: 'operator', errorSourceStepIndex: 1 } as StepOutcome,
        { clearsError: true },
      );

      expect(body.stepUpdate.attributes.context).toMatchObject({
        errorKind: 'operator',
        errorSourceStepIndex: 1,
      });
    });

    it("sends exactly today's report for a step dispatched without an error", () => {
      expect(toUpdateStepRequest('42', outcome('success'), { clearsError: false })).toStrictEqual(
        toUpdateStepRequest('42', outcome('success')),
      );
    });
  });
});
