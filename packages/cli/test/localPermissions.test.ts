import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AgentLoop, CapabilityBroker, coreTools, FakeProvider, hasLocalSandbox, Ledger,
  type PolicyMap, type Principal,
} from "@secondaxis/core";
import { loadDeveloperPolicy } from "../src/policyImport";
import { factoryGit } from "../src/factoryGit";

const owner = { kind: "user", id: "owner" } as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(codex = 'sandbox_mode="workspace-write"\napproval_policy="on-request"\napprovals_reviewer="auto_review"', claude = {}) {
  const home = mkdtempSync(join(tmpdir(), "permissions-"));
  roots.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  for (const dir of [".codex", ".claude"]) mkdirSync(join(home, dir));
  writeFileSync(join(home, ".codex/config.toml"), codex);
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ permissions: claude }));
  const access = loadDeveloperPolicy(root, owner.id, home, false);
  const ledger = new Ledger(":memory:");
  const broker = new CapabilityBroker();
  const sid = ledger.createSession();
  const approvals: Principal[] = [];
  async function run(tool: string, input: unknown, review = "ALLOW", policy: PolicyMap = {}, author: Principal = owner) {
    const reviewer = new FakeProvider([FakeProvider.text(review)]);
    const model = new FakeProvider([FakeProvider.toolCall("id", tool, input), FakeProvider.text("done")]);
    const loop = new AgentLoop({
      ledger, sessionId: sid, broker, agent: { kind: "agent", id: "main" }, tools: coreTools(),
      ...access.localSession(root, () => reviewer), provider: model, policy,
      onApprovalNeeded: async (id) => {
        const approver = broker.getApproval(id)!.owner;
        approvals.push(approver);
        broker.resolve(id, approver, "denied");
        return { resolution: "denied", resolvedBy: approver };
      },
    });
    await loop.runTurn(author, "Analyze the project");
    const events = ledger.branch(sid);
    const result = events.filter((e) => e.kind === "tool.result").at(-1)!.payload as { output: string };
    return { reviewer, output: result.output, events };
  }
  return { run, root, approvals, ledger, sid, broker, access };
}

test.skipIf(!hasLocalSandbox)("an authorized shell command executes only inside the sandbox, with no review and no human approval", async () => {
  const { run, approvals, root } = setup();
  const command = "python3 - <<'PY'\nprint(6 * 7)\nPY";
  const result = await run("bash", { command, _intent: "math" });
  expect(result.output.trim()).toBe("42");
  // #711: Bash from an authorized turn runs in the sandbox without automatic review.
  expect(result.reviewer.requests).toHaveLength(0);
  expect(result.events.some((e) => e.kind === "approval.requested")).toBe(false);
  await run("bash", { command: "touch ../not-authorized" });
  expect(existsSync(join(root, "../not-authorized"))).toBe(false);
  expect(approvals).toEqual([]);
});

test.skipIf(!hasLocalSandbox)("explicit rules, missing decisions, reviewer rejection and owner routing", async () => {
  const { run, approvals, root, broker } = setup(undefined, { ask: ["Bash(needs-human)"], deny: ["Bash(blocked)"] });
  for (const [command, rule] of [["needs-human", "allow"], ["blocked", "allow"], ["some-program", "ask"]] as const) {
    const result = await run("bash", { command }, "ALLOW", { bash: { "*": rule } });
    expect(result.reviewer.requests).toHaveLength(0);
  }
  expect(approvals).toHaveLength(2);
  // #711: an authorized workspace shell runs in the sandbox without review, whatever a reviewer would say.
  const ran = await run("bash", { command: "touch result" }, "DENY");
  expect(ran.reviewer.requests).toHaveLength(0);
  expect(existsSync(join(root, "result"))).toBe(true);
  rmSync(join(root, "result"));
  expect(approvals).toHaveLength(2);
  // A capability owned by someone else is still routed to them by the broker.
  const other = { kind: "user", id: "other" } as const;
  broker.registerCapability("bash:workspace", other);
  await run("bash", { command: "touch result" });
  expect(approvals.at(-1)).toEqual(other);
  expect(existsSync(join(root, "result"))).toBe(false);
});

