import { z } from 'zod';

export enum StepType {
  Condition = 'condition',
  ReadRecord = 'read-record',
  UpdateRecord = 'update-record',
  TriggerAction = 'trigger-action',
  LoadRelatedRecord = 'load-related-record',
  Mcp = 'mcp',
  Guidance = 'guidance',
}

/**
 * Domain enum for how a step is executed. Decoupled from the server contract
 * (`ServerStepExecutionTypeEnum`) — `step-definition-mapper.ts` is the single translation point.
 */
export enum StepExecutionMode {
  Manual = 'manual',
  AutomatedWithConfirmation = 'automated-with-confirmation',
  FullyAutomated = 'fully-automated',
}

// Shared fields across all step types. executionType is intentionally excluded —
// each schema declares its own valid modes (read/update/mcp normalize with .default().catch();
// condition, trigger-action, load-related-record and guidance deliberately omit .catch to fail
// loud on an unknown mode).
// The orchestrator serializes missing BPMN attributes as JSON null (DOM getAttribute), not as
// absent keys — accept both and normalize to undefined.
const optionalString = z
  .string()
  .nullish()
  .transform(value => value ?? undefined);

const sharedFields = {
  prompt: optionalString,
  aiConfigName: optionalString,
  title: optionalString,
};

// Use z.enum(EnumObject), not z.nativeEnum — the latter is deprecated in zod 4.
const { Manual, AutomatedWithConfirmation, FullyAutomated } = StepExecutionMode;

// Wire-final operator names (PRD-472 cross-repo contract). An unknown operator is rejected here,
// at the schema boundary, so a run never reaches evaluation with a comparison it cannot honor.
// The set a list view filter offers, plus the three a Task source alone takes
// (TASK_ONLY_OPERATORS): every name here has a translation in the orchestrator's parser.
export const CONDITION_OPERATORS = [
  'equal',
  'not_equal',
  'present',
  'blank',
  'greater_than',
  'less_than',
  'in',
  'not_in',
  'includes_all',
  'includes',
  'not_includes',
  'includes_any',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'i_contains',
  'before',
  'after',
  'past',
  'future',
  'today',
  'yesterday',
  'previous_x_days',
  'previous_x_days_to_date',
  'before_x_hours_ago',
  'after_x_hours_ago',
  'previous_week',
  'previous_month',
  'previous_quarter',
  'previous_year',
  'previous_week_to_date',
  'previous_month_to_date',
  'previous_quarter_to_date',
  'previous_year_to_date',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export const CONDITION_QUANTIFIERS = ['any', 'every', 'none', 'count'] as const;
export type ConditionQuantifier = (typeof CONDITION_QUANTIFIERS)[number];

const VALUE_LESS_OPERATORS: readonly ConditionOperator[] = [
  'present',
  'blank',
  'past',
  'future',
  'today',
  'yesterday',
  'previous_week',
  'previous_month',
  'previous_quarter',
  'previous_year',
  'previous_week_to_date',
  'previous_month_to_date',
  'previous_quarter_to_date',
  'previous_year_to_date',
];

export const MAX_RELATION_PATH_LENGTH = 3;

const RelationPathSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_RELATION_PATH_LENGTH)
  .optional();

export const CONDITION_SOURCE_TYPES = [
  'get-data',
  'sub-workflow',
  'record',
  'decision',
  'task',
] as const;
export type ConditionSourceType = (typeof CONDITION_SOURCE_TYPES)[number];

const CHOICE_OPERATORS: readonly ConditionOperator[] = ['equal', 'not_equal', 'in', 'not_in'];
const CHOICE_LIST_OPERATORS: readonly ConditionOperator[] = ['in', 'not_in'];

interface ChoiceSource {
  fieldName: string;
  source: string;
  choice: string;
  value: string;
  values: string;
}

// The sources whose step ends on one choice out of a known list.
const CHOICE_SOURCES: Partial<Record<ConditionSourceType, ChoiceSource>> = {
  'sub-workflow': {
    fieldName: 'end',
    source: 'a sub-workflow source',
    choice: 'a sub-workflow end',
    value: 'an end id',
    values: 'end ids',
  },
  decision: {
    fieldName: 'selectedOption',
    source: 'a decision source',
    choice: 'a selected option',
    value: 'an option',
    values: 'options',
  },
};

