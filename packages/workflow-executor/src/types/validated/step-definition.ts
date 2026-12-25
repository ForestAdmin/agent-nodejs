import { z } from 'zod';

export enum StepType {
  Condition = 'condition',
  ReadRecord = 'read-record',
  UpdateRecord = 'update-record',
  TriggerAction = 'trigger-action',
  LoadRelatedRecord = 'load-related-record',
  Mcp = 'mcp',
  Guidance = 'guidance',
  Checklist = 'checklist',
  CustomerRequest = 'customer-request',
  Code = 'code',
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
// The set a list view filter offers, no more: every name here has a Filters operator in the front
// (which is what the builder can render) and a translation in the orchestrator's parser.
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

export const CONDITION_QUANTIFIERS = ['any', 'every', 'none'] as const;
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

export const CONDITION_SOURCE_TYPES = ['get-data', 'sub-workflow', 'record'] as const;
export type ConditionSourceType = (typeof CONDITION_SOURCE_TYPES)[number];

const SUB_WORKFLOW_END_FIELD_NAME = 'end';
const SUB_WORKFLOW_END_OPERATORS: readonly ConditionOperator[] = [
  'equal',
  'not_equal',
  'in',
  'not_in',
];
const SUB_WORKFLOW_END_LIST_OPERATORS: readonly ConditionOperator[] = ['in', 'not_in'];

const isEndId = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

function checkSubWorkflowEndCondition(
  condition: {
    fieldName: string;
    operator: ConditionOperator;
    value?: unknown;
    quantifier?: ConditionQuantifier;
  },
  ctx: z.RefinementCtx,
): void {
  // A Sub-workflow End is read from a call made once: no record set to quantify over yet.
  if (condition.quantifier !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['quantifier'],
      message: 'a sub-workflow end takes no quantifier',
    });
  }

  if (condition.fieldName !== SUB_WORKFLOW_END_FIELD_NAME) {
    ctx.addIssue({
      code: 'custom',
      path: ['fieldName'],
      message: `a sub-workflow source only exposes the "${SUB_WORKFLOW_END_FIELD_NAME}" field`,
    });
  }

  if (!SUB_WORKFLOW_END_OPERATORS.includes(condition.operator)) {
    ctx.addIssue({
      code: 'custom',
      path: ['operator'],
      message: `the "${condition.operator}" operator does not apply to a sub-workflow end`,
    });

    return;
  }

  if (condition.value === undefined) return;

  const isList = SUB_WORKFLOW_END_LIST_OPERATORS.includes(condition.operator);
  const validValue = isList
    ? Array.isArray(condition.value) && condition.value.length > 0 && condition.value.every(isEndId)
    : isEndId(condition.value);

  if (!validValue) {
    ctx.addIssue({
      code: 'custom',
      path: ['value'],
      message: isList
        ? `the "${condition.operator}" operator takes a non-empty list of end ids`
        : `the "${condition.operator}" operator takes an end id`,
    });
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
    fieldName: z.string().min(1),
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

    if (condition.sourceType === 'sub-workflow') checkSubWorkflowEndCondition(condition, ctx);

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

const RecordSourceFields = {
  selectedRecordStepId: z.string().min(1),
  relationPath: RelationPathSchema,
};

const RecordFieldRefSchema = z.object({ ...RecordSourceFields, fieldName: z.string().min(1) });
export type RecordFieldRef = z.infer<typeof RecordFieldRefSchema>;

const ChecklistCheckSchema = z
  .object({
    left: RecordFieldRefSchema,
    operator: z.enum(CONDITION_OPERATORS),
    right: z.union([RecordFieldRefSchema, z.object({ value: z.unknown() })]).nullish(),
  })
  .superRefine((check, ctx) => {
    if (VALUE_LESS_OPERATORS.includes(check.operator) || check.right) return;

    ctx.addIssue({
      code: 'custom',
      path: ['right'],
      message: `a value is required for the "${check.operator}" operator`,
    });
  });
export type ChecklistCheck = z.infer<typeof ChecklistCheckSchema>;

const MAX_CHECKLIST_POINTS = 50;

const ChecklistPointSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().trim().min(1),
    verifiedBy: z.enum(['code', 'ai', 'person']),
    instructions: optionalString,
    check: ChecklistCheckSchema.nullish().transform(value => value ?? undefined),
  })
  .superRefine((point, ctx) => {
    if (point.verifiedBy === 'code' && !point.check) {
      ctx.addIssue({
        code: 'custom',
        path: ['check'],
        message: 'a point verified by code needs a check',
      });
    }
  });