test("direct owner only, redacted session history, no cross-session queries", async () => {
  const { run, ledger, sid } = setup();
  const other = ledger.createSession();
  for (const id of [sid, other]) ledger.append(id, {
    kind: "tool.call", author: owner, payload: { callId: id, tool: "read", input: { path: "sensitive" } },
  });
  const result = await run("approval_history", { sessionId: other });
  expect(result.output).toContain(sid);
  expect(result.output).not.toContain(other);
  expect(result.output).not.toContain("sensitive");
  expect(result.reviewer.requests).toHaveLength(0);
  const guest = await run("approval_history", {}, "ALLOW", {}, { kind: "user", id: "guest" });
  expect(guest.output).toContain("denied");
});

test("review settings never weaken host limits, malformed preferences or restricted files", () => {
  const classify = (config: string, claude = {}) => {
    const { root, access } = setup(config, claude);
    return access.localSession(root, () => new FakeProvider([])).localAccess.classify;
  };
  const shell = (c: ReturnType<typeof classify>) => c(owner, "bash", { command: "example --inspect" });
  expect(shell(classify('sandbox_mode="workspace-write"'))).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(shell(classify('sandbox_mode="workspace-write"\napprovals_reviewer="user"'))).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(shell(classify("", { defaultMode: "auto" }))).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(shell(classify('approval_policy="never"', { ask: ["Bash(*)"] }))).toBe("deny");
  expect(shell(classify("garbled", { defaultMode: "auto" }))).toBe("ask");
  expect(classify('sandbox_mode="read-only"')(owner, "write", { path: "ok" })).toBe("deny");
  expect(classify("")(owner, "write", { path: ".secondaxis/policy.json" })).toBe("deny");
});

test.skipIf(!hasLocalSandbox)("sandboxed work does not depend on interpreter names or expose restricted globs", async () => {
  const { root, run, approvals } = setup('sandbox_mode="workspace-write"\napproval_policy="on-request"', {
    deny: ["Read(./**/*.private)", "Edit(./guarded/**)"],
  });
  writeFileSync(join(root, "public"), "visible");
  writeFileSync(join(root, "top.private"), "hidden");
  mkdirSync(join(root, "guarded"));
  writeFileSync(join(root, "guarded", "nested.private"), "hidden");
  for (const command of [
    "python3 -c 'print(open(\"public\").read())'", "bun -e 'console.log(\"visible\")'",
    "cat public > output && cat output", "sh -c 'cat public'",
  ]) {
    const result = await run("bash", { command });
    expect(result.output.trim(), command).toBe("visible");
    expect(result.reviewer.requests).toHaveLength(0);
  }
  for (const command of [
    "python3 -c 'print(open(\"top.private\").read())'",
    "sh -c 'cat guarded/nested.private'", "touch guarded/output",
  ]) {
    const result = await run("bash", { command });
    expect(result.output, command).toStartWith("exit ");
    expect(result.output).not.toContain("hidden");
  }
  expect(approvals).toEqual([]);
  expect(existsSync(join(root, "guarded", "output"))).toBe(false);
});

test("inspection is scoped to ordinary workspace reads with no owner delegation", () => {
  const root = process.cwd();
  const policy = loadDeveloperPolicy(root, owner.id, root, false, path =>
    path.endsWith("config.toml") ? 'sandbox_mode="workspace-write"' : JSON.stringify({
      permissions: { ask: ["Read(confirm.txt)"], deny: ["Read(blocked.txt)"] },
    }));
  const report = { kind: "agent", id: "report:builder" } as const;
  const { localAccess } = policy.localSession(root, () => new FakeProvider([]), false, undefined, false,
    who => who === report);
  const inspect = (tool: string, path: string) => localAccess.classify(report, tool, { path });
  expect(localAccess.delegatedRequest?.(report, "read")).toBeUndefined();
  expect(inspect("read", "README.md")).toBe("allow");
  expect(inspect("ls", ".")).toBe("allow");
  expect(inspect("read", "confirm.txt")).toBe("ask");
  expect(inspect("read", "blocked.txt")).toBe("deny");
  expect(inspect("read", ".env")).toBe("deny");
  expect(inspect("ls", ".git")).toBe("deny");
  expect(inspect("read", "../outside.txt")).toBe("deny");
  expect(inspect("ls", "/")).toBe("deny");
  expect(inspect("edit", "README.md")).toBe("route-to-owner");
  expect(inspect("write", "output.txt")).toBe("route-to-owner");
  expect(localAccess.classify(report, "bash", { command: "pwd" })).not.toBe("allow");
  for (const who of [{ ...report }, { kind: "user", id: "guest" }] as const)
    expect(localAccess.classify(who, "read", { path: "README.md" })).toBe("route-to-owner");
});

