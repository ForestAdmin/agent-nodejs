import type {
  ServerWorkflowCondition,
  ServerWorkflowStep,
  ServerWorkflowTask,
  ServerWorkflowTaskGuideline,
  ServerWorkflowTransition,
} from './server-types';
import type { Logger } from '../ports/logger-port';
import type {
  ConditionStepDefinition,
  GuidanceStepDefinition,
  StepDefinition,
} from '../types/validated/step-definition';
import type { z } from 'zod';

import { ServerTaskTypeEnum } from './server-types';
import { InvalidStepDefinitionError, UnsupportedStepTypeError } from '../errors';
import {
  ChecklistStepDefinitionSchema,
  CodeStepDefinitionSchema,
  ConditionStepDefinitionSchema,
  CustomerRequestStepDefinitionSchema,
  GUIDANCE_INPUT_TYPES,
  GuidanceStepDefinitionSchema,
  LoadRelatedRecordStepDefinitionSchema,
  McpStepDefinitionSchema,
  ReadRecordStepDefinitionSchema,
  StepType,
  TriggerActionStepDefinitionSchema,
  UpdateRecordStepDefinitionSchema,
  isChoiceGuidanceInputType,
} from '../types/validated/step-definition';

export interface StepDefinitionMappingOptions {
  fromHistory?: boolean;
  logger?: Logger;
}

// A bare ZodError escaping this mapper is logged-and-dropped by the port's getAvailableRuns
// (only WorkflowExecutorError instances are reported as malformed), leaving the run silently
// re-fetched on every poll — wrap parse failures so the run is reported to the orchestrator.
function parseStepDefinition<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.infer<Schema> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const detail = result.error.issues
    .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');

  throw new InvalidStepDefinitionError(detail);
}

function mapGuidance(
  task: ServerWorkflowTaskGuideline,
  base: { prompt?: string | null; executionType: unknown; title?: string | null },
  { fromHistory, logger }: StepDefinitionMappingOptions,
): GuidanceStepDefinition {
  const takesInput = task.completionType === 'user-input';
  const knownInputType = (GUIDANCE_INPUT_TYPES as readonly unknown[]).includes(task.inputType);

  if (takesInput && task.inputType != null && !knownInputType) {
    logger?.('Warn', 'guidance: unknown input type, running the step as free text', {
      inputType: task.inputType,
    });
  }

  const inputType = takesInput && knownInputType ? task.inputType : undefined;
  const input = {
    ...base,
    type: StepType.Guidance,
    inputType,
    options: isChoiceGuidanceInputType(inputType) ? task.options : undefined,
  };

  if (!fromHistory) return parseStepDefinition(GuidanceStepDefinitionSchema, input);

  const result = GuidanceStepDefinitionSchema.safeParse(input);
  if (result.success) return result.data;

  return parseStepDefinition(GuidanceStepDefinitionSchema, {
    ...input,
    inputType: undefined,
    options: undefined,
  });
}

function toAnswers(outgoing: ServerWorkflowTransition[]): string[] {
  return outgoing
    .map(t => t.answer ?? t.buttonText)
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function mapTask(task: ServerWorkflowTask, options: StepDefinitionMappingOptions): StepDefinition {
  // executionType is passed through as-is. Each schema applies its own `.default()` for a missing
  // value; schemas that accept `manual` (guidance, load-related, trigger-action) drop `.catch`
  // and reject an out-of-enum value rather than coercing it — server values are a 1:1 enum
  // mapping today.
  const base = { prompt: task.prompt, executionType: task.executionType, title: task.title };

  switch (task.taskType) {
    case ServerTaskTypeEnum.McpServer:
      return parseStepDefinition(McpStepDefinitionSchema, {
        ...base,
        type: StepType.Mcp,
        mcpServerId: task.mcpServerId,
        allowedTools: task.allowedTools,
      });
    case ServerTaskTypeEnum.Guideline:
      return mapGuidance(task, base, options);
    case ServerTaskTypeEnum.GetData:
      return parseStepDefinition(ReadRecordStepDefinitionSchema, {
        ...base,
        type: StepType.ReadRecord,
        preRecordedArgs: task.preRecordedArgs,
      });
    case ServerTaskTypeEnum.UpdateData:
      return parseStepDefinition(UpdateRecordStepDefinitionSchema, {
        ...base,
        type: StepType.UpdateRecord,
        preRecordedArgs: task.preRecordedArgs,
      });
    case ServerTaskTypeEnum.TriggerAction:
      return parseStepDefinition(TriggerActionStepDefinitionSchema, {
        ...base,
        type: StepType.TriggerAction,
        preRecordedArgs: task.preRecordedArgs,
        approvalOutcomes: task.approvalOutcomes,
      });
    case ServerTaskTypeEnum.LoadRelatedRecord:
      return parseStepDefinition(LoadRelatedRecordStepDefinitionSchema, {
        ...base,
        type: StepType.LoadRelatedRecord,
        preRecordedArgs: task.preRecordedArgs,
      });
    case ServerTaskTypeEnum.Checklist:
      return parseStepDefinition(ChecklistStepDefinitionSchema, {
        ...base,
        type: StepType.Checklist,
        stepConfig: task.stepConfig,
      });
    case ServerTaskTypeEnum.CustomerRequest:
      return parseStepDefinition(CustomerRequestStepDefinitionSchema, {
        ...base,
        type: StepType.CustomerRequest,
        stepConfig: task.stepConfig,
      });
    case ServerTaskTypeEnum.Code:
      return parseStepDefinition(CodeStepDefinitionSchema, {
        ...base,
        type: StepType.Code,
        outcomes: toAnswers(task.outgoing),
        stepConfig: task.stepConfig,
      });
    default:
      throw new InvalidStepDefinitionError(
        `Unknown taskType: "${(task as { taskType: string }).taskType}"`,
      );
  }
}

function mapCondition(condition: ServerWorkflowCondition): ConditionStepDefinition {
  const options = toAnswers(condition.outgoing);

  if (options.length < 2) {
    throw new InvalidStepDefinitionError(
      `Condition step requires at least 2 options, got ${options.length}`,
    );
  }

  return parseStepDefinition(ConditionStepDefinitionSchema, {
    type: StepType.Condition,
    prompt: condition.prompt,
    executionType: condition.executionType,
    title: condition.title,
    options,
    preRecordedArgs: condition.preRecordedArgs,
  });
}

// Server uses `type:'task' + taskType` for non-condition steps and `outgoing[]` for conditions;
// executor uses flat StepDefinition with `options[]`. Unsupported server types
// (end/escalation/sub-workflow) throw UnsupportedStepTypeError.
export default function toStepDefinition(
  serverStep: ServerWorkflowStep,
  options: StepDefinitionMappingOptions = {},
): StepDefinition {
  switch (serverStep.type) {
    case 'task':
      return mapTask(serverStep, options);
    case 'condition':
      return mapCondition(serverStep);
    case 'end':
    case 'escalation':
    case 'start-sub-workflow':
    case 'close-sub-workflow':
      throw new UnsupportedStepTypeError(serverStep.type);
    default:
      throw new InvalidStepDefinitionError(
        `Unknown server step type: "${(serverStep as { type: string }).type}"`,
      );
  }
}
