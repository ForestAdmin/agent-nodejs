import { APPROVAL_REQUEST_MESSAGE_NOTE, UNTRUSTED_HTML_NOTE } from './notes';
import { TimezoneSchema } from './schemas';
import { z } from './zod-openapi';

export const ActionRequestSchema = z
  .strictObject({
    recordIds: z.array(z.union([z.string(), z.number()])),
    values: z.record(z.string(), z.unknown()).optional(),
    timezone: TimezoneSchema.optional(),
    approvalRequestMessage: z.string().optional(),
  })
  .openapi('ActionRequest', {
    description:
      `\`recordIds\` is required, even on a global action: send an empty array when the action ` +
      `targets no record. Every id is coerced to a string before reaching the agent. On execute ` +
      `the submitted values are validated against the live form: a required field left empty ` +
      `answers 400, an out-of-enum or wrongly typed value 422. Only the JSON type and an Enum ` +
      `field's options are checked there: a declared string format (date-time, uuid) and a ` +
      `widget's own option list are not. ${APPROVAL_REQUEST_MESSAGE_NOTE}`,
  });

const ActionFormResponseFieldSchema = z
  .object({
    name: z.string(),
    type: z.union([z.string(), z.array(z.string()).min(1).max(1)]),
    value: z.unknown().optional(),
    isRequired: z.boolean(),
    enumValues: z.union([z.array(z.string()), z.null()]).optional(),
    enumLabels: z.array(z.string()).optional(),
    maxSizeMb: z.number().optional(),
    extensions: z.array(z.string()).optional(),
    maxCount: z.number().optional(),
  })
  .openapi('ActionFormResponseField', {
    description:
      'A form field with its current value. `value` is the resolved value at load time: absent ' +
      'when the field carries none (the resolved value was undefined), an explicit null is ' +
      'serialized as null. `enumValues` lists the choices of a field. On an Enum field it holds ' +
      'the values the field accepts, null when the agent declares no options. On a String field ' +
      'with a dropdown widget of static options, it holds the option values offered to clients: ' +
      'submit one of them, not its label. The Gateway does not reject another value there, the ' +
      'agent decides. An option whose value is null is left out: leave the field empty to choose ' +
      'it. A dropdown that searches its options on the agent carries none. `enumLabels` is ' +
      'present only on such a String dropdown: the label of each `enumValues` entry, same length ' +
      'and order, for display only. `maxSizeMb` (per file), `extensions` (as the action ' +
      'declares them, such as `pdf`) and `maxCount` are the limits set on the file picker of a ' +
      '`File` or `["File"]` field, each absent when unset. Check them before uploading: the ' +
      'Gateway does not enforce them. The value to submit on a `File` field is a data URI, and an ' +
      'array of them on a `["File"]` field. A v1 agent declares its file inputs as `String` or ' +
      '`["String"]`: they are `File` or `["File"]` here, while `/agent/v1/context` keeps the ' +
      'declared type.',
  });

export const ActionFormResponseSchema = z
  .object({
    fields: z.array(ActionFormResponseFieldSchema),
    canExecute: z.boolean(),
    requiredFields: z.array(z.string()),
    invalidValues: z.array(z.object({ field: z.string(), expected: z.string() })),
    skippedFields: z.array(z.string()),
    layout: z.array(z.unknown()),
  })
  .openapi('ActionFormResponse', {
    description:
      'The loaded form. `canExecute` is true only when every required field already carries a ' +
      'value and every value fits its field: a null or absent value counts as missing, an ' +
      'explicit empty string or 0 as present. ' +
      '`requiredFields` names the required fields still missing a value. `invalidValues` names ' +
      'each value the execute would refuse with 422, and what its field expects. ' +
      '`skippedFields` names ' +
      'the submitted fields the static form does not carry; the same names are rejected with 400 ' +
      'on execute. `layout` is the agent layout tree relayed verbatim (pages, rows, separators, ' +
      'HTML blocks and field references, discriminated by `component`); it is the agent own ' +
      'contract, so it is left untyped here.',
  });

const ActionResultSuccessSchema = z
  .object({
    type: z.literal('success'),
    message: z.union([z.string(), z.null()]),
    invalidated: z.array(z.string()),
    html: z
      .union([z.string(), z.null()])
      .describe(
        `Untrusted HTML relayed verbatim from the agent result: ${UNTRUSTED_HTML_NOTE}. Null ` +
          'when the result carries none.',
      ),
  })
  .openapi('ActionResultSuccess', {
    description:
      'The action ran. `invalidated` names the relations of the acted-on collection whose ' +
      'Related Data should be re-fetched — the agent fills it from ' +
      '`resultBuilder.success(message, { invalidated })` and the Gateway API relays it from the agent ' +
      '`refresh.relationships`. `message` is the agent wording: an agent-nodejs success with ' +
      'no message serializes the empty string, so null means the agent omitted `success` ' +
      'entirely.',
  });

const ActionResultWebhookSchema = z
  .object({
    type: z.literal('webhook'),
    url: z.string(),
    method: z.string(),
    headers: z.unknown().optional(),
    body: z.unknown().optional(),
  })
  .openapi('ActionResultWebhook', {
    description:
      'The action asks the caller to fire an HTTP request. `headers` and `body` are relayed ' +
      'from the agent payload: absent when it omitted them, an explicit null relayed as null.',
  });

const ActionResultRedirectSchema = z
  .object({
    type: z.literal('redirect'),
    path: z.string(),
  })
  .openapi('ActionResultRedirect', {
    description: 'The action asks the caller to navigate to `path`, relayed verbatim.',
  });

export const ActionApprovalRequestedSchema = z
  .object({
    type: z.literal('approval_requested'),
    approvalRequest: z.object({ id: z.string() }),
  })
  .openapi('ActionApprovalRequested', {
    description:
      'The action needs an approval: it did not run, and an approval request was filed in its ' +
      'place. `approvalRequest.id` identifies that request on the Forest server.',
  });

export const ActionResultSchema = z
  .discriminatedUnion('type', [
    ActionResultSuccessSchema,
    ActionResultWebhookSchema,
    ActionResultRedirectSchema,
  ])
  .openapi('ActionResult', {
    description:
      'The normalized execute result, discriminated by `type`. These three are the only 200 ' +
      'bodies: a result the Gateway API cannot normalize answers 501 instead (see the execute 501 ' +
      'response), and a form the agent rejects answers 400 action_error.',
  });
