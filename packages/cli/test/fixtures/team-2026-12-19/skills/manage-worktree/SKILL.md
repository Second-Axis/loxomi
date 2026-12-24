---
name: manage-worktree
description: "Use when you own an assignment that needs an isolated Git checkout or when resuming, integrating or cleaning up that work."
---

# Manage your checkout with Git

If coordinating, assign the outcome first. The worker owns the checkout. Never wait for the user to set it up.

1. Inspect `git status --short --branch`, `git worktree list --porcelain` and `git rev-parse HEAD`. Reuse only a checkout belonging to this assignment. Confirm which committed revision you need. Identify any dependency on uncommitted changes separately.
2. Use a unique branch and a path under the project's ignored `.worktrees/` directory. Check with `git check-ignore .worktrees/ui-42`. If the project has no ignore rule, put a line containing `*` in a new `.worktrees/.gitignore` without overwriting existing rules.
3. Run `git worktree add -b agent/ui-42 .worktrees/ui-42 HEAD` with your own task name and base. Use `--detach` for a review of a pinned revision. If the path is taken, inspect its owner and select an unused path. Never reset someone else's work.
4. Check `git -C .worktrees/ui-42 status --short --branch`. Use that path for every edit, test and Git command. Run Git commands separately from builds and other shell programs. Explicitly name the destination when force pushing. Prefer `--force-with-lease`. LM handles the approval for rewriting remote main.
5. Report the path, base, branch, changes, checks and commit IDs to the issuer. If setup fails, report the exact failure there. Avoid alternate clones and manual user workarounds. Remove only a clean checkout whose work has been retained and whose services have stopped.
