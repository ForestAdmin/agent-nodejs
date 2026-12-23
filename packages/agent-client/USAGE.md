# Calling agent-client

One call example per public method, with the behaviour its types do not show. The rules for changing the package are in [`CLAUDE.md`](./CLAUDE.md).

## Create a client

```ts
const client = createRemoteAgentClient({
  agent: { url: 'https://agent.example.com' }, // or { dispatcher } for an agent in the same process
  token,
  schema: collections, // needed by actions, and to resolve relations
  timezone: 'Europe/Madrid',
  activityLogger: createActivityLogger({
    serverUrl,
    serverToken,
    renderingId,
    source: ActivityLogSource.MCP,
    logger,
  }),
});
```

- `createActivityLogger` and `ActivityLogSource` come from `@forestadmin/forestadmin-client`. Without `activityLogger`, nothing is logged and no approval request can be filed.
- The time zone defaults to `Europe/Paris`. A call's own `timezone` wins over the client's.
- A call times out after 10 s (`timeoutMs`), an action's execute after 30 s (`actionTimeoutMs`), an export never, unless given `maxTimeAllowed`.

In a page, import from `@forestadmin/agent-client/browser`:

```ts
const client = createRemoteAgentClient({
  agent: { url: agentUrl },
  token: () => session.agentToken,
  onUnauthorized: () => session.logOut(),
  forestServer: { source: 'front', url, token: serverToken, renderingId, collectionIds },
});
```

- It sends the session cookie, sets no timeout by default, and always logs.
- A logged call on a collection missing from `collectionIds` throws before any request.
- A 401 calls `onUnauthorized` only if the refused token is still the current one.
- `exportCsv` does not work in a page: it writes to a Node `WriteStream`.

## Records

```ts
const customers = client.collection('customers');

await customers.list({
  filters: { field: 'age', operator: 'GreaterThan', value: 18 },
  search: 'Ada',
  sort: { field: 'name', ascending: true },
  fields: ['name', 'address@@@city'],
  pagination: { size: 20, number: 1 },
});
await customers.search('Ada'); // same as list({ search: 'Ada' })
await customers.listAndCount({ search: 'Ada' }); // { records, totalCount }, one log entry
await customers.count({ search: 'Ada' });
await customers.getOne(42);
await customers.create({ name: 'Ada' });
await customers.update(42, { name: 'Ada L.' });
await customers.delete([42, 43]);
await customers.capabilities(); // the operators of each field
await customers.exportCsv(fs.createWriteStream('customers.csv'), { fields: ['name'] });

await customers.segment('Active').list({ search: 'Ada' });
await customers
  .segment('Active')
  .exportCsv(fs.createWriteStream('active.csv'), { fields: ['name'] });
await customers.liveQuerySegment({ connectionName: 'main', query }).list();
```

- A composite id is an array: `getOne(['acme', 42])`.
- `relation@@@field` in `fields` reads a field of a relation.
- `count` is `null` when the agent has count turned off for the collection.
- An export that fails while it streams rejects and closes its file. One refused before that, by the activity log or because the client has a `dispatcher`, rejects and leaves the file open: close it yourself.

## Relations

```ts
const orders = client.collection('customers').relation('orders', 42);

await orders.list({ fields: ['total'] });
await orders.listAndCount();
await orders.count();
await orders.associate(7);
await orders.dissociate([7]);

const company = client.collection('customers').relation('company', 42);

await company.get({ fields: ['name'] }); // { collection, id, values } or null
await company.target('siret'); // { id, type? } or null. The argument is the related key, `id` by default
```

- `list`, `count`, `associate` and `dissociate` are for a to-many relation. `get` and `target` are for a to-one relation, which has no list route.
- The related collection is read from `schema`. Pass `{ listedCollection }` as a third argument when the schema cannot tell: no fields in it, or a polymorphic relation.
- `get` also needs the related collection's `isPrimaryKey` fields in the schema, and throws without them. forest_liana publishes them since 9.17.6.
- `null` means that the relation is empty or, for `get`, that the caller cannot read the related record. A missing parent throws `RecordNotFoundError`.

## Actions

```ts
const action = await client.collection('orders').action('Refund', { recordIds: [7] });

action.describeForm(); // { fields, requiredFields, invalidValues, canExecute }
await action.setFields({ amount: 10 });
await action.tryToSetFields({ amount: 10, unknown: 1 }); // returns the names it skipped
await action.getFieldNumber('amount').fill(10); // one getter per field type
action.getField('amount').getValue();
action.getFields();
action.doesFieldExist('amount');
action.getLayout();

const result = await action.execute({ approvalRequestMessage: 'Customer called' });
if (isApprovalRequested(result)) console.log(result.approvalRequest?.id);
```

- `execute` refuses a form with an empty required field or an invalid value (`ActionValuesNotExecutableError`), and sends nothing. A `signedApprovalRequest` skips that check.
- An action that needs an approval files the request and returns it. With `skipApprovalRequest`, or without a logger, it throws `ActionRequiresApprovalError`. When the request cannot be filed, it throws `ApprovalRequestCreationError`: the action did not run. After a timeout the request may still have been filed, so check before you retry.
- `ActionOutcomeUnknownError` means that the action may have run: a timeout, a cut connection, a 502 or a 504. After a 503, or on a server a refused connection, the original error is thrown and the action did not run. A page cannot tell a refused connection from a cut one, so it gets `ActionOutcomeUnknownError` for both.

## Charts

A smart chart is written in the agent's code and called by its name. A classic chart is built in the admin UI: the caller passes its stored definition.

