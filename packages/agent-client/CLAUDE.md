# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Public API DX is a requirement

The front's micro-frontends and other teams call this package. A pull request that makes its public API harder to use is not merged.

The library absorbs as much of the complexity as it can. When using a method would make a caller write a version test, a retry, a mapping or bookkeeping such as carrying filters from one page to the next, that work moves into the client.

- One way to call each thing. A method's name says what it does; one object never holds two methods whose names could be taken for one another.
- The caller never has to handle the agent's version or capabilities, even when it knows them: the SDK does that work and picks the route and the body format itself.
- No support for an agent too old for any customer to still run it in production: that code is never called, yet every caller and reviewer pays for it.
- The client does the repetitive work: templating, record id serialization, pagination.
- A failure the caller's code handles at run time, such as an agent answer, a missing record or a refused action, throws a typed error exported from the package, never a bare `Error`. A misuse the caller fixes in its own code, such as a wrong setting or argument, may stay a plain `Error`.
- Types guide the caller: a return type follows from the arguments, such as a chart's value from its `type`.
- Every public method has a call example in this file, and is added with a test that calls it the way a caller will: through `createRemoteAgentClient`, against the agent's HTTP answer.

## Overview

`@forestadmin/agent-client` is a typed HTTP client that talks to a _running_ Forest Admin agent's REST API (the `/forest/*` routes). It lets server-side code drive a deployed agent — list/CRUD records, run charts, trigger smart actions, export CSV — without going through the browser UI. It is consumed by sibling packages (e.g. `mcp-server`) that need to invoke an agent programmatically.

## Architecture

Entry point is `createRemoteAgentClient(...)` in `src/index.ts`, which wires an `HttpRequester` into a `RemoteAgentClient` through `src/client-factory.ts`, shared with the browser entry. The object model is a chain of thin wrappers, each holding the shared `HttpRequester`:

- `RemoteAgentClient` (`domains/remote-agent-client.ts`) — root. `extends Chart` (so client-level dashboard charts hang off it). Exposes `.collection(name)` and the permission-override helpers. Generic over a `TypingsSchema` so collection names are type-checked against a generated schema.
- `Collection` (`domains/collection.ts`) `extends CollectionChart` — the workhorse: `list`/`getOne`/`count`/`create`/`update`/`delete`/`search`/`exportCsv`/`capabilities`, plus factories for `.segment()`, `.relation()`, `.auditTrail()`, and `.action()`.
- **Two independent chart base classes, NOT a chain.** `Chart` (`domains/chart.ts`) and `CollectionChart` (`domains/collection-chart.ts`) each separately `implements ChartInterface`; `CollectionChart` does **not** extend `Chart`. They differ in behavior, so don't merge them: `Chart.loadChart` POSTs to `/forest/_charts/:name`, while `CollectionChart.loadChart` POSTs to `/forest/_charts/:collection/:name` with a `{ record_id }` body (its chart methods take a `{ recordId }` context). Only `Chart.loadChart` has the "HttpRequester is not initialized" guard.

**Two things flow through everything:**

1. **`HttpRequester`** (`http-requester.ts`) is the only thing that touches the network (superagent, which swaps in its XHR client in a browser). It bearer-auths, defaults the query to the requester's `options.timezone` or `Europe/Paris` when unset (`createRemoteAgentClient` threads its `timezone` param into that option; a call's own `timezone` option overrides both), JSON:API-deserializes responses into camelCase (falling back to raw body/text), and on HTTP errors throws a typed `AgentHttpError(status, body, responseText)`. A timeout throws `AgentTimeoutError`, a connection that never reached the agent `AgentUnreachableError`; any other failure without a response propagates raw. `createRemoteAgentClient` picks the requester: the in-process one when given a `dispatcher`, else HTTP to `url`, with `timeoutMs` bounding a call that sets none, an export excepted.
2. **`QuerySerializer`** (`query-serializer.ts`) turns a `SelectOptions` (`types.ts`) into the agent's query-string shape (`fields[collection]`, `page[size]`, JSON-stringified `filters`, `sort`, `timezone`). It emits no key for an absent value. The search is trimmed and a blank one left out; `searchExtended` is sent only when true, alongside a search.

