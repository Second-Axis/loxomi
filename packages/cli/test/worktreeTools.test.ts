// EnterWorktree and ExitWorktree need no owner for this project's own worktrees (task 618, point 4).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowWorktreeTool, projectWorktree, worktreesOfTask, type WorktreeStarter } from "../src/worktreeTools";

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

test("a task's worktrees are the linked ones with its whole number in the folder's name", () => {
  const app = join(base, "app-55"), away = join(base, "away-55");
  mkdirSync(app);
  git(app, "init", "-q");
  git(app, "commit", "-q", "--allow-empty", "-m", "start");
  // The main checkout never counts, whatever its name.
  expect(worktreesOfTask(app, 55)).toEqual([]);
  for (const name of ["heron-55", "w4f6-t55-old", "gull-task55", "gull-55b", "heron-551", "heron-155", "heron-5", "gull-55ab12c", "8b55-9"])
    git(app, "worktree", "add", "-q", "--detach", ".worktrees/" + name);
  git(app, "worktree", "add", "-q", "--detach", away);
  mkdirSync(join(app, ".worktrees/plain-55")); // not registered
  expect(worktreesOfTask(app, 55).sort()).toEqual([".worktrees/gull-55b", ".worktrees/gull-task55", ".worktrees/heron-55", ".worktrees/w4f6-t55-old", away]);
  expect([551, 155, 5, 9, 8].map((task) => worktreesOfTask(app, task))).toEqual([[".worktrees/heron-551"], [".worktrees/heron-155"], [".worktrees/heron-5"], [".worktrees/8b55-9"], []]);
  // Called from a linked worktree, that one stays out: the host itself runs there.
  expect(worktreesOfTask(join(app, ".worktrees/heron-551"), 551)).toEqual([]);
  // A folder that is gone from the disk needs no reminder. No Git and no folder at all give none either.
  rmSync(away, { recursive: true });
  expect(worktreesOfTask(app, 55)).not.toContain(away);
  const plain = join(base, "no-git");
  mkdirSync(plain);
  expect([worktreesOfTask(plain, 55), worktreesOfTask(join(base, "none"), 55)]).toEqual([[], []]);
});
