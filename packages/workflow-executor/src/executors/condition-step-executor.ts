import type { RecordSourceRead, RecordSourceReader } from './condition-record-source';
import type { ConditionTreeScope, ResolvedConditionValue } from './condition-tree-evaluator';
import type { Clock } from './deterministic-condition-evaluator';
import type { StepExecutionResult } from '../types/execution-context';
import type {
  ConditionEvaluation,
  ConditionStepExecutionData,
  PausedConditionExecutionParams,
  StepExecutionData,
} from '../types/step-execution-data';
import type { Step } from '../types/validated/execution';
import type {
  ConditionStepDefinition,
  DeterministicCondition,
  DeterministicConditionStep,
} from '../types/validated/step-definition';
import type { ConditionStepOutcome, ErrorKind } from '../types/validated/step-outcome';

import { DynamicStructuredTool, HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';
import { z } from 'zod';

import {
  InvalidStepDefinitionError,
  MalformedToolCallError,
  PerRecordSubWorkflowEndConditionError,
  StepStateError,
} from '../errors';
import BaseStepExecutor, { findLatestStepInFrame } from './base-step-executor';
import createRecordSourceReader from './condition-record-source';
import evaluateConditionGroup from './condition-tree-evaluator';
import patchBodySchemas from '../http/pending-data-validators';
import { serializeRecordId } from '../record-id';
import { isPerRecordExecution, isSkippedForNoRecord } from '../types/step-execution-data';
import {
  StepExecutionMode,
  StepType,
  TASK_SELECTED_OPTIONS_FIELD_NAME,
  isDeterministicConditionStep,
} from '../types/validated/step-definition';

interface GatewayToolArgs {
  option: string | null;
  reasoning: string;
  question: string;
}

interface GatewayDecision {
  selectedOption: string | null;
  reasoning: string;
}

const GATEWAY_SYSTEM_PROMPT = `You are an AI agent selecting the correct option for a workflow gateway decision.

**Task**: Analyze the question and available options, then select the option that DIRECTLY answers the question. Options must be literal answers, not interpretations.

**Critical Rule**: Options must semantically match possible answers to the question.
- Question "Does X contain Y?" expects options like "yes"/"no", NOT colors or unrelated values
- Question "What is the status?" expects options like "active"/"inactive", NOT arbitrary words
- If options don't match expected answer types, select null

**NEVER invent mappings** between options and answers (e.g., never assume "purple"="no" or "red"="yes")

**When to select null**:
- Options are semantically unrelated to the question type (colors for yes/no questions)
- None of the options literally match the expected answer
- The question is ambiguous or lacks necessary context
- You are less than 80% confident in any option

**Reasoning format**:
- State which option you selected and why
- If selecting null: explain why options don't match the question
- Do not refer to yourself as "I" in the response, use a passive formulation instead.`;

export default class ConditionStepExecutor extends BaseStepExecutor<ConditionStepDefinition> {
  protected buildOutcomeResult(outcome: {
    status: ConditionStepOutcome['status'];
    error?: string;
    errorKind?: ErrorKind;
    errorSourceStepIndex?: number;
    selectedOption?: string;
  }): StepExecutionResult {
    return {
      stepOutcome: {
        type: 'condition',
        stepId: this.context.stepId,
        stepIndex: this.context.stepIndex,
        ...outcome,
      },
    };
  }

  protected async doExecute(): Promise<StepExecutionResult> {
    const { stepDefinition: step, incomingPendingData } = this.context;

    if (isDeterministicConditionStep(step)) {
      const stepExecutions = await this.context.runStore.getStepExecutions(this.context.runId);
      const operatorChoice = this.findOperatorChoice(stepExecutions);

      if (operatorChoice !== undefined) {
        return this.buildOutcomeResult({ status: 'success', selectedOption: operatorChoice });
      }

      const paused = this.findPausedDecision(stepExecutions);
      if (paused) return this.completePausedDecision(step, paused, incomingPendingData);

      // The config wins over an explicit human action, so say so: a mixed-version fleet can pause
      // the step on an args-blind instance, and the user's click would otherwise vanish untraced.
      if (incomingPendingData !== undefined) {
        this.context.logger(
          'Warn',
          'Ignoring a submitted option: this decision is evaluated from its conditions',
          this.logCtx,
        );
      }

      return this.evaluateDeterministically(step, stepExecutions);
    }

    // Manual mode: the user picks the option from the frontend. Wait for their input
    // without ever calling the AI.
    const isManual = step.executionType === StepExecutionMode.Manual;

    if (isManual && incomingPendingData === undefined) {
      return this.buildOutcomeResult({ status: 'awaiting-input' });
    }

    const { selectedOption, reasoning } =
      incomingPendingData !== undefined
        ? this.readUserChoice(step, incomingPendingData)
        : await this.askAi(step);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'condition',
      stepIndex: this.context.stepIndex,
      executionParams: { answer: selectedOption, reasoning },
      executionResult: selectedOption ? { answer: selectedOption } : undefined,
    });

    if (!selectedOption) {
      return this.buildOutcomeResult({
        status: 'error',
        error: "The AI couldn't decide. Try rephrasing the step's prompt.",
      });
    }

    return this.buildOutcomeResult({ status: 'success', selectedOption });
  }

  // The branch an operator picked stands: a dispatch repeating the step replays it.
  private findOperatorChoice(stepExecutions: StepExecutionData[]): string | undefined {
    const own = stepExecutions.find(e => e.stepIndex === this.context.stepIndex);
    if (own?.type !== 'condition' || own.executionResult === undefined) return undefined;

    const params = own.executionParams as { selectedBy?: string };

    return params.selectedBy === 'operator' ? own.executionResult.answer : undefined;
  }

  // A decision paused on records it could not check, waiting for the operator's branch.
  private findPausedDecision(
    stepExecutions: StepExecutionData[],
  ):
    | (ConditionStepExecutionData & { executionParams: PausedConditionExecutionParams })
    | undefined {
    const own = stepExecutions.find(e => e.stepIndex === this.context.stepIndex);
    if (own?.type !== 'condition' || own.executionResult !== undefined) return undefined;
    if (!('unchecked' in own.executionParams)) return undefined;

    return own as ConditionStepExecutionData & { executionParams: PausedConditionExecutionParams };
  }

  private async completePausedDecision(
    step: DeterministicConditionStep,
    paused: ConditionStepExecutionData & { executionParams: PausedConditionExecutionParams },
    incomingPendingData: unknown,
  ): Promise<StepExecutionResult> {
    if (incomingPendingData === undefined) {
      return this.buildOutcomeResult({ status: 'awaiting-input' });
    }

    const { selectedOption } = this.readUserChoice(step, incomingPendingData);

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'condition',
      stepIndex: this.context.stepIndex,
      executionParams: {
        ...paused.executionParams,
        selectedOption: selectedOption as string,
        usedFallback: false,
        selectedBy: 'operator',
      },
      executionResult: { answer: selectedOption as string },
    });

    return this.buildOutcomeResult({ status: 'success', selectedOption: selectedOption as string });
  }

  private async evaluateDeterministically(
    step: DeterministicConditionStep,
    stepExecutions: StepExecutionData[],
  ): Promise<StepExecutionResult> {
    const { optionConditions, fallbackOption } = step.preRecordedArgs;
    // One clock per step, so "today" cannot flip between the first and the last condition.
    const clock: Clock = { now: new Date(), timezone: this.context.timezone };
    const readRecordSource = createRecordSourceReader(this.context, step, stepExecutions);
    const scope: ConditionTreeScope = {
      clock,
      resolve: (option, condition) =>
        this.resolveConditionValue(option, condition, stepExecutions, readRecordSource),
      onUnresolved: (condition, reason) =>
        this.context.logger(
          'Warn',
          'Condition value could not be resolved, counting it as not met',
          {
            ...this.logCtx,
            sourceType: condition.sourceType,
            sourceStepId: condition.sourceStepId,
            fieldName: condition.fieldName,
            reason,
          },
        ),
    };
    const unchecked = new Set<string>();

    let matchedOption: string | undefined;
    const evaluations: ConditionEvaluation[] = [];

    for (const { option, aggregator, conditions } of optionConditions) {
      // Options are taken first match first, so none is taken past one left undecided.
      if (matchedOption !== undefined || unchecked.size > 0) {
        evaluations.push({ option, outcome: 'not-evaluated' });
        // eslint-disable-next-line no-continue
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const group = await evaluateConditionGroup(option, { aggregator, conditions }, scope);

      // Only a record without a value that could still change a quantified condition leaves the
      // option undecided.
      if (group.verdict === null) group.unchecked.forEach(recordId => unchecked.add(recordId));

      const matched = group.verdict === true;
      if (matched) matchedOption = option;

      evaluations.push({
        option,
        outcome: matched ? 'matched' : 'not-matched',
        conditions: group.conditions,
      });
    }

    // A record without a value that could change the branch: the decision takes none, and the
    // operator picks one, knowing which records went unchecked.
    if (unchecked.size > 0) {
      await this.context.runStore.saveStepExecution(this.context.runId, {
        type: 'condition',
        stepIndex: this.context.stepIndex,
        executionParams: {
          evaluations,
          evaluatedAt: clock.now.toISOString(),
          timezone: clock.timezone,
          unchecked: [...unchecked],
        },
      });

      return this.buildOutcomeResult({ status: 'awaiting-input' });
    }

    const usedFallback = matchedOption === undefined;
    const selectedOption = matchedOption ?? fallbackOption;

    // optionConditions and options come from two different server-side derivations; an option the
    // orchestrator cannot route must fail here, not silently succeed and break the run downstream.
    if (!step.options.includes(selectedOption)) {
      const allowed = step.options.join(', ');
      throw new InvalidStepDefinitionError(
        `deterministic option "${selectedOption}" is not a valid choice (expected one of: ${allowed})`,
      );
    }

    await this.context.runStore.saveStepExecution(this.context.runId, {
      type: 'condition',
      stepIndex: this.context.stepIndex,
      executionParams: {
        evaluations,
        selectedOption,
        usedFallback,
        evaluatedAt: clock.now.toISOString(),
        timezone: clock.timezone,
      },
      executionResult: { answer: selectedOption },
    });

    return this.buildOutcomeResult({ status: 'success', selectedOption });
  }

  // Same live-path + most-recent-occurrence resolution as resolveSourceRecordRef: previousSteps
  // are already restricted to the live path, and in a loop the same step id repeats.
  private async resolveConditionValue(
    option: string,
    condition: DeterministicCondition,
    stepExecutions: StepExecutionData[],
    readRecordSource: RecordSourceReader,
  ): Promise<ResolvedConditionValue> {
    switch (condition.sourceType) {
      case 'get-data':
        return this.resolveGetDataValue(condition, stepExecutions);

      case 'sub-workflow':
        return this.resolveSubWorkflowEndValue(option, condition);

      case 'task':
        return this.resolveTaskValue(condition, stepExecutions);

      case 'record':
        return ConditionStepExecutor.toConditionValue(await readRecordSource(condition), condition);

      case 'decision':
        return this.resolveSelectedOptionValue(condition);

      /* istanbul ignore next — the schema only lets a known source type through */
      default: {
        const unknownSourceType: never = condition.sourceType;
        throw new InvalidStepDefinitionError(
          `unknown condition source type "${String(unknownSourceType)}"`,
        );
      }
    }
  }

  private resolveGetDataValue(
    condition: DeterministicCondition,
    stepExecutions: StepExecutionData[],
  ): ResolvedConditionValue {
    // Inside a call, only this call's own steps: another call of the workflow repeats the id.
    const sourceStep = findLatestStepInFrame(
      this.context.previousSteps,
      StepType.ReadRecord,
      condition.sourceStepId,
      this.context.callScope?.currentFrameStepIndexes,
    );
    if (!sourceStep) return { found: false, reason: 'source-step-not-reached' };

    const execution = this.resolveStepExecution(sourceStep, stepExecutions);

    if (isPerRecordExecution(execution)) {
      return {
        found: 'per-record',
        values: execution.iterations.map(iteration => {
          const result = iteration.executionResult as {
            fields?: Array<{ name: string; value?: unknown }>;
          };
          const field = result?.fields?.find(f => f.name === condition.fieldName);
          const recordId = serializeRecordId(iteration.sourceRecordRef.recordId);

          return field && 'value' in field
            ? { recordId, found: true, value: field.value }
            : { recordId, found: false };
        }),
      };
    }

    // A Get Data skipped because its load was empty read nothing, so the Decision takes its default.
    if (execution?.type !== 'read-record' || isSkippedForNoRecord(execution)) {
      return { found: false, reason: 'field-not-loaded' };
    }

    const field = execution.executionResult.fields.find(f => f.name === condition.fieldName);
    if (!field || !('value' in field)) return { found: false, reason: 'field-not-loaded' };

    return { found: true, value: field.value };
  }

  private resolveSubWorkflowEndValue(
    option: string,
    condition: DeterministicCondition,
  ): ResolvedConditionValue {
    const call = this.context.subWorkflowEnds?.find(end => end.stepId === condition.sourceStepId);
    if (!call) return { found: false, reason: 'source-step-not-reached' };

    if ('perRecord' in call) {
      throw new PerRecordSubWorkflowEndConditionError(option, condition.sourceStepId);
    }

    return { found: true, value: call.endStepId };
  }

  private resolveTaskValue(
    condition: DeterministicCondition,
    stepExecutions: StepExecutionData[],
  ): ResolvedConditionValue {
    // Inside a call, only this call's own steps: another call of the workflow repeats the id.
    const sourceStep = findLatestStepInFrame(
      this.context.previousSteps,
      StepType.Guidance,
      condition.sourceStepId,
      this.context.callScope?.currentFrameStepIndexes,
    );
    if (!sourceStep) return { found: false, reason: 'source-step-not-reached' };

    const optionIds = ConditionStepExecutor.readSelectedOptionIds(sourceStep, stepExecutions);
    if (!optionIds.length) return { found: false, reason: 'field-not-loaded' };

    if (condition.fieldName === TASK_SELECTED_OPTIONS_FIELD_NAME) {
      return { found: true, value: optionIds };
    }

    return optionIds.length === 1
      ? { found: true, value: optionIds[0] }
      : { found: false, reason: 'field-not-loaded' };
  }

  // Never the row at `originalStepIndex`: a revised Task carries it too, and that row holds the
  // answer it replaced. A copied Task reports the answer it kept.
  private static readSelectedOptionIds(
    { stepOutcome }: Step,
    stepExecutions: StepExecutionData[],
  ): string[] {
    // A timed-out Task keeps running and can save its answer after the operator skipped it.
    if (stepOutcome.status === 'error') return [];

    const execution = stepExecutions.find(({ stepIndex }) => stepIndex === stepOutcome.stepIndex);
    const stored =
      execution?.type === 'guidance' ? execution.executionResult?.selectedOptions : undefined;
    const reported = stepOutcome.type === 'guidance' ? stepOutcome.selectedOptions : undefined;

    return (reported ?? stored ?? []).map(({ id }) => id);
  }

  // Read from the outcome, not the run store: it is what the orchestrator routed the run on, and an
  // operator's pick is always there.
  private resolveSelectedOptionValue(condition: DeterministicCondition): ResolvedConditionValue {
    const outcome = findLatestStepInFrame(
      this.context.previousSteps,
      StepType.Condition,
      condition.sourceStepId,
      this.context.callScope?.currentFrameStepIndexes,
    )?.stepOutcome;

    return outcome?.type === 'condition' && outcome.selectedOption !== undefined
      ? { found: true, value: outcome.selectedOption }
      : { found: false, reason: 'source-step-not-reached' };
  }

  private static toConditionValue(
    read: RecordSourceRead,
    { fieldName, quantifier }: DeterministicCondition,
  ): ResolvedConditionValue {
    if (read.kind === 'not-reached') return { found: false, reason: 'source-step-not-reached' };

    if (quantifier === 'count') {
      const records = read.kind === 'single' ? [read] : read.records;

      return { found: true, value: records.filter(({ values }) => values !== null).length };
    }

    // No field: the condition reads the record itself, so a record not found is a value, not a miss.
    if (fieldName === undefined) {
      if (read.kind === 'single') return { found: true, value: read.values };

      return {
        found: 'per-record',
        values: read.records.map(({ recordId, values }) => ({
          recordId,
          found: true,
          value: values,
        })),
      };
    }

    const valueOf = (values: Record<string, unknown> | null) =>
      values && fieldName in values ? { found: true, value: values[fieldName] } : { found: false };
    const recordValueOf = (values: Record<string, unknown> | null) =>
      values === null ? { found: false, recordMissing: true as const } : valueOf(values);

    if (read.kind === 'per-record') {
      return {
        found: 'per-record',
        values: read.records.map(({ recordId, values }) => ({
          recordId,
          ...recordValueOf(values),
        })),
      };
    }

    if (read.values === null) return { found: false, reason: 'record-not-found' };

    const field = valueOf(read.values);

    return field.found
      ? { found: true, value: field.value }
      : { found: false, reason: 'field-not-loaded' };
  }

  private readUserChoice(
    step: ConditionStepDefinition,
    incomingPendingData: unknown,
  ): GatewayDecision {
    const parsed = patchBodySchemas.condition!.safeParse(incomingPendingData);

    if (!parsed.success) {
      throw new StepStateError(
        `Invalid condition input: ${parsed.error.issues.map(i => i.message).join(', ')}`,
      );
    }

    const { selectedOption } = parsed.data as { selectedOption: string };

    if (!step.options.includes(selectedOption)) {
      const allowed = step.options.join(', ');
      throw new StepStateError(
        `Option "${selectedOption}" is not a valid choice (expected one of: ${allowed})`,
      );
    }

    return { selectedOption, reasoning: 'Selected by user' };
  }

  private async askAi(step: ConditionStepDefinition): Promise<GatewayDecision> {
    const tool = new DynamicStructuredTool({
      name: 'choose-gateway-option',
      description:
        'Select the option that answers the question. ' +
        'Use null if no option matches or you are uncertain. ' +
        'Explain your reasoning.',
      schema: z.object({
        reasoning: z.string().describe('The reasoning behind the choice'),
        question: z.string().describe('The question to answer by choosing an option'),
        option: z
          .enum(step.options)
          .nullable()
          .describe('The chosen option, or null if no option clearly answers the question.'),
      }),
      func: undefined,
    });

    const messages = [
      this.buildContextMessage(),
      ...(await this.buildPreviousStepsMessages()),
      new SystemMessage(GATEWAY_SYSTEM_PROMPT),
      new HumanMessage(`**Question**: ${step.prompt ?? 'Choose the most appropriate option.'}`),
    ];

    const args = await this.invokeWithTool<GatewayToolArgs>(messages, tool);

    // The enum only steers the model: tool-call args are never parsed against the schema.
    if (args.option !== null && !step.options.includes(args.option)) {
      throw new MalformedToolCallError(
        tool.name,
        `option ${JSON.stringify(args.option)} is not one of the step's options`,
      );
    }

    return { selectedOption: args.option, reasoning: args.reasoning };
  }
}
