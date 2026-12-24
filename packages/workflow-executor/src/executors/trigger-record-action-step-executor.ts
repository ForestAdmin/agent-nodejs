import type { TriggerActionOutcome } from './trigger-action-approvals';
import type { ActionForm, ActionFormField, GetActionFormQuery } from '../ports/agent-port';
import type { ExecutionContext, StepExecutionResult } from '../types/execution-context';
import type {
  ActionRef,
  AiFilledFormValue,
  FullAiFallback,
  StepExecutionData,
  TriggerRecordActionStepExecutionData,
} from '../types/step-execution-data';
import type { ActionSchema, CollectionSchema, RecordRef } from '../types/validated/collection';
import type { TriggerActionStepDefinition } from '../types/validated/step-definition';

import { DynamicStructuredTool, HumanMessage, SystemMessage } from '@forestadmin/ai-proxy';
import { z } from 'zod';

import {
  ActionFormValidationError,
  ActionNotFoundError,
  ActionRequiresApprovalError,
  ApprovalBranchesMissingError,
  ApprovalRequestUntrackedError,
  ConfirmedRecordsMismatchError,
  NoActionsError,
  PinnedArgNotFoundError,
  StepStateError,
} from '../errors';
import { GUIDANCE_HTML_RULE } from './guidance-html-tags';
import RecordStepExecutor from './record-step-executor';
import TriggerActionApprovals from './trigger-action-approvals';
import fillFormWithAi from './trigger-action-form-fill';
import { serializeRecordId } from '../record-id';
import { StepExecutionMode } from '../types/validated/step-definition';

const TRIGGER_ACTION_SYSTEM_PROMPT = `You are an AI agent triggering an action on a record based on a user request.
Select the action to trigger.

Important rules:
- Be precise: only trigger the action directly relevant to the request.
- Final answer is definitive, you won't receive any other input from the user.
- Do not refer to yourself as "I" in the response, use a passive formulation instead.`;

const FILL_FORM_SYSTEM_PROMPT = `You are filling out an action form using the user's request and the data available in the workflow context.

Important rules:
- The request is an explicit instruction. When it states a value for a field (e.g. "set the price to 35"), use that exact value — following an explicit instruction is NOT guessing.
- Otherwise, fill a field only when the workflow context gives you the value with confidence.
- A field's "current" value is just its existing default; override it when the request asks you to.
- If neither the request nor the workflow context gives you a field's value, LEAVE IT OUT — never guess or assume.
- This applies to required fields too: a required field you leave out is completed by a human reviewer.
- Never send a placeholder such as "<UNKNOWN>" or "TBD" — leave the field out instead.
- For Enum fields, use exactly one of the allowed values, otherwise leave the field out.
- Do not invent identifiers, dates, amounts, or file contents that are absent from both the request and the context.
- A field marked "rich text" takes HTML. ${GUIDANCE_HTML_RULE} Never use markdown.
- When a rich text field's value comes from a previous step written in HTML, keep its HTML as written.
- Any other text field takes plain text: never write an HTML tag in it. When its value comes from a previous step written in HTML, keep the text and drop the tags.`;

interface ActionTarget extends ActionRef {
  selectedRecordRef: RecordRef;
  // Every record of the Multiple step the action runs once on, selectedRecordRef the first.
  selectedRecordRefs?: RecordRef[];
  isGlobal?: boolean;
  approvalMessage?: string;
}

// The records the action runs on, and the form and execute queries name them by.
function recordIdsOf(target: ActionTarget): Pick<GetActionFormQuery, 'id' | 'ids'> {
  // Global actions run on no record — building the form against one yields the wrong
  // record-scoped defaults/dynamic fields, and links the approval to a record.
  if (target.isGlobal) return {};
  if (target.selectedRecordRefs) return { ids: target.selectedRecordRefs.map(r => r.recordId) };

  return { id: target.selectedRecordRef.recordId };
}

// The records a Bulk action runs once on: the Multiple step's, read once by the factory.
export interface AllRecordsSource {
  records: RecordRef[];
}

