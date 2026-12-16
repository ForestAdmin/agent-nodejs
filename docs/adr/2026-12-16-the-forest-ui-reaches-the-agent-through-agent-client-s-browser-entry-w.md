---
status: accepted
date: 2026-12-16
tags: [agent-client, browser, front, activity-log]
affected_components: [agent-client]
---

# The Forest UI reaches the agent through agent-client's browser entry, which writes the server entry's activity logs

The admin UI's React micro-frontends, which replace the Ember front, reach the agent through `@forestadmin/agent-client/browser`: the same `RemoteAgentClient` and wire rules as the server surfaces, with the session cookie and an `onUnauthorized` hook, and, once handed the entry's own `createActivityLogger`, the same activity logs and approval requests as the server entry, the request filed in `execute()` with no opt-in and an action sent for approval logged `canceled` plus `createApproval`, never as run (ForestAdmin/agent-nodejs#2155). That logger is a second writer of the Forest server contract the accepted 2026-12-03 decision gives to `@forestadmin/forestadmin-client`, which a page cannot bundle (openid-client, jsonwebtoken, eventsource): same options (`serverUrl`, `serverToken`, `renderingId`, `source`, `collectionIdOf`), same routes, same fail policy, kept in step by `test/browser-activity-logger.test.ts`, which replays each scenario through both loggers and compares what the Forest server receives. Rejected: a browser entry that logs nothing, leaving every micro-frontend to rebuild the approval flow and the rule that a write whose log cannot be written does not run; and a browser-safe subpath of forestadmin-client, which would loosen the bundle test's ban on that package. Accepted cost: two implementations of one wire contract that change together; without `collectionIdOf` or an application source, the Forest server files the browser's logs under the MCP source until it accepts one for the UI; and the browser entry must never reach forestadmin-client, datasource-toolkit or a Node built-in at runtime, which `test/browser-entry.test.ts` enforces.
