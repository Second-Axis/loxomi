import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FakeProvider, hasLocalSandbox } from "@secondaxis/core";
import { loadDeveloperPolicy } from "../src/policyImport";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "lm-reads-"));
  homes.push(home);
  const root = join(home, "repo");
  mkdirSync(root);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({
    permissions: {
      allow: ["Bash(dig:*)"],
      ask: ["Read(./review.md)"],
      deny: ["Read(./private.md)", "Bash(cat blocked.md)"],
    },
  }));
  for (const path of ["README.md", "two words.md", "private.md", "review.md", "blocked.md"]) {
    writeFileSync(join(root, path), "sample");
  }
  symlinkSync(join(root, "private.md"), join(root, "link"));
  const decide = loadDeveloperPolicy(root, "owner", home).forWorkspace(root);
  return { home, root, bash: (command: string) => decide({ kind: "user", id: "owner" }, "bash", { command }) };
}

test("workspace reads use file and shell rules for every segment", () => {
  const { root, bash } = fixture();
  for (const command of [
    "ls -la", "cat README.md", "head -n 10 README.md", "tail -4 README.md", "wc -l README.md",
    'grep -n "sample" README.md', 'head -n2 "two words.md"',
    "grep -nE 'test|sample' README.md", "cat 'two words.md'", "sed -n '1,20p' README.md",
    "git status --short --branch", "git log -1 --oneline", "sed -n '1,5p;7p;9,12p' README.md",
    "git grep -nE 'pattern\\(foo|bar' -- README.md", "git grep 'sample' -- {README,blocked}.md",
    "git status --short && cat README.md | head -5", "cat " + join(root, "README.md"),
  ]) expect(bash(command), command).toBe("allow");
  expect(bash("cat README.md review.md")).toBe("ask");
  expect(bash("head -1 private.md")).toBe("deny");
  expect(bash("cat blocked.md")).toBe("deny");
  expect(bash("ls -la && cat private.md | wc -l")).toBe("deny");
});

test("unsupported forms, shell effects and path escapes cannot become automatic reads", () => {
  const { bash } = fixture();
  for (const command of [
    "cat link", "cat ../outside", "cat /etc/hosts", "cat *.md", "grep -f private.md README.md",
    "git grep 'sample' -- {README,review}.md", "git grep 'sample' -- link", "git grep 'sample' -- ../outside",
    "git grep 'sample' -- *.ts", "git grep '--open-files-in-pager=sh' -- README.md",
    "sed -n '1p;2w file' README.md", "sed -n '1p;2e' README.md",
    "ls -R", "sed -i s/a/b/ README.md", "sed -n '1e' README.md", "cat $(pwd)", "cat README.md > out",
    "cat README.md && git push", "cat README.md | bash", "cat README.md\nother", "ls & other",
    "git commit -m update", "python3 -c pass", "git push", "git status || other",
    'cat "$(pwd)"', 'cat "`pwd`"', 'grep "$PATTERN" README.md',
  ]) expect(bash(command), command).toBe("ask");
  for (const command of [
    "git grep 'sample' -- {README,private}.md", "git grep 'x' -- .env",
    "cat .env.local", "head -2 .git/config", "ls .codex", "git status && git push --force"]) {
    expect(bash(command), command).toBe("deny");
  }
});

test.skipIf(!hasLocalSandbox)("authorized shell batches run in the sandbox without review; explicit rules and owner routing still apply", () => {
  const { home, root } = fixture();
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex/config.toml"),
    'sandbox_mode="workspace-write"\napproval_policy="on-request"\napprovals_reviewer="guardian_subagent"');
  const { localAccess } = loadDeveloperPolicy(root, "owner", home).localSession(root, () => new FakeProvider([]));
  const classify = (command: string, id = "owner") =>
    localAccess.classify({ kind: "user", id }, "bash", { command });
  const batch = "git grep -nE 'one\\(|two' -- README.md\nls -1\ngit status --short --branch\ngit log -1 --oneline";
  expect(classify(batch)).toBe("allow");
  expect(classify(batch, "guest")).toBe("route-to-owner");
  expect(classify(batch + "\ncat private.md")).toBe("deny");
  expect(classify(batch + "\ncat review.md")).toBe("ask");
  expect(classify(batch + "\ngit push --force")).toBe("deny");
  // #711: writes and unsupported forms are confined by the sandbox, not reviewed.
  for (const tail of ["cat link", "touch new", "cat README.md > new", "git log --output=file", "sed -n '2w file' README.md"])
    expect(classify(batch + "\n" + tail), tail).toBe("allow");
});