// A once-on-all step is one whose row carries the records it runs on: the factory routes a started
// step on this, so every save of the executor goes through `saveRow`, which writes them.
export function runsOnAllRecords(row: StepExecutionData): boolean {
  return 'selectedRecordRefs' in row;
}

function labelsOf(
  fields: ActionFormField[],
  values: Record<string, unknown>,
): Record<string, string> | undefined {
  const labelled = fields.filter(
    ({ name, label }) => label && Object.prototype.hasOwnProperty.call(values, name),
  );

  return labelled.length
    ? Object.fromEntries(labelled.map(({ name, label }) => [name, label as string]))
    : undefined;
}

function withFieldLabels(result: unknown, fieldLabels?: Record<string, string>): unknown {
  if (!fieldLabels) return result;
  if (result === undefined || result === null) return { fieldLabels };
  if (typeof result !== 'object' || Array.isArray(result)) return result;
  // Spreading a file's Buffer makes one key per byte and throws past some 10 MB: spread its JSON form.
  if (Buffer.isBuffer(result)) return { ...result.toJSON(), fieldLabels };

  return { ...result, fieldLabels };
}

function sameRecords(refs: RecordRef[], recordIds: string[]): boolean {
  const listed = new Set(refs.map(ref => serializeRecordId(ref.recordId)));
  const confirmed = new Set(recordIds);

  return (
    confirmed.size === recordIds.length &&
    confirmed.size === listed.size &&
    recordIds.every(id => listed.has(id))
  );
}

export default class TriggerRecordActionStepExecutor extends RecordStepExecutor<TriggerActionStepDefinition> {
  // The Multiple step's records a Bulk action runs once on, when the factory chose that.
  private readonly allRecordsSource?: AllRecordsSource;

  constructor(
    context: ExecutionContext<TriggerActionStepDefinition>,
    allRecordsSource?: AllRecordsSource,
  ) {
    super(context);
    this.allRecordsSource = allRecordsSource;
  }

  private readonly approvals = new TriggerActionApprovals(this.context, outcome =>
    this.buildOutcomeResult(outcome),
  );

  // The approval fields live here, off the shared record builder; super spreads them onto the outcome.
  protected override buildOutcomeResult(outcome: TriggerActionOutcome): StepExecutionResult {
    return super.buildOutcomeResult(outcome);
  }

  protected override async declineConfirmation(
    execution: TriggerRecordActionStepExecutionData,
  ): Promise<StepExecutionResult> {
    if (!this.approvals.hasOutcomes) return super.declineConfirmation(execution);

    return this.approvals.decline(execution);
  }

  protected override async checkIdempotency(): Promise<StepExecutionResult | null> {
    const existing = await this.findPendingExecution<TriggerRecordActionStepExecutionData>(
      'trigger-action',
    );

    if (existing?.idempotencyPhase === 'done') {
      const result = existing.executionResult;
      const isPendingApproval =
        result && !('skipped' in result) && result.submissionOutcome === 'pending-approval';
      const approvalRequest = isPendingApproval ? result.approvalRequest : undefined;

      if (isPendingApproval) {
        if (!approvalRequest) {
          this.context.logger(
            'Warn',
            'Replayed a pending-approval step with no approval id; no deep-link available.',
            { stepIndex: this.context.stepIndex, renderingId: this.context.user.renderingId },
          );
        }

        const ranAction = {
          selectedRecordRef: existing.selectedRecordRef,
          ...(existing.selectedRecordRefs && { selectedRecordRefs: existing.selectedRecordRefs }),
          actionName: existing.executionParams?.name ?? existing.pendingData?.name ?? 'unknown',
        };

        return this.approvals.settle(approvalRequest, ranAction, existing);
      }

      if (result && !('skipped' in result)) return this.approvals.executedResult();

      return this.buildOutcomeResult({ status: 'success' });
    }

    if (existing?.idempotencyPhase === 'executing') {
      throw new StepStateError('Step execution was interrupted. Please retry the step manually.');
    }

    return null;
  }

