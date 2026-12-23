import type ActionField from '../action-fields/action-field';
import type FieldFormStates from '../action-fields/field-form-states';
import type { ActionFormDescription } from '../action-fields/form-description';
import type { CallLogger, CallOptions } from '../activity-log';
import type { CreateApprovalRequest } from '../approval-request';
import type { ApprovalRequestedResult } from '../approval-requested';
import type HttpRequester from '../http-requester';
import type { RecordId } from '../types';
import type { ActivityLogStatus, ForestSchemaAction } from '@forestadmin/forestadmin-client';

import ActionFieldCheckbox from '../action-fields/action-field-checkbox';
import ActionFieldCheckboxGroup from '../action-fields/action-field-checkbox-group';
import ActionFieldColorPicker from '../action-fields/action-field-color-picker';
import ActionFieldDate from '../action-fields/action-field-date';
import ActionFieldDropdown from '../action-fields/action-field-dropdown';
import ActionFieldEnum from '../action-fields/action-field-enum';
import ActionFieldFile from '../action-fields/action-field-file';
import ActionFieldFileList from '../action-fields/action-field-file-list';
import ActionFieldJson from '../action-fields/action-field-json';
import ActionFieldNumber from '../action-fields/action-field-number';
import ActionFieldNumberList from '../action-fields/action-field-number-list';
import ActionFieldRadioGroup from '../action-fields/action-field-radio-group';
import ActionFieldString from '../action-fields/action-field-string';
import ActionFieldStringList from '../action-fields/action-field-string-list';
import describeActionForm, {
  assertActionValuesExecutable,
} from '../action-fields/form-description';
import ActionLayoutRoot from '../action-layout/action-layout-root';
import runLogged from '../activity-log';
import { isApprovalRequested } from '../approval-requested';
import AgentHttpError, {
  ActionFormValidationError,
  ActionOutcomeUnknownError,
  ActionRequiresApprovalError,
  AgentCallError,
  ApprovalRequestCreationError,
  UnknownActionFieldError,
  errorDetailOf,
} from '../errors';

// Fields the agent sets outside `errors` on a rejected action.
type ActionErrorBody = {
  html?: string;
  data?: { roleIdsAllowedToApprove?: number[] };
};

// Translate the transport AgentHttpError into a semantic action error so callers route on meaning.
// Approval gate = 403 CustomActionRequiresApprovalError; form validation = 400/422; else unchanged.
function toActionError(error: unknown): unknown {
  if (!(error instanceof AgentHttpError)) return error;

  const body = (error.body ?? {}) as ActionErrorBody;
  const { agentError } = error;
  const detail = errorDetailOf(error.body);
  const isApproval =
    agentError?.name === 'CustomActionRequiresApprovalError' ||
    !!error.responseText?.includes('CustomActionRequiresApprovalError');

  if (error.status === 403 && isApproval) {
    return new ActionRequiresApprovalError(
      detail ?? 'This action requires an approval before it can run.',
      (agentError?.data as ActionErrorBody['data'])?.roleIdsAllowedToApprove ??
        body.data?.roleIdsAllowedToApprove,
    );
  }

  if (error.refusesFormValue) {
    return new ActionFormValidationError(
      detail ?? 'The action form values were rejected.',
      detail !== undefined && typeof body.html === 'string' ? body.html : undefined,
      detail === undefined ? error : undefined,
    );
  }

  return error;
}

function isApprovalOutcome(error: unknown): boolean {
  return (
    error instanceof ActionRequiresApprovalError || error instanceof ApprovalRequestCreationError
  );
}

export type BaseActionContext = {
  recordId?: RecordId;
  recordIds?: RecordId[];
  timezone?: string;
};

export type ActionExecuteOptions = {
  signedApprovalRequest?: Record<string, unknown>;
  // Posted as a comment on the approval request when the action is approval-gated.
  approvalRequestMessage?: string;
  skipApprovalRequest?: boolean;
  maxTimeAllowed?: number;
};

export type ActionExecuteResult = { success: string; html?: string } | ApprovalRequestedResult;

export type ActionEndpointsByCollection = {
  [collectionName: string]: {
    // hooks/fields stay optional so legacy schemas that omit them keep probing /hooks/load:
    // an absent value must stay distinguishable from an explicitly empty static form.
    [actionName: string]: Pick<ForestSchemaAction, 'id' | 'name' | 'endpoint' | 'layout'> &
      Partial<Pick<ForestSchemaAction, 'hooks' | 'fields'>>;
  };
};
export default class Action {
  private readonly collectionName: string;
  private readonly actionName: string;

