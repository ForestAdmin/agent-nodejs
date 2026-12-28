import type { GuidanceSubmission } from '../http/pending-data-validators';
import type { StepExecutionResult } from '../types/execution-context';
import type {
  GuidanceAiFallback,
  GuidanceSelectedOption,
  GuidanceStepExecutionData,
} from '../types/step-execution-data';
import type {
  ChoiceGuidanceStepDefinition,
  GuidanceStepDefinition,
} from '../types/validated/step-definition';
import type {
  ErrorKind,
  GuidanceStepOutcome,
  RecordStepStatus,
} from '../types/validated/step-outcome';

import { DynamicStructuredTool, HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';
import { z } from 'zod';

import {
  AiAssistUnavailableError,
  AiChoiceOutsideOptionsError,
  StepStateError,
  extractErrorMessage,
} from '../errors';
import BaseStepExecutor from './base-step-executor';
import { GUIDANCE_HTML_RULE } from './guidance-html-tags';
import patchBodySchemas from '../http/pending-data-validators';
import {
  MULTIPLE_CHOICE_INPUT_TYPE,
  SINGLE_CHOICE_INPUT_TYPE,
  StepExecutionMode,
  isChoiceGuidanceStep,
} from '../types/validated/step-definition';

const GUIDANCE_RESPONSE_SYSTEM_PROMPT = `You are completing a free-text response step in a business workflow on behalf of the operator.
Write the response the operator would type, using the step instructions and the workflow context (trigger record, previous steps).
- Answer the instructions directly; do not narrate what you are doing or address the operator.
- Keep a reasonable length: a few sentences unless the instructions clearly require more.
- Use only facts available in the context — never invent names, dates, amounts or identifiers.
- Format the response as HTML when it helps the reader, and always when the instructions ask for formatting.
- ${GUIDANCE_HTML_RULE}
- When the instructions ask for plain text or no formatting, write plain text with no HTML tag at all.
- Never use markdown or code blocks.`;

const GUIDANCE_CHOICE_SYSTEM_PROMPT = `You are answering a choice step in a business workflow on behalf of the operator.
Choose using the step instructions and the workflow context (trigger record, previous steps).
- Choose only among the listed options, and answer with their ids.
- Use only facts available in the context — never invent names, dates, amounts or identifiers.
- Give a short reasoning in plain text (one to three sentences) that the operator will read.`;

const GUIDANCE_CHOICE_TOOL_NAME = 'submit_guidance_choice';

// The trigger record grounds the AI; cap field count and value length to keep the prompt bounded.
const MAX_TRIGGER_RECORD_FIELDS = 40;
const MAX_TRIGGER_FIELD_VALUE_LENGTH = 200;

function clampFieldValue(value: unknown): string {
  if (value === null || value === undefined) return '';

  let serialized: string;

  if (typeof value === 'string') {
    serialized = value;
  } else {
    // JSON.stringify throws on BigInt values — one such field must not discard the whole record.
    try {
      serialized = JSON.stringify(value) ?? '';
    } catch {
      serialized = String(value);
    }
  }

  return serialized.length > MAX_TRIGGER_FIELD_VALUE_LENGTH
    ? `${serialized.slice(0, MAX_TRIGGER_FIELD_VALUE_LENGTH)}… (truncated)`
    : serialized;
}

function findSelectionProblem(
  step: ChoiceGuidanceStepDefinition,
  ids: unknown[],
): string | undefined {
  if (!ids.length) return 'no option selected';

  const known = new Set(step.options.map(option => option.id));
  const unknown = ids.filter(id => typeof id !== 'string' || !known.has(id));
  if (unknown.length) return `${unknown.length} selected id(s) not among the step's options`;

  if (step.inputType === SINGLE_CHOICE_INPUT_TYPE && new Set(ids).size > 1) {
    return `a ${SINGLE_CHOICE_INPUT_TYPE} step takes one option`;
  }

  return undefined;
}

function readAiOptionIds(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];

  const ids = Array.isArray(value) ? value : [value];

  return ids.map(id => (typeof id === 'number' ? String(id) : id));
}

function reportSelection(
  selectedOptions: GuidanceSelectedOption[] | undefined,
  generatedByAi: boolean,
): Pick<GuidanceStepOutcome, 'selectedOptions' | 'generatedByAi'> {
  if (!selectedOptions?.length) return {};

  return {
    selectedOptions: selectedOptions.map(({ id, label }) => ({ id, label })),
    generatedByAi,
  };
}

