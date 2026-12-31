# Audit trail

Capture who changed what (before/after) for every change Forest performs through its data layer,
and persist it into a SQL database — built directly into the agent.

The audit trail has two decoupled parts, both handled by the agent:

- **Capture** — datasource-agnostic. Forest's collection hooks instrument every collection, so it
  works the same whether the audited datasource is SQL, Sequelize or Mongo.
- **Storage** — a SQL store (Sequelize-backed) that creates the `forest` schema and creates/evolves
  the `audit_logs` table through versioned migrations. The connection is provided by the caller as
  a connection URI string.

## Use it in an agent

Pass an `auditTrail` option to `createAgent`. The agent constructs the SQL store, registers the
CRUD hooks on every collection, and mounts the record-history routes only when this option is set.

The agent ships `sequelize`, `umzug` and the PostgreSQL driver (`pg`, `pg-hstore`), so the option is all
it takes, even in an agent whose main datasource isn't SQL.

```ts
import { createAgent } from '@forestadmin/agent';

const agent = createAgent({
  /* ...your usual options... */
  auditTrail: {
    // `connectionString` may point to an empty database, the database already used by the agent,
    // or a database that already contains the `forest` schema — the schema and table are created
    // only when missing.
    connectionString: process.env.AUDIT_TRAIL_DATABASE_URL,
  },
});
```

That's the whole integration. When the agent starts, it opens the connection and runs any pending
migrations to create/upgrade `forest.audit_logs` — so a bad connection string or a broken migration
fails fast at startup rather than on the first audited write. Every create / update / delete
performed through Forest then writes one row per record, and the **Historic** tab in the UI reads
from the same table.

### Recommended: gate it behind an environment variable

Keeping the connection string in an env var lets you enable the audit trail per environment and
keep it inactive when unset:

```ts
const agent = createAgent({
  /* ...your usual options... */
  auditTrail: process.env.AUDIT_TRAIL_DATABASE_URL
    ? { connectionString: process.env.AUDIT_TRAIL_DATABASE_URL }
    : null,
});
```

## Options