  private readonly httpRequester: HttpRequester;
  protected readonly fieldsFormStates: FieldFormStates;
  private readonly ids: (string | number)[];
  private readonly actionId: string | undefined;
  private actionPath: string;
  private readonly createApprovalRequest?: CreateApprovalRequest;
  private readonly timezone?: string;
  private readonly activityLogger?: CallLogger;
  private readonly executeTimeoutMs?: number;

  constructor({
    collectionName,
    actionName,
    httpRequester,
    actionPath,
    fieldsFormStates,
    ids,
    actionId,
    createApprovalRequest,
    timezone,
    activityLogger,
    executeTimeoutMs,
  }: {
    collectionName: string;
    actionName: string;
    httpRequester: HttpRequester;
    actionPath: string;
    fieldsFormStates: FieldFormStates;
    ids?: (string | number)[];
    actionId?: string;
    createApprovalRequest?: CreateApprovalRequest;
    timezone?: string;
    activityLogger?: CallLogger;
    executeTimeoutMs?: number;
  }) {
    this.collectionName = collectionName;
    this.actionName = actionName;
    this.httpRequester = httpRequester;
    this.ids = ids ?? undefined;
    this.actionPath = actionPath;
    this.fieldsFormStates = fieldsFormStates;
    this.actionId = actionId;
    this.createApprovalRequest = createApprovalRequest;
    this.timezone = timezone;
    this.activityLogger = activityLogger;
    this.executeTimeoutMs = executeTimeoutMs;
  }

  async execute(
    options: ActionExecuteOptions = {},
    callOptions?: CallOptions,
  ): Promise<ActionExecuteResult> {
    // The agent runs a signed approval request on its signed values, not on this form's.
    if (!options.signedApprovalRequest) assertActionValuesExecutable(this);

    const recordIds = this.ids ?? [];
    let isExecuteSent = false;
    const isOutcomeUnknown = (error: unknown): error is AgentCallError =>
      isExecuteSent && error instanceof AgentCallError && error.mayHaveRun;
    let result: ActionExecuteResult;

    try {
      result = await runLogged(
        this.activityLogger,
        {
          action: 'action',
          collectionName: this.collectionName,
          recordIds,
          label: `triggered the action "${this.actionName}"`,
        },
        async () => {
          isExecuteSent = true;

          return this.send(options);
        },
        {
          ...callOptions,
          outcome: {
            ofResult: (executed): ActivityLogStatus =>
              isApprovalRequested(executed) ? 'canceled' : 'completed',
            ofError: error => {
              if (isOutcomeUnknown(error)) return 'pending';

              return isApprovalOutcome(error) ? 'canceled' : 'failed';
            },
          },
        },
      );
    } catch (error) {
      if (isOutcomeUnknown(error)) throw new ActionOutcomeUnknownError(error);
      throw error;
    }

    if (isApprovalRequested(result)) {
      this.activityLogger?.record({
        action: 'createApproval',
        collectionName: this.collectionName,
        recordIds,
        label: `requested an approval for the action "${this.actionName}"`,
      });
    }

    return result;
  }

  private async send({
    signedApprovalRequest,
    approvalRequestMessage,
    skipApprovalRequest,
    maxTimeAllowed = this.executeTimeoutMs,
  }: ActionExecuteOptions): Promise<ActionExecuteResult> {
    const requestBody = {
      data: {
        attributes: {
          collection_name: this.collectionName,
          ids: this.ids,
          values: this.fieldsFormStates.getFieldValues(),
          signed_approval_request: signedApprovalRequest,
          ...(this.actionId !== undefined && { smart_action_id: this.actionId }),
        },
        type: 'custom-action-requests',
      },
    };

    try {
      return await this.httpRequester.query<{ success: string }>({
        method: 'post',
        path: this.actionPath,
        body: requestBody,
        ...(this.timezone && { query: { timezone: this.timezone } }),
        ...(maxTimeAllowed !== undefined && { maxTimeAllowed }),
      });
    } catch (error) {
      const mapped = toActionError(error);

      if (
        mapped instanceof ActionRequiresApprovalError &&
        this.createApprovalRequest &&
        !skipApprovalRequest
      ) {
        const inputs = this.fieldsFormStates.getFields().map(field => ({
          name: field.getName(),
          type: field.getType(),
          value: field.getValue(),
        }));

        let approvalRequest: { id: string } | undefined;

        try {
          approvalRequest = await this.createApprovalRequest({
            collectionName: this.collectionName,
            actionName: this.actionName,
            recordIds: this.ids ?? [],
            inputs,
            ...(approvalRequestMessage && { message: approvalRequestMessage }),
          });
        } catch (cause) {
          throw new ApprovalRequestCreationError(cause);
        }

        return { approvalRequested: true, ...(approvalRequest && { approvalRequest }) };
      }

      throw mapped;
    }
  }

