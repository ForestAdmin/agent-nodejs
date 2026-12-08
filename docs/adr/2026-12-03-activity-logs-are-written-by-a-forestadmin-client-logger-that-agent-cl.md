---
status: accepted
date: 2026-12-03
supersedes: 2026-11-23-activity-logging-lives-inside-agent-client-and-every-surface-only-pass
tags: [agent-client, forestadmin-client, activity-log, audit]
affected_components: [forestadmin-client, agent-client, agent-bff, mcp-server, workflow-executor]
---

# Activity logs are written by a forestadmin-client logger that agent-client is handed

Some logged operations never call the agent (the MCP server's triggerWorkflow and describeCollection, the workflow executor's MCP step), so an activity log is a Forest server concern: `@forestadmin/forestadmin-client` now owns the logger (`createActivityLogger`, with `run` and `record`, beside the process-wide `drainActivityLogs()`), and agent-client only takes it (`createRemoteAgentClient({ activityLogger })`) to log its own agent calls, decide an action's outcome (canceled when sent for approval, left pending when the execute may have run) and file approval requests with the logger's Forest server connection and source. The fail policy and the logging inside agent-client's methods are kept from the superseded decision. Rejected: keeping `withActivityLog` in agent-client, a logging API on an agent RPC client for operations that are not agent calls; a separate `forestServer` option for approvals, the same connection passed twice by every caller. Accepted cost: agent-client's API changes in a minor, without a `BREAKING CHANGE` footer: `createRemoteAgentClient` takes `agent` and `schema` instead of `url`, `actionEndpoints`, `httpRequester` and `forestServer`, the activity log API and `executeAction` of 1.20 and 1.21 and the `ActionFieldJson` and `ActionFieldStringList` exports are gone, and `execute()` refuses an empty required field or an invalid value before sending it; the packages of this repository pin its exact version, and agent-testing, its public consumer, keeps the API it documents. And a `drainActivityLogs()` that settles every entry in flight in the process, since loggers are built per request and the shutdown holds none.