const isChoice = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

function checkChoiceCondition(
  condition: {
    fieldName?: string;
    operator: ConditionOperator;
    value?: unknown;
    quantifier?: ConditionQuantifier;
  },
  { fieldName, source, choice, value, values }: ChoiceSource,
  ctx: z.RefinementCtx,
): void {
  // The step is read from a single run of it: no record set to quantify over.
  if (condition.quantifier !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['quantifier'],
      message: `${choice} takes no quantifier`,
    });
  }

  if (condition.fieldName !== fieldName) {
    ctx.addIssue({
      code: 'custom',
      path: ['fieldName'],
      message: `${source} only exposes the "${fieldName}" field`,
    });
  }

  if (!CHOICE_OPERATORS.includes(condition.operator)) {
    ctx.addIssue({
      code: 'custom',
      path: ['operator'],
      message: `the "${condition.operator}" operator does not apply to ${choice}`,
    });

    return;
  }

  if (condition.value === undefined) return;

  const isList = CHOICE_LIST_OPERATORS.includes(condition.operator);
  const validValue = isList
    ? Array.isArray(condition.value) &&
      condition.value.length > 0 &&
      condition.value.every(isChoice)
    : isChoice(condition.value);

  if (!validValue) {
    ctx.addIssue({
      code: 'custom',
      path: ['value'],
      message: isList
        ? `the "${condition.operator}" operator takes a non-empty list of ${values}`
        : `the "${condition.operator}" operator takes ${value}`,
    });
  }
}

const LOADED_RECORD_OPERATORS: readonly ConditionOperator[] = ['present', 'blank'];
const RECORD_COUNT_OPERATORS: readonly ConditionOperator[] = ['equal', 'greater_than', 'less_than'];

// A record condition without a field reads the record itself: whether the step loaded one, or with
// the "count" quantifier how many it loaded.
function checkLoadedRecordCondition(
  condition: {
    sourceType?: ConditionSourceType | null;
    fieldName?: string;
    relationPath?: string[];
    operator: ConditionOperator;
    value?: unknown;
    quantifier?: ConditionQuantifier;
  },
  ctx: z.RefinementCtx,
): void {
  const addIssue = (path: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });

  if (condition.sourceType !== 'record') {
    addIssue('fieldName', 'only a record source is read without a field');

    return;
  }

  if (condition.quantifier !== 'count') {
    if (condition.quantifier !== undefined) {
      addIssue('quantifier', `a loaded record takes no "${condition.quantifier}" quantifier`);
    }

    if (!LOADED_RECORD_OPERATORS.includes(condition.operator)) {
      addIssue(
        'operator',
        `the "${condition.operator}" operator does not apply to a loaded record`,
      );
    }

    return;
  }

  if (condition.fieldName !== undefined) {
    addIssue('fieldName', 'a record count reads no field');
  }

  if (condition.relationPath !== undefined) {
    addIssue('relationPath', 'a record count follows no relation path');
  }

  if (!RECORD_COUNT_OPERATORS.includes(condition.operator)) {
    addIssue('operator', `the "${condition.operator}" operator does not apply to a record count`);

    return;
  }

  const { value } = condition;

  if (value !== undefined && !(Number.isInteger(value) && (value as number) >= 0)) {
    addIssue('value', 'a record count compares to a whole number from 0');
  }
}

const TASK_SELECTED_OPTION_FIELD_NAME = 'selectedOption';
export const TASK_SELECTED_OPTIONS_FIELD_NAME = 'selectedOptions';
const TASK_OPERATORS_BY_FIELD: ReadonlyMap<string, readonly ConditionOperator[]> = new Map([
  [TASK_SELECTED_OPTION_FIELD_NAME, ['equal', 'not_equal', 'in', 'not_in']],
  [TASK_SELECTED_OPTIONS_FIELD_NAME, ['includes', 'not_includes', 'includes_any', 'includes_all']],
]);
const TASK_LIST_OPERATORS: readonly ConditionOperator[] = [
  'in',
  'not_in',
  'includes_any',
  'includes_all',
];
const TASK_ONLY_OPERATORS: readonly ConditionOperator[] = [
  'includes',
  'not_includes',
  'includes_any',
];

