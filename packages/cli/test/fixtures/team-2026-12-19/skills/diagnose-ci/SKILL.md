---
name: diagnose-ci
description: "Use when a build, test suite or required check fails, flakes, stalls, runs on an unexpected revision or disagrees with a local result."
---

# Diagnose a check

Pin the commit, check name, job attempt, executor and command. Confirm whether the job started and whether a newer attempt superseded it. Find the first relevant failing assertion or setup error before reading the final summary.

1. Separate dependency installation, credentials, tooling, build, test execution and result upload. Identify the first stage with evidence of failure. Remove secrets from any quoted log.
2. Compare environment, lockfile, working directory and feature flags to the closest passing run. Reproduce the smallest failing target locally when authorized.
3. Run the same target on the parent revision if practical. Record whether the baseline fails in the same way. A current failure alone cannot establish a preexisting defect.
4. Retry when a transient cause is plausible and scope permits. Keep the original failure and retry result visible. A passing retry can establish intermittency without explaining the cause.
5. Give the owning worker the reproduction, likely boundary, expected behavior and check needed to verify the fix. Rerun required checks on the corrected revision.

Return a per-check result with candidate, attempt, evidence and remaining uncertainty. Distinguish skipped checks from successful execution.