**Smart actions** are the most stateful part. `await collection.action(name, context)` loads the form and returns the `Action`: `setFields` / `getFieldX().fill()` fill it, `describeForm()` reads it, `execute()` checks its values and sends it under its activity log entry. Loading looks up the action's endpoint in the `ActionEndpointsByCollection` schema, then `FieldFormStates` (`action-fields/field-form-states.ts`) POSTs to `:endpoint/hooks/load` to fetch the dynamic form; `setFields` re-POSTs to `:endpoint/hooks/change` to re-evaluate dependent fields. Both hook calls carry `timezone` in the query when the action context supplied one, and so does the execute, so date-dependent defaults and the action itself resolve in the caller's timezone instead of the requester's default. All three calls also send `smart_action_id` in the body when the action endpoints give the action an `id`, like the admin UI does; some hosts refuse a smart action request without it. Concrete `ActionField*` classes (`action-fields/`) are typed accessors over those form states; `getField` dispatches on the field type string. The execute POSTs the collected values, and `toActionError` (`domains/action.ts`) translates `AgentHttpError` into semantic `ActionRequiresApprovalError` (403) / `ActionFormValidationError` (400/422).

Depends on `@forestadmin/datasource-toolkit` (for `PlainFilter`/`PlainSortClause`/chart types) and `@forestadmin/forestadmin-client` (for `ForestSchemaAction` and condition-tree types).

## Rules for every surface

Every server-side package reaches an agent through this package only (see the root `CLAUDE.md`).

- Which entry an agent call writes, and the status it ends in, is decided here (`activity-log.ts` and the domain methods), never in a surface. Writing it belongs to the activity logger of `@forestadmin/forestadmin-client` (`createActivityLogger`), which this package is handed. An approval rule goes in `approval-request-creator.ts`.
- The rules of an action call live here too, behind the business methods: `action.describeForm()` describes a form with its required fields left empty and its invalid values, `action.execute()` refuses such a form before sending it, unless it carries a signed approval request the agent runs on its signed values, and throws `ActionOutcomeUnknownError` when the execute may have run, and a failed call's error (`AgentCallError`) carries its `kind`, `retryable`, `mayHaveRun` and `httpStatus` (a retry is decided on `retryable`, never on `kind`), and an `AgentHttpError` the agent's `agentMessage`. A surface renders their result, never re-derives it.
- A caller gives the client its agent (`agent: { url }` or `agent: { dispatcher }`), `timeoutMs` and `schema`; it never builds a requester or the action endpoints. It reads the schema through `client.schema`, or `schemaHelpers.agentSchemaOf(collections)` where it holds no client: `.collection(c).actions` and `.collection(c).relation(r)`. The other `schemaHelpers` (record keys, column types, capability operators) serve the same callers that hold no client.
- `serializeRecordId` and `deserializeRecordId` stay exported: the workflow executor stores record ids in that format. `AGENT_DISPATCH_TIMEOUT_CODE` stays exported for `agent-bff`, which re-exports it to the hosts that write a dispatcher. An export no package imports is dropped. `HttpRequester` and `RemoteAgentClient` stay exported for `agent-testing`, which drives a running agent over HTTP.
- The API stays business-level. A caller passes filters, sort, pagination, fields, search and time zone through `SelectOptions`; only `QuerySerializer` knows the wire parameters.
- With logging on, a new method that reads or writes data on the agent logs every fetch, a later page or a technical check included. It gets no unlogged variant and no option to skip the entry. Only `count`, the charts, the capabilities and an action's form log nothing: for charts, the admin UI logs the opening of the dashboard or workspace that shows them, not each chart. What a single screen deduces from a read, such as whether a record was deleted, is built by that screen on the logged methods.
- On the server entry, logging is off unless the caller hands an `activityLogger`. `agent-testing` leaves it off. The browser entry always logs.