const isOptionId = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

function checkTaskCondition(
  condition: {
    fieldName?: string;
    operator: ConditionOperator;
    value?: unknown;
    quantifier?: ConditionQuantifier;
  },
  ctx: z.RefinementCtx,
): void {
  const { fieldName, operator, value, quantifier } = condition;
  const addIssue = (path: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });

  if (quantifier !== undefined) addIssue('quantifier', 'a task source takes no quantifier');

  const operators = fieldName && TASK_OPERATORS_BY_FIELD.get(fieldName);

  if (!operators) {
    addIssue(
      'fieldName',
      `a task source only exposes the "${TASK_SELECTED_OPTION_FIELD_NAME}" and "${TASK_SELECTED_OPTIONS_FIELD_NAME}" fields`,
    );

    return;
  }

  if (!operators.includes(operator)) {
    addIssue(
      'operator',
      `the "${operator}" operator does not apply to the "${fieldName}" field of a task`,
    );

    return;
  }

  if (value === undefined) return;

  if (TASK_LIST_OPERATORS.includes(operator)) {
    if (!Array.isArray(value) || value.length === 0 || !value.every(isOptionId)) {
      addIssue('value', `the "${operator}" operator takes a non-empty list of option ids`);
    }
  } else if (!isOptionId(value)) {
    addIssue('value', `the "${operator}" operator takes an option id`);
  }
}

const DeterministicConditionSchema = z
  .object({
    sourceType: z
      .enum(CONDITION_SOURCE_TYPES)
      .nullish()
      .transform((value): ConditionSourceType => value ?? 'get-data'),
    /** Stable BPMN id of the upstream step whose output holds the value. */
    sourceStepId: z.string().min(1),
    /** A record source only: the to-one relations followed from the record its step names. */
    relationPath: RelationPathSchema,
    /** Absent on a record source: the condition reads the record itself. */
    fieldName: z.string().min(1).optional(),
    operator: z.enum(CONDITION_OPERATORS),
    value: z.unknown().optional(),
    /** Over which records a per-record source must match: required when it runs once per record. */
    quantifier: z.enum(CONDITION_QUANTIFIERS).optional(),
  })
  // A value-bearing operator without its value compares against `undefined`: it can never be met,
  // so the step would silently route to the fallback instead of reporting the broken config.
  .superRefine((condition, ctx) => {
    if (!VALUE_LESS_OPERATORS.includes(condition.operator) && condition.value === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: `value is required for the "${condition.operator}" operator`,
      });
    }

    const choiceSource = CHOICE_SOURCES[condition.sourceType];

    if (choiceSource) {
      checkChoiceCondition(condition, choiceSource, ctx);
    } else if (condition.sourceType === 'task') {
      checkTaskCondition(condition, ctx);
    } else if (condition.fieldName === undefined || condition.quantifier === 'count') {
      checkLoadedRecordCondition(condition, ctx);
    }

    const isFieldSource = condition.sourceType === 'get-data' || condition.sourceType === 'record';

    if (isFieldSource && TASK_ONLY_OPERATORS.includes(condition.operator)) {
      ctx.addIssue({
        code: 'custom',
        path: ['operator'],
        message: `the "${condition.operator}" operator only applies to a task source`,
      });
    }

    if (condition.relationPath !== undefined && condition.sourceType !== 'record') {
      ctx.addIssue({
        code: 'custom',
        path: ['relationPath'],
        message: 'only a record source follows a relation path',
      });
    }
  });
export type DeterministicCondition = z.infer<typeof DeterministicConditionSchema>;

const ConditionAggregatorSchema = z.enum(['and', 'or']);

export interface DeterministicConditionGroup {
  aggregator: z.infer<typeof ConditionAggregatorSchema>;
  conditions: DeterministicConditionNode[];
}
export type DeterministicConditionNode = DeterministicCondition | DeterministicConditionGroup;

