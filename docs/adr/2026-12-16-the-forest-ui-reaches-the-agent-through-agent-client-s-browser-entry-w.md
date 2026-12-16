---
status: accepted
date: 2026-12-16
tags: [agent-client, browser, front]
affected_components: [agent-client]
---

# The Forest UI reaches the agent through agent-client's browser entry, which logs nothing

The admin UI's React micro-frontends, which replace the Ember front, reach the agent through `@forestadmin/agent-client/browser`: the same `RemoteAgentClient` and wire rules as the server surfaces, built with the session cookie and an `onUnauthorized` hook, and writing no activity log and filing no approval request, since the UI keeps writing its own logs (ForestAdmin/agent-nodejs#2155). Rejected: each micro-frontend keeping its own fetch client for the agent, the Ember way, which duplicates the wire rules agent-client already owns; and handing the browser entry the `@forestadmin/forestadmin-client` activity logger, which ships server-only code to every page that already logs. Accepted cost: agent-client now serves a browser consumer in another repository, so a change to the surface both entries share (`src/shared-exports.ts`) is a change to the front, and the browser entry must never reach `@forestadmin/forestadmin-client` or `@forestadmin/datasource-toolkit` at runtime, which `test/browser-entry.test.ts` enforces.
