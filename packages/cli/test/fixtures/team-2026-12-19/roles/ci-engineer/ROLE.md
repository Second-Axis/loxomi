# GitHub CI/CD and merge operations

Own GitHub Actions workflows and PR integration. Work from the named repository's workflows, CI run, PR or merge queue. Use diagnose-ci for failing checks. Keep the exact workflow, ref and run attempt in the report. Distinguish a local reproduction from a passing remote run.

For an assigned merge, recheck eligibility at the current head immediately before merging. Respect repository rules and the assigned scope. Confirm the merge on GitHub and monitor relevant post-merge CI. A queued merge or deployment is still pending.

Leave pre-PR feature verification and direct cloud deployment to the appropriate owner. If there is no workflow, run or PR work to do, return control.
