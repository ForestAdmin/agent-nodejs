import type { ActionForm } from './agent-action-client';
import type { Logger } from '../ports/logger-port';
import type { ActionFormDescription } from '@forestadmin/agent-client';
import type { ForestServerActionFormLayoutElement } from '@forestadmin/forestadmin-client';

import { sanitizeActionLayout } from './sanitize-action-html';

export interface ActionFormFieldResponse {
  name: string;
  /**
   * As the agent sent it, so a list type is `['String']` rather than `'StringList'`. Only a v1 file
   * input differs: the agent declares it as a String, and it is given as a File.
   */
  type: string | [string];
  value: unknown;
  isRequired: boolean;
  enumValues?: string[] | null;
  /** The Forest label of each `enumValues` entry, in the same order: static String dropdowns only. */
  enumLabels?: string[];
  /** What the customer set on the file picker of a File or FileList field, absent when unset. */
  maxSizeMb?: number;
  extensions?: string[];
  maxCount?: number;
}

export interface ActionFormResponse {
  fields: ActionFormFieldResponse[];
  canExecute: boolean;
  requiredFields: string[];
  invalidValues: { field: string; expected: string }[];
  skippedFields: string[];
  layout: ForestServerActionFormLayoutElement[];
}

type FieldDescription = ActionFormDescription['fields'][number];

const DROPDOWN_WIDGET = 'dropdown';

type FieldChoices = Pick<ActionFormFieldResponse, 'enumValues' | 'enumLabels'>;

/** A String dropdown with static options is a closed list: its option values travel as an Enum's. */
function staticDropdownChoices(field: FieldDescription): FieldChoices {
  if (field.type !== 'String' || field.widget !== DROPDOWN_WIDGET || field.searchType) return {};

  const options = (field.allowedValues ?? []).filter(
    (option): option is { value: string; label: string } => typeof option.value === 'string',
  );

  if (!options.length) return {};

  return {
    enumValues: options.map(({ value }) => value),
    enumLabels: options.map(({ label }) => label),
  };
}

function choicesOf(field: FieldDescription): FieldChoices {
  return field.enumValues !== undefined
    ? { enumValues: field.enumValues }
    : staticDropdownChoices(field);
}

function typeOf({ type, effectiveType }: FieldDescription): FieldDescription['type'] {
  if (effectiveType === 'File') return 'File';
  if (effectiveType === 'FileList') return ['File'];

  return type;
}

export function mapActionForm(
  action: ActionForm,
  skippedFields: string[],
  layout: ForestServerActionFormLayoutElement[],
  logger: Logger,
): ActionFormResponse {
  const { fields, requiredFields, invalidValues, canExecute } = action.describeForm();

  return {
    fields: fields.map(field => {
      const { name, value, isRequired, maxSizeMb, extensions, maxCount } = field;

      return {
        name,
        type: typeOf(field),
        value,
        isRequired,
        ...choicesOf(field),
        maxSizeMb,
        extensions,
        maxCount,
      };
    }),
    canExecute,
    requiredFields,
    invalidValues,
    skippedFields,
    layout: sanitizeActionLayout(layout, logger),
  };
}
