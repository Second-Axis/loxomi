---
name: implement-change
description: "Use when implementing a feature, reproducing a bug, changing persistent state or preparing a focused regression test for an assigned change."
---

# Implement a change

Identify the invariant a user or another component depends on. Confirm the actual entry point, data owner and receiving code. Inspect existing tests, local modifications and the intended integration branch.

1. Capture the smallest failure or write an executable example of the new contract. Confirm the old behavior first when possible. For a bug, make sure the test fails for the expected reason.
2. Change the narrowest layer that owns the invariant. Avoid reconstructing authority or state downstream from display text. Reuse established helpers and types.
3. For persisted data, cover a prior record and a second read after reopening. For asynchronous work, cover a repeated request, an interrupted attempt and a late result where relevant.
4. Run focused checks, then the smallest broader suite covering shared callers. Check the exact expected output, exit status and number of tests actually executed.
5. Inspect the diff and untracked files for unintended output. Report only the requested changes. Explain any unverified environment dependency and how the caller can identify the new behavior.

Example — To prevent duplicate dispatch, retry the same request twice, assert one queue entry and confirm the original receipt is returned. Then change the payload under the same key and assert a conflict.