  protected async doExecute(): Promise<StepExecutionResult> {
    // Branch A -- Re-entry after pending execution found in RunStore
    const pending = await this.patchAndReloadPendingData<TriggerRecordActionStepExecutionData>(
      this.context.incomingPendingData,
    );

    if (pending) {
      return this.handleConfirmationFlow<TriggerRecordActionStepExecutionData>(
        pending,
        async exec => {
          const { selectedRecordRef, selectedRecordRefs, pendingData, userConfirmation } = exec;

          // The frontend executes the action natively and posts the result back. A confirmed step
          // must carry an actionResult — UNLESS the submission only created an approval request
          // (pending-approval), in which case no result exists yet.
          const isPendingApproval = userConfirmation?.submissionOutcome === 'pending-approval';

          if (
            !pendingData ||
            !userConfirmation ||
            (!('actionResult' in userConfirmation) && !isPendingApproval)
          ) {
            throw new StepStateError(
              `Frontend confirmed action but did not provide actionResult ` +
                `(run "${this.context.runId}", step ${this.context.stepIndex})`,
            );
          }

          // A confirmation names its records only on a step run once on all, and then names them
          // all: one naming none ran the action on one record, and records named on a step run
          // per record mean the front ran it on several.
          const confirmedIds = userConfirmation.recordIds;

          if (
            selectedRecordRefs
              ? !sameRecords(selectedRecordRefs, confirmedIds ?? [])
              : confirmedIds !== undefined
          ) {
            throw new ConfirmedRecordsMismatchError(
              this.context.runId,
              this.context.stepIndex,
              isPendingApproval ? userConfirmation.approvalRequest?.id : undefined,
            );
          }

          const target: ActionTarget = {
            selectedRecordRef,
            ...(selectedRecordRefs && { selectedRecordRefs }),
            displayName: pendingData.displayName,
            name: pendingData.name,
          };

          return this.saveFrontendResult(target, exec);
        },
      );
    }

    // Branches B & C -- First call
    return this.handleFirstCall();
  }