function toSelectedOptions(
  step: ChoiceGuidanceStepDefinition,
  ids: string[],
): GuidanceSelectedOption[] {
  const picked = new Set(ids);

  return step.options
    .filter(option => picked.has(option.id))
    .map(({ id, label }) => ({ id, label }));
}

export default class GuidanceStepExecutor extends BaseStepExecutor<GuidanceStepDefinition> {
  protected async doExecute(): Promise<StepExecutionResult> {
    const { incomingPendingData, stepDefinition } = this.context;

    // Submit path (front POST) — identical in all modes, never calls the AI.
    if (incomingPendingData) return this.saveSubmission(incomingPendingData);

    // Never re-run the AI on re-dispatch of the same (runId, stepIndex): replay the stored result.
    const existing = await this.findGuidanceExecution();

    if (existing?.executionResult) {
      const { selectedOptions, generatedByAi } = existing.executionResult;

      return this.buildOutcomeResult({
        status: 'success',
        ...reportSelection(selectedOptions, generatedByAi === true),
      });
    }

    if (stepDefinition.executionType === StepExecutionMode.Manual) {
      return this.buildOutcomeResult({ status: 'awaiting-input' });
    }

    if (existing?.pendingData) return this.buildOutcomeResult({ status: 'awaiting-input' });

    if (isChoiceGuidanceStep(stepDefinition)) return this.answerChoiceWithAi(stepDefinition);

    return this.answerFreeTextWithAi();
  }

