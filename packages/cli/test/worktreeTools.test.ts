// EnterWorktree and ExitWorktree need no owner for this project's own worktrees (task 618, point 4).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowWorktreeTool, projectWorktree, type WorktreeStarter } from "../src/worktreeTools";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lm-worktree-tools-"))), root = join(base, "project"), other = join(base, "other");
afterAll(() => rmSync(base, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};
for (const dir of [root, other]) {
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "start");
  git(dir, "worktree", "add", "-q", ".worktrees/mine", "-b", "mine");
}
git(root, "worktree", "add", "-q", ".worktrees/second", "-b", "second");
git(root, "worktree", "add", "-q", ".worktrees/deep/inner", "-b", "inner");
git(root, "worktree", "add", "-q", join(base, "outside"), "-b", "outside");
mkdirSync(join(root, ".worktrees/plain"));
symlinkSync(join(base, "outside"), join(root, ".worktrees/link"));

const mine = join(root, ".worktrees/mine"), OWNER: WorktreeStarter = { owner: true, git: true };
const enter = (path: unknown, who = OWNER, more = {}) => allowWorktreeTool(root, "claude.EnterWorktree", { input: { path, ...more }, cwd: root }, who);
const exit = (input: Record<string, unknown>, cwd: string, who = OWNER) => allowWorktreeTool(root, "claude.ExitWorktree", { input, cwd }, who);

test("the owner's job enters any worktree of this project under .worktrees, and nothing else", () => {
  expect([mine, join(root, ".worktrees/second")].map((p) => enter(p))).toEqual([true, true]);
  for (const path of [join(base, "outside"), join(root, ".worktrees/link"), join(root, ".worktrees/plain"), join(root, ".worktrees/deep/inner"), join(root, ".worktrees"),
    join(root, ".worktrees/none"), join(root, ".worktrees/../../outside"), join(other, ".worktrees/mine"), root, "/", ".worktrees/mine", "", undefined, 5, [mine]])
    expect([path, enter(path)]).toEqual([path, false]);
  // By name, Claude Code makes a new one in its own folder.
  expect(enter(mine, OWNER, { name: "x" })).toBe(false);
  expect(allowWorktreeTool(root, "claude.EnterWorktree", { input: { name: "x" }, cwd: root }, OWNER)).toBe(false);
  expect(projectWorktree(root, join(mine, "../mine/"))).toBe(mine);
});

test("work that someone else started enters only its own worktree, and none when the host names none", () => {
  const theirs: WorktreeStarter = { owner: false, git: true, own: mine };
  expect([enter(mine, theirs), enter(join(root, ".worktrees/second"), theirs), enter(mine, { owner: false, git: true })]).toEqual([true, false, false]);
  expect([exit({ action: "keep" }, mine, theirs), exit({ action: "remove" }, join(root, ".worktrees/second"), theirs)]).toEqual([true, false]);
});

test("leaving keeps the worktree without a question, and removing it follows git worktree remove", () => {
  expect([exit({ action: "keep" }, mine), exit({ action: "remove" }, mine), exit({ action: "remove", discard_changes: true }, mine)]).toEqual([true, true, true]);
  expect([exit({ action: "remove" }, join(base, "outside")), exit({ action: "remove" }, root), exit({ action: "other" }, mine), exit({}, mine)]).toEqual([false, false, false, false]);
});

test("a project whose Git needs approval, and every other tool, still ask", () => {
  expect([enter(mine, { owner: true, git: false }), exit({ action: "remove" }, mine, { owner: true, git: false })]).toEqual([false, false]);
  for (const tool of ["claude.Bash", "claude.Write", "codex.commandExecution", "EnterWorktree"])
    expect(allowWorktreeTool(root, tool, { input: { path: mine, action: "keep" }, cwd: mine }, OWNER)).toBe(false);
});