  private async handleFirstCall(): Promise<StepExecutionResult> {
    const { stepDefinition: step } = this.context;
    const { preRecordedArgs } = step;

    // "On record" pins the source by stable step id (revise-safe); legacy steps without it fall
    // back to AI record selection among the available source records.
    const selectedRecordRefs = this.allRecordsSource?.records;
    let selectedRecordRef: RecordRef;

    if (selectedRecordRefs) {
      [selectedRecordRef] = selectedRecordRefs;
    } else if (preRecordedArgs?.selectedRecordStepId !== undefined) {
      selectedRecordRef = await this.resolveSourceRecordRef(
        preRecordedArgs.selectedRecordStepId,
        preRecordedArgs.relationPath,
      );
    } else {
      selectedRecordRef = await this.resolveRecordRef(step.prompt, { writes: true });
    }

    const schema = await this.getCollectionSchema(selectedRecordRef.collectionName);
    const recordedAction = preRecordedArgs?.actionName;
    const selection =
      recordedAction !== undefined
        ? { actionName: recordedAction }
        : await this.selectAction(schema, step.prompt);
    const { actionName } = selection;
    const action = this.findActionByTechnicalName(schema, actionName);

    if (!action) {
      // A pinned action that stopped resolving is a workflow edit -- an admin renamed or removed it.
      // Only a name the AI chose can be reached by rephrasing the prompt.
      throw recordedAction !== undefined
        ? new PinnedArgNotFoundError('action', actionName, schema.collectionName)
        : new ActionNotFoundError(actionName, schema.collectionName);
    }

    const approvalMessage = ('reasoning' in selection && selection.reasoning) || step.prompt;

    const target: ActionTarget = {
      selectedRecordRef,
      ...(selectedRecordRefs && { selectedRecordRefs }),
      displayName: action.displayName,
      name: action.name,
      isGlobal: action.type === 'global',
      ...(approvalMessage && { approvalMessage }),
    };

    const form = await this.context.agent.getActionForm({
      collection: selectedRecordRef.collectionName,
      action: target.name,
      ...recordIdsOf(target),
    });
    const hasForm = form.fields.length > 0;

    // Formless: Full AI executes directly, else pause for the user.
    if (!hasForm) {
      return step.executionType === StepExecutionMode.FullyAutomated
        ? this.executeOnExecutor(target)
        : this.pauseForConfirmation(target);
    }

    // Manual: pause with the native form, NO AI pre-fill.
    if (step.executionType === StepExecutionMode.Manual) {
      return this.pauseForConfirmation(target, { fields: form.fields, aiFilledValues: [] });
    }

    // AI-assisted + Full AI share the same fill loop; only the exit differs.
    const { aiFilledValues, form: filledForm } = await fillFormWithAi(
      form,
      currentForm => this.askAiToFillForm(currentForm, target),
      values =>
        this.context.agent.getActionForm({
          collection: target.selectedRecordRef.collectionName,
          action: target.name,
          ...recordIdsOf(target),
          values,
        }),
      this.context.logger,
      this.logCtx,
    );
    const reviewState = { fields: filledForm.fields, aiFilledValues };

    // AI-assisted: pause for the user to review/edit/submit natively.
    if (step.executionType !== StepExecutionMode.FullyAutomated) {
      return this.pauseForConfirmation(target, reviewState);
    }

    // Full AI: submit if all required fields are filled, else fallback (pause) with what was filled.
    // A value still invalid goes to the execute, whose refusal pauses the step as backend-refused.
    if (filledForm.requiredFields.length > 0) {
      this.context.logger('Info', 'Full AI left required fields empty', {
        ...this.logCtx,
        requiredFields: filledForm.requiredFields,
      });

      return this.pauseForConfirmation(target, reviewState, { reason: 'required-fields-missing' });
    }

    const values = Object.fromEntries(aiFilledValues.map(v => [v.field, v.value]));

    try {
      return await this.executeOnExecutor(target, {
        values,
        aiFilledValues,
        fieldLabels: labelsOf(filledForm.fields, values),
      });
    } catch (error) {
      // Validation rejection or an approval-gated action → not a hard failure: pause as
      // AI-assisted so a human can finish/submit natively. Plain permission 403, infra errors,
      // etc. propagate as a real step error (a reviewing human couldn't fix those).
      if (error instanceof ActionFormValidationError) {
        this.context.logger('Warn', error.message, this.logCtx);

        return this.pauseForConfirmation(target, reviewState, {
          reason: 'backend-refused',
          ...(error.backendMessage && { backendMessage: error.backendMessage }),
        });
      }

      if (error instanceof ActionRequiresApprovalError) {
        this.context.logger('Warn', error.message, this.logCtx);

        return this.pauseForConfirmation(target, reviewState, { reason: 'approval-required' });
      }

      throw error;
    }
  }

  // Pause the step awaiting user confirmation. For form-bearing actions, `form` carries the native
  // form fields + the ordered AI prefill the front replays sequentially.
  private async pauseForConfirmation(
    target: ActionTarget,
    form?: { fields: ActionFormField[]; aiFilledValues: AiFilledFormValue[] },
    fullAiFallback?: FullAiFallback,
  ): Promise<StepExecutionResult> {
    await this.saveRow({
      type: 'trigger-action',
      stepIndex: this.context.stepIndex,
      pendingData: {
        displayName: target.displayName,
        name: target.name,
        ...(form && { form }),
        ...(fullAiFallback && { fullAiFallback }),
      },
      selectedRecordRef: target.selectedRecordRef,
    });

    return this.buildOutcomeResult({ status: 'awaiting-input' });
  }

