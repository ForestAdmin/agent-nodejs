import type { InvalidActionValue } from './action-values-check';
import type { PlainField } from './types';

import expectedValueOf from './action-values-check';
import { FILE_PICKER_WIDGET } from './field-getter';
import { ActionValuesNotExecutableError } from '../errors';
import { isEnumFieldType } from '../schema/field-type';

export type AllowedValue = { value: string | number | null; label: string };

export type ActionFormFieldDescription = {
  name: string;
  label?: string;
  type: PlainField['type'];
  effectiveType: string;
  value: unknown;
  isRequired: boolean;
  description?: string;
  widget?: string;
  searchType?: 'dynamic';
  enumValues?: string[] | null;
  allowedValues?: AllowedValue[];
  maxSizeMb?: number;
  extensions?: string[];
  maxCount?: number;
};

export type ActionFormDescription = {
  fields: ActionFormFieldDescription[];
  requiredFields: string[];
  invalidValues: InvalidActionValue[];
  canExecute: boolean;
};

export interface DescribableField {
  getName(): string;
  getType(): PlainField['type'];
  getEffectiveTypeName(): string;
  getValue(): unknown;
  isRequired(): boolean | undefined;
  getPlainField(): Partial<PlainField> | undefined;
  getMultipleChoiceField(): { getOptions(): unknown[] | null | undefined };
  getReference?(): string | null | undefined;
}

export interface DescribableForm {
  getFields(): DescribableField[];
  getEnumField(name: string): { getOptions(): string[] | null | undefined };
}

function toAllowedValue(option: unknown): AllowedValue {
  if (option !== null && typeof option === 'object') {
    const { value, label } = option as AllowedValue;

    return { value, label };
  }

  return { value: option as string | number, label: String(option) };
}

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && value > 0;
}

function isExtensionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string');
}

/** The agent sends null for a limit left unset, and some send 0 or an empty list: all mean none. */
function filePickerLimits(
  effectiveType: string,
  widgetEdit: PlainField['widgetEdit'],
): Pick<ActionFormFieldDescription, 'maxSizeMb' | 'extensions' | 'maxCount'> {
  const isFileField = ['File', 'FileList'].includes(effectiveType);

  if (!isFileField || widgetEdit?.name !== FILE_PICKER_WIDGET) return {};

  const { filesSizeLimit, filesExtensions, filesCountLimit } = widgetEdit.parameters ?? {};

  return {
    ...(isLimit(filesSizeLimit) ? { maxSizeMb: filesSizeLimit } : {}),
    ...(isExtensionList(filesExtensions) ? { extensions: filesExtensions } : {}),
    ...(isLimit(filesCountLimit) ? { maxCount: filesCountLimit } : {}),
  };
}

function describeField(
  form: DescribableForm,
  field: DescribableField,
  value: unknown,
): ActionFormFieldDescription {
  const plainField = field.getPlainField();
  const effectiveType = field.getEffectiveTypeName();
  const widget = plainField?.widgetEdit?.name;
  const isDynamicSearch = plainField?.widgetEdit?.parameters?.searchType === 'dynamic';
  const description: ActionFormFieldDescription = {
    name: field.getName(),
    ...(plainField?.label ? { label: plainField.label } : {}),
    type: field.getType(),
    effectiveType,
    value,
    isRequired: field.isRequired() ?? false,
    ...(plainField?.description ? { description: plainField.description } : {}),
    ...(widget ? { widget } : {}),
    ...(isDynamicSearch ? { searchType: 'dynamic' as const } : {}),
    ...filePickerLimits(effectiveType, plainField?.widgetEdit),
  };

  if (isEnumFieldType(field.getType())) {
    return { ...description, enumValues: form.getEnumField(field.getName()).getOptions() ?? null };
  }

  const options = field.getMultipleChoiceField().getOptions();

  return options?.length
    ? { ...description, allowedValues: options.map(toAllowedValue) }
    : description;
}

export default function describeActionForm(
  form: DescribableForm,
  valueOverrides: Record<string, unknown> = {},
): ActionFormDescription {
  // Own properties only: the overrides are keyed by caller-sent names, and a field named `toString`
  // would otherwise read as filled by a function.
  const valueOf = (field: DescribableField) =>
    Object.prototype.hasOwnProperty.call(valueOverrides, field.getName())
      ? valueOverrides[field.getName()]
      : field.getValue();

  const fields = form.getFields().map(field => describeField(form, field, valueOf(field)));
  const requiredFields = fields
    .filter(field => field.isRequired && (field.value === undefined || field.value === null))
    .map(field => field.name);
  const invalidValues = form.getFields().flatMap(field => {
    const expected = expectedValueOf(form, field, valueOf(field));

    return expected ? [{ field: field.getName(), expected }] : [];
  });

  return {
    fields,
    requiredFields,
    invalidValues,
    canExecute: requiredFields.length === 0 && invalidValues.length === 0,
  };
}

export function assertActionValuesExecutable(form: DescribableForm): void {
  const { requiredFields, invalidValues } = describeActionForm(form);

  if (requiredFields.length > 0 || invalidValues.length > 0) {
    throw new ActionValuesNotExecutableError(requiredFields, invalidValues);
  }
}
