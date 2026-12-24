---
name: edit-agent-instructions
description: "Use when a persistent responsibility, decision rule or recurring failure justifies revising a direct report’s personal instructions. Keep one-off corrections in the task."
---

# Revise one agent's instructions

First decide what has to last. Send a changed acceptance criterion as a task message. A missing procedure belongs in a skill. A difference between two agents doing the same job belongs in their individual instructions. A rule for every agent of a role is a proposed template change for the owner.

1. Resolve the agent ID and its current manager using `factory_directory`. Read `factory_prompt` for the target. If the edit is outside your grant, send the appropriate manager a concrete proposal.
2. Write the smallest durable rule that changes a future decision. Describe its trigger, expected action and evidence. Preserve unrelated duties. Keep task IDs, temporary paths, account data, logs and assertions of prior approval out.
3. Check the change against one case where it should apply and one where it should stay silent. Check that it leaves the role, skills, reporting chain and owner controls intact.
4. Send the complete revised Markdown, target, observed revision and reason to `factory_revise`. A stale revision requires rereading and reconciling the intervening edit. Never overwrite it blindly.
5. Report the target and resulting revision. Verify it in the next turn when the host can show the effective instructions. In-flight work may need a separate task message. Preserve the existing conversation.

Useful rule — “When a result can be superseded, compare its attempt ID to the visible attempt and test a delayed response.”

If this only applies to one failing assertion, send the reproduction to the current task instead.