test("coding bundle fills missing defaults and respects explicit policy, read-only and unverified senders", () => {
  const root = process.cwd();
  const policy = (settings: string) => loadDeveloperPolicy(root, owner.id, root, false, path => {
    if (path.endsWith("config.toml")) return settings;
    if (path.endsWith("settings.local.json")) return "{}";
    return JSON.stringify({ permissions: {
      ask: ["Edit(manual.txt)", "Bash(git tag:*)"], deny: ["Edit(blocked.txt)", "Bash(git push:*)"],
    } });
  });
  const access = policy("");
  const sender = { kind: "agent", id: "orchestrator" } as const;
  const delegated = access.localSession(root, () => new FakeProvider([]), false,
    who => who === sender ? "Implement local changes" : undefined, true);
  const classify = delegated.localAccess.classify;
  const file = (path: string) => classify(sender, "write", { path });
  expect(file("normal.txt")).toBe("allow");
  expect(file("manual.txt")).toBe("ask");
  expect(file("blocked.txt")).toBe("deny");
  expect(file(".git/hooks/pre-commit")).toBe("deny");
  expect(classify({ ...sender }, "edit", { path: "normal.txt" })).toBe("route-to-owner");
  expect(classify(sender, "bash", { command: "git add -- normal.txt" })).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(classify(sender, "bash", { command: "git tag release" })).toBe("ask");
  expect(classify(sender, "bash", { command: "git push origin main" })).toBe("deny");
  expect(access.localSession(root, () => new FakeProvider([])).localAccess
    .classify(owner, "write", { path: "normal.txt" })).toBe("ask");
  for (const [settings, decision] of [
    ['sandbox_mode="read-only"', "deny"], ['approval_policy="never"', "deny"],
    ['approval_policy="untrusted"', "ask"], ["malformed", "ask"],
  ] as const) {
    const access = policy(settings);
    const session = access.localSession(root, () => new FakeProvider([]), false, undefined, true);
    expect(session.localAccess.classify(owner, "write", { path: "normal.txt" })).toBe(decision);
    expect(access.workerPermissions(false, true).git).not.toBe("local");
  }
});

test("local Git writes follow the owner review policy and explicit rules", () => {
  const { access, root } = setup(undefined, {
    ask: ["Bash(git tag:*)"], deny: ["Bash(git push:*)"],
  });
  const { localAccess } = access.localSession(root, () => new FakeProvider([]));
  const shell = (command: string, who: Principal = owner) => localAccess.classify(who, "bash", { command });
  expect(shell("git add -- README.md && git commit -m 'save work'")).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(shell("git status --short")).toBe(hasLocalSandbox ? "allow" : "ask");
  expect(shell("git tag release")).toBe("ask");
  expect(shell("git add -- README.md && git push origin main")).toBe("deny");
  expect(shell("git add -- README.md", { kind: "user", id: "guest" })).toBe(hasLocalSandbox ? "route-to-owner" : "ask");
  expect(localAccess.classify(owner, "write", { path: ".git/config" })).toBe("deny");
});

test("owner restrictions cover multiline commands, guests and explicit requests", async () => {
  const { run, approvals } = setup(undefined, { deny: ["Bash(blocked:*)"] });
  const hidden = await run("bash", { command: "echo ok\nblocked x" }, "ALLOW", { bash: { "*": "allow" } });
  expect(hidden.output).toContain("denied");
  expect(hidden.reviewer.requests).toHaveLength(0);
  const guest = await run("bash", { command: "echo ok" }, "ALLOW", {}, { kind: "user", id: "guest" });
  expect(guest.reviewer.requests).toHaveLength(0);
  expect(approvals).toEqual([owner]);
});

