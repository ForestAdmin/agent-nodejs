# CLAUDE.md

`@forestadmin/agent-client` is a typed client for the REST API (`/forest/*`) of a running Forest agent.
Our server packages reach an agent only through it, and the React pages of the admin UI through its browser entry.

Read [`USAGE.md`](./USAGE.md) when you call the client, or when you change what a method takes, returns, throws or logs. It holds the call examples.

## The rule: common to every service, or not here

**If every service does a thing the same way, it goes in agent-client. If it is one service's own rule, it stays in that service.** Each service has its own business rules, and agent-client knows none of its callers.

- **In agent-client:** the agent's protocol and versions, record ids, pagination, activity logs, approval requests, the checks and errors of an action.
- **In the service:** what it does with the result, such as its wording, its screens and its workflow steps.

Before you add a method:

1. Write the call with the methods that exist. If it works, add nothing.
2. If something is missing, add a general option to an existing method.
3. Only if no method fits, add one. Name it after the agent's concept, never after the caller or its use case.

A method that only one service calls today is fine when nothing exported can do the same, as long as it holds no business rule of that service.

Examples from the code:

- **In:** `action.describeForm()` lists the fields of a form, the required ones left empty and the invalid values. The Gateway, the MCP server and the workflow executor all need that same answer.
- **Out:** some workflow steps must not file an approval request. agent-client only has a general option, `execute({ skipApprovalRequest: true })`. Which steps use it, and what they do next, is decided in `workflow-executor`.

**Reviewer's test**, for each new method or option:

- Can you write the same call with what is already exported? Then it is not needed.
- Does its name, its options or its description hold one service's business rule? Then that rule belongs in the service.

One exception is decided: the browser entry names its caller (`forestServer.source: 'front'`), because a page must log as the admin UI does ([ADR](../../docs/adr/2026-12-16-the-forest-ui-reaches-the-agent-through-agent-client-s-browser-entry-w.md)).

## Public API: developer experience first

This is a public library: developers outside our team call it, with only its types and its docs to go by. A pull request that makes its API harder to use is not merged.

- The library absorbs as much complexity as it can, but only the protocol's and what all callers share: a version check, a retry, a mapping, or the filters to carry from one page to the next. It never absorbs one caller's business logic.
- The caller never handles the agent's version or capabilities, even when it knows them.
- There is one way to call each thing. A name says what the method does, and no two names on one object can be confused.
- Callers pass filters, sort, pagination, fields, search and time zone. They never see wire parameters such as `page[size]`.
- Types guide the caller: the return type follows from the arguments, like a chart's value from its `type`.
- A failure the caller handles at run time throws a typed error exported from the package. A mistake in the caller's code, such as a wrong argument, may throw a plain `Error`.
- No code for an agent too old for any customer to still run it in production.
- An export is removed when no package imports it, `USAGE.md` does not name it, and it is not a type or an error of a public method.
- A new public method comes with a call example in `USAGE.md`, and a test that calls it as a caller does: through `createRemoteAgentClient`, against the agent's HTTP answer.

## Code rules

- **Logs.** A new method that reads or writes agent data logs every fetch, later pages included. It has no unlogged variant and no option to skip the log. Only `count`, charts, capabilities and loading an action form log nothing.
- **Who writes the logs.** agent-client decides what an entry says and the status it ends in. The logger it is handed writes it: `createActivityLogger`, from `@forestadmin/forestadmin-client`. The entry of each call is in [`USAGE.md`](./USAGE.md#activity-log).
- **Approvals.** `approval-request.ts` files the request of an action that needs one, for every service.
- **Two loggers, one contract.** `browser-activity-logger.ts` follows the same rules as the forestadmin-client logger, which a page cannot bundle. Some differences are on purpose: it calls the route by collection id only, throws when a collection has no id, and sends no `Forest-Application-Source` header. Change both together: `test/browser-activity-logger.test.ts` compares them.
- **Two entries, one client.** `index.ts` (server) and `browser.ts` (page) share `client-factory.ts`. An export a page can use goes in `shared-exports.ts`, once.
- **Browser bundle.** Code reached from `browser.ts` never imports `forestadmin-client`, `datasource-toolkit` or a Node built-in at run time; type-only imports are fine. Import a CommonJS dependency by default or by its full file path (`jsonapi-serializer/lib/deserializer.js`): Node ESM cannot read named exports from most of them.
- **Record ids.** Pass every id through `serializeRecordId`, because an id can be composite. In a path, also use `encodeURIComponent`.

## Gotchas

- Agents are not all Node: the Ruby agents and the older `forest-express` and `forest_liana` read the same requests. What the Node agent accepts can break on them (operator case, repeated query parameters, a missing `/hooks/load` route). The code comments name these cases: keep them. One has no comment: some hosts refuse an action request without `smart_action_id`.
- A classic chart is sent exactly as the admin UI sends it. The agent hashes it to check the permission, so an altered chart is refused.
- The JSON:API deserializer turns keys into camelCase and drops a link that has no `included` entry. Classic charts, audit trails and relation links are read raw (`skipDeserialization`) for that reason.
- An `execute` that ends in a timeout, a cut connection, a 502 or a 504 may have run. It throws `ActionOutcomeUnknownError` and its log stays `pending`. A 503, or on a server a refused connection, never reached the agent: its log ends `failed`. A page cannot tell a refused connection from a cut one. Decide a retry on an error's `retryable`, never on its `kind`.
- Some exports serve one package and are not a precedent: `HttpRequester` (`agent-testing`), `AGENT_DISPATCH_TIMEOUT_CODE` (`agent-bff`), `serializeRecordId` and `deserializeRecordId` (`workflow-executor`).

## Commands

```bash
yarn workspace @forestadmin/agent-client build   # tsc, then the esbuild browser bundles
yarn workspace @forestadmin/agent-client lint
yarn workspace @forestadmin/agent-client test
yarn workspace @forestadmin/agent-client test -- query-serializer.test.ts
```
