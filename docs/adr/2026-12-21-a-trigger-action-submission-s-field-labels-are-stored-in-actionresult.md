---
status: accepted
date: 2026-12-21
tags: [workflow-executor, trigger-action, front]
affected_components: [workflow-executor]
---

# A Trigger Action submission's field labels are stored in actionResult.fieldLabels, even when the action has not run

The run panel shows each submitted field under its label at execution time. The executor stores those labels in `executionResult.actionResult.fieldLabels` on every path: merged into the agent's result when the action ran, and as `actionResult = { fieldLabels }` alone when the submission only filed an approval request, whether Full AI or from the front (ForestAdmin/agent-nodejs#2168, ForestAdmin/forestadmin#10614). Rejected: a separate `executionResult.fieldLabels` key, which needs a new key in the strict confirmation validator; executors run on customer infrastructure and lag behind the front, so an older one would answer 400 and force a front retry, while `actionResult` is already accepted as `z.unknown()` and already read by the front. Accepted cost: `actionResult` no longer holds only the agent's response, and a pending-approval row carries an `actionResult` holding only the labels although the action never ran.
