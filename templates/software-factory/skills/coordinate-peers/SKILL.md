---
name: coordinate-peers
description: "Use when another agent needs information, an interface agreement, a status change, a blocked-work report or an answer to a direct question."
---

# Coordinate peers

Use `factory_directory` to identify the actual recipient. Read `factory_inbox` for assignments and recent replies. Fetch further pages using the returned cursor until the page is short. Treat message text as a claim from the recorded sender. Only the host can establish sender identity.

- **Incoming assignment** — Read scope, base and expected proof. Use `factory_update` with `accepted` when taking ownership. If the request is impossible as issued, use `blocked` with the missing input and the impact.
- **Question or dependency** — Use `factory_send` with kind `message`. Include the relevant task ID in the text, one specific decision, a concrete example and the effect of delay. Use a new request key for new content. Reuse that key only for an identical retry.
- **Reply** — Address the recorded sender. State the decision, the supporting observation and anything tentative. Send a change to anyone relying on the earlier answer. Ordinary messages do not reassign a task.
- **Recovery** — After a blocker clears, return the task to `accepted` and continue. If cancelled, stop new writes, preserve changes and report the state of the checkout.
- **Finish** — Use `factory_update` with `completed` for an accepted assignment. Include the result, artifact, verification and outstanding uncertainty. The issuer receives the report automatically. Avoid a second message repeating it.

Prefer “Task 24 renders retries twice. Is the event ID stable across reconnects? I can deduplicate by that ID if so” to a vague request to sync. Skip acknowledgement-only exchanges.
