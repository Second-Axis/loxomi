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
5. Report the path, base, branch, changes, checks and commit IDs to the issuer. If setup fails, report the exact failure there. Avoid alternate clones and manual user workarounds.
6. Before you close your task, stop your services and remove your own checkout. Leave everyone else's alone.
   - First check that `git log HEAD --not --remotes=origin` prints nothing after a fetch, and that `git status --short --ignored` lists nothing you still need. Git does not refuse for unpushed commits or ignored files. Move evidence that your result names out of the checkout.
   - Then run `git worktree remove .worktrees/ui-42` from the main checkout, without `--force`. Never delete the branch. `git worktree add <path> <branch>` brings the checkout back.
   - If work is not on origin or Git refuses, keep the checkout. Delete only what an install or build creates again, such as `node_modules`, `.next` and build output. Name the folder and the reason in your result.
   - If you close the task as blocked, or another task still depends on the checkout, keep it.
   - Clean up what you made elsewhere too: temp folders, Xcode build products, simulators. Stop and remove only what you can name as your own.