  async setFields(fields: Record<string, unknown>): Promise<void> {
    for (const [fieldName, value] of Object.entries(fields)) {
      if (!this.doesFieldExist(fieldName)) {
        throw new UnknownActionFieldError(fieldName);
      }

      // eslint-disable-next-line no-await-in-loop
      await this.fieldsFormStates.setFieldValue(fieldName, value);
    }
  }

  async tryToSetFields(fields: Record<string, unknown>): Promise<string[]> {
    const skippedFields: string[] = [];

    for (const [fieldName, value] of Object.entries(fields)) {
      if (this.doesFieldExist(fieldName)) {
        // eslint-disable-next-line no-await-in-loop
        await this.fieldsFormStates.setFieldValue(fieldName, value);
      } else {
        skippedFields.push(fieldName);
      }
    }

    return skippedFields;
  }

  getFields() {
    return this.fieldsFormStates.getFields().map(f => {
      return this.getField(f.getName());
    });
  }

  getField(fieldName: string): ActionField {
    const field = this.fieldsFormStates.getField(fieldName);
    const type =
      typeof field.getType() === 'string' ? field.getType() : JSON.stringify(field.getType());

    switch (type) {
      case 'Number':
        return this.getFieldNumber(fieldName);
      case 'Json':
        return this.getFieldJson(fieldName);
      case 'NumberList':
      case '["Number"]':
        return this.getFieldNumberList(fieldName);
      case 'StringList':
      case '["String"]':
        return this.getFieldStringList(fieldName);
      case 'Boolean':
        return this.getCheckboxField(fieldName);
      case 'Date':
        return this.getDateField(fieldName);
      case 'Enum':
        return this.getEnumField(fieldName);
      case 'File':
        return this.getFileField(fieldName);
      case 'FileList':
      case '["File"]':
        return this.getFileListField(fieldName);
      case 'String':
      default:
        return this.getFieldString(fieldName);
    }
  }

  getFieldNumber(fieldName: string): ActionFieldNumber {
    return new ActionFieldNumber(fieldName, this.fieldsFormStates);
  }

  getFieldJson(fieldName: string): ActionFieldJson {
    return new ActionFieldJson(fieldName, this.fieldsFormStates);
  }

  getFieldNumberList(fieldName: string): ActionFieldNumberList {
    return new ActionFieldNumberList(fieldName, this.fieldsFormStates);
  }

  getFieldString(fieldName: string): ActionFieldString {
    return new ActionFieldString(fieldName, this.fieldsFormStates);
  }

  getFieldStringList(fieldName: string): ActionFieldStringList {
    return new ActionFieldStringList(fieldName, this.fieldsFormStates);
  }

  getDropdownField(fieldName: string): ActionFieldDropdown {
    return new ActionFieldDropdown(fieldName, this.fieldsFormStates);
  }

  getCheckboxField(fieldName: string): ActionFieldCheckbox {
    return new ActionFieldCheckbox(fieldName, this.fieldsFormStates);
  }

  getCheckboxGroupField(fieldName: string): ActionFieldCheckboxGroup {
    return new ActionFieldCheckboxGroup(fieldName, this.fieldsFormStates);
  }

  getColorPickerField(fieldName: string): ActionFieldColorPicker {
    return new ActionFieldColorPicker(fieldName, this.fieldsFormStates);
  }

  getDateField(fieldName: string): ActionFieldDate {
    return new ActionFieldDate(fieldName, this.fieldsFormStates);
  }

  getEnumField(fieldName: string): ActionFieldEnum {
    return new ActionFieldEnum(fieldName, this.fieldsFormStates);
  }

  getFileField(fieldName: string): ActionFieldFile {
    return new ActionFieldFile(fieldName, this.fieldsFormStates);
  }

  getFileListField(fieldName: string): ActionFieldFileList {
    return new ActionFieldFileList(fieldName, this.fieldsFormStates);
  }

  getRadioGroupField(fieldName: string): ActionFieldRadioGroup {
    return new ActionFieldRadioGroup(fieldName, this.fieldsFormStates);
  }

  getLayout() {
    return new ActionLayoutRoot(this.fieldsFormStates.getLayout());
  }

  describeForm(valueOverrides: Record<string, unknown> = {}): ActionFormDescription {
    return describeActionForm(this, valueOverrides);
  }

  doesFieldExist(fieldName: string): boolean {
    return Boolean(this.fieldsFormStates.getField(fieldName));
  }
}
