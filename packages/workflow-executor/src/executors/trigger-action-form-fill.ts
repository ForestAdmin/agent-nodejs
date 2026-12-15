import type { ActionForm, ActionFormField } from '../ports/agent-port';
import type { Logger } from '../ports/logger-port';
import type { AiFilledFormValue } from '../types/step-execution-data';

import { isDeepStrictEqual } from 'util';

import htmlToPlainText from './html-to-plain-text';

const PLACEHOLDER_VALUE = /^<[\w\s-]+>$/;

// Models asked to leave a field out still send a token like "<UNKNOWN>"; the agent would count it
// as a value and the action would run with it.
function isPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && PLACEHOLDER_VALUE.test(value.trim());
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

// An empty list the AI sends is a deliberate answer (clear a checkbox group); one the agent sends back
// means it dropped the value.
function isEmptyValue(value: unknown): boolean {
  return isMissing(value) || (Array.isArray(value) && value.length === 0);
}

// An Enum value outside the options is rejected rather than kept: a field without a change hook
// keeps it as is, and the AI could never correct it once its options show up. Choice widgets are
// not checked, a dynamic-search dropdown only lists the current suggestions.
function isAmongOptions(field: ActionFormField, value: unknown): boolean {
  if (!field.enumValues) return true;

  const candidates = Array.isArray(value) ? value : [value];

  return candidates.every(candidate =>
    field.enumValues.some(option => String(option) === String(candidate)),
  );
}

function isPlainTextField(field: ActionFormField | undefined): boolean {
  return field?.type === 'String' && !field.isRichText;
}

// Shared AI form-fill loop (reused by Full AI). Iteratively asks the AI to
// fill the fields it has context for (leave-empty-if-unsure), re-applying after each pass so
// change hooks reveal dependent fields. Bounded by max iterations + no-progress detection so an
// oscillating dynamic form can't loop forever. Returns the values in fill order + the final form.
export default async function fillFormWithAi(
  initialForm: ActionForm,
  askAi: (form: ActionForm) => Promise<Record<string, unknown>>,
  reapply: (values: Record<string, unknown>) => Promise<ActionForm>,
  logger: Logger,
  logCtx: Record<string, unknown>,
): Promise<{ aiFilledValues: AiFilledFormValue[]; form: ActionForm }> {
  const MAX_ITERATIONS = 10;
  const accumulator: Record<string, unknown> = {};
  const ordered: AiFilledFormValue[] = [];
  const refilledFields = new Set<string>();
  let fieldsShownToAi = new Set<string>();
  let form = initialForm;
  let pass = 0;

  for (; pass < MAX_ITERATIONS; pass += 1) {
    // eslint-disable-next-line no-await-in-loop
    const aiValues = await askAi(form);
    let progressed = false;
    const formOrder = form.fields.map(f => f.name);
    // A change hook can clear a value set before the field it depends on, and the values are
    // replayed in fill order, so each pass is recorded in the form's order, not the AI's.
    const valuesInFormOrder = Object.entries(aiValues).sort(
      ([a], [b]) => formOrder.indexOf(a) - formOrder.indexOf(b),
    );

    for (const [field, aiValue] of valuesInFormOrder) {
      const formField = form.fields.find(f => f.name === field);
      const value =
        isPlainTextField(formField) && typeof aiValue === 'string'
          ? htmlToPlainText(aiValue)
          : aiValue;

      if (value !== aiValue) {
        logger('Debug', 'AI form-fill: HTML turned into text for a plain field', {
          ...logCtx,
          field,
        });
      }

      const filledByAi = Object.prototype.hasOwnProperty.call(accumulator, field);
      // The AI gets one more try on a value the form no longer holds (emptied by the agent, or out of
      // options a hook swapped); without that bound, such a hook would run the loop to the cap.
      const noLongerHeld =
        formField !== undefined &&
        (isEmptyValue(formField.value) ||
          !isAmongOptions(formField, formField.value) ||
          form.invalidValues.some(invalid => invalid.field === field));
      const reopened =
        filledByAi &&
        noLongerHeld &&
        !refilledFields.has(field) &&
        !isDeepStrictEqual(accumulator[field], value);

      if (
        !isMissing(value) &&
        !isPlaceholder(value) &&
        formField &&
        isAmongOptions(formField, value) &&
        (!filledByAi || reopened)
      ) {
        if (filledByAi) refilledFields.add(field);
        accumulator[field] = value;
        ordered.push({ field, value });
        progressed = true;
      }
    }

    // No-progress guard: the AI added nothing new this pass → it has no more context to offer.
    if (!progressed) break;

    const shownThisPass = new Set(form.fields.map(f => f.name));
    fieldsShownToAi = shownThisPass;

    // Re-apply so change hooks reveal/adjust dependent fields for the next pass.
    // eslint-disable-next-line no-await-in-loop
    form = await reapply(accumulator);

    const revealedFields = form.fields.some(f => !shownThisPass.has(f.name));
    if (form.canExecute && !revealedFields) break;
  }

  if (pass === MAX_ITERATIONS) {
    logger('Warn', 'AI form-fill stopped at the pass limit', {
      ...logCtx,
      passes: MAX_ITERATIONS,
      requiredFields: form.requiredFields,
      fieldsNeverShownToAi: form.fields
        .map(f => f.name)
        .filter(name => !fieldsShownToAi.has(name)),
    });
  }

  // Drop any value whose field no longer exists after the hooks (state drift) — fail-safe.
  const finalFieldNames = new Set(form.fields.map(f => f.name));
  const aiFilledValues = ordered.filter(v => finalFieldNames.has(v.field));

  // Debug: net retained values + whether the form can execute.
  logger('Debug', 'AI form-fill: final values', {
    ...logCtx,
    aiFilledValues,
    canExecute: form.canExecute,
  });

  return { aiFilledValues, form };
}