  private async answerFreeTextWithAi(): Promise<StepExecutionResult> {
    const { stepDefinition } = this.context;
    let draft: string;

    try {
      draft = await this.askAiForResponse();
    } catch (error) {
      if (!(error instanceof AiAssistUnavailableError)) throw error;
      this.logAiDegrade(error.reason);

      return this.degradeToManual('ai-unavailable');
    }

    // An empty draft is not a submittable answer (even in Full AI) → degrade to manual input.
    if (!draft.trim()) {
      this.context.logger(
        'Warn',
        `${this.context.stepDefinition.type}: AI returned an empty response, degrading to manual`,
        this.logCtx,
      );

      return this.degradeToManual('no-usable-answer');
    }

    if (stepDefinition.executionType === StepExecutionMode.FullyAutomated) {
      await this.context.runStore.saveStepExecution(this.context.runId, {
        type: 'guidance',
        stepIndex: this.context.stepIndex,
        executionResult: { userInput: draft, generatedByAi: true },
      });

      return this.buildOutcomeResult({ status: 'success' });
    }

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'guidance',
      stepIndex: this.context.stepIndex,
      pendingData: { userInput: draft, aiGenerated: true },
    });

    return this.buildOutcomeResult({ status: 'awaiting-input' });
  }

  private async answerChoiceWithAi(
    step: ChoiceGuidanceStepDefinition,
  ): Promise<StepExecutionResult> {
    const triggerRecordMessages = await this.buildTriggerRecordMessages();

    if (!triggerRecordMessages && step.executionType === StepExecutionMode.FullyAutomated) {
      this.context.logger(
        'Warn',
        'guidance: trigger record not loaded, degrading to manual',
        this.logCtx,
      );

      return this.degradeToManual('record-not-loaded');
    }

    let choice: { options: GuidanceSelectedOption[]; reasoning: string };

    try {
      choice = await this.askAiForChoice(step, triggerRecordMessages ?? []);
    } catch (error) {
      if (!(error instanceof AiAssistUnavailableError)) throw error;
      this.logChoiceDegrade(error.reason);

      return this.degradeToManual(
        error.reason instanceof AiChoiceOutsideOptionsError ? 'no-usable-answer' : 'ai-unavailable',
      );
    }

    const reasoning = choice.reasoning ? { reasoning: choice.reasoning } : {};

    if (step.executionType === StepExecutionMode.FullyAutomated) {
      await this.context.runStore.saveStepExecution(this.context.runId, {
        type: 'guidance',
        stepIndex: this.context.stepIndex,
        executionResult: { selectedOptions: choice.options, generatedByAi: true, ...reasoning },
      });

      return this.buildOutcomeResult({
        status: 'success',
        ...reportSelection(choice.options, true),
      });
    }

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'guidance',
      stepIndex: this.context.stepIndex,
      pendingData: { suggestedOptions: choice.options, aiGenerated: true, ...reasoning },
    });

    return this.buildOutcomeResult({ status: 'awaiting-input' });
  }

  private logChoiceDegrade(reason: unknown): void {
    if (!(reason instanceof AiChoiceOutsideOptionsError)) {
      this.logAiDegrade(reason);

      return;
    }

    this.context.logger('Warn', 'guidance: AI choice not usable, degrading to manual', {
      ...this.logCtx,
      error: extractErrorMessage(reason),
    });
  }

  private async saveSubmission(incomingPendingData: unknown): Promise<StepExecutionResult> {
    const parsed = patchBodySchemas.guidance.safeParse(incomingPendingData);

    if (!parsed.success) {
      throw new StepStateError(
        `Invalid guidance input: ${parsed.error.issues.map(i => i.message).join(', ')}`,
      );
    }

    const { userInput, selectedOptions } = parsed.data as GuidanceSubmission;
    const { stepDefinition } = this.context;

    if (isChoiceGuidanceStep(stepDefinition)) {
      return this.saveChoiceSubmission(stepDefinition, selectedOptions);
    }

    if (selectedOptions !== undefined) {
      throw new StepStateError('Invalid guidance input: this step takes no selectedOptions');
    }

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'guidance',
      stepIndex: this.context.stepIndex,
      executionResult: { userInput: userInput ?? '' },
    });

    return this.buildOutcomeResult({ status: 'success' });
  }

  private async saveChoiceSubmission(
    step: ChoiceGuidanceStepDefinition,
    selectedOptions: string[] | undefined,
  ): Promise<StepExecutionResult> {
    if (!selectedOptions) {
      throw new StepStateError(
        `Invalid guidance input: a ${step.inputType} step takes selectedOptions`,
      );
    }

    const problem = findSelectionProblem(step, selectedOptions);
    if (problem) throw new StepStateError(`Invalid guidance input: ${problem}`);

    const chosen = toSelectedOptions(step, selectedOptions);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'guidance',
      stepIndex: this.context.stepIndex,
      executionResult: { selectedOptions: chosen },
    });

    return this.buildOutcomeResult({ status: 'success', ...reportSelection(chosen, false) });
  }

  private async findGuidanceExecution(): Promise<GuidanceStepExecutionData | undefined> {
    const executions = await this.context.runStore.getStepExecutions(this.context.runId);

    return executions.find(
      (e): e is GuidanceStepExecutionData =>
        e.type === 'guidance' && e.stepIndex === this.context.stepIndex,
    );
  }

  // Persists a pendingData holding no draft so the front opens an empty field (no badge) and the AI
  // is not retried on re-dispatch.
  private async degradeToManual(
    reason: GuidanceAiFallback['reason'],
  ): Promise<StepExecutionResult> {
    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'guidance',
      stepIndex: this.context.stepIndex,
      pendingData: { aiFallback: { reason } },
    });

    return this.buildOutcomeResult({ status: 'awaiting-input' });
  }

  // Grounds the AI in the record the workflow runs on (without it, a first-step guidance has only
  // the operator's identity in context). A schema/record fetch failure logs and returns null rather
  // than failing the whole step: only a Full AI choice, which nobody reviews, refuses to go without.
  private async buildTriggerRecordMessages(): Promise<SystemMessage[] | null> {
    const { baseRecordRef } = this.context;

    try {
      const schema = await this.context.schemaResolver.resolve(baseRecordRef.collectionName);
      const fields = schema.fields
        .filter(field => !field.isRelationship)
        .slice(0, MAX_TRIGGER_RECORD_FIELDS);

      if (!fields.length) return [];

      const record = await this.context.agent.getRecord({
        collection: baseRecordRef.collectionName,
        id: baseRecordRef.recordId,
        fields: fields.map(field => field.fieldName),
      });

      const lines = fields
        .map(field => `- ${field.displayName}: ${clampFieldValue(record.values[field.fieldName])}`)
        .join('\n');

      return [
        new SystemMessage(
          `Trigger record — the ${schema.collectionDisplayName} this workflow is running on:\n${lines}`,
        ),
      ];
    } catch (error) {
      this.context.logger('Warn', 'guidance: could not load the trigger record for AI grounding', {
        ...this.logCtx,
        error: extractErrorMessage(error),
      });

      return null;
    }
  }

  private async askAiForResponse(): Promise<string> {
    const { stepDefinition: step } = this.context;

    const tool = new DynamicStructuredTool({
      name: 'submit_guidance_response',
      description: 'Submit the response for this workflow step.',
      schema: z.object({
        response: z
          .string()
          .describe(
            'The response as HTML with the allowed tags, or plain text when the instructions forbid formatting. Reasonable length.',
          ),
      }),
      func: undefined,
    });

    const contextMessage = this.buildContextMessage();
    const triggerRecordMessages = (await this.buildTriggerRecordMessages()) ?? [];
    const previousStepsMessages = await this.buildPreviousStepsMessages();
    const messages = [
      contextMessage,
      ...triggerRecordMessages,
      ...previousStepsMessages,
      new SystemMessage(GUIDANCE_RESPONSE_SYSTEM_PROMPT),
      new HumanMessage(
        `**Step instructions**: ${
          step.prompt || step.title || 'Provide the response for this step.'
        }`,
      ),
    ];

    this.context.logger('Debug', 'AI guidance-response: context', {
      ...this.logCtx,
      request: step.prompt ?? null,
      workflowContext: [contextMessage, ...triggerRecordMessages, ...previousStepsMessages].map(
        message => message.content,
      ),
    });

    // Wrap only the AI call: buildPreviousStepsMessages above reads the run store, and a store
    // failure must surface, not be mistagged as an AI failure and degraded.
    const { response } = await this.withAiAssist(() =>
      this.invokeWithTool<{ response?: string }>(messages, tool),
    );

    // The tool arg isn't runtime-validated against its zod schema, so coerce a non-string response
    // to '' — otherwise draft.trim() (outside the degrade try/catch) would throw a raw TypeError
    // instead of degrading to manual. Empty/non-string → treated as no usable draft.
    const text = typeof response === 'string' ? response : '';

    this.context.logger('Debug', 'AI guidance-response: text returned by the AI', {
      ...this.logCtx,
      response: text,
    });

    return text;
  }

  private async askAiForChoice(
    step: ChoiceGuidanceStepDefinition,
    triggerRecordMessages: SystemMessage[],
  ): Promise<{ options: GuidanceSelectedOption[]; reasoning: string }> {
    const multiple = step.inputType === MULTIPLE_CHOICE_INPUT_TYPE;
    const optionIds = z.array(z.enum(step.options.map(option => option.id))).min(1);

    const tool = new DynamicStructuredTool({
      name: GUIDANCE_CHOICE_TOOL_NAME,
      description: multiple
        ? 'Submit every option that answers this workflow step, with your reasoning.'
        : 'Submit the one option that answers this workflow step, with your reasoning.',
      schema: z.object({
        reasoning: z.string().describe('Why these options answer the step, in plain text.'),
        optionIds: (multiple ? optionIds : optionIds.max(1)).describe(
          multiple ? 'The ids of every option that applies.' : 'The id of the one chosen option.',
        ),
      }),
      func: undefined,
    });

    const instructions = step.prompt || step.title || 'Choose the options that apply.';
    const howMany = multiple ? 'Choose every option that applies' : 'Choose exactly one option';
    const optionLines = step.options
      .map(option => `- id: ${JSON.stringify(option.id)}, label: ${JSON.stringify(option.label)}`)
      .join('\n');
    const contextMessage = this.buildContextMessage();
    const previousStepsMessages = await this.buildPreviousStepsMessages();
    const messages = [
      contextMessage,
      ...triggerRecordMessages,
      ...previousStepsMessages,
      new SystemMessage(GUIDANCE_CHOICE_SYSTEM_PROMPT),
      new HumanMessage(
        `**Step instructions**: ${instructions}\n**${howMany}** among:\n${optionLines}`,
      ),
    ];

    const choice = await this.withAiAssist(async () => {
      const args = await this.invokeWithTool<{ reasoning?: unknown; optionIds?: unknown }>(
        messages,
        tool,
      );
      const ids = readAiOptionIds(args.optionIds);
      const problem = findSelectionProblem(step, ids);
      if (problem) throw new AiChoiceOutsideOptionsError(problem);

      return {
        options: toSelectedOptions(step, ids as string[]),
        reasoning: typeof args.reasoning === 'string' ? args.reasoning.trim() : '',
      };
    });

    this.context.logger('Debug', 'AI guidance-choice: options chosen by the AI', {
      ...this.logCtx,
      optionIds: choice.options.map(option => option.id),
    });

    return choice;
  }

  protected buildOutcomeResult(outcome: {
    status: RecordStepStatus;
    error?: string;
    errorKind?: ErrorKind;
    errorSourceStepIndex?: number;
    selectedOptions?: GuidanceStepOutcome['selectedOptions'];
    generatedByAi?: GuidanceStepOutcome['generatedByAi'];
  }): StepExecutionResult {
    return {
      stepOutcome: {
        type: 'guidance',
        stepId: this.context.stepId,
        stepIndex: this.context.stepIndex,
        ...outcome,
      },
    };
  }
}
