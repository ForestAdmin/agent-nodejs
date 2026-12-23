import type { StepExecutionData } from '../../src/types/step-execution-data';

import StepExecutionFormatters from '../../src/executors/summary/step-execution-formatters';

describe('StepExecutionFormatters', () => {
  describe('format', () => {
    describe('load-related-record', () => {
      it('returns the full Loaded: line for a completed execution', () => {
        const execution: StepExecutionData = {
          type: 'load-related-record',
          stepIndex: 1,
          selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
          executionResult: {
            relation: { name: 'address', displayName: 'Address' },
            record: { collectionName: 'addresses', recordId: [1], stepIndex: 1 },
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  Loaded: customers #42 → [Address] → addresses #1 (step 1)',
        );
      });

      it('returns null for a skipped execution', () => {
        const execution: StepExecutionData = {
          type: 'load-related-record',
          stepIndex: 1,
          selectedRecordRef: { collectionName: 'customers', recordId: [42], stepIndex: 0 },
          executionResult: { skipped: true },
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });

      it('returns null when executionResult is absent (pending phase)', () => {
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

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });

      it('formats composite record IDs joined by ", "', () => {
        const execution: StepExecutionData = {
          type: 'load-related-record',
          stepIndex: 1,
          selectedRecordRef: { collectionName: 'customers', recordId: [42, 'abc'], stepIndex: 0 },
          executionResult: {
            relation: { name: 'orders', displayName: 'Orders' },
            record: { collectionName: 'orders', recordId: [1, 'xyz'], stepIndex: 1 },
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  Loaded: customers #42, abc → [Orders] → orders #1, xyz (step 1)',
        );
      });
    });

    describe('mcp', () => {
      it('returns the Result: line when formattedResponse is present', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          executionParams: {
            name: 'search_records',
            sourceId: 'mcp-server-1',
            input: { query: 'foo' },
          },
          executionResult: {
            success: true,
            toolResult: { items: [] },
            formattedResponse: 'No records found.',
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe('  Result: No records found.');
      });

      it('returns a generic Executed: line when formattedResponse is absent', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          executionParams: {
            name: 'search_records',
            sourceId: 'mcp-server-1',
            input: { query: 'foo' },
          },
          executionResult: { success: true, toolResult: { items: [] } },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  Executed: search_records (result not summarized)',
        );
      });

      it('returns null when executionResult is absent (pending phase)', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          pendingData: { name: 'search_records', sourceId: 'mcp-server-1', input: {} },
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });

      it('returns null for a skipped execution', () => {
        const execution: StepExecutionData = {
          type: 'mcp',
          stepIndex: 2,
          executionResult: { skipped: true },
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });
    });

    describe('types without a custom formatter', () => {
      it('returns null for condition type', () => {
        const execution: StepExecutionData = {
          type: 'condition',
          stepIndex: 0,
          executionParams: { answer: 'Yes' },
          executionResult: { answer: 'Yes' },
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });

      it('returns null for record type', () => {
        const execution: StepExecutionData = {
          type: 'record',
          stepIndex: 0,
          executionResult: { success: true },
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });
    });

    describe('guidance', () => {
      it('returns the user input line when executionResult is present', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
          executionResult: { userInput: 'I called the client and confirmed the delivery date.' },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  The user provided the following input: "I called the client and confirmed the delivery date."',
        );
      });

      it('attributes a Full AI response to the AI, not the operator', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
          executionResult: { userInput: 'Summary written by the AI.', generatedByAi: true },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  The AI generated the following response: "Summary written by the AI."',
        );
      });

      it('lists the option labels the user selected', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [
              { id: 'opt-passport', label: 'Passport' },
              { id: 'opt-rib', label: 'RIB' },
            ],
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  The user selected the following options: "Passport", "RIB"',
        );
      });

      it('attributes a Full AI choice to the AI, with its reasoning', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
            generatedByAi: true,
            reasoning: 'No bank details were uploaded.',
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  The AI selected the following options: "RIB"\n' +
            '  AI reasoning: "No bank details were uploaded."',
        );
      });

      it('attributes a Full AI choice to the AI when it gave no reasoning', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
          executionResult: {
            selectedOptions: [{ id: 'opt-rib', label: 'RIB' }],
            generatedByAi: true,
          },
        };

        expect(StepExecutionFormatters.format(execution)).toBe(
          '  The AI selected the following options: "RIB"',
        );
      });

      it('returns null when executionResult is absent', () => {
        const execution: StepExecutionData = {
          type: 'guidance',
          stepIndex: 0,
        };

        expect(StepExecutionFormatters.format(execution)).toBeNull();
      });
    });
  });
});