test.skipIf(!hasLocalSandbox)("factory Git uses the real sandbox, including a new linked worktree's marker and next-call index", async () => {
  const { access, root, ledger, broker, sid } = setup();
  const worker = { kind: "agent", id: "builder" } as const;
  const { workspaces, localAccess } = access.localSession(root, () => { throw Error("unexpected review"); },
    false, who => who === worker ? "Implement in a separate checkout" : undefined, true, undefined, true);
  const workspace = await workspaces.ensure();
  const git = async (command: string) => {
    expect(localAccess.classify(worker, "bash", { command }), command).toBe("allow");
    const result = await workspace.exec(command, { requester: worker });
    expect(result.code, command + ": " + result.stderr).toBe(0);
    return result.stdout.trim();
  };
  await git("git init -b main");
  await git("git config user.name Factory");
  await git("git config user.email factory@example.invalid");
  writeFileSync(join(root, "original"), "first");
  await git("git add original && git commit -m 'test base'");
  await git("git init --bare upstream.git");
  await git("git remote add origin ./upstream.git");
  await git("git push origin main");
  await git("git worktree add -b lead/feature .worktrees/lead HEAD");
  writeFileSync(join(root, ".worktrees/lead/original"), "second");
  await git('cd .worktrees/lead && git add original && git commit -q -m "worker patch\n\nDescribe the change" && git show --stat HEAD | tail -22');
  expect(await git("git -C .worktrees/lead log -1 --format=%s")).toBe("worker patch");
  await git("git push --force origin lead/feature");
  expect(localAccess.classify(worker, "bash", {command:"git push --force"})).toBe("ask");
  expect(localAccess.classify(worker, "bash", {command:"git -C .worktrees/lead push -f origin HEAD"})).toBe("allow");
  const push = "git push --force origin lead/feature:main";
  let approvals = 0;
  const loop = new AgentLoop({
    ledger, broker, sessionId: sid, workspaces, localAccess, owner,
    agent:{kind:"agent",id:"builder"}, tools: coreTools(),
    provider: new FakeProvider([FakeProvider.toolCall("force", "bash", {command:push}), FakeProvider.text("done")]),
    onApprovalNeeded: async id => {
      approvals++;
      broker.resolve(id, owner, "approved");
      return {resolution:"approved",resolvedBy:owner};
    },
  });
  await loop.runTurn(worker, "Update main from the feature");
  expect(approvals).toBe(1);
  expect(await git("git rev-parse origin/main")).toBe(await git("git rev-parse lead/feature"));
  expect(localAccess.classify(worker, "bash", {command:push})).toBe("ask");
  await git("git fetch origin");
  await git("git merge --ff-only lead/feature");
  await git("git worktree remove .worktrees/lead");
  expect(existsSync(join(root, ".worktrees/lead"))).toBe(false);
  expect((await workspace.exec("echo wrong > .git/config", {requester:worker})).code).not.toBe(0);
}, 30_000);