const isGroupShaped = (node: unknown): boolean =>
  typeof node === 'object' && node !== null && 'aggregator' in node;

// Dispatched on shape rather than through z.union: a union failing on both branches reports a bare
// "Invalid input", hiding which field of the condition is wrong.
const DeterministicConditionNodeSchema: z.ZodType<DeterministicConditionNode> = z.lazy(() => {
  // An empty group would read as "match nothing" (or) or "match everything" (and): rejected, never
  // evaluated. No depth limit here: the orchestrator parser refuses more than 10 levels.
  const groupSchema = z.object({
    aggregator: ConditionAggregatorSchema,
    conditions: z.array(DeterministicConditionNodeSchema).min(1),
  });

  return z.unknown().transform((node, ctx): DeterministicConditionNode => {
    const schema = isGroupShaped(node) ? groupSchema : DeterministicConditionSchema;
    const result = schema.safeParse(node);
    if (result.success) return result.data;

    result.error.issues.forEach(({ path, message }) =>
      ctx.addIssue({ code: 'custom', path, message }),
    );

    return z.NEVER;
  });
});

export const isDeterministicConditionGroup = (
  node: DeterministicConditionNode,
): node is DeterministicConditionGroup => isGroupShaped(node);

const OptionConditionsSchema = z.object({
  option: z.string().min(1),
  aggregator: ConditionAggregatorSchema,
  conditions: z.array(DeterministicConditionNodeSchema).min(1),
});
export type OptionConditions = z.infer<typeof OptionConditionsSchema>;

export const ConditionStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.Condition),
  // NO `.catch` — coercing an unknown mode to FullyAutomated would turn a gateway the builder made
  // manual into an AI decision.
  executionType: z.enum([Manual, FullyAutomated]).default(FullyAutomated),
  options: z.array(z.string()).min(2),
  // A malformed config is rejected here rather than dropped, so it can never degrade to a
  // manual/AI decision.
  preRecordedArgs: z
    .object({
      optionConditions: z.array(OptionConditionsSchema).min(1),
      fallbackOption: z.string().min(1),
    })
    .optional(),
});
export type ConditionStepDefinition = z.infer<typeof ConditionStepDefinitionSchema>;

export type DeterministicConditionStep = ConditionStepDefinition &
  Required<Pick<ConditionStepDefinition, 'preRecordedArgs'>>;

// Carrying the conditions *is* the deterministic mode — no executionType says so.
export const isDeterministicConditionStep = (
  step: ConditionStepDefinition,
): step is DeterministicConditionStep => step.preRecordedArgs !== undefined;

function requireRelationPathRoot(
  args: { selectedRecordStepId?: string; relationPath?: string[] },
  ctx: z.RefinementCtx,
): void {
  if (args.relationPath !== undefined && args.selectedRecordStepId === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['relationPath'],
      message: 'a relation path needs a selectedRecordStepId to start from',
    });
  }
}

export const ReadRecordStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.ReadRecord),
  executionType: z.literal(FullyAutomated).default(FullyAutomated).catch(FullyAutomated),
  preRecordedArgs: z
    .object({
      /**
       * "On record" — the source record to read from, referenced by the stable BPMN step id of the
       * previous Load Related Record step that loaded it, or WORKFLOW_START_STEP_ID for the trigger
       * record. Stable across revisions, unlike the runtime stepIndex.
       */
      selectedRecordStepId: z.string().optional(),
      relationPath: RelationPathSchema,
      // Legacy runtime index; superseded by selectedRecordStepId. Kept for back-compat.
      selectedRecordStepIndex: z.number().int().optional(),
      /** Technical names of the fields to read */
      fieldNames: z.array(z.string()).optional(),
    })
    .superRefine(requireRelationPathRoot)
    .optional(),
});
export type ReadRecordStepDefinition = z.infer<typeof ReadRecordStepDefinitionSchema>;

