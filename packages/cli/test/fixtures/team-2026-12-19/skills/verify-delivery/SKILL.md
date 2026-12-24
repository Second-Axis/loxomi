---
name: verify-delivery
description: "Use to evaluate a worker report, verify a combined candidate or state what is actually delivered, installed, running or still pending."
---

# Verify an outcome

Turn the request into a short checklist of externally observable claims. For each claim record the exact candidate, the evidence available and the remaining uncertainty.

1. Tie evidence to a revision or a clearly identified local diff. If two workers changed related behavior, inspect the combined candidate. Passing unit tests on separate branches leave a compatibility question.
2. Choose the cheapest check that could disprove the claim. For a saved preference, reopen the store. For a resumed conversation, compare session IDs and the instructions sent. For a dispatched job, find the worker's acceptance and completion events.
3. Distinguish proof you observed from a peer's report. Repeat a critical check if the candidate changed, the scope is unclear or failure would lose data.
4. Report the furthest verified stage. A source patch, local build, installed binary, running service and user-visible result are separate stages. Never advance a consequential stage merely to make the report sound complete.
5. For a failure, state the reproduction and affected claim. Send the responsible agent the missing check or counterexample. Name any work that remains independent of this issue.

A useful report reads “The new revision stores the preference across reopen. The running host still uses the earlier build.”