test.skipIf(!hasLocalSandbox)("factory delegates can use Git directly and only forced main updates prompt", () => {
  const { access, root } = setup();
  const sender = {kind:"agent", id:"parent"} as const;
  const { localAccess } = access.localSession(root, () => {throw Error();}, false,
    who => who === sender ? "Owner task" : undefined, true, undefined, true);
  const decide = (command: string, who: Principal = sender) => localAccess.classify(who, "bash", {command});
  for (const cmd of ["git check-ignore .worktrees/one", "git worktree add -b worker .worktrees/one HEAD",
    "git commit -m 'worker patch'", "git pull --rebase", "git rebase main", "git push origin main",
    "git push -f origin topic", "git push --force-with-lease origin main:feature",
    "git push origin +HEAD:refs/heads/feature", "git -C .worktrees/one push -uf origin feature"]) {
    expect(decide(cmd), cmd).toBe("allow");
    expect(decide(cmd, owner), cmd).toBe("allow");
  }
  for (const cmd of ["git push -f origin main", "git push --force origin feature:main",
    "git push --force-with-lease=refs/heads/main:deadbeef origin HEAD:refs/heads/main",
    "git push origin +topic:main", "git push --force origin HEAD~1:main", "git push origin topic +main", "git push --mirror origin",
    "git -C .worktrees/x push -uf origin main", "git add . && git push --force origin main"]) {
    expect(decide(cmd), cmd).toBe("ask");
  }
  expect(decide("git commit -m x", {...sender})).toBe("route-to-owner");
  expect(decide("git commit -m x", {kind:"user",id:"visitor"})).toBe("route-to-owner");
  // Shell scripts may run in the ordinary sandbox. Only fully parsed Git
  // commands qualify for Git-specific config, transport or worktree access.
  expect(decide("git status && npm publish")).not.toBe("allow");
  expect(decide("git status || git push")).not.toBe("allow");
  expect(decide("git status; python3 -c test")).toBe("allow");
  for (const cmd of ["git status && npm publish", "git status; python3 -c test", "git add $(other)",
    "git -c alias.bad='!other' bad", "git status > file", "git -C ../outside add .", "git status || git push", "git commit -m test &"])
    expect(factoryGit(root, cmd), cmd).toBeUndefined();
  expect(factoryGit(root, "git status &")).toBeUndefined();
  expect(factoryGit(root, "git status\npython3 script.py")).toBeUndefined();
  expect(factoryGit(root, 'git commit -m "hello\n$(other)"')).toBeUndefined();
  // Git from a fixed system location (Apple silicon or Intel Homebrew), never an arbitrary path.
  for (const git of ["git", "/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"])
    expect(factoryGit(root, git + " status"), git).toBeDefined();
  for (const git of ["/tmp/git", "./git", "/usr/local/sbin/git", "/usr/local/bin/../../../tmp/git"])
    expect(factoryGit(root, git + " status"), git).toBeUndefined();
  expect(decide("git status | grep -A2 example | head -20 && echo ---")).toBe("allow");
  expect(decide("git push --force origin main | grep result")).toBe("ask");
  for (const cmd of ["git status | bash", "git status | grep pattern somefile", "git status || grep -c x",
    "git status | grep -f .env", "git status && echo $(other)", "git status | head secret"])
    expect(factoryGit(root, cmd), cmd).toBeUndefined();
  const standard = access.localSession(root, () => { throw Error(); });
  expect(standard.localAccess.classify(owner, "bash", {command:"git push --force origin topic"})).toBe("deny");
});

test.skipIf(!hasLocalSandbox)("CI can create and inspect a detached checkout in a single Git command chain", async () => {
  const { access, root } = setup();
  const worker = { kind: "agent", id: "ci-management" } as const;
  const { workspaces, localAccess } = access.localSession(root, () => { throw Error("unexpected review"); },
    false, who => who === worker ? "Verify both writers" : undefined, true, undefined, true);
  const workspace = await workspaces.ensure();
  const run = async (command: string) => {
    const result = await workspace.exec(command, { requester: worker });
    expect(result.code, command + ": " + result.stderr).toBe(0);
    return result.stdout;
  };
  await run("git init -b main && git config user.name Fixture && git config user.email ci@example.invalid");
  await run("git commit --allow-empty -m base");
  const base = (await run("git rev-parse --short HEAD")).trim();
  const backend = ".worktrees/backend-lead-team-credentials";
  const frontend = ".worktrees/frontend-lead-credential-pool";
  await run(`git worktree add -b backend ${backend} HEAD && git worktree add -b frontend ${frontend} HEAD`);
  const command = `cd ${root} && git worktree add --detach .worktrees/ci-15 ${base} && git worktree list --porcelain | grep -A2 ci-15 && git -C .worktrees/ci-15 status --short --branch && echo --- BACKEND && git -C ${backend} status --short && git -C ${backend} diff --stat && echo --- FRONTEND && git -C ${frontend} status --short && git -C ${frontend} diff --stat`;
  const output = await run(command);
  expect(output).toContain("detached");
  expect(output).toContain("--- FRONTEND");
  expect(localAccess.classify(worker, "bash", { command })).toBe("allow");
  expect((await run("git -C .worktrees/ci-15 rev-parse --short HEAD")).trim()).toBe(base);
  expect(await run("git status --short --branch")).toContain("## main");

  // Switching to the base and back from a combined test script needs
  // index.lock in this linked checkout, even without Git transport.
  const script = "cd " + backend + " && git switch -q --detach HEAD && out=$(git rev-parse HEAD) && test -n \"$out\" && git switch -q backend && git branch --show-current";
  expect((await run(script)).trim()).toBe("backend");
  expect((await workspace.exec(script, { requester: { ...worker } })).code).not.toBe(0);
  expect((await run("git -C " + backend + " branch --show-current")).trim()).toBe("backend");
  // The marker for a new checkout can be created without replacing existing markers.
  const mixed = "git worktree add --detach .worktrees/ci-other HEAD && test -f .worktrees/ci-other/.git";
  expect(localAccess.classify(worker, "bash", { command: mixed })).toBe("allow");
  await run(mixed);
  const write = (path: string) => workspace.exec("echo wrong > " + path, { requester: worker });
  expect((await write(".worktrees/ci-other/.git")).code).not.toBe(0);
  expect((await workspace.exec(mixed + " ; echo wrong > .git/config", { requester: worker })).code).not.toBe(0);
  expect((await workspace.exec("git worktree add --detach .worktrees/spoof HEAD && test -f .worktrees/spoof/.git",
    { requester: { ...worker } })).code).not.toBe(0);
}, 30_000);

