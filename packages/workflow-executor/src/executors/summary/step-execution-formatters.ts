import type {
  ChecklistStepExecutionData,
  CodeStepExecutionData,
  CustomerRequestStepExecutionData,
  GuidanceStepExecutionData,
  LoadRelatedRecordStepExecutionData,
  McpExecutedToolCall,
  McpStepExecutionData,
  StepExecutionData,
} from '../../types/step-execution-data';

// Caps each result, not the total: every decision of an MCP step replays all of its results, so up
// to its call limit × 20k characters. Cap the total if a model's context window falls short.
const MAX_TOOL_RESULT_LENGTH = 20_000;

function formatToolResult(result: unknown): string {
  const text = typeof result === 'string' ? result : String(JSON.stringify(result));

  return text.length > MAX_TOOL_RESULT_LENGTH
    ? `${text.slice(0, MAX_TOOL_RESULT_LENGTH)}\n... [truncated]`
    : text;
}

export default class StepExecutionFormatters {
  static formatToolResult = formatToolResult;

  // Returns null when no custom format is defined for the step type or when execution data
  // doesn't satisfy formatter preconditions — caller falls back to generic Input:/Output:.
  static format(execution: StepExecutionData): string | null {
    switch (execution.type) {
      case 'load-related-record':
        return StepExecutionFormatters.formatLoadRelatedRecord(
          execution as LoadRelatedRecordStepExecutionData,
        );
      case 'mcp':
        return StepExecutionFormatters.formatMcp(execution as McpStepExecutionData);
      case 'guidance':
        return StepExecutionFormatters.formatGuidance(execution as GuidanceStepExecutionData);
      case 'checklist':
        return StepExecutionFormatters.formatChecklist(execution);
      case 'customer-request':
        return StepExecutionFormatters.formatCustomerRequest(execution);
      case 'code':
        return StepExecutionFormatters.formatCode(execution);
      default:
        return null;
    }
  }

  static formatMcpToolCalls(toolCalls: McpExecutedToolCall[]): string {
    return toolCalls
      .map(
        (call, i) =>
          `${i + 1}. "${call.name}" with input ${JSON.stringify(call.input)}\n` +
          `Result: ${formatToolResult(call.result)}`,
      )
      .join('\n\n');
  }

  // An MCP step ending without its answer (handled manually, rejected, failed) still made its calls,
  // and nothing else in its record tells a later step that they ran.
  static formatMcpCallsWithoutAnswer(execution: StepExecutionData): string | null {
    if (execution.type !== 'mcp' || !execution.toolCalls?.length) return null;

    const { executionResult, pendingData, userConfirmation } = execution;

    if (executionResult && 'success' in executionResult && executionResult.formattedResponse) {
      return null;
    }

    const lines = [
      `  Tool calls made (oldest first):\n${StepExecutionFormatters.formatMcpToolCalls(
        execution.toolCalls,
      )}`,
    ];

    if (executionResult && 'skipped' in executionResult) {
      lines.push(`  The user rejected the next call: ${JSON.stringify(pendingData)}`);
    } else if (pendingData && !userConfirmation) {
      // An approved call is already among those made.
      lines.push(`  Next call proposed, never made: ${JSON.stringify(pendingData)}`);
    }

    return lines.join('\n');
  }

  private static formatMcp(execution: McpStepExecutionData): string | null {
    const { executionResult } = execution;
    if (!executionResult) return null;
    if ('skipped' in executionResult) return null;

    if (executionResult.formattedResponse) {
      return `  Result: ${executionResult.formattedResponse}`;
    }

    const toolName = execution.executionParams?.name ?? 'unknown tool';

    return `  Executed: ${toolName} (result not summarized)`;
  }

  private static formatGuidance(execution: GuidanceStepExecutionData): string | null {
    const { userInput, generatedByAi, selectedOptions, reasoning } =
      execution.executionResult ?? {};

    if (selectedOptions?.length) {
      const labels = selectedOptions.map(option => JSON.stringify(option.label)).join(', ');
      if (!generatedByAi) return `  The user selected the following options: ${labels}`;

      const lines = [`  The AI selected the following options: ${labels}`];
      if (reasoning) lines.push(`  AI reasoning: ${JSON.stringify(reasoning)}`);

      return lines.join('\n');
    }

    if (!userInput) return null;

    // Don't attribute a Full AI response to the operator — a later AI step reads this summary.
    return generatedByAi
      ? `  The AI generated the following response: "${userInput}"`
      : `  The user provided the following input: "${userInput}"`;
  }

  private static formatChecklist(execution: ChecklistStepExecutionData): string | null {
    const points = execution.executionResult?.points;
    if (!points) return null;

    return [
      '  Checklist:',
      ...points.map(({ label, verdict, decidedBy, reason, note }) => {
        const details = [reason && `reason: ${reason}`, note && `note: ${note}`].filter(Boolean);

        return `  - ${JSON.stringify(label)}: ${verdict} (decided by ${decidedBy})${
          details.length ? ` — ${details.join('; ')}` : ''
        }`;
      }),
    ].join('\n');
  }

  private static formatCustomerRequest(execution: CustomerRequestStepExecutionData): string | null {
    const { executionResult } = execution;
    if (!executionResult) return null;

    const { outcome, message, items } = executionResult;
    if (!message) return '  Nothing was asked to the customer: the checklist had no problem.';

    return [
      outcome === 'received'
        ? '  The customer sent everything asked.'
        : '  The customer did not send everything in time.',
      `  Message sent: ${JSON.stringify(message)}`,
      ...items.map(({ label, status }) => `  - ${JSON.stringify(label)}: ${status}`),
    ].join('\n');
  }

  private static formatCode({ executionResult }: CodeStepExecutionData): string | null {
    if (!executionResult) return null;

    const { outcome, reason } = executionResult;

    return `  The code decided ${JSON.stringify(outcome)}${reason ? `: ${reason}` : ''}`;
  }

  private static formatLoadRelatedRecord(
    execution: LoadRelatedRecordStepExecutionData,
  ): string | null {
    const { executionResult } = execution;

    if (!executionResult) return null; // pending phase — no result yet
    if ('skipped' in executionResult) return null; // user skipped — generic fallback

    const { selectedRecordRef } = execution;
    const { relation } = executionResult;
    const records =
      'records' in executionResult ? executionResult.records : [executionResult.record];
    const sourceId = selectedRecordRef.recordId.join(', ');
    const loaded = records.map(r => `${r.collectionName} #${r.recordId.join(', ')}`).join(', ');

    return `  Loaded: ${selectedRecordRef.collectionName} #${sourceId} → [${relation.displayName}] → ${loaded} (step ${records[0].stepIndex})`;
  }
}