```ts
await client.valueChart('mrr');
await client.collection('customers').valueChart('spent', { recordId: 42 });
// likewise: distributionChart, percentageChart, objectiveChart, leaderboardChart, timeBasedChart

await client
  .collection('orders')
  .computeChart(
    { type: 'Value', aggregator: 'Sum', aggregateFieldName: 'amount' },
    { recordId: 42, contextVariables: { 'period.selectedValue': 'Q1' } },
  );
await client.queryChart({ type: 'Line', query, connectionName: 'main' });
await client.apiChart(
  { type: 'Value', apiRoute: '/forest/stats/mrr/{{region.selectedValue}}' },
  { contextVariables: { 'region.selectedValue': 'eu' } },
);
```

- `queryChart` returns `null` for a `Value` or an `Objective` whose SQL finds no row.
- `apiChart` fills the `{{variables}}` of its route, URL-encoded. A missing or empty one throws `ChartRouteVariableError`.
- Classic charts are not supported on agents that cannot template them: forest-express before 9, forest_liana before 8.

## Audit trail

```ts
const trail = client.collection('customers').auditTrail(42);

let page = await trail.list({ pageSize: 20, operations: ['update'], search: 'Ada' });
while (page.cursor) page = await trail.list({ cursor: page.cursor });

await client.auditTrail().list({ sort: 'asc' }); // every collection the caller may read whole
```

- Pass the cursor alone: it carries the filters and the page size. It is `null` on the last page.
- `AuditTrailUnavailableError` means that the agent has no audit trail, or cannot sort the project's oldest first. A record outside the caller's scope throws `RecordNotFoundError`. A deleted record still has its trail.
- The project's trail leaves out, without a sign, a collection the caller cannot read or reads through a scope.
- Every page read is logged, pages read with a cursor included. The admin UI logs only the opening: that is a bug of the front, do not copy it.

## Activity log

| Call                                                        | Entry                                           |
| ----------------------------------------------------------- | ----------------------------------------------- |
| `list`, `listAndCount` of a collection, `list` of a segment | `search`, `filter` or `index`, from its options |
| `getOne`                                                    | `index`                                         |
| `list`, `listAndCount`, `get`, `target` of a relation       | `listRelatedData` on the parent                 |
| `create`, `update`, `delete`                                | the same name                                   |
| `associate`, `dissociate`                                   | `update` on the parent                          |
| `execute`                                                   | `action`                                        |
| `exportCsv`                                                 | `export`                                        |
| `auditTrail` of a record, of the project                    | `openRecordHistory`, `openProjectHistory`       |

```ts
await customers.update(42, { name: 'Ada' }, { beforeCall: () => store.markStarted() });
await activityLogger.run({ action: 'describeCollection', collectionName: 'customers' }, describe);
```

- A write whose entry cannot be created does not run (`ActivityLogBlockedError`). A read still runs, unless the Forest server refuses the credentials. A server imports that error from `@forestadmin/forestadmin-client`, a page from `@forestadmin/agent-client/browser`.
- An action sent for approval ends `canceled`, and a second entry, `createApproval`, is written.
- `beforeCall` runs after the entry is created and before the agent is called, even with logging off. It goes in the last argument, but `getOne` nests it: `getOne(id, undefined, { activityLog: { beforeCall } })`. `search`, `exportCsv` and the audit trails do not take it.
- `activityLogger.run` logs an operation that is not one agent call. A page cannot do that yet.
- Statuses are sent in the background: call `drainActivityLogs()` from forestadmin-client on shutdown and in tests.

## Acting for an end user

```ts
const { values, agrees } = endUserHeaderOf(req); // agrees: no host middleware changed it
const endUserId = resolveEndUser({ acceptsEndUser: true, headerValues: values });
if (!agrees) throw new EndUserRefusedError('invalid');
const tags = withEndUserTags(userTags, endUserId);
const client = createRemoteAgentClient({
  agent: { url },
  token: signAgentToken(toAgentTokenClaims({ ...user, tags })), // signAgentToken is yours
});
if (endUserId) await client.assertResolvesEndUserScopes();

// Once per server: it remembers what it warned about.
const warner = new EndUserScopeWarner({ envSecret, forestServerUrl, fetchCollections, logger });
if (endUserId) {
  void warner.warnForRead(renderingId, {
    operation: 'list',
    collection: 'orders',
    projection: 'to-one', // no field named: the agent answers every to-one relation
  });
}
```

- Without the header, `resolveEndUser` returns `undefined`: the request runs as the service account.
- `resolveEndUser` and `assertResolvesEndUserScopes` refuse with `EndUserRefusedError`, whose `reason` says why.
- `EndUserScopeWarner` logs one `Warn` per collection read without a scope naming `$currentUser.tags.endUser.id`. Its promise never rejects, so do not wait for it.

## Without a client

```ts
serializeRecordId(['acme', 42]); // 'acme|42'
deserializeRecordId('acme|42'); // ['acme', '42']
toAgentTokenClaims(user); // the claims an agent reads in its token
projectedFieldsOf(['name', 'address@@@city']);
isSearchExtended({ search: 'Ada', shouldSearchInRelation: true });

const schema = schemaHelpers.agentSchemaOf(collections); // client.schema, when there is a client
schema.collection('customers').relation('orders');
schemaHelpers.toWireOperator('GreaterThan'); // 'greater_than'
```

`schemaHelpers` also holds the record key and field type helpers.

## Permission overrides

```ts
await client.overrideCollectionPermission('customers', { deleteEnabled: false });
await client.overrideActionPermission('orders', 'Refund', { approvalRequired: true });
await client.clearPermissionOverride();
```

They do something only on a client built with `overridePermissions`, as `agent-testing` does.
