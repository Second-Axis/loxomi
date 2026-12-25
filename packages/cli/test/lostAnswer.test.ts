// Task 1379: on a busy Mac, Bun's spawnSync now and then gives back exit code 0 and none of what the program wrote. Here an
// answer is lost on purpose, in the way Bun loses it, and everything else is real: Git, ps and the processes.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signalTree } from "@secondaxis/core";
import { gitIdentity } from "../../core/src/agent/gitSandbox";
import { claudeCodeVersion } from "../src/claude";
import { factoryGit, sharedGit } from "../src/factoryGit";
import { projectOf } from "../src/memoryWiring";
import { processes } from "../src/protocol";
import { parents } from "../src/underAgent";
import { projectWorktree } from "../src/worktreeTools";

setDefaultTimeout(60_000);

const real = Bun.spawnSync, dirs: string[] = [];
afterEach(() => { (Bun as any).spawnSync = real; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** The next answers to a command that has this word are lost. node:child_process goes through Bun.spawnSync too. */
function lose(word: string, times = 1, as: object = {}) {
  const seen = { lost: 0, asked: 0 };
  (Bun as any).spawnSync = (first: any, options: any) => {
    const got = (real as any)(first, options), argv: string[] = Array.isArray(first) ? first : first.cmd;
    if (!argv.includes(word)) return got;
    seen.asked++;
    if (got.exitCode !== 0 || seen.lost >= times) return got;
    seen.lost++;
    return { ...got, exitCode: got.exitCode, success: got.success, stderr: got.stderr, stdout: Buffer.alloc(0), ...as };
  };
  return seen;
}
const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
/** A project whose default branch is trunk, with a worktree. main is checked out. */
function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lost-answer-"))), project = join(home, "project");
  dirs.push(home); mkdirSync(project);
  const git = (...args: string[]) => {
    const p = real(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: project, stdin: "ignore", stdout: "ignore", stderr: "pipe", env });
    if (p.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + p.stderr);
  };
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "first"); git("branch", "dev"); git("tag", "v1");
  git("remote", "add", "origin", "git@example.invalid:x.git"); git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"); git("worktree", "add", "-q", ".worktrees/w", "dev");
  return { home, project, tree: join(project, ".worktrees/w") };
}
const HEAD = "refs/remotes/origin/HEAD";

test("a push to the default branch asks the owner, also when Git's answer got lost", () => {
  const { project } = setup(), asks = (command: string) => sharedGit(project, command)?.confirm;
  expect([asks("git push origin HEAD:trunk"), asks("git push origin dev")]).toEqual([true, false]);
  expect([lose(HEAD), asks("git push origin HEAD:trunk")]).toEqual([{ lost: 1, asked: 2 }, true]);
  // Asked again, so nobody is asked about an ordinary push.
  lose(HEAD);
  expect(asks("git push origin dev")).toBe(false);
  // It stays unknown: any branch could be the default one.
  for (const as of [{}, { exitCode: null, success: false }]) {
    lose(HEAD, Infinity, as);
    expect([asks("git push origin HEAD:trunk"), asks("git push origin dev")]).toEqual([true, true]);
  }
  lose("refs/tags/v1", Infinity, { exitCode: null, success: false });
  expect(asks("git push origin v1")).toBe(true);
});

test("a force push from main asks the owner, also when Git's answer got lost", () => {
  const { project } = setup(), asks = (command: string) => factoryGit(project, command)?.confirm;
  const own = "git -C .worktrees/w push --force", ofMain = ["git push --force", "git push --force origin HEAD"];
  expect([asks(own), ...ofMain.map(asks)]).toEqual([false, true, true]);
  for (const times of [1, Infinity]) for (const command of ofMain) { lose("symbolic-ref", times); expect({ command, times, asks: asks(command) }).toEqual({ command, times, asks: true }); }
  lose("symbolic-ref");
  expect(asks(own)).toBe(false);
});

test("LM still knows the version of Claude Code when an answer got lost, and doesn't keep a failed one", async () => {
  const { home } = setup();
  const write = (name: string, body: string) => { const path = join(home, name); writeFileSync(path, "#!/bin/sh\n" + body + "\n"); chmodSync(path, 0o755); return path; };
  const claude = write("claude", 'echo "2.1.357 (Claude Code)"');
  lose("--version");
  expect([await claudeCodeVersion(claude), await claudeCodeVersion(claude)]).toEqual([[2, 1, 357], [2, 1, 357]]);
  const late = write("late", `[ -e "$0.ready" ] || { : > "$0.ready"; exit 3; }\necho "2.1.358 (Claude Code)"`);
  expect([await claudeCodeVersion(late), await claudeCodeVersion(late)]).toEqual([null, [2, 1, 358]]);
});

test("the agents of a worktree share the project's memories, also when Git's answer got lost", () => {
  const { project, tree } = setup();
  expect(projectOf(tree)).toBe(project);
  lose("--git-common-dir");
  expect(projectOf(tree)).toBe(project);
});

test("stopping a command stops what it started, also when the list of processes got lost", async () => {
  const run = Bun.spawn(["/bin/sh", "-c", "/bin/sleep 300 & echo $!; wait"], { stdout: "pipe" });
  const child = Number(new TextDecoder().decode((await run.stdout.getReader().read()).value));
  const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
  try {
    expect([child > 1, alive()]).toEqual([true, true]);
    lose("/bin/ps");
    signalTree(run.pid, "SIGKILL");
    await run.exited;
    for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(50);
    expect(alive()).toBe(false);
  } finally { run.kill("SIGKILL"); if (alive()) process.kill(child, "SIGKILL"); }
});

test("the person's name, the worktrees and the lists of processes survive a lost answer", () => {
  const { home, project, tree } = setup();
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Ana\n\temail = ana@example.invalid\n");
  const same = (word: string, read: () => unknown) => { (Bun as any).spawnSync = real; const before = read(), seen = lose(word); expect([word, read(), seen.lost]).toEqual([word, before, 1]); };
  same("--get-regexp", () => gitIdentity(project, home));
  expect(Object.values(gitIdentity(project, home))).toContain("Ana");
  same("worktree", () => projectWorktree(project, tree));
  same("/bin/ps", () => processes(process.pid));
  same("/bin/ps", () => parents().length);
});
