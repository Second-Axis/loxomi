// Claude Code's own EnterWorktree and ExitWorktree (task 618). Claude Code asks before it switches into a
// worktree outside its own folder, so every worker that used the tool waited for the owner, although plain
// `git worktree` commands need no approval. This rule gives the tools the decision those commands get.
import { basename, dirname, join, sep } from "node:path";
import { realpathSync } from "node:fs";
import { answerOf, type NativeExact } from "@secondaxis/core";
import { factoryGit } from "./factoryGit";

export type WorktreeStarter = {
  /** The owner started this work. */
  owner: boolean;
  /** Local Git needs no approval in this project (the Factory's autonomousGit). */
  git: boolean;
  /** The worktree of this one job, for work that someone else started. */
  own?: string;
};

const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };
/** The worktrees Git knows for this project, as real paths. */
function registered(root: string): string[] {
  try {
    const { code, out } = answerOf(["git", "worktree", "list", "--porcelain"], {
      cwd: root, timeout: 2000,
      env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    return code === 0 ? out.split("\n").filter(l => l.startsWith("worktree ")).flatMap(l => real(l.slice(9)) ?? []) : [];
  } catch { return []; }
}
/** The real path of a worktree of this project directly under .worktrees, or undefined. */
export function projectWorktree(root: string, path: unknown): string | undefined {
  const base = real(root), at = typeof path === "string" && path.startsWith("/") ? real(path) : undefined;
  if (!base || !at || dirname(at) !== join(base, ".worktrees") || !basename(at)) return undefined;
  return registered(base).includes(at) ? at : undefined;
}

/** The worktrees of this project that have the task's number in the name of their folder, such as heron-55 or w4-t55b, but
 *  not heron-551 or the commit 55ab12c. Never the main checkout. */
export function worktreesOfTask(root: string, task: number): string[] {
  const base = real(root), [main, ...linked] = registered(root);
  const named = new RegExp(`(?<![a-z0-9])(?:t|task)?${task}(?:[a-z]\\d?)?(?![a-z0-9])`, "i");
  return linked.filter((at) => at !== base && at !== main && named.test(basename(at)))
    .map((at) => base && at.startsWith(base + sep) ? at.slice(base.length + 1) : at);
}

/** Whether the host allows this call without the owner. False means that it goes the usual way, to the owner. */
export function allowWorktreeTool(root: string, tool: string, exact: NativeExact, starter: WorktreeStarter): boolean {
  if (!starter.git) return false;
  const mine = (at: string | undefined) => !!at && (starter.owner || (!!starter.own && real(starter.own) === at));
  if (tool === "claude.EnterWorktree")
    // With a name instead, Claude Code makes a worktree outside .worktrees.
    return exact.input.name === undefined && mine(projectWorktree(root, exact.input.path));
  if (tool !== "claude.ExitWorktree") return false;
  if (exact.input.action === "keep") return mine(projectWorktree(root, exact.cwd));
  if (exact.input.action !== "remove") return false;
  const at = projectWorktree(root, exact.cwd);
  if (!mine(at) || !/^[\w./@:+-]+$/.test(at!)) return false;
  // The same decision as the command it stands for.
  const git = factoryGit(real(root)!, "git worktree remove " + (exact.input.discard_changes === true ? "--force " : "") + at);
  return !!git && !git.confirm;
}