  // One AI fill pass: present the current form fields and ask the AI for values it's confident
  // about. The strict leave-empty rule (never guess) lives in the prompt + tool description.
  private async askAiToFillForm(
    form: ActionForm,
    target: ActionTarget,
  ): Promise<Record<string, unknown>> {
    const { stepDefinition: step } = this.context;
    const fieldLines = form.fields
      .map(field => {
        const attributes = [
          field.type,
          field.isRichText && 'rich text',
          field.isRequired && 'required',
        ]
          .filter(Boolean)
          .join(', ');
        const parts = [`- ${field.name} (${attributes})`];
        if (field.description) parts.push(`hint: ${field.description}`);
        if (field.enumValues?.length) parts.push(`allowed: ${field.enumValues.join(', ')}`);

        if (field.allowedValues?.length) {
          parts.push(
            `allowed: ${field.allowedValues
              .map(o => (String(o.value) === o.label ? String(o.value) : `${o.value} (${o.label})`))
              .join(', ')}`,
          );
        }

        if (field.value !== undefined && field.value !== null) {
          parts.push(`current: ${JSON.stringify(field.value)}`);
        }

        const invalid = form.invalidValues.find(({ field: name }) => name === field.name);
        if (invalid) parts.push(`invalid: expected ${invalid.expected}`);

        return parts.join(' — ');
      })
      .join('\n');

    const tool = new DynamicStructuredTool({
      name: 'fill_action_form',
      description:
        'Provide values for the action form fields you have enough context to fill. ' +
        'Return a `values` object keyed by field name. Leave a field OUT entirely if you are ' +
        'not sure — never guess or assume, and never send a placeholder; a required field left ' +
        'out is completed by a human reviewer. For single-choice fields (Enum/dropdown/radio) submit ' +
        'exactly one of the allowed values; for multi-select fields (checkboxes / list types) ' +
        'submit an array of allowed values. Submit the value, not the label.',
      schema: z.object({
        values: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Field name → value, only for fields you are confident about.'),
      }),
      func: undefined,
    });

    const contextMessage = this.buildContextMessage();
    const previousStepsMessages = await this.buildPreviousStepsMessages();
    const { selectedRecordRefs } = target;
    const messages = [
      contextMessage,
      ...previousStepsMessages,
      new SystemMessage(FILL_FORM_SYSTEM_PROMPT),
      // One submission covers every record: a value read from one of them would apply to all.
      ...(selectedRecordRefs
        ? [
            new SystemMessage(
              `This action runs once on ${selectedRecordRefs.length} records of ` +
                `${target.selectedRecordRef.collectionName} together. Fill only values that hold ` +
                'for all of them, never one specific to a single record.',
            ),
          ]
        : []),
      new SystemMessage(`Action form fields:\n${fieldLines}`),
      new HumanMessage(`**Request**: ${step.prompt ?? 'Fill the action form.'}`),
    ];

    // Debug: AI form inputs (request, fields, context); logged before the call to trace mis-fills.
    this.context.logger('Debug', 'AI form-fill: context', {
      ...this.logCtx,
      request: step.prompt ?? null,
      fields: form.fields.map(field => ({
        name: field.name,
        type: field.type,
        required: field.isRequired,
        current: field.value,
        ...(field.enumValues?.length ? { allowed: field.enumValues } : {}),
        ...(field.allowedValues?.length ? { allowed: field.allowedValues } : {}),
        ...(field.description ? { hint: field.description } : {}),
      })),
      workflowContext: [contextMessage, ...previousStepsMessages].map(message => message.content),
    });

    const { values } = await this.invokeWithTool<{ values?: Record<string, unknown> }>(
      messages,
      tool,
    );

    this.context.logger('Debug', 'AI form-fill: values returned by the AI', {
      ...this.logCtx,
      values: values ?? {},
    });

    return values ?? {};
  }