export const UpdateRecordStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.UpdateRecord),
  executionType: z
    .enum([AutomatedWithConfirmation, FullyAutomated])
    .default(AutomatedWithConfirmation)
    .catch(AutomatedWithConfirmation),
  preRecordedArgs: z
    .object({
      /**
       * "From record" — the source record to update, referenced by the stable BPMN step id of the
       * previous Load Related Record step that loaded it, or WORKFLOW_START_STEP_ID for the trigger
       * record. Stable across revisions, unlike the runtime stepIndex.
       */
      selectedRecordStepId: z.string().optional(),
      relationPath: RelationPathSchema,
      // Legacy runtime index; superseded by selectedRecordStepId. Kept for back-compat.
      selectedRecordStepIndex: z.number().int().optional(),
      /** Technical name of the field to update */
      fieldName: z.string().optional(),
      value: z.unknown().optional(),
      /** Technical names of the fields to update; supersedes fieldName when present */
      fieldNames: z.array(z.string().min(1)).min(1).optional(),
      /** Value to write, keyed by technical field name */
      values: z.record(z.string(), z.unknown()).optional(),
    })
    .superRefine(requireRelationPathRoot)
    .optional(),
});
export type UpdateRecordStepDefinition = z.infer<typeof UpdateRecordStepDefinitionSchema>;

export const TriggerActionStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.TriggerAction),
  // A form-bearing action can be Manual (pause, no AI prefill), AI-assisted
  // (AutomatedWithConfirmation) or Full AI (FullyAutomated). NO `.catch` — coercing a `manual`
  // value to AutomatedWithConfirmation would silently opt the builder back into AI prefill.
  executionType: z
    .enum([Manual, AutomatedWithConfirmation, FullyAutomated])
    .default(AutomatedWithConfirmation),
  preRecordedArgs: z
    .object({
      /**
       * "On record" — the source record the action is triggered on, referenced by the stable BPMN
       * step id of the previous Load Related Record step that loaded it, or WORKFLOW_START_STEP_ID
       * for the trigger record. Stable across revisions, unlike the runtime stepIndex.
       */
      selectedRecordStepId: z.string().optional(),
      relationPath: RelationPathSchema,
      /** Technical name of the action to trigger */
      actionName: z.string().optional(),
      /**
       * Sent by the orchestrator once the whole platform runs a Bulk action once on all the records
       * of a Multiple step. Absent, the step runs once per record whatever the action's scope.
       */
      runsOnAllRecords: z.boolean().optional(),
    })
    .superRefine(requireRelationPathRoot)
    .optional(),
  // Saved with an `approved` and a `rejected` branch: a request filed for approval pauses the step
  // until it is reviewed, instead of succeeding as soon as it is filed.
  approvalOutcomes: z
    .boolean()
    .nullish()
    .transform(value => value ?? undefined),
});
export type TriggerActionStepDefinition = z.infer<typeof TriggerActionStepDefinitionSchema>;

export const LoadRelatedRecordStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.LoadRelatedRecord),
  // No `.catch`: it would silently coerce `manual` to AutomatedWithConfirmation (AI prefill back on).
  executionType: z
    .enum([Manual, AutomatedWithConfirmation, FullyAutomated])
    .default(AutomatedWithConfirmation),
  preRecordedArgs: z
    .object({
      /**
       * "Related to" — the source record, referenced by the stable BPMN step id of the previous
       * Load Related Record step that loaded it, or WORKFLOW_START_STEP_ID for the trigger record.
       * Stable across revisions (clones keep the id) and known at build time (unlike the runtime
       * stepIndex), so the editor can write it deterministically.
       */
      selectedRecordStepId: z.string().optional(),
      relationPath: RelationPathSchema,
      /** "From collection" — the relation to follow (technical name) */
      relationName: z.string().optional(),
      /** 1–n relation filter (conditionTree), forwarded verbatim; loosely typed as it's trusted config the agent validates. */
      filters: z.unknown().optional(),
      /** Loads several records, and the steps sourced from it run once per record. Absent = Single. */
      multiple: z.boolean().optional(),
    })
    .superRefine(requireRelationPathRoot)
    .optional(),
});
export type LoadRelatedRecordStepDefinition = z.infer<typeof LoadRelatedRecordStepDefinitionSchema>;

/** Sentinel "Related to" reference for the record the workflow was triggered on (the base record). */
export const WORKFLOW_START_STEP_ID = 'workflow-start';