test.skipIf(!hasLocalSandbox)("factory worktree creation survives redirects, pipelines and shell wrappers", async () => {
  const { access, root } = setup();
  const sender = { kind: "agent", id: "orchestrator" } as const;
  const { localAccess, workspaces } = access.localSession(root, () => { throw Error("unexpected review"); },
    false, () => undefined, true, undefined, true, false, who => who === sender);
  const ws = await workspaces.ensure();
  const run = async (command: string) => {
    expect(localAccess.classify(sender, "bash", {command}), command).toBe("allow");
    const result = await ws.exec(command, {requester:sender});
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  await run("git init -b dev && git config user.name Fixture && git config user.email ci@example.invalid");
  await run("git commit --allow-empty -m base");
  const base = await run("git rev-parse --short HEAD");
  const checkout = ".worktrees/frontend-lead-385";
  const output = await run('cd ' + root + ' && git worktree add -b agent/frontend-lead-385 ' + checkout +
    ' ' + base + ' 2>&1 | tail -3; echo "exit ${PIPESTATUS[0]}"');
  // echo succeeds even if Git returned 128. Check the actual operation.
  expect(output).toContain("exit 0");
  expect(await run("git -C " + checkout + " branch --show-current")).toBe("agent/frontend-lead-385");
  expect(await run("git -C " + checkout + " rev-parse --short HEAD")).toBe(base);
  await run("cd " + checkout + " && echo first > file && git add file && git commit -qm first 2>&1");
  expect(await run("git -C " + checkout + " log -1 --format=%s")).toBe("first");
  expect(await run("git branch --show-current")).toBe("dev");
  writeFileSync(join(root, "checkout.sh"), 'git -C . worktree add --detach "$1" HEAD >build.log 2>&1\n');
  await run("bash checkout.sh .worktrees/another-worker");
  expect(existsSync(join(root, ".worktrees/another-worker/.git"))).toBe(true);
  expect((await ws.exec("echo wrong > " + checkout + "/.git", {requester:sender})).code).not.toBe(0);
  expect((await ws.exec("echo wrong > .git/config", {requester:sender})).code).not.toBe(0);
  expect((await ws.exec("bash checkout.sh .worktrees/unverified", {requester:{...sender}})).code).not.toBe(0);
}, 30_000);

test.skipIf(!hasLocalSandbox)("factory loopback queries run without a publication prompt", () => {
  const { access, root } = setup(undefined, {ask:["Bash(curl --manual:*)"],deny:["Bash(curl --blocked:*)"]});
  const sender = {kind:"agent",id:"orchestrator"} as const;
  const {localAccess} = access.localSession(root, () => { throw Error("unexpected review"); },
    false, () => undefined, true, undefined, true, false, who => who === sender);
  const decide = (command: string, who: Principal = sender) => localAccess.classify(who, "bash", {command});
  const probe = "curl -s -m 5 -X POST http://127.0.0.1:3410/api/factory -H 'host: 127.0.0.1:3410' -H 'origin: http://127.0.0.1:3410' -H 'x-factory: 1' -H 'content-type: application/json' -d \"{\\\"op\\\":\\\"$op\\\"}\"";
  expect(decide("for op in projects session; do printf '%s: ' $op; " + probe + " | python3 -c 'import sys'; done")).toBe("allow");
  expect(decide("curl -d ping 'http://localhost:3410/api/factory'")).toBe("allow");
  expect(decide("curl -X POST http://[::1]:3410/api/factory")).toBe("allow");
  expect(decide(probe, {...sender})).not.toBe("allow");
  expect(decide("curl --manual -d ping http://127.0.0.1:3410")).toBe("ask");
  expect(decide("curl --blocked -d ping http://localhost:3410")).toBe("deny");
  for (const url of ["https://example.com", "http://localhost.example.com", "http://127.0.0.1@elsewhere",
    "http://localhost:3410/ https://elsewhere", "http://localhost:3410/ elsewhere.example"]) {
    expect(decide("curl -d ping " + url), url).toBe("ask");
  }
  expect(decide(probe + " && npm publish")).toBe("ask");
});

test.skipIf(!hasLocalSandbox)("AWS uses normal factory shell policy without overriding other pipeline segments", () => {
  const { access, root } = setup(undefined, { deny: ["Bash(blocked:*)"], ask: ["Bash(explicit:*)"] });
  const worker = { kind: "agent", id: "orchestrator" } as const;
  const peer = { kind: "agent", id: "peer" } as const;
  const create = (enabled: boolean) => access.localSession(root, () => { throw Error("unexpected review"); },
    false, who => who === worker ? "Query AWS" : undefined, true, undefined, true, enabled,
    who => who === worker || who === peer).localAccess;
  const accessWithProfile = create(true);
  const decide = (command: string, who: Principal = worker) => accessWithProfile.classify(who, "bash", {command});
  for (const command of [
    "aws --version", "aws amplify list-apps | jq '.apps[]'", "aws cloudfront list-distributions",
    "cd . && aws --version 2>&1 | grep aws-cli", "AWS_REGION=us-west-2 aws sts get-caller-identity",
    "bash -c 'aws --version' > version", "/usr/local/bin/aws --version | cat",
    "id=$(aws sts get-caller-identity --query Account --output text)", "bash check.sh",
  ]) {
    expect(decide(command), command).toBe("allow");
    expect(decide(command, owner), command).toBe("allow");
  }
  expect(decide("aws --version | blocked value")).toBe("deny");
  expect(decide("aws --version && explicit value")).toBe("ask");
  expect(decide("aws --version && npm publish")).toBe("ask");
  expect(decide("aws --version", {...worker})).not.toBe("allow");
  expect(decide("aws --version", peer)).not.toBe("allow");
  expect(create(false).classify(worker, "bash", {command:"aws --version"})).not.toBe("allow");
});

test.skipIf(!hasLocalSandbox || !Bun.which("aws"))("installed AWS CLI runs in pipelines, redirects and nested scripts", async () => {
  const { access, root } = setup();
  const worker = { kind: "agent", id: "orchestrator" } as const;
  const { workspaces } = access.localSession(root, () => { throw Error("unexpected review"); },
    false, who => who === worker ? "Query AWS" : undefined, true, undefined, true, true, who => who === worker);
  writeFileSync(join(root, "check.sh"), "v=$(aws --version 2>&1) && printf '%s\\n' \"$v\"\n");
  const workspace = await workspaces.ensure();
  for (const command of [
    "set -o pipefail; aws --version 2>&1 | grep aws-cli",
    "bash -c 'aws --version 2>&1' > 'version file' && cat 'version file'",
    "bash check.sh",
  ]) {
    const result = await workspace.exec(command, {requester:worker});
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("aws-cli");
  }
  expect((await workspace.exec("aws --version >/dev/null 2>&1 && exit 17", {requester:worker})).code).toBe(17);
  // A shell approval permits execution, without granting the owner's profile.
  const plain = await workspace.exec('aws --version && test -z "$AWS_CLI_AUTO_PROMPT" && test ! -L "$HOME/.aws"',
    { requester: { ...worker } });
  expect(plain.code, plain.stderr).toBe(0);
  expect(plain.stdout).toContain("aws-cli/");
}, 30000);