  /** Branch B — executor runs the action via the audited agent, then persists the result. */
  private async executeOnExecutor(
    target: ActionTarget,
    // Form submission (Full AI): the AI-filled values to submit + the ordered prefill for
    // the audit trail. Omitted for a formless action (executor just triggers it).
    form?: {
      values: Record<string, unknown>;
      aiFilledValues: AiFilledFormValue[];
      fieldLabels?: Record<string, string>;
    },
  ): Promise<StepExecutionResult> {
    const { selectedRecordRef, selectedRecordRefs, displayName, name } = target;
    const allRecords = selectedRecordRefs && { selectedRecordRefs };

    const outcome = await this.context.agent
      .executeAction(
        {
          collection: selectedRecordRef.collectionName,
          action: name,
          ...recordIdsOf(target),
          ...(form && { values: form.values }),
          ...(target.approvalMessage && { approvalMessage: target.approvalMessage }),
          // A request filed here would stay open with no run to follow its review.
          ...(this.approvals.refuses && { skipApprovalRequest: true }),
        },
        {
          beforeCall: () =>
            this.saveRow({
              type: 'trigger-action',
              stepIndex: this.context.stepIndex,
              executionParams: { displayName, name },
              selectedRecordRef,
              idempotencyPhase: 'executing',
            }),
        },
      )
      .catch(async error => {
        if (!(error instanceof ActionRequiresApprovalError && this.approvals.refuses)) throw error;

        await this.clearRefusedExecution();
        throw new ApprovalBranchesMissingError(name);
      });

    const submission = form && {
      submittedBy: 'ai' as const,
      submittedValues: form.values,
      ...(form.aiFilledValues.length && { aiFilledValues: form.aiFilledValues }),
    };

    if ('approvalRequested' in outcome) {
      if (!outcome.approvalRequest) {
        // The approval exists server-side but no id came back — the step still succeeds, but
        // there's no deep-link to surface. Log it so the missing link isn't a silent mystery.
        this.context.logger(
          'Warn',
          'Approval request created but the server returned no id; the step has no approval deep-link.',
          {
            collectionName: selectedRecordRef.collectionName,
            actionName: name,
            renderingId: this.context.user.renderingId,
          },
        );
      }

      await this.saveRow({
        type: 'trigger-action',
        stepIndex: this.context.stepIndex,
        executionParams: { displayName, name },
        executionResult: {
          success: true,
          submissionOutcome: 'pending-approval',
          ...(submission || { submittedBy: 'ai' as const }),
          ...(form?.fieldLabels && { actionResult: { fieldLabels: form.fieldLabels } }),
          ...(outcome.approvalRequest && { approvalRequest: outcome.approvalRequest }),
        },
        selectedRecordRef,
        idempotencyPhase: 'done',
      });

      return this.approvals.settle(outcome.approvalRequest, {
        selectedRecordRef,
        ...allRecords,
        actionName: name,
      });
    }

    await this.saveRow({
      type: 'trigger-action',
      stepIndex: this.context.stepIndex,
      executionParams: { displayName, name },
      executionResult: {
        success: true,
        actionResult: withFieldLabels(outcome.result, form?.fieldLabels),
        // Form-bearing Full AI: record what the executor submitted.
        ...(submission && { submissionOutcome: 'executed', ...submission }),
      },
      selectedRecordRef,
      idempotencyPhase: 'done',
    });

    return this.approvals.executedResult();
  }

