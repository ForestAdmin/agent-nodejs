import type { McpWorkflowLookup } from '../http-client';
import type { ToolContext } from '../tool-context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { NotFoundError } from '@forestadmin/forestadmin-client';
import { z } from 'zod';

import { activityLoggerOf } from '../utils/agent-caller';
import getAuthContext from '../utils/auth-context';
import toToolError from '../utils/tool-error';
import { ToolRefusalError, withOriginalError } from '../utils/tool-error-class';
import registerToolWithLogging from '../utils/tool-with-logging';
import { RETRY_WILL_NOT_HELP, carriesTransportDetail, isRetryable } from '../utils/workflow-error';

const WORKFLOW_ID_DESCRIPTION =
  'The id of the workflow to start, as returned by listWorkflows. The workflow must have the MCP ' +
  'trigger enabled.';

const RECORD_ID_DESCRIPTION =
  'The id of the record to run the workflow on. For collections with a composite primary key, ' +
  'use the packed id form (values joined by "|").';

interface TriggerWorkflowArgument {
  workflowId: string;
  recordId: string;
}

// One message for the unknown, MCP-disabled and trigger-time-404 cases, so the LLM-facing
// contract stays uniform and never leaks whether a given workflow exists. The last sentence exists
// so a model cannot loop: an orchestrator that predates (or was rolled back before) the by-id
// endpoint 404s every lookup while listWorkflows keeps returning the same ids.
function notMcpEnabledMessage(workflowId: string): string {
  return (
    `Workflow "${workflowId}" is not an MCP-enabled workflow you can access. ` +
    'Use listWorkflows to discover triggerable workflows. If listWorkflows just returned this id, ' +
    'do not retry — report it to your Forest administrator instead.'
  );
}

// Distinct from the uniform 404 message: the workflow may well exist and be triggerable, Forest
// just could not be reached. Retrying later is the right advice, and the transport detail stays in
// the operator log rather than in the model's context. Reserved for genuinely retryable failures —
// see isRetryable: a 4xx handed this message would make the model retry an id that can never work.
function lookupUnavailableMessage(workflowId: string): string {
  return (
    `Workflow "${workflowId}" could not be resolved because Forest could not be reached. ` +
    'This is a temporary server-side failure, not a problem with the workflow id — retry later, ' +
    'and report it to your Forest administrator if it persists.'
  );
}

// Forest refused the lookup for a reason that will not change on retry, and said why. Reached only
// for an HttpError — isRetryable treats everything else as retryable — so `detail` is either the
// server's own JSON:API message or a fixed string, never transport detail. Keeping it distinguishes
// a malformed id, a refused identity and a browser-engine environment from one another, instead of
// having all three claim the workflow is not MCP-enabled.
function terminalLookupMessage(workflowId: string, detail: string): string {
  const reason = detail.replace(/\.$/, '');

  return `Workflow "${workflowId}" could not be resolved — ${reason}. ${RETRY_WILL_NOT_HELP}`;
}

// The trigger is not idempotent and the write may have landed before the transport failed, so this
// deliberately does not tell the model to retry: a blind retry either duplicates intent or hits the
// active-run conflict, and neither is something a model should decide on its own.
function triggerUnavailableMessage(workflowId: string): string {
  return (
    `Workflow "${workflowId}" could not be triggered because Forest could not be reached. The run ` +
    'may or may not have started — do not retry blindly; report it to your Forest administrator.'
  );
}

function unavailableCollectionMessage(workflowId: string): string {
  return (
    `Workflow "${workflowId}" cannot be triggered via MCP because its collection is unavailable. ` +
    "Check the workflow's configuration in Forest."
  );
}

