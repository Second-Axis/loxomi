---
name: review-change
description: "Use to review an existing GitHub pull request or recheck its updated head."
---

# Review a GitHub pull request

Resolve the GitHub repository, open PR, comparison base and exact head. Stop if there is no matching PR. Read the requested behavior and diff together. Trace one normal execution and one failure through the changed boundaries. Inspect callers and persisted data when an invariant spans files.

Ask which inputs are trusted, which actor owns the state and what happens if the same operation repeats. For concurrency, interleave a late response, cancellation and restart. For privacy or authority changes, check that acting on another subject requires an independently established identity.

Prioritize failures by user impact and confidence. Record an actionable finding with file and location, the triggering sequence, observed behavior, resulting harm and a test that would catch it. Keep untested hypotheses separate. Avoid speculative refactors.

Example — “A completed job is sent to the worker's current manager. Assign from team A, change the manager to B and complete the job. Verify that the original issuer receives the report once.”

Check the author's correction on the new head. State what was covered, what could not run and whether any blocking finding remains.
