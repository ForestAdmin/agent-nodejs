import type { StepExecutionData } from '../../src/types/step-execution-data';
import type { StepDefinition } from '../../src/types/validated/step-definition';
import type { StepOutcome } from '../../src/types/validated/step-outcome';

import StepSummaryBuilder from '../../src/executors/summary/step-summary-builder';
import { StepExecutionMode, StepType } from '../../src/types/validated/step-definition';

function makeConditionStep(prompt?: string): StepDefinition {
  return {
    type: StepType.Condition,
    executionType: StepExecutionMode.Manual,
    options: ['A', 'B'],
    prompt,
  };
}

function makeConditionOutcome(
  stepId: string,
  stepIndex: number,
  extra: Record<string, unknown> = {},
): StepOutcome {
  return { type: 'condition', stepId, stepIndex, status: 'success', ...extra } as StepOutcome;
}

describe('StepSummaryBuilder', () => {
  describe('build', () => {
    it('renders header, prompt, Input, and Output for a condition step with execution data', () => {
      const step = makeConditionStep('Approve?');
      const outcome = makeConditionOutcome('cond-1', 0);
      const execution: StepExecutionData = {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: 'Yes', reasoning: 'Order is valid' },
        executionResult: { answer: 'Yes' },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Step "cond-1" (index 0):');
      expect(result).toContain('Prompt: Approve?');
      expect(result).toContain('Input: {"answer":"Yes","reasoning":"Order is valid"}');
      expect(result).toContain('Output: {"answer":"Yes"}');
    });

    it('renders Output: when executionResult is present but executionParams is absent', () => {
      const step: StepDefinition = {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Do something',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'task-1',
        stepIndex: 0,
        status: 'success',
      };
      const execution: StepExecutionData = {
        type: 'record',
        stepIndex: 0,
        executionResult: { success: true },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Output: {"success":true}');
      expect(result).not.toContain('Input:');
    });

    it('falls back to History when no execution data is provided', () => {
      const step = makeConditionStep('Pick one');
      const outcome = makeConditionOutcome('cond-1', 0);

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain('Step "cond-1" (index 0):');
      expect(result).toContain('Prompt: Pick one');
      expect(result).toContain('History: {"status":"success"}');
      expect(result).not.toContain('"stepId"');
      expect(result).not.toContain('"stepIndex"');
      expect(result).not.toContain('"type"');
    });

    // A step that errored and was then completed manually reaches this branch, so the classification
    // would otherwise land in the model's context. `error` already says the record is absent.
    it('keeps the error classification out of History', () => {
      const step = makeConditionStep('Pick one');
      const outcome = makeConditionOutcome('cond-1', 0, {
        status: 'error',
        error: 'that step did not load any record',
        errorKind: 'operator',
        errorSourceStepIndex: 2,
      });

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain(
        'History: {"status":"error","error":"that step did not load any record"}',
      );
      expect(result).not.toContain('errorKind');
      expect(result).not.toContain('errorSourceStepIndex');
    });

    it('includes selectedOption in History for condition steps', () => {
      const step = makeConditionStep('Approved?');
      const outcome = makeConditionOutcome('cond-approval', 0, { selectedOption: 'Yes' });

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain('"selectedOption":"Yes"');
    });

    it('includes error in History for failed steps', () => {
      const step = makeConditionStep('Do something');
      const outcome: StepOutcome = {
        type: 'condition',
        stepId: 'failing-step',
        stepIndex: 0,
        status: 'error',
        error: 'AI could not match an option',
      };

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain('"status":"error"');
      expect(result).toContain('"error":"AI could not match an option"');
    });

    it('shows a reported guidance choice in History when no execution data is provided', () => {
      const step: StepDefinition = {
        type: StepType.Guidance,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Which documents are missing?',
      };
      const outcome: StepOutcome = {
        type: 'guidance',
        stepId: 'guidance-1',
        stepIndex: 0,
        status: 'success',
        selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
        generatedByAi: true,
      };

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain(
        'History: {"status":"success","selectedOptions":[{"id":"opt-rib","label":"RIB"}],"generatedByAi":true}',
      );
    });

    it('omits History type field and includes status for record steps', () => {
      const step: StepDefinition = {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Run task',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'read-record-1',
        stepIndex: 0,
        status: 'awaiting-input',
      };

      const result = StepSummaryBuilder.build(step, outcome, undefined);

      expect(result).toContain('Step "read-record-1" (index 0):');
      expect(result).toContain('History: {"status":"awaiting-input"}');
    });

    it('omits Input and Output lines when executionParams and executionResult are both absent', () => {
      const step: StepDefinition = {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Do something',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'read-record-1',
        stepIndex: 0,
        status: 'success',
      };
      const execution: StepExecutionData = { type: 'record', stepIndex: 0 };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Step "read-record-1" (index 0):');
      expect(result).toContain('Prompt: Do something');
      expect(result).not.toContain('Input:');
      expect(result).not.toContain('Output:');
    });

    it('uses Pending when update-record step has pendingData but no executionParams', () => {
      const step: StepDefinition = {
        type: StepType.UpdateRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Set status to active',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'update-1',
        stepIndex: 0,
        status: 'awaiting-input',
      };
      const execution: StepExecutionData = {
        type: 'update-record',
        stepIndex: 0,
        pendingData: { displayName: 'Status', name: 'status', value: 'active' },
        selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Pending:');
      expect(result).toContain('"displayName":"Status"');
      expect(result).toContain('"value":"active"');
      expect(result).not.toContain('Input:');
    });

    it('uses Pending for trigger-action step with pendingData', () => {
      const step: StepDefinition = {
        type: StepType.TriggerAction,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Archive the customer',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'trigger-1',
        stepIndex: 0,
        status: 'awaiting-input',
      };
      const execution: StepExecutionData = {
        type: 'trigger-action',
        stepIndex: 0,
        pendingData: { displayName: 'Archive Customer', name: 'archive' },
        selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Pending:');
      expect(result).toContain('"displayName":"Archive Customer"');
      expect(result).toContain('"name":"archive"');
      expect(result).not.toContain('Input:');
    });

    it('renders load-related-record completed as Loaded: (no Input: or Output:)', () => {
      const step: StepDefinition = {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Load the address',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'load-1',
        stepIndex: 1,
        status: 'success',
      };
      const execution: StepExecutionData = {
        type: 'load-related-record',
        stepIndex: 1,
        selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
        executionResult: {
          relation: { name: 'address', displayName: 'Address' },
          record: { collectionName: 'addresses', recordId: [1], stepIndex: 1 },
        },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      const lines = result.split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe('Step "load-1" (index 1):');
      expect(lines[1]).toBe('  Prompt: Load the address');
      expect(lines[2]).toBe('  Loaded: customers #42 → [Address] → addresses #1 (step 1)');
      expect(result).not.toContain('Input:');
      expect(result).not.toContain('Output:');
    });

    it('renders load-related-record skipped as generic Output: fallback', () => {
      const step: StepDefinition = {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Load the address',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'load-1',
        stepIndex: 1,
        status: 'success',
      };
      const execution: StepExecutionData = {
        type: 'load-related-record',
        stepIndex: 1,
        selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
        executionResult: { skipped: true },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Output: {"skipped":true}');
      expect(result).not.toContain('Loaded:');
    });

    // PRD-2790: an AI step reading a skipped step is told which load was empty, not a raw marker.
    it('says a step skipped for an empty load did nothing, naming the load by index', () => {
      const step: StepDefinition = {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Read the UBO',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'read-ubo',
        stepIndex: 3,
        status: 'success',
        skippedForNoRecord: true,
      };
      const execution: StepExecutionData = {
        type: 'read-record',
        stepIndex: 3,
        executionResult: { skipped: true, emptySourceStepIndex: 1 },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toBe(
        [
          'Step "read-ubo" (index 3):',
          '  Prompt: Read the UBO',
          '  Skipped: the load at index 1 loaded no record, so this step did nothing.',
        ].join('\n'),
      );
    });

    it('renders load-related-record pending state with Pending: line', () => {
      const step: StepDefinition = {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        prompt: 'Load the address',
      };
      const outcome: StepOutcome = {
        type: 'record',
        stepId: 'load-1',
        stepIndex: 1,
        status: 'awaiting-input',
      };
      const execution: StepExecutionData = {
        type: 'load-related-record',
        stepIndex: 1,
        selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
        pendingData: {
          availableFields: [{ name: 'address', displayName: 'Address' }],
          suggestedField: { name: 'address', displayName: 'Address' },
          availableRecordIds: [{ recordId: [1], referenceFieldValue: null }],
          suggestedRecord: { recordId: [1], referenceFieldValue: null },
        },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Pending:');
      expect(result).toContain('"displayName":"Address"');
      expect(result).not.toContain('Input:');
      expect(result).not.toContain('Output:');
      expect(result).not.toContain('Loaded:');
    });

    describe('manually handled steps', () => {
      it('signals manually handled update-record when pendingData exists and idempotencyPhase is undefined', () => {
        const step: StepDefinition = {
          type: StepType.UpdateRecord,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Set status to active',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'update-1',
          stepIndex: 0,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'update-record',
          stepIndex: 0,
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).toContain('Proposed:');
        expect(result).toContain('"displayName":"Status"');
        expect(result).toContain('handled this step manually');
        expect(result).not.toContain('Pending:');
        expect(result).not.toContain('Output:');
      });

      it('signals manually handled trigger-action when pendingData exists and idempotencyPhase is undefined', () => {
        const step: StepDefinition = {
          type: StepType.TriggerAction,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Archive the customer',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'trigger-action',
          stepIndex: 0,
          pendingData: { displayName: 'Archive Customer', name: 'archive' },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).toContain('Proposed:');
        expect(result).toContain('"displayName":"Archive Customer"');
        expect(result).toContain('handled this step manually');
      });

      it('does NOT signal manually handled when idempotencyPhase is done (executor completed it)', () => {
        const step: StepDefinition = {
          type: StepType.UpdateRecord,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Set status',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'update-1',
          stepIndex: 0,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'update-record',
          stepIndex: 0,
          idempotencyPhase: 'done',
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
          executionResult: { updatedValues: { status: 'active' } },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).not.toContain('handled this step manually');
      });

      it('does NOT signal manually handled when status is awaiting-input (still pending)', () => {
        const step: StepDefinition = {
          type: StepType.UpdateRecord,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Set status',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'update-1',
          stepIndex: 0,
          status: 'awaiting-input',
        };
        const execution: StepExecutionData = {
          type: 'update-record',
          stepIndex: 0,
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).not.toContain('handled this step manually');
        expect(result).toContain('Pending:');
      });

      it('does NOT signal manually handled for trigger-action completed via saveFrontendResult (executionResult present)', () => {
        const step: StepDefinition = {
          type: StepType.TriggerAction,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Archive the customer',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'trigger-1',
          stepIndex: 0,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'trigger-action',
          stepIndex: 0,
          pendingData: { displayName: 'Archive Customer', name: 'archive' },
          executionResult: { success: true, actionResult: {} },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).not.toContain('handled this step manually');
      });

      it('does NOT signal manually handled for update-record skipped (executionResult: skipped)', () => {
        const step: StepDefinition = {
          type: StepType.UpdateRecord,
          executionType: StepExecutionMode.AutomatedWithConfirmation,
          prompt: 'Set status',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'update-1',
          stepIndex: 0,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'update-record',
          stepIndex: 0,
          pendingData: { displayName: 'Status', name: 'status', value: 'active' },
          executionResult: { skipped: true },
          selectedRecordRef: { collectionName: 'customers', recordId: [1], stepIndex: 0 },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).not.toContain('handled this step manually');
      });

      it('does NOT signal manually handled for load-related-record success (executionResult present, no idempotencyPhase)', () => {
        const step: StepDefinition = {
          type: StepType.LoadRelatedRecord,
          executionType: StepExecutionMode.FullyAutomated,
          prompt: 'Load the address',
        };
        const outcome: StepOutcome = {
          type: 'record',
          stepId: 'load-1',
          stepIndex: 1,
          status: 'success',
        };
        const execution: StepExecutionData = {
          type: 'load-related-record',
          stepIndex: 1,
          selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
          pendingData: {
            availableFields: [{ name: 'address', displayName: 'Address' }],
            suggestedField: { name: 'address', displayName: 'Address' },
            availableRecordIds: [{ recordId: [1], referenceFieldValue: null }],
            suggestedRecord: { recordId: [1], referenceFieldValue: null },
          },
          executionResult: {
            relation: { name: 'address', displayName: 'Address' },
            record: { collectionName: 'addresses', recordId: [1], stepIndex: 1 },
          },
        };

        const result = StepSummaryBuilder.build(step, outcome, execution);

        expect(result).not.toContain('handled this step manually');
      });
    });

    describe('MCP step that made tool calls', () => {
      const step: StepDefinition = {
        type: StepType.Mcp,
        executionType: StepExecutionMode.AutomatedWithConfirmation,
        mcpServerId: 'notion',
        prompt: 'File the customer in Notion',
      };
      const search = {
        name: 'search_pages',
        sourceId: 'notion',
        input: { query: 'Acme' },
        result: { count: 0 },
      };
      const createPage = { name: 'create_page', sourceId: 'notion', input: { title: 'Acme' } };

      function makeOutcome(status: 'success' | 'error'): StepOutcome {
        return { type: 'mcp', stepId: 'mcp-1', stepIndex: 2, status };
      }

      it('lists the calls made before the user handled the step manually, then the one proposed', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          toolCalls: [search],
          pendingData: createPage,
        };

        const result = StepSummaryBuilder.build(step, makeOutcome('success'), execution);

        expect(result).toContain(
          '1. "search_pages" with input {"query":"Acme"}\nResult: {"count":0}',
        );
        expect(result).toContain(
          'Next call proposed, never made: {"name":"create_page","sourceId":"notion","input":{"title":"Acme"}}',
        );
        expect(result).toContain('handled this step manually');
      });

      it('lists the calls made before the user rejected the next one', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          toolCalls: [search],
          pendingData: createPage,
          userConfirmation: { userConfirmed: false },
          executionResult: { skipped: true },
        };

        const result = StepSummaryBuilder.build(step, makeOutcome('success'), execution);

        expect(result).toContain('1. "search_pages" with input {"query":"Acme"}');
        expect(result).toContain(
          'The user rejected the next call: {"name":"create_page","sourceId":"notion","input":{"title":"Acme"}}',
        );
        expect(result).not.toContain('Output:');
      });

      it('does not present an approved call as proposed once it ran', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          toolCalls: [search, { ...createPage, result: { id: 'page-1' } }],
          pendingData: createPage,
          userConfirmation: { userConfirmed: true },
          idempotencyPhase: 'executing',
        };

        const result = StepSummaryBuilder.build(step, makeOutcome('error'), execution);

        expect(result).toContain(
          '2. "create_page" with input {"title":"Acme"}\nResult: {"id":"page-1"}',
        );
        expect(result).not.toContain('proposed');
        expect(result).not.toContain('Pending:');
      });

      it('keeps the final answer alone when the step ended with one', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          toolCalls: [search],
          executionParams: { name: 'search_pages', sourceId: 'notion', input: { query: 'Acme' } },
          executionResult: {
            success: true,
            toolResult: { count: 0 },
            formattedResponse: 'No page.',
          },
          idempotencyPhase: 'done',
        };

        const result = StepSummaryBuilder.build(step, makeOutcome('success'), execution);

        expect(result).toContain('Result: No page.');
        expect(result).not.toContain('search_pages');
      });
    });

    it('shows "(no prompt)" when step has no prompt', () => {
      const step: StepDefinition = {
        type: StepType.Condition,
        executionType: StepExecutionMode.Manual,
        options: ['A', 'B'],
      };
      const outcome = makeConditionOutcome('cond-1', 0);
      const execution: StepExecutionData = {
        type: 'condition',
        stepIndex: 0,
        executionParams: { answer: 'A', reasoning: 'Only option' },
        executionResult: { answer: 'A' },
      };

      const result = StepSummaryBuilder.build(step, outcome, execution);

      expect(result).toContain('Prompt: (no prompt)');
    });
  });

  describe('steps that loaded or ran over several records', () => {
    const ubo = (id: number) => ({ collectionName: 'ubos', recordId: [id], stepIndex: 1 });
    const success = (stepId: string, stepIndex: number): StepOutcome => ({
      type: 'record',
      stepId,
      stepIndex,
      status: 'success',
    });

    it('names every record a Multiple step loaded', () => {
      const step: StepDefinition = {
        type: StepType.LoadRelatedRecord,
        executionType: StepExecutionMode.Manual,
        prompt: 'Load the UBOs',
      };
      const execution = {
        type: 'load-related-record',
        stepIndex: 1,
        executionParams: { name: 'ubos', displayName: 'UBOs' },
        executionResult: {
          relation: { name: 'ubos', displayName: 'UBOs' },
          records: [ubo(1), ubo(3)],
        },
        selectedRecordRef: { collectionName: 'companies', recordId: [7], stepIndex: 0 },
      } as unknown as StepExecutionData;

      const result = StepSummaryBuilder.build(step, success('load-ubos', 1), execution);

      expect(result).toContain('  Loaded: companies #7 → [UBOs] → ubos #1, ubos #3 (step 1)');
    });

    it('lists the outcome for each record of a step that ran once per record', () => {
      const step: StepDefinition = {
        type: StepType.ReadRecord,
        executionType: StepExecutionMode.FullyAutomated,
        prompt: 'Read PEP',
      };
      const execution = {
        type: 'read-record',
        stepIndex: 2,
        iterations: [
          {
            sourceRecordRef: ubo(1),
            attempt: 1,
            executionResult: { fields: [{ name: 'pep', displayName: 'PEP', value: true }] },
          },
          { sourceRecordRef: ubo(2), attempt: 1, error: 'boom' },
          { sourceRecordRef: ubo(3), attempt: 1, pendingData: { value: 1 } },
          { sourceRecordRef: ubo(4), attempt: 1 },
          // PRD-2790: a record whose own load found nothing names that load, not the raw marker.
          {
            sourceRecordRef: ubo(5),
            attempt: 1,
            executionResult: { skipped: true, emptySourceStepIndex: 1 },
          },
        ],
      } as unknown as StepExecutionData;

      const result = StepSummaryBuilder.build(step, success('get-ubos', 2), execution);

      expect(result).toBe(
        [
          'Step "get-ubos" (index 2):',
          '  Prompt: Read PEP',
          '  Ran once per record:',
          '  - ubos #1: {"fields":[{"name":"pep","displayName":"PEP","value":true}]}',
          '  - ubos #2: failed: boom',
          '  - ubos #3: awaiting input: {"value":1}',
          '  - ubos #4: not run',
          '  - ubos #5: skipped: the load at index 1 loaded no record',
        ].join('\n'),
      );
    });
  });
});