export default function declareTriggerWorkflowTool(mcpServer: McpServer, ctx: ToolContext): string {
  const { forestServerClient, logger } = ctx;

  return registerToolWithLogging(
    mcpServer,
    'triggerWorkflow',
    {
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      title: 'Trigger a workflow',
      description:
        'Start an MCP-enabled Forest workflow on a specific record. Returns a runId immediately; ' +
        'the run continues asynchronously — poll getWorkflowRun to observe its status. The record ' +
        'is not validated at trigger time: an invalid record surfaces later via getWorkflowRun. ' +
        'Discover triggerable workflows with listWorkflows first.',
      inputSchema: {
        workflowId: z.string().min(1).describe(WORKFLOW_ID_DESCRIPTION),
        // 255 matches the server's selectedRecordId column, so an over-long id is rejected here
        // rather than after the pending audit row has been written.
        recordId: z.string().min(1).max(255).describe(RECORD_ID_DESCRIPTION),
      },
    },
    async (args: TriggerWorkflowArgument, extra) => {
      const { forestServerToken, renderingId } = getAuthContext(extra);

      // Resolve the workflow by id up front so the audit log can be labelled BEFORE the trigger
      // (fail-closed). Reject unknown or MCP-disabled workflows here — no run, no log.
      let workflow: McpWorkflowLookup;

      try {
        workflow = await forestServerClient.getMcpWorkflowById({
          forestServerToken,
          renderingId,
          workflowId: args.workflowId,
        });
      } catch (error) {
        // Always log: a 404 here is indistinguishable from a missing route, so without this an
        // orchestrator too old to serve the lookup is visible only to the model.
        logger(
          'Error',
          `Failed to resolve workflow "${args.workflowId}" via getMcpWorkflowById: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );

        // A 404 keeps the uniform wording on purpose: unknown, MCP-disabled and out-of-rendering
        // must stay indistinguishable, or the contract leaks whether a given workflow exists.
        if (error instanceof NotFoundError) {
          throw withOriginalError(new Error(notMcpEnabledMessage(args.workflowId)), error);
        }

        // Any other non-retryable refusal (a 400 on a malformed id, a 401/403 on the identity, a
        // 409 on a browser-engine environment) fails identically on every attempt. Sending those
        // down the "retry later" path is what made a model loop forever on a request that can
        // never succeed — typically a workflow *name* it guessed instead of the id.
        if (!isRetryable(error)) {
          throw withOriginalError(
            new Error(
              terminalLookupMessage(
                args.workflowId,
                error instanceof Error ? error.message : String(error),
              ),
            ),
            error,
          );
        }

        // Retryable (5xx, timeout, ECONNREFUSED). Its message carries transport detail — the Forest
        // server URL, an internal host and port — that has no business in a model's context, so
        // only the fixed sentence travels. The full error is in the operator log above.
        throw withOriginalError(new Error(lookupUnavailableMessage(args.workflowId)), error);
      }

      if (!workflow.mcpEnabled) {
        throw new ToolRefusalError(notMcpEnabledMessage(args.workflowId));
      }

      // A renamed/deleted collection leaves collectionName null, which the audit route rejects
      // (collectionModelName is required). Fail-closed would then block with a misleading message,
      // so reject up front with one that names the actual problem.
      if (workflow.collectionName == null) {
        throw new ToolRefusalError(unavailableCollectionMessage(args.workflowId));
      }

      // One trigger writes two Activity Logs rows, and this is the first: it records the
      // request, before the run exists. The orchestrator writes the second once the run is
      // committed, labelled "triggered ... via MCP". The two deliberately do not share a
      // wording — this one cannot carry a runId (that is what makes it fail-closed), and the
      // second is best-effort, so a successful trigger can leave only this one. Identical
      // labels made a single trigger read as two indistinguishable events, and made "how many
      // workflows did assistants start?" answerable only by deduplicating on the runId.
      const label = `requested the workflow "${workflow.name}" via MCP`;

      const errorEnhancer = async (parsedMessage: string, originalError: unknown) => {
        // Guard the race where the workflow is disabled/deleted between the lookup and the
        // trigger.
        if (originalError instanceof NotFoundError) {
          return notMcpEnabledMessage(args.workflowId);
        }

        // The parsed message is rethrown as-is, so without this the raw transport failure of the
        // start call itself reaches the model — the same leak the lookup above guards, one call
        // later.
        if (carriesTransportDetail(originalError)) {
          logger(
            'Error',
            `Failed to trigger workflow "${args.workflowId}": ${
              originalError instanceof Error ? originalError.message : String(originalError)
            }`,
          );

          return triggerUnavailableMessage(args.workflowId);
        }

        return parsedMessage;
      };

      let result: Awaited<ReturnType<typeof forestServerClient.triggerMcpWorkflow>>;

      try {
        result = await activityLoggerOf(extra, ctx).run(
          {
            action: 'triggerWorkflow',
            collectionName: workflow.collectionName,
            recordIds: [args.recordId],
            label,
          },
          () =>
            forestServerClient.triggerMcpWorkflow({
              forestServerToken,
              renderingId,
              workflowId: args.workflowId,
              recordId: args.recordId,
            }),
        );
      } catch (error) {
        throw await toToolError(error, { logger, errorEnhancer });
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ runId: result.runId, runState: result.runState }),
          },
        ],
      };
    },
    logger,
    ctx.toolCallRecorder,
  );
}
