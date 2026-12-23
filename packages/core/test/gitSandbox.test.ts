import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIdentity, gitLayout, linkedCheckouts } from "../src/agent/gitSandbox";
import { gitWriteFilter, hasLocalSandbox, localSandbox } from "../src/agent/sandbox";

const fixtures: string[] = [];
afterEach(() => {
  for (const base of fixtures.splice(0)) rmSync(base, { recursive: true, force: true });
});

function git(cwd: string, home: string, args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { HOME: home, PATH: "/opt/homebrew/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", ...extra },
  });
  expect(p.exitCode, args[0] + ": " + p.stderr.toString()).toBe(0);
  return p.stdout.toString().trim();
}

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "git-layout-")));
  fixtures.push(home);
  const root = join(home, 'repo [a] "test"');
  const linked = join(home, "other checkout");
  const empty = join(home, "empty");
  mkdirSync(root);
  mkdirSync(empty);
  writeFileSync(join(home, ".gitconfig"),
    "[user]\n name = Project Tester\n email = project@example.invalid\n[credential]\n helper = fixture-private\n");
  git(root, home, ["init", "--quiet", "-b", "main"]);
  const identity = gitIdentity(root, home);
  const run = (cwd: string, ...args: string[]) => git(cwd, empty, args, identity);
  writeFileSync(join(root, "first.txt"), "first");
  run(root, "add", "--", "first.txt");
  run(root, "commit", "-m", "initial");
  run(root, "worktree", "add", "-b", "topic", linked);
  return { root, linked, home, run, identity };
}

test("a temporary HOME can stage, commit and merge with just the configured Git identity", () => {
  const { root, linked, run, identity } = fixture();
  expect(identity.GIT_CONFIG_COUNT).toBe("2");
  expect(JSON.stringify(identity)).not.toContain("fixture-private");
  expect(run(root, "log", "-1", "--format=%an <%ae>")).toBe("Project Tester <project@example.invalid>");
  writeFileSync(join(linked, "second.txt"), "second");
  run(linked, "add", "--", "second.txt");
  expect(run(linked, "diff", "--cached", "--name-only")).toBe("second.txt");
  run(linked, "commit", "-m", "linked");
  expect(run(root, "status", "--porcelain")).toBe("");
  run(root, "merge", "--ff-only", "topic");
  expect(readFileSync(join(root, "second.txt"), "utf8")).toBe("second");
});

test("linked worktrees get shared Git state and their own index and HEAD", () => {
  const { root, linked } = fixture();
  const main = gitLayout(root)!;
  const branch = gitLayout(linked)!;
  expect(main.common).toBe(join(root, ".git"));
  expect(branch.common).toBe(main.common);
  expect(branch.admin).not.toBe(main.admin);
  expect(linkedCheckouts(main)).toEqual([linked]);
  expect(linkedCheckouts(branch)).toEqual([]);
  for (const repo of [main, branch]) {
    const allows = new RegExp(gitWriteFilter(repo));
    for (const name of ["index", "index.lock", "HEAD.lock", "COMMIT_EDITMSG", "logs", "logs/HEAD", "MERGE_HEAD", "rebase-merge/done"]) {
      expect(allows.test(join(repo.admin, name)), name).toBe(true);
    }
    for (const name of ["objects/ab/test", "refs/heads/topic.lock", "logs/refs/heads/topic", "packed-refs.lock"]) {
      expect(allows.test(join(main.common, name)), name).toBe(true);
    }
    for (const name of ["config", "config.lock", "config.worktree", "hooks/pre-commit", "credentials", "blocked", "BLOCKED", "BLOCKED.lock", "index.other"]) {
      expect(allows.test(join(main.common, name)), name).toBe(false);
    }
    expect(allows.test(main.common + "-other/index")).toBe(false);
  }
  const writes = new RegExp(gitWriteFilter(branch));
  expect(writes.test(join(main.common, "index.lock"))).toBe(false);
  expect(writes.test(join(main.common, "HEAD"))).toBe(false);
  expect(writes.test(join(main.common, "worktrees/other/index"))).toBe(false);
});

test("forged or stale gitdir, commondir and symlink registrations never grant access", () => {
  const { root, home, linked } = fixture();
  const main = gitLayout(root)!;
  const branch = gitLayout(linked)!;
  const fake = join(home, "fake");
  mkdirSync(fake);
  writeFileSync(join(fake, ".git"), "gitdir: " + branch.admin + "\n");
  expect(gitLayout(fake)).toBeUndefined();
  writeFileSync(join(branch.admin, "commondir"), home + "\n");
  expect(gitLayout(linked)).toBeUndefined();
  expect(linkedCheckouts(main)).toEqual([]);
  writeFileSync(join(branch.admin, "commondir"), "../..\n");
  rmSync(join(linked, ".git"));
  symlinkSync(join(fake, ".git"), join(linked, ".git"));
  expect(gitLayout(linked)).toBeUndefined();
  expect(linkedCheckouts(main)).toEqual([]);
});

test.skipIf(!hasLocalSandbox)("Seatbelt grants Git state only in write mode and sibling reads only to the direct owner", () => {
  const { root, linked } = fixture();
  const owner = { kind: "user", id: "owner" } as const;
  const opts = { owner: owner.id, restrictions: () => [{ path: "guarded", access: "read" as const }] };
  for (const mode of ["workspace-write", "read-only"] as const) {
    const sandbox = localSandbox(mode, [], opts)!;
    for (const author of [owner, { kind: "user", id: "guest" } as const,
      { kind: "agent", id: "worker", onBehalfOf: owner.id } as const, undefined]) {
      const launch = sandbox.launch(root, "git status", author);
      try {
        const param = (name: string) => launch.argv.find(s => s.startsWith(name + "="))?.slice(name.length + 1);
        const profile = launch.argv[launch.argv.indexOf("-p") + 1]!;
        expect(profile).not.toContain(root);
        expect(!!param("GIT_STATE")).toBe(mode === "workspace-write");
        if (mode === "workspace-write") {
          expect(param("OTHER_ADMIN0")).toBe(gitLayout(linked)!.admin);
          expect(profile).toContain('(deny file-write* (subpath (param "OTHER_ADMIN0")))');
          expect(profile.indexOf('"OTHER_ADMIN0"')).toBeGreaterThan(profile.indexOf('"GIT_STATE"'));
        }
        const sibling = mode === "workspace-write" && author === owner;
        expect(param("LINKED0")).toBe(sibling ? linked : undefined);
        expect(param("LIMIT0")).toBe(sibling ? join(linked, "guarded") : undefined);
        if (sibling) {
          expect(profile).toContain('(allow file-read* (subpath (param "LINKED0")))');
          expect(profile.indexOf('"LIMIT0"')).toBeGreaterThan(profile.indexOf('"GIT_STATE"'));
          expect(new RegExp(param("PRIVATE")!).test(join(linked, ".env.local"))).toBe(true);
          expect(new RegExp(param("GIT_PRIVATE")!).test(join(root, ".git/worktrees/other/config.worktree"))).toBe(true);
        }
      } finally {
        launch.dispose();
      }
    }
    const child = sandbox.launch(linked, "git diff", owner);
    try {
      expect(child.argv).toContain("COMMON=" + join(root, ".git"));
      expect(child.argv).not.toContain("LINKED0=" + root);
    } finally {
      child.dispose();
    }
  }
});