## Audit trail

```ts
const customers = client.collection('customers');
const trail = customers.auditTrail(42);
let page = await trail.list({ pageSize: 20, operations: ['update'], search: 'Ada' });
while (page.cursor) page = await trail.list({ cursor: page.cursor });

const timeline = await client.auditTrail().list({ pageSize: 50, sort: 'asc' });
const later = timeline.cursor && (await client.auditTrail().list({ cursor: timeline.cursor }));

await customers.exportCsv(fs.createWriteStream('customers.csv'), { search: 'Ada' });
```

- `collection.auditTrail(recordId)` and `client.auditTrail()` return a domain object, like `relation`, and call nothing. The first one's `list(options)` reads `/forest/_audit-trail/:collection/:id`, the second one's the project timeline. The first page takes the filters and a `pageSize`, and hands back a `cursor`, `null` on the last page. The next page takes that `cursor` alone, which carries the record, the filters and the page size, so the caller never counts pages nor carries filters along. A cursor passed beside other options, a `null` one, or one handed back for another record throws before any call rather than read a page the caller did not mean. A record's page also carries the `count` of its entries. The client sends a record's page size, 20 by default and 100 at most like the agent, a size under 1 or not whole reading as 20, so it can tell the last page from the count. The timeline asked oldest first (`sort: 'asc'`) of an agent that does not announce `canSortAuditTrailTimeline` throws `AuditTrailUnavailableError` before any read.
- Their entries are read raw: the values of a change keep the keys they were stored with. An answer holding no list of entries, such as a proxy's HTML page, throws `UnexpectedAgentAnswerError` rather than read as an empty trail.
- A 404 is read against the agent's capabilities (`/forest/_internal/capabilities`, asked once per client): `AuditTrailUnavailableError` when the agent serves no audit trail (`canUseAuditTrail`) or, for the project, no timeline (`canUseAuditTrailTimeline`), else, on a record, `RecordNotFoundError`, a record outside the caller's scope included. A capabilities read that fails leaves the 404 as it came, an `AgentHttpError`.
- Every page read of either audit trail logs it: `openRecordHistory` with the record, `openProjectHistory` with no collection, a page read with a cursor or with new filters included. The admin UI logs a history once when it opens it, which is a bug of the front: agent-client logs every fetch and does not copy it.

## Charts

A smart chart is written in the agent's code and called by its name. A classic chart is built in the admin UI and stored by the Forest server: the caller hands its definition.

| Chart                         | Method                                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Smart chart of the dashboard  | `client.valueChart(name)`, and `distributionChart`, `percentageChart`, `objectiveChart`, `leaderboardChart`, `timeBasedChart` |
| Smart chart of a record       | `collection.valueChart(name, { recordId })`, and the same five others                                                         |
| Classic chart of a collection | `collection.computeChart(definition, { recordId, contextVariables })`                                                         |
| Classic chart of a SQL query  | `client.queryChart(definition, { recordId, contextVariables })`                                                               |
| Classic chart of an API route | `client.apiChart(definition, { recordId, contextVariables })`                                                                 |

```ts
const revenue = await client
  .collection('orders')
  .computeChart(
    { type: 'Value', aggregator: 'Sum', aggregateFieldName: 'amount', filter },
    { recordId: customerId, contextVariables: { 'period.selectedValue': 'Q1' } },
  );
const signups = await client.queryChart({ type: 'Line', query, connectionName: 'main' });
const mrr = await client.apiChart(
  { type: 'Value', apiRoute: '/forest/stats/mrr/{{region.selectedValue}}' },
  { contextVariables: { 'region.selectedValue': 'eu' } },
);
```