  // Nothing ran, so the `executing` record beforeCall wrote must not make a re-dispatch read the
  // step as interrupted. Failing to clear it must not hide the configuration error either.
  private async clearRefusedExecution(): Promise<void> {
    try {
      await this.context.runStore.deleteStepExecution(this.context.runId, this.context.stepIndex);
    } catch (error) {
      this.context.logger('Warn', 'Could not clear the refused step execution', {
        ...this.logCtx,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Branch A — the frontend executed the action natively; the executor persists what it reported.
   * Records the submission outcome (executed vs pending-approval), the submitted values, and the
   * AI prefill (from the stored pending payload) for the audit trail / downstream-AI context.
   */
  private async saveFrontendResult(
    target: ActionTarget,
    existingExecution: TriggerRecordActionStepExecutionData,
  ): Promise<StepExecutionResult> {
    const { selectedRecordRef, selectedRecordRefs, displayName, name } = target;
    const confirmation = existingExecution.userConfirmation;
    const submissionOutcome = confirmation?.submissionOutcome ?? 'executed';
    const approvalRequest = confirmation?.approvalRequest;
    const aiFilledValues = existingExecution.pendingData?.form?.aiFilledValues;
    const reportedLabels = (confirmation?.actionResult as { fieldLabels?: unknown } | undefined)
      ?.fieldLabels;
    const pausesOnApproval = this.approvals.hasOutcomes && submissionOutcome === 'pending-approval';

    if (pausesOnApproval && !approvalRequest) throw new ApprovalRequestUntrackedError(name);

    await this.saveRow({
      ...existingExecution,
      type: 'trigger-action',
      stepIndex: this.context.stepIndex,
      executionParams: { displayName, name },
      executionResult: {
        success: true,
        ...(submissionOutcome === 'executed' && { actionResult: confirmation?.actionResult }),
        // A submission that only created an approval request has no result, at most the labels.
        ...(submissionOutcome === 'pending-approval' &&
          reportedLabels && { actionResult: { fieldLabels: reportedLabels } }),
        submissionOutcome,
        // AI-assisted = the human submitted natively (audit).
        submittedBy: 'user',
        ...(approvalRequest && { approvalRequest }),
        ...(confirmation?.submittedValues && { submittedValues: confirmation.submittedValues }),
        ...(aiFilledValues?.length && { aiFilledValues }),
      },
      selectedRecordRef,
      // The submission happened in the front: a re-dispatch replays this record (and, on a step
      // with approval outcomes, its review) instead of going through the confirmation again.
      idempotencyPhase: 'done',
    });

    if (submissionOutcome === 'pending-approval') {
      return this.approvals.settle(approvalRequest, {
        selectedRecordRef,
        ...(selectedRecordRefs && { selectedRecordRefs }),
        actionName: name,
      });
    }

    return this.approvals.executedResult();
  }

  // Every row this executor saves: a once-on-all step's carries its records, so a re-dispatch
  // routes it the way it started (`runsOnAllRecords`).
  private saveRow(row: TriggerRecordActionStepExecutionData): Promise<void> {
    return this.context.runStore.saveStepExecution(this.context.runId, {
      ...row,
      ...(this.allRecordsSource && { selectedRecordRefs: this.allRecordsSource.records }),
    });
  }

  private async selectAction(
    schema: CollectionSchema,
    prompt: string | undefined,
  ): Promise<{ actionName: string; reasoning?: string }> {
    const tool = this.buildSelectActionTool(schema);
    const messages = [
      this.buildContextMessage(),
      ...(await this.buildPreviousStepsMessages()),
      new SystemMessage(TRIGGER_ACTION_SYSTEM_PROMPT),
      new SystemMessage(
        `The selected record belongs to the "${schema.collectionDisplayName}" collection.`,
      ),
      new HumanMessage(`**Request**: ${prompt ?? 'Trigger the relevant action.'}`),
    ];

    const { actionName, reasoning } = await this.invokeWithTool<{
      actionName: string;
      reasoning: string;
    }>(messages, tool);

    return { actionName: this.findAction(schema, actionName)?.name ?? actionName, reasoning };
  }

  private buildSelectActionTool(schema: CollectionSchema): DynamicStructuredTool {
    if (schema.actions.length === 0) {
      throw new NoActionsError(schema.collectionName);
    }

    const displayNames = schema.actions.map(a => a.displayName) as [string, ...string[]];
    const technicalNames = schema.actions
      .map(a => `${a.displayName} (technical name: ${a.name})`)
      .join(', ');

    return new DynamicStructuredTool({
      name: 'select-action',
      description: 'Select the action to trigger on the record.',
      schema: z.object({
        actionName: z
          .enum(displayNames)
          .describe(`The name of the action to trigger. Available: ${technicalNames}`),
        reasoning: z.string().describe('Why this action was chosen'),
      }),
      func: undefined,
    });
  }

  private findActionByTechnicalName(
    schema: CollectionSchema,
    name: string,
  ): ActionSchema | undefined {
    return schema.actions.find(a => a.name === name);
  }

  private findAction(schema: CollectionSchema, name: string): ActionSchema | undefined {
    return (
      schema.actions.find(a => a.displayName === name) ?? schema.actions.find(a => a.name === name)
    );
  }
}