export const McpStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.Mcp),
  executionType: z
    .enum([AutomatedWithConfirmation, FullyAutomated])
    .default(AutomatedWithConfirmation)
    .catch(AutomatedWithConfirmation),
  mcpServerId: z.string().min(1),
  // Sanitized tool names (`RemoteTool.sanitizedName`); absent, null or empty allows every tool.
  // No `.catch`: a malformed list must fail the run, never widen it to every tool.
  allowedTools: z
    .array(z.string())
    .nullish()
    .transform(v => v ?? undefined),
});
export type McpStepDefinition = z.infer<typeof McpStepDefinitionSchema>;

export const SINGLE_CHOICE_INPUT_TYPE = 'single-choice';
export const MULTIPLE_CHOICE_INPUT_TYPE = 'multiple-choice';
export const CHOICE_GUIDANCE_INPUT_TYPES = [
  SINGLE_CHOICE_INPUT_TYPE,
  MULTIPLE_CHOICE_INPUT_TYPE,
] as const;
export const GUIDANCE_INPUT_TYPES = ['free-text', ...CHOICE_GUIDANCE_INPUT_TYPES] as const;
export type GuidanceInputType = (typeof GUIDANCE_INPUT_TYPES)[number];
export type ChoiceGuidanceInputType = (typeof CHOICE_GUIDANCE_INPUT_TYPES)[number];

export const isChoiceGuidanceInputType = (value: unknown): value is ChoiceGuidanceInputType =>
  (CHOICE_GUIDANCE_INPUT_TYPES as readonly unknown[]).includes(value);

const GuidanceOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().trim().min(1),
  color: optionalString,
});
export type GuidanceOption = z.infer<typeof GuidanceOptionSchema>;

export const GuidanceStepDefinitionSchema = z
  .object({
    ...sharedFields,
    type: z.literal(StepType.Guidance),
    // No `.catch`; default Manual (not AWC) — the orchestrator owns the legacy default, so the
    // executor fallback only fires on a missing field, where "never call AI" is the safe direction.
    executionType: z.enum([Manual, AutomatedWithConfirmation, FullyAutomated]).default(Manual),
    inputType: z
      .enum(GUIDANCE_INPUT_TYPES)
      .nullish()
      .transform(value => value ?? undefined),
    options: z
      .array(GuidanceOptionSchema)
      .nullish()
      .transform(value => value ?? undefined),
  })
  .superRefine((step, ctx) => {
    if (!isChoiceGuidanceInputType(step.inputType)) return;

    if (!step.options?.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['options'],
        message: `a ${step.inputType} step needs at least one option`,
      });

      return;
    }

    if (new Set(step.options.map(option => option.id)).size !== step.options.length) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'option ids must be unique' });
    }
  });
export type GuidanceStepDefinition = z.infer<typeof GuidanceStepDefinitionSchema>;

export type ChoiceGuidanceStepDefinition = GuidanceStepDefinition & {
  inputType: ChoiceGuidanceInputType;
  options: GuidanceOption[];
};

export const isChoiceGuidanceStep = (
  step: GuidanceStepDefinition,
): step is ChoiceGuidanceStepDefinition =>
  isChoiceGuidanceInputType(step.inputType) && step.options !== undefined;

export const RecordStepDefinitionSchema = z.discriminatedUnion('type', [
  ReadRecordStepDefinitionSchema,
  UpdateRecordStepDefinitionSchema,
  TriggerActionStepDefinitionSchema,
  LoadRelatedRecordStepDefinitionSchema,
]);
export type RecordStepDefinition = z.infer<typeof RecordStepDefinitionSchema>;

export const StepDefinitionSchema = z.discriminatedUnion('type', [
  ConditionStepDefinitionSchema,
  ReadRecordStepDefinitionSchema,
  UpdateRecordStepDefinitionSchema,
  TriggerActionStepDefinitionSchema,
  LoadRelatedRecordStepDefinitionSchema,
  McpStepDefinitionSchema,
  GuidanceStepDefinitionSchema,
]);
export type StepDefinition = z.infer<typeof StepDefinitionSchema>;