export type ChecklistPoint = z.infer<typeof ChecklistPointSchema>;

export const ChecklistStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.Checklist),
  executionType: z.literal(FullyAutomated).default(FullyAutomated).catch(FullyAutomated),
  stepConfig: z.object({
    points: z
      .array(ChecklistPointSchema)
      .min(1)
      .max(MAX_CHECKLIST_POINTS)
      .refine(points => new Set(points.map(point => point.id)).size === points.length, {
        message: 'point ids must be unique',
      }),
  }),
});
export type ChecklistStepDefinition = z.infer<typeof ChecklistStepDefinitionSchema>;

const DayCountSchema = z.number().positive().max(365);

export const CustomerRequestStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.CustomerRequest),
  executionType: z.literal(FullyAutomated).default(FullyAutomated).catch(FullyAutomated),
  stepConfig: z.object({
    checklistStepId: z.string().min(1),
    instructions: optionalString,
    send: z
      .object({
        ...RecordSourceFields,
        actionName: z.string().min(1),
        messageField: z.string().min(1),
      })
      .nullish()
      .transform(value => value ?? undefined),
    reminderDays: z
      .array(DayCountSchema)
      .nullish()
      .transform(days => [...new Set(days ?? [3, 7])].sort((a, b) => a - b)),
    deadlineDays: DayCountSchema.nullish().transform(days => days ?? 14),
  }),
});
export type CustomerRequestStepDefinition = z.infer<typeof CustomerRequestStepDefinitionSchema>;

const MAX_CODE_BYTES = 64 * 1024;

const CodeReadSchema = z.object({
  ...RecordSourceFields,
  name: z.string().regex(/^[A-Za-z_$][\w$]*$/, 'a read name must be a JavaScript identifier'),
  fieldNames: z.array(z.string().min(1)).min(1),
  relationName: optionalString,
});
export type CodeRead = z.infer<typeof CodeReadSchema>;

const CodeTestSchema = z.object({
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  expected: z.string().min(1),
});
export type CodeTest = z.infer<typeof CodeTestSchema>;

export const CodeTestsSchema = z.array(CodeTestSchema).min(1).max(50);

export const CodeSourceSchema = z
  .string()
  .min(1)
  .refine(code => Buffer.byteLength(code) <= MAX_CODE_BYTES, {
    message: 'the code is over 64 KB',
  });

export const CodeStepDefinitionSchema = z.object({
  ...sharedFields,
  type: z.literal(StepType.Code),
  executionType: z.literal(FullyAutomated).default(FullyAutomated).catch(FullyAutomated),
  outcomes: z.array(z.string().min(1)).min(2).max(6),
  stepConfig: z.object({
    rules: z.string(),
    code: CodeSourceSchema,
    reads: z
      .array(CodeReadSchema)
      .refine(reads => new Set(reads.map(read => read.name)).size === reads.length, {
        message: 'read names must be unique',
      }),
    tests: CodeTestsSchema,
  }),
});
export type CodeStepDefinition = z.infer<typeof CodeStepDefinitionSchema>;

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
  ChecklistStepDefinitionSchema,
  CustomerRequestStepDefinitionSchema,
  CodeStepDefinitionSchema,
]);
export type StepDefinition = z.infer<typeof StepDefinitionSchema>;