| option             | default       | description                                                                  |
| ------------------ | ------------- | ---------------------------------------------------------------------------- |
| `connectionString` | _(required)_  | Postgres / SQL connection string for the storage                             |
| `schema`           | `forest`      | schema that namespaces Forest-owned tables (ignored on dialects with no schemas) |
| `tableName`        | `audit_logs`  | name of the audit table                                                      |
| `redact`           | `{}`          | `{ [collection]: string[] }` — field values to mask while still recording the change |
| `critical`         | `false`       | `true` refuses a write when its pending audit entry fails to record; see [Write protocol](#write-protocol) |

### Redaction

A redacted field still produces an audit entry when it changes (so the change is recorded), but its
value is replaced by the `[redacted]` sentinel instead of being stored:

```ts
auditTrail: {
  connectionString: process.env.AUDIT_TRAIL_DATABASE_URL,
  redact: { users: ['ssn', 'password'] },
},
```

Use the collection name the agent exposes, and the field names before `renameField`: if `ssn` is
renamed to `socialNumber`, redact `ssn`. Only top-level fields can be redacted. Smart action forms use the list of the action's collection, matched on the form
field names.

A name which matches no field is reported by a warning when the agent starts, and nothing is masked
for it. The warning can be ignored when the name is the one of a smart action form field.

A field or a collection removed from the agent (`removeField`, `removeCollection`) is never stored.

Fields are stored under their names before `renameField`, and the agent renames them when it serves
the entries: a rename covers the whole history. Entries stored by an agent which kept the renamed
names are served as they were stored.

## What gets stored

The `forest.audit_logs` table has one row per audited change:

| column               | description                                                       |
| -------------------- | ------------------------------------------------------------------ |
| `id`                 | auto-increment primary key; exposed in the API response too, as `id` |
| `timestamp`          | when the change happened                                           |
| `operation`          | `create` / `update` / `delete` / `action` / `action_failed`        |
| `collection`         | audited collection name                                            |
| `record_id`          | packed record id (primary keys joined with `\|`); `null` for a `create` row still `pending` (the record's id isn't assigned yet) |
| `user_id`            | id of the Forest user who made the change                          |
| `user_first_name`    | that user's first name, denormalized at write time                 |
| `user_last_name`     | that user's last name, denormalized at write time                  |
| `user_email`         | that user's email, denormalized at write time                      |
| `action_name`        | the smart action's name, for `action` / `action_failed` rows only (`null` otherwise) |
| `correlation_key`    | per-request correlation id (groups one request together)           |
| `previous_values`    | values before the change (JSON)                                    |
| `new_values`         | values after the change (JSON)                                     |
| `status`             | `pending` or `done` — see [Write protocol](#write-protocol)         |

The identity columns (`user_first_name`/`user_last_name`/`user_email`) are copied from the caller
**at the moment of the write**, not looked up live from the current user record: a row reflects who
acted *then*, not who holds that user id today (a renamed, deleted or reassigned account doesn't
rewrite history).

`previous_values` / `new_values` store **only the parts that actually changed**: for a JSON column,
nested objects and arrays of objects are diffed structurally, so a single sub-field change records
just that leaf rather than the whole document. A key present on only one side (a nested field that
was added, or one that was removed) is simply **omitted** from the other side — never written as a
placeholder — so `'key' in previousValues` is itself the signal that the key didn't exist before.

Writes initiated from inside a smart action or a hook are audited too — `context.collection` and
`context.dataSource` calls go through the internal hook decorator and produce rows under the same
correlation key as the request. With `critical: true`, they are refused like any other write when
their entry can't be recorded. Writes made from an override (`overrideCreate`, `overrideUpdate`,
`overrideDelete`) are not seen: only the overridden operation is.

The action invocation itself is also recorded — one row per targeted record, or one row attached to
no record (`record_id: ''`) for a global action or a select-all bulk run. This is the only way a
smart action shows up in the trail when its `execute()` doesn't go through the Forest data layer
(e.g. it calls an external API): the before/after hooks above can't see that.

`previous_values` holds the form the operator submitted (redacted per `redact`); `new_values` holds
a summary of what the action answered — `type`, plus whichever of `message`, `name`, `mimeType`,
`method`, `url`, `path` apply to that result. A `Success`/`Error` result's `html`, a `Webhook`'s
`headers`/`body` (which routinely carry credentials) and a `File` result's contents are deliberately
dropped — file bytes don't belong in an audit table.

`operation` is `action`, or `action_failed` when the action either threw (`new_values` is then
empty — there was no answer to summarize) or resolved with an `Error`-type result (`new_values` then
holds that result's `type`/`message`). Neither value object is a record's before/after: they hold a
form and a reply, not column values, so **an action row is excluded from the `/state` (state-at-a-
past-timestamp) route** rather than replayed as a diff — an action's effect on the data still shows
up through the `create`/`update`/`delete` rows it produced under the same correlation key.

Which action ran **is** recorded here, in `action_name` (unlike a create/update/delete row, where
it's always `null`).

## Recording a change made outside Forest

When a smart action changes data through an API rather than through Forest, no hook sees the change.
The action declares it with `context.auditTrail.record()`, once per impacted record:

```ts
collection.addAction('Suspend', {
  scope: 'Single',
  execute: async (context, resultBuilder) => {
    const before = await context.getRecord(['id', 'status', 'limit']);
    await api.suspendAccount(before.id);
    const account = await api.getAccount(before.id);

    await context.auditTrail.record({
      collection: 'accounts',
      recordId: before.id,
      before,
      after: { id: account.id, status: account.status, limit: account.limit },
    });

    return resultBuilder.success('Account suspended');
  },
});
```

| field        | description                                                                          |
| ------------ | ------------------------------------------------------------------------------------ |
| `collection` | collection whose history gets the entry; not necessarily the one of the action       |
| `recordId`   | primary key, as an array in the order of the key columns when it is composite        |
| `before`     | state before the change, `null` when the change created the record                   |
| `after`      | state after the change, `null` when the change deleted the record                    |

`before` and `after` are both required: `undefined` is logged as an error and stores nothing, rather
than being taken for a creation or a deletion.

Don't call it for a write made through `context.collection` or `context.dataSource`: that write is
already audited, and the change would be stored twice.

The agent computes the diff, applies `redact`, and fills in the user and the correlation key, so the
entry is grouped with the action that made it. Use the same field names as in the rest of the
action: the names before `renameField`.

- **Give the same fields on both sides.** A field missing (or `undefined`) on one side of an update
  is ignored with a warning, as it can't be told apart from a field really added or removed.
- **Give the values in the same format on both sides.** They are compared as they are: a date
  written `2026-01-01T00:00:00Z` before and `2026-01-01T00:00:00.000Z` after is a change.
- Fields which are not columns of the collection are ignored with a warning. A collection the agent
  does not expose is recorded as given, with a warning: this is expected on an RPC agent recording
  for a collection only its gateway knows.
- A change on a collection hidden with `removeCollection` is not stored, and logs a warning.
- **Give the whole record when it is created or deleted**: `/state` rebuilds the record from that
  entry, so a field left out is missing from its past states.
- It works in the actions defined on the agent, not in those of a `DataSourceCustomizer` passed as a
  data source: there, the call only logs a warning.
- Nothing is stored when no field changed.
- **It is best effort, even with `critical: true`**: the change already happened, so a failure is
  logged and the action goes on. Without the `auditTrail` option, the call only logs a warning.

## Write protocol

Every row is written in two phases: a `pending` row is inserted **before** the write runs, carrying
whatever is already known at that point (identity, `record_id` where it exists yet, the
before-values); once the write resolves, that same row is updated to `status: 'done'` with the
values the write actually produced (`operation`, final `record_id`, `previous_values`, `new_values`).

This replaces a simpler fire-and-forget append after the fact, and exists for one reason: recording
*after* the write means a broken audit store fails the request at the one moment failing is
useless — the write already committed. Recording *before* means the request can instead be refused
before anything happens, if that's what you want.

That's what the `critical` option controls:

- **`critical: false`** (default) — a failure inserting the pending row is logged and swallowed; the
  write proceeds exactly as it does today, just without an audit entry for it. **This means a write
  can succeed with no audit row at all** — configuring `auditTrail` alone does not guarantee every
  write gets one; it is a best-effort audit trail until `critical` says otherwise.
- **`critical: true`** — the same failure instead refuses the operation: nothing is written, no
  compensating write is issued.

The **"no unaudited write" guarantee only holds under `critical: true`**. What it buys, precisely,
is no unaudited write, not every row holding exact after-values. A row left `pending` means the
write may or may not have landed — the confirm step that would have flipped it to `done` never ran,
for whatever reason (a crash, a lost connection, the process being killed between the write and the
confirm). That residue is evidence a write was attempted and never confirmed, and reading it that
way is the point: don't delete a `pending` row, don't fill it in — its very presence tells you where
to look.

A write that matches a record but changes nothing still confirms its row to `done` — the write
itself resolved, so leaving the row `pending` (or skipping it entirely) would misrepresent a
completed no-op as one that never landed. `previous_values`/`new_values` are simply both empty on
that row.

A bulk update or delete's before-write snapshot is capped at 1000 records. Under `critical: false`,
hitting the cap logs an explicit warning naming the collection and operation and proceeds, auditing
only the first 1000 matched records — the "no unaudited write" guarantee above doesn't extend past
the cap in this mode. Under `critical: true` it does: hitting the cap refuses the whole operation
instead, so it stays true that nothing is ever written without a pending row for it.

A smart action's targeted selection is capped the same way, at the same 1000 (one shared constant,
so the two can never drift apart the way this cap and the Ruby agent's once did). Naming a subset of
the targets when the true selection is wider would be a false record of what the action actually
covered, so instead of truncating, an over-cap selection is recorded the same way a global or
select-all run already is: one entry attached to no record. `critical: false` logs a warning and
proceeds that way; `critical: true` refuses the action before it runs, for the same reason it
refuses an over-cap bulk write.

## HTTP routes

When `auditTrail` is set, the agent exposes four routes, all behind Forest's auth. The three
record-scoped ones are gated by `assertCanRead` on the collection they name; the cross-collection
timeline has no target collection, so it checks `canRead` per collection and queries only the ones
that pass. When the caller's role has a record-level scope on that collection, every record-scoped
route below — including the correlation lookups — additionally requires the target id to currently
exist and match that scope. A scope can't be evaluated against a record that
no longer exists, so this only refuses a still-existing, out-of-scope id: once a record is genuinely
deleted, anyone who can read the collection can see its history, reconstructed state, or correlated
operations, scope aside — inspecting what was deleted is much of the point of an audit trail.

One exception: once a record is gone, the values its rows captured while it existed are still tested
against the caller's scope. A `delete` row's `previousValues` is the record's full last known state —
if that state itself would have failed the scope (e.g. it belonged to a team the caller isn't scoped
to), it is withheld (replaced with `{}`) while the row itself — that a deletion happened, by whom and
when — stays visible. **Each side of a row is tested against its own values**, so an `update` keeps
the side that is in scope and loses the one that isn't. `action` / `action_failed` rows hold a
submitted form and a result summary rather than column values, so the scope doesn't apply to them.

The same test covers **every route that serves those values**: the history route, the two
correlation lookups, and `/state`, whose whole answer is the reconstruction — it returns
`{ "data": null }` when the reconstructed record fails the scope, rather than handing back through
one route what another withheld.

The record is re-checked once the audit rows are in hand, on all three routes. The audit trail lives
in its own database, often its own engine, so no single snapshot spans the permission check and the
audit read; a record deleted in between is treated as a request starting a moment later would have
treated it, and one moved out of the caller's scope in between is refused. The extra read only
happens for a scoped caller — with no scope there is nothing to withhold.

Both reads count, and neither can clear the other, as in agent-ruby. A record gone at either read is
treated as gone: an id freed by a delete and taken by another record since answers for itself, never
for the rows of the record that held it before. And the re-read runs even for a record already gone
at the first check, so an id since taken by a record the caller cannot read is refused (404).

**An id freed and taken since has two lives.** A live record in the caller's scope says nothing
about the rows filed under its id before it took the id: they are an earlier record's. The boundary
is the id's latest confirmed `delete` (the earlier record's last row) or `create` (the current
record's first), whichever is later; the `create` covers an id freed with no confirmed `delete`, by a
primary-key move or a delete that was never confirmed. Those rows go through the same withholding as
a record gone for good — on the history route (with `search` and `fields` matched against the served
values, so the count and the authors cannot leak them either), on the correlation lookups, and on
`/state`, whose reconstruction at an instant before the boundary is tested against the scope
(strictly before: at the boundary's own instant the state already includes a replacement `create`
sharing it). A `pending` row marks no boundary, since it may never have landed.

That test only runs when the snapshot can actually answer it. The capture keeps the writable columns
(plus the packed record id), so a scope reaching for anything else — a read-only column, a relation,
a field stored redacted — has no honest answer in the snapshot and the values are withheld rather
than matched against a missing key: absent is not the same as passing.

A captured `null` is tested the way the database tests a `NULL`: it answers only a condition asking
for the null itself (`Blank`, `Missing`, `Equal` null, an `In` list holding null), never a negated or
ordered one. In memory `status != 'private'` holds for a null status and `null < 5` coerces to
`0 < 5`, while the scoped read that guarded the live record left that record out — without this, a
record the caller could never read alive would become readable once deleted. On a datasource whose
own `!=` keeps a NULL (Mongo's `$ne`), this is stricter than the live read, never looser.

Primary keys are the exception, read back from the row's own id — but only for the side that id
speaks for. A row is filed under the identity the record ended up with, so its id answers for a
`create`, a `delete` and the new side of an `update`, never for what an update moved away from. A
key the snapshot never carried is read-only and cannot have moved, so it is filled on either side; a
key the trail **redacts** is writable and can have moved, so it is filled only where the row's id is
authoritative.

What that costs depends on what the row holds, because only a confirmed `update` stores a diff:

- **a confirmed `update`** carries a column only when it changed, so a redacted primary key is
  present exactly when the key moved. The previous side is withheld on real moves and nowhere else.
- **a pending `update`** carries the whole writable column set, so a redacted primary key is present
  whether or not the key moved. Its previous side is withheld either way, until the row is confirmed.
- **`/state`** reconstructs a gone record from a `delete` row, which also carries the whole column
  set — so any gone record whose writable primary key is redacted is withheld there, move or no move.

Carrying the id the key moved from is what would buy that precision back; until then the loss is
values withheld from a caller entitled to them, never the reverse.

### `GET /forest/_audit-trail/{collection}/{recordId}` — per-record history

Returns the current page of history together with the filtered total:

```json
{ "data": [ /* current page rows */ ], "meta": { "count": 137 } }
```

`meta.count` reflects the active filters (not the absolute total) and is independent of the page.

On the **first fetch only** (no `page[number]` given at all — an explicit `page[number]=1` does not
count), the response also carries `meta.availableUsers`: the distinct authors matching the active
filters, independent of pagination —
`[{ "id": 1, "firstName": "Jane", "lastName": "Doe", "email": "jane@forest.dev" }, ...]`. Any later
fetch (an explicit `page[number]`, whatever its value) omits the key entirely rather than sending an
empty array, so the front is expected to keep the list it already saw — the same rule Forest's
activity-logs route uses.

Optional filters (all combine with `AND`; omitting them keeps the full history):

| query param | format                                    | effect                                            |
| ----------- | ------------------------------------------ | -------------------------------------------------- |
| `userIds`   | comma-separated integers `12,45`           | keep only entries whose `userId` is in the list   |
| `operations` | comma-separated operations `create,delete` | keep only entries recorded under one of them   |
| `startDate` | `YYYY-MM-DD` or datetime (incl.)           | keep entries from this lower bound onward         |
| `endDate`   | `YYYY-MM-DD` or datetime (incl.)           | keep entries up to this upper bound               |
| `fields`    | comma-separated column names `city,street` | keep entries whose change touched at least one   |
| `search`    | free text, trimmed; empty ⇒ absent         | keep entries matching the term                    |

`startDate` / `endDate` are interpreted as **local wall-clock time** in the request `timezone`
(e.g. `Europe/Paris`); the route converts each bound to a UTC instant before querying the store.
Two shapes are accepted:

- **Bare day** `YYYY-MM-DD` — `startDate` snaps to the start of the day (`00:00:00.000`), `endDate`
  to the end (`23:59:59.999`).
- **Datetime** `YYYY-MM-DD[T| ]HH:mm[:ss]` — `T` or a space separator, seconds optional. The given
  time is used as-is; when seconds are omitted, `endDate` is completed to `:59.999` and `startDate`
  stays at `:00.000`.

Both bounds are **inclusive**.

`search` matches, case-insensitively as a substring:

- `action_name`
- `user_first_name`, `user_last_name`, `user_email`
- the keys and the scalar values of `previous_values` and `new_values`, **at any depth** — a search
  for `Lyon` finds `{"address":{"city":"Lyon"}}`

It does **not** match `operation`, `correlation_key`, `record_id`, `collection`, `status` or
`timestamp` — machine identifiers a user would never search, and matching them produces confusing
hits. The match runs as a SQL `WHERE` clause against the serialized JSON text (a per-dialect
containment/text cast, same idea as the `fields` filter above), not an in-memory scan of fetched
rows, so it composes with pagination and `meta.count` the same way every other filter does. A
redacted value can never match a search for the real value: `redact` replaces it before the row is
ever written, so the real value was never in the database to find.

Nor can a search confirm a value the scope withholding hides. On a record gone for good under a
caller's permission scope, `search` and `fields` are matched against the values as served, never as
captured — in SQL, which rows come back, `meta.count` and `availableUsers` would each say whether a
withheld value holds the term. The rows are read without those two filters, in batches of 500 that
each continue past the last row read, never at an offset, and bounded at the instant the scan
starts. They are matched and paged as they go, keeping only the page asked for. Only a gone
record's history pays that scan, and it is one record's history — the same rows the SQL search
would have scanned without an index. That holds too for a record deleted while the request was in flight:
the second read of the record decides the withholding, so the SQL-matched answer is discarded and
the history scanned the same way.

**Keys of related records.** Where the caller has a scope applying to related records, the keys of
the records outside it are left out of `previousValues`, `newValues` and a past `/state`, on every
route: a foreign key reads `null`, and a key held in an object, a list or a map is left out as it is
from the record itself. `search` is then matched against the values as served: the SQL match narrows
the rows, and each is matched again once its keys are left out, in the same batches of 500. What an
action recorded is served as it is. A field made with `importField` reads `null` wherever such a scope
covers a collection it is imported through, as an entry does not tell which record its value came from.
So does a name that is no longer a column of the collection, removed or renamed since: nothing tells
what it referred to. A foreign key serving several relations reads `null` once one of them leads
outside the scope.

Matching the *serialized* text rather than a structural walk of the parsed value is cheap and still
correct for "keys and scalar values". The term is escaped the way JSON escaped the values, so `5"`
finds the row whose JSON text holds `5\"`, and a bare quote can't match the document's own
structure. The redaction mask is removed before matching, so `search=redacted` confirms nothing.
Both hold on the served-value path too, and both mirror agent-ruby. One thing remains inherent to
the approach: a punctuation-only term (`,`, `:`, `{`) matches almost any row whose diff has more
than one key, since those characters are JSON structure rather than content.

Defensive parsing:

- `userIds`: non-numeric tokens are dropped (`12,abc,45` → `12,45`); if nothing numeric remains the
  filter is ignored.
- `operation`: the set is closed (`create`, `update`, `delete`, `action`, `action_failed`), and an
  unrecognized value returns **HTTP 400** rather than being dropped — a silently ignored filter
  returns unfiltered rows into a list the caller believes is filtered.
- `startDate` / `endDate`: a value matching none of the accepted formats returns **HTTP 400**.

**Pagination** follows JSON:API: `page[number]` is 1-based (default `1`) and `page[size]` defaults
to `20`, capped at `100`. Out-of-bound or non-numeric values fall back to the defaults.

**Sorting** follows JSON:API `sort` on `timestamp`:

- `sort=-timestamp` — newest first. **Default** when the param is absent (or unrecognized).
- `sort=timestamp` — oldest first.

Ties on equal timestamps fall back to insertion order (the auto-increment `id`), so the order is
deterministic and stable across pages whatever the direction and filters.

### `GET /forest/_audit-trail` — cross-collection timeline

The project-level feed: every collection at once, for the page that shows what happened across the
project rather than to one record. Each row carries its own `collection` and `recordId`, so the
client can name and link the record it belongs to.

```json
{ "data": [ /* rows */ ], "meta": { "cursor": { "before": "…", "excludeIds": [12, 11] } } }
```

`sort` reads like the per-record route: newest first by default, oldest first on `sort=timestamp`.
The cursor follows the direction — `before`, an inclusive upper bound, newest first; `after`, an
inclusive lower bound, oldest first — and `meta.cursor` hands back the one the walk uses. The bound
for the other direction is ignored.

**Detail values follow the same rule as the per-record routes:** a caller who can read a collection,
with no scope on it, gets its rows with `previousValues` and `newValues`, whatever their permission
level. Someone who can
read the collection can already read each record's history one at a time, so the feed serves the same
values in aggregate. Who can open the project's Activity Logs at all is decided per team by Forest
(the `activityLogs` feature a team can be deactivated for), not by this route. The capabilities
payload advertises the route as `canUseAuditTrailTimeline`, true only when the store implements
`listTimeline`, and `canSortAuditTrailTimeline` alongside it: an agent without that flag serves the
feed newest first whatever `sort` asks. A custom `listTimeline` must honour `order` and `after`.

**Permissions.** Only the collections the caller can read are queried. A collection the caller's
team has a **record-level scope on is left out entirely**, whatever the scope's condition, even one
every record passes: a scope can't be evaluated across a whole timeline without fetching every record
it mentions. A caller scoped on every collection therefore gets an empty timeline. On the project's
Activity Logs page, such a collection still shows its Forest activity logs, without diffs, since
Forest never filtered those by roles or scopes; each record's own history route still serves its
audit trail.

**Filters** are the per-record route's, minus `fields` (a column name means nothing across
collections): `userIds`, `operations`, `startDate` / `endDate` / `timezone`, `search`, parsed exactly
the same way — including the 400 on an unrecognized `operation`.

A caller with a scope applying to related records gets the same answer as on a record's own history:
the keys outside the scope are left out, and `search` matches the values as served, reading on until
the page is full. `availableUsers` then lists the authors without the search, since the authors of
its matches would tell what a left out key holds.

**Paging is by cursor, not offset.** A project-wide feed keeps growing at the head, so an offset
silently shifts rows across pages. `page[size]` still applies (default `20`, capped at `100`), and
`meta.cursor` carries the next page's position — `null` once the last row has been served:

| query param   | format                          | effect                                              |
| ------------- | ------------------------------- | --------------------------------------------------- |
| `before`      | ISO instant                     | **inclusive** upper bound on `timestamp`            |
| `excludeIds`  | comma-separated integers        | row ids already served at that boundary             |

The bound is inclusive on purpose: rows sharing the boundary timestamp must not fall between two
pages, so they come back and `excludeIds` drops the ones already sent. Ties order by descending `id`
(insertion order), and a timestamp holding more rows than fit on one page accumulates its exclusions
across pages rather than looping. Feed the two values back verbatim; don't synthesize them.

`meta.cursor` is also `null` if the walk cannot move past the current timestamp — staying on one
must always add at least the last row's id to the exclusions, so a cursor that would come back
unchanged ends the walk instead of repeating the page forever.

**Authors.** On the first page only (no `before`), `meta` also carries `availableUsers`: the
distinct authors matching the active filters across the collections queried, independent of the
cursor, in the per-record route's shape. Later pages omit the key rather than send `[]`, so a client
keeps the list it already saw.

A custom `AuditStore` that doesn't implement `listTimeline` simply doesn't get this route mounted.
One that implements `listTimeline` without `listTimelineUsers` serves the rows with no
`availableUsers`.

### `GET /forest/_audit-trail/correlation/{correlationKey}`

Returns `{ data: AuditRecord[] }` — the operation(s) recorded under one `correlationKey` for a
single record (usually one), oldest first, or an empty array if none.

| query param    | required | effect                                                       |
| -------------- | -------- | ------------------------------------------------------------ |
| `collection`   | yes      | collection the record belongs to (also the permission scope) |
| `recordId`     | yes      | packed record id to scope the lookup                         |
| `timezone`     | no       | accepted for parity with the per-record route                |

A missing `collection` or `recordId` returns **HTTP 400**.

### `GET` / `POST /forest/_audit-trail/correlations` — batch

Returns `{ data: AuditRecord[] }` — a **flat** list of every record whose `correlationKey` is in
`correlationKeys`, scoped to one record (the client groups by `correlationKey`).

| query param       | required | effect                                                       |
| ----------------- | -------- | ------------------------------------------------------------ |
| `correlationKeys` | yes\*    | comma-separated keys; blank tokens are dropped               |
| `collection`      | yes      | collection the record belongs to (also the permission scope) |
| `recordId`        | yes      | packed record id to scope the lookup                         |
| `timezone`        | no       | accepted for parity with the per-record route                |

\* `correlationKeys` is bounded by the page size (≈20). To avoid any URL length limit, the same
route also accepts **`POST`** with a JSON body
`{ "correlationKeys": [...], "collection", "recordId" }` (the body takes precedence over the
query). An empty/absent key list returns `{ data: [] }` without hitting the store.

## Correlation header

Every response carries an `x-forest-correlation-id` header (a UUID generated once per request and
echoed back through CORS). The same id is set as `caller.requestId` for the duration of the request
and is the value stored as `correlation_key` on every row written during that request.

This header is emitted on every response regardless of whether `auditTrail` is configured — it isn't
a signal that the feature is enabled. `POST /forest/_internal/capabilities` reports
`agentCapabilities.canUseAuditTrail: true` when it is; the frontend should gate the History tab on
that flag, not on the header's presence.

## Schema migrations

The `audit_logs` table is created and evolved through versioned
[Umzug](https://github.com/sequelize/umzug) migrations rather than `sync()`, so schema changes are
actually applied to existing databases (a plain "create if not exists" would silently skip them).

- Applied migrations are tracked in a dedicated `{tableName}_migration` table (e.g.
  `audit_logs_migration`), scoped per `tableName` so two stores configured with different table
  names in the same schema never share migration state, and kept separate from the default
  `SequelizeMeta` so it never shares migration state with another component writing to the same
  database.
- Each migration's name is qualified with the schema and table it targets — e.g.
  `forest.audit_logs:001-create-audit-logs` — so it's self-descriptive when read directly out of
  that table, without needing to already know which physical table you're looking at.
- Pending migrations run automatically when the agent starts (`agent.start()` awaits the bootstrap
  before mounting the router).
- **Multiple instances:** on Postgres the migrations run inside a transaction-scoped advisory lock,
  so several agents booting at once apply them one after another instead of racing on the same
  DDL — the losers block on the lock, then find the migration already applied and continue. The
  `forest` schema is created (and committed) first, before the lock, since the migration runner
  opens its own connection and would not see an uncommitted `CREATE SCHEMA`; that step is made
  idempotent (existence check + tolerating a concurrent "already exists").

**Evolving the table (maintainers):** append a new migration to the array built in
`packages/agent/src/audit-trail/migrations.ts` and update the model in `sql-store.ts` to match.
Never edit, reorder or delete an existing migration once it has shipped, and keep changes
additive/backward-compatible — the connection string may point at the customer's own database.

## Notes

- **Source vs storage are independent.** You can audit a **Mongo** datasource and persist the
  trail into **Postgres** — the SQL columns are decoupled from the audited source.
- The store is constructed when the agent is built, but the actual connection and pending
  migrations only run during `agent.start()`. Any connection or migration error therefore surfaces
  at startup, not on the first request.
- **A renamed record's history doesn't walk back past the rename.** This agent files an update
  under the record's new id when a writable primary key changes, but has no `previous_record_id`
  column to chain that update back to the old id (the Ruby agent does have one). The same record
  shows a complete timeline on the Ruby agent and a history beginning at the rename here, until this
  column is ported.