- The value is typed by the definition's `type`: `{ countCurrent, countPrevious? }` for a `Value`, a list of `{ key, value }` for a `Pie`. A `Value` or `Objective` query whose SQL returns no row comes back `null`, as its type says.
- `computeChart` posts to `/forest/stats/:collection` the chart as the admin UI sends it (`toJSON({ forAgentApi: true })`: a field grouped through a relation is `relation:displayField`, the filter is the agent's condition tree), adding `sourceCollectionName`, the `contextVariables` and, when given a record, `record_id` too: the body is what the admin UI sends, because the agent checks the chart against the rendering's permissions by hashing it. The `currentUser.*` variables are left out of the body, as the admin UI does: the agent computes them.
- `queryChart` picks its route: the client asks the agent's `/forest/_internal/capabilities` once, and posts to `/forest/_internal/native_query` when it announces a native query connection, else, or when the agent has no capabilities route (404, 405, 501), to `/forest/stats`. A failed capabilities read, or an answer with no list of collections such as a proxy's page, rejects the chart with the error and is asked again on the next one. A list query chart answered with no value throws `UnexpectedAgentAnswerError`.
- `apiChart` is for a route typed in the admin UI, usually one the customer wrote: the caller hands the stored definition, `apiRoute` included. A smart chart needs no route: call it by its name, `client.valueChart('mrr')`.
- `apiChart` posts to its `apiRoute` with every `{{variable}}` replaced by its `contextVariables` value, `currentUser.*` ones included, URL-encoded so a value holding a `/` stays one path segment (the admin UI injects it raw); the body keeps the route as declared. A variable with no value, an empty one, or one worth `.` or `..`, which would post the chart to another route, throws `ChartRouteVariableError` before any call.
- A record id is sent serialized (`a|b` for a composite one), and the value is read raw so the keys of a grouped record stay as the agent sent them. An answer holding no value, such as a proxy's HTML page, throws `UnexpectedAgentAnswerError` rather than draw an empty chart.
- An agent older than chart templating (forest-express before 9, forest_liana before 8) is not served: it is past the end of life the admin UI announces, and the client cannot read an agent's version. It is sent the templated body, which it does not read, so a host still running one keeps its charts off this client.

## Browser entry

- `@forestadmin/agent-client/browser` (`src/browser.ts`) is what a browser page imports: the same `createRemoteAgentClient({ agent: { url }, token, timezone, schema, timeoutMs })` and the same `RemoteAgentClient`, plus a required `forestServer` and `onUnauthorized`, called on a 401 answered to the token still in use; its failure, thrown or rejected, is logged and the agent error thrown anyway. It sends the session cookie (`withCredentials`) like the admin UI, and sets no timeout unless given one.
- Both entries re-export `src/shared-exports.ts`: an export a browser page can use goes there, once. Both build the client through `src/client-factory.ts`, which reads every `ClientOptions` field, each entry passing only its requester, its timeout default and its approval creator. `src/index.ts` adds only the server parts.
- It must never reach `@forestadmin/forestadmin-client`, `@forestadmin/datasource-toolkit` or a Node built-in at runtime, and has no in-process transport. `test/browser-entry.test.ts` bundles it for the browser and fails when one comes back; a type-only import is fine.
- `forestServer` is a union on `source`, with one branch today: `{ source: 'front', url, token, renderingId, collectionIds }`. The entry builds its logger from it (`src/browser-activity-logger.ts`) and files approval requests with it: a page client cannot exist without both. A `'front'` client logs as the admin UI does, by collection id on `/api/activity-logs-requests` and without the `Forest-Application-Source` header, so its logs never land under the MCP source; it has no by-name route. A logged method on a collection missing from, or empty in, `collectionIds` throws before the agent or the Forest server is called (`count` and the other unlogged calls still reach the agent); an entry with no collection is sent with a null one. A new source is a new branch of the union.
- That logger is the twin of forestadmin-client's on the by-id route: same bodies, fail policy and status retries, over superagent. A change to one changes the other: `test/browser-activity-logger.test.ts` replays each scenario through both, the server one given `collectionIdOf`, and compares what the Forest server receives apart from the source header. Approval requests share `src/approval-request.ts` with the server entry, only the transport differs.
- `yarn build` emits the CommonJS `dist/` with tsc, and `dist/browser.mjs` and `dist/browser.cjs` with esbuild, superagent left external and the CommonJS dependencies bundled with `global` defined. The `exports` map gives a browser bundler the `.mjs` or the `.cjs`, and Node the `.mjs` or tsc's CommonJS. A dependency imported from the browser entry is imported by default or by a full file path (`jsonapi-serializer/lib/deserializer.js`): Node ESM cannot read a named export from most CommonJS packages.
- `exportCsv` streams to a Node `WriteStream` and does not work in a browser. An export the agent refuses rejects with an `AgentHttpError` carrying its reason, decompressed when a proxy gzipped it, and one that never reaches the agent, or whose connection is cut while the CSV streams, with `AgentUnreachableError` or `AgentTimeoutError`, like any other call. An HTML page or a redirect that leads to no CSV rejects with `UnexpectedAgentAnswerError` and writes nothing, and a destination that fails or is closed before the end stops the download and rejects. Like the admin UI, an export has no timeout, whatever the client's `timeoutMs`: only its own `maxTimeAllowed` cuts it, with `AgentTimeoutError`.

## Activity log

- Turn it on: `createRemoteAgentClient({ activityLogger: createActivityLogger({ serverUrl, serverToken, renderingId, source: ActivityLogSource.X, logger }) })`, both from `@forestadmin/forestadmin-client`. A page passes `forestServer` instead (see Browser entry). Approval requests are filed with that logger's Forest server connection; without a logger an action that needs an approval cannot request one.
- Each method writes its own entry: `list` logs `index`, `search` or `filter` from its options, a segment's or a live query segment's `list` the same on its collection (the entry does not name the segment, and the segment alone is no filter: `index`), `getOne` logs `index`, a relation `list`, `get` or `target` logs `listRelatedData` on the parent record, `get` one entry for both of its reads, `create` / `update` / `delete` / `associate` / `dissociate` and `action.execute()` log a write. An action's entry is opened only once its values pass the check, just before the execute is sent: loading or filling the form, an unknown action and refused values log nothing. `exportCsv` logs `export`, every page of an audit trail `openRecordHistory` or `openProjectHistory`. `count` and the charts log nothing.
- A caller only turns logging on or off: what an entry says is decided here. A relation is named by its field's `displayName` in the client's schema, else its name: a list is labelled `list relation "<name>"` plus its search and filter, a `get` or `target` read `list relation "<name>"`. `activityLogLabel` is deprecated.
- A method's last argument runs a `beforeCall` once the entry exists, right before the agent is called, even with logging off: the workflow executor writes its idempotency marker there. `onLogged` is its deprecated name.
- On the server entry, entries go to the Forest server by collection name, or by collection id and workflow run when `collectionIdOf` is set. An entry naming no collection, such as `openProjectHistory`, goes by rendering, since the by-name route requires a collection. The browser entry always sends the collection id, null for such an entry.
- A write whose entry cannot be created throws `ActivityLogBlockedError` and does not run. A read runs and the failure is logged. A 401 or 403 from the audit store refuses both, unless `onExpiredCredential` is set, in which case a 401 lets a read run.
- An action sent for approval: its entry is marked `canceled`, and once the approval request is filed one `createApproval` entry is written and marked `completed`. Failing to write it is logged and changes nothing for the caller.
- An execute that got no answer (timeout, connection reset, gateway 502/504) throws `ActionOutcomeUnknownError` and leaves its entry `pending`: the action may have run. The execute is allowed the client's `actionTimeoutMs`, 30 s by default, or the call's own `maxTimeAllowed`, apart from the `timeoutMs` of every other call.
- A call that reaches no agent method is logged by the surface with `activityLogger.run(entry, operation)`. A page holds no logger, so it cannot log such a call yet.
- Status transitions are fire-and-forget: call `drainActivityLogs()` from `@forestadmin/forestadmin-client` on shutdown and in tests. The browser logger has no drain: a page keeps no shutdown.

## Acting for an end user

A request made with a Gateway service account key may act for one end user, named by `X-Forest-End-User` (`END_USER_HEADER`); without the header it is served as the service account itself. The rules live here so `mcp-server` and `agent-bff` apply the same ones:

- `resolveEndUser({ acceptsEndUser, headerValues: req.headersDistinct[END_USER_HEADER] })` returns the end user, `undefined` when no header is sent, and throws `EndUserRefusedError` with `reason` `invalid` (blank, two values, over 255 characters, anything but printable ASCII, a comma) or `not-accepted` (any value with `acceptsEndUser: false`, as for an OAuth user). Its message never carries the value.
- `withEndUserTags(userTags, endUserId)` gives the agent token's tags: `endUser.id` (`END_USER_ID_TAG`) set to the end user, every user tag starting with `endUser.` dropped whatever its case.
- `await client.assertResolvesEndUserScopes()` resolves only when the agent's `agentCapabilities.resolvesEndUserScopes` is `true`, and throws `EndUserRefusedError` `agent-cannot-enforce` on anything else, a missing route or an unreachable agent included.

## Commands

```bash
yarn workspace @forestadmin/agent-client build
yarn workspace @forestadmin/agent-client lint
yarn workspace @forestadmin/agent-client test
# single test:
yarn workspace @forestadmin/agent-client test -- query-serializer.test.ts
yarn workspace @forestadmin/agent-client test -- -t "serializes filters"
```

## Gotchas

- **Backend duality (Node `@forestadmin/agent` vs Ruby `forest_liana`) is a first-class concern.** Operators are PascalCase internally but `QuerySerializer` must emit snake_case (`greater_than`) because the Ruby agent requires it. `fields[...]` projections are joined with commas (not repeated params) because Rack collapses repeated params to the last value. `FieldFormStates.loadInitialState` deliberately swallows a 404 on `/hooks/load` only for Ruby (which omits the route when `hooks.load` is false) and falls back to the schema's static fields. Preserve these behaviors and their explaining comments when editing.
- **Relation field projection** uses the `relation@@@field` separator convention in `fields[]` (see `QuerySerializer.formatFields`); malformed separators are silently skipped.
- **A relation list is projected on the listed collection**, not the parent: the agent reads `fields[<listed collection>]`. `collection.relation(name, parentId)` reads it from the client's schema; a client whose schema has no fields passes it as `{ listedCollection }` (or the plain string of 1.21). Without either the relation name is used, which is only right when the relation is named after its collection.
- **A relation with no `/relationships` route** (a belongs-to) is read with `collection.relation(name, parentId)`: `.get({ fields })` returns the related record as `{ collection, id, values }`, and `.target(field?)` only what it points to, `{ id, type? }`. Both answer `null` when the relation is unset, `get` also when the caller cannot read the related record, and both throw `RecordNotFoundError` when the parent is gone, whether the agent answers 404 or a 200 without it. `get` reads the related collection from `listedCollection` or the schema, as a relation list does, and its keys from the schema's `isPrimaryKey` fields: a polymorphic relation needs `listedCollection`, and a relation whose collection or keys are unknown throws before any call rather than guessing how to split an id. A forest_liana schema older than 9.17.6 carries no `isPrimaryKey`, so `get` throws on it. The parent is read raw because the deserializer drops a linkage with no `included` entry (forest-rails smart relations), a forest-rails `field ... reference:` attribute is read too, and exactly one field is projected because the agent rejects several sub-fields of one relation.
- **`count()` returns `number | null`**: `null` when the agent answers that count is deactivated for the collection (`{ meta: { count: 'deactivated' } }`).
- `RecordId` can be a composite (array) id; always route ids through `serializeRecordId` (`record-id.ts`) before putting them in a path/body.
- Root-client chart methods on a freshly `new RemoteAgentClient()` (no params) throw "HttpRequester is not initialized" — that guard lives only in `Chart.loadChart`, and only the `createRemoteAgentClient` factory wires the requester up.
