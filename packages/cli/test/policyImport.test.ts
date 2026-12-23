import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AgentLoop, CapabilityBroker, decideToolCall, FakeProvider, Ledger, LocalWorkspace, WorkspaceManager,
  type PolicyMap, type Principal, type ToolDef,
} from "@secondaxis/core";
import { loadDeveloperPolicy } from "../src/policyImport";

const owner = { kind: "user", id: "owner" } as const;
const guest = { kind: "user", id: "guest", name: "owner" } as const;
const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "policy-import-"));
  homes.push(home);
  const root = join(home, "repo");
  mkdirSync(root);
  const put = (file: string, content: string) => {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const settings = (permissions: unknown, path = ".claude/settings.json") =>
    put(path, JSON.stringify({ permissions }));
  const load = (trustProject = false) => loadDeveloperPolicy(root, owner.id, home, trustProject);
  return { root, home, put, settings, load };
}

test("benchmark shells keep local writes but cannot inherit development network access", () => {
  const { root, home, put } = fixture();
  put(".codex/config.toml", 'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = true');
  const policy = loadDeveloperPolicy(root, owner.id, home, false, undefined, { offline: true });
  expect(policy.workerPermissions(false, true).network).toBe("none");
  expect(policy.workerPermissions(true, true).network).toBe("none");
  if (process.platform === "darwin") expect(policy.workerPermissions(false, true).shell).toBe("workspace-write");
});

test("missing settings preserve native behavior, malformed settings never grant access or leak", () => {
  const { root, settings, put, load } = fixture();
  expect(load().forWorkspace(root)(owner, "bash", { command: "custom" })).toBe("allow");
  settings({ allow: ["Bash(custom)"] });
  put(".codex/config.toml", 'broken = [ "sensitive"');
  const imported = load();
  expect(imported.summary).toContain("invalid settings");
  expect(imported.summary).not.toContain("sensitive");
  expect(imported.forWorkspace(root)(owner, "bash", { command: "custom" })).toBe("ask");
});

test("shell exceptions respect argument boundaries, home expansion and more restrictive rules across files", () => {
  const { root, home, settings, load } = fixture();
  settings({ allow: ["Bash(dig:*)", "Bash(~/.claude/review.py *)"] });
  settings({ allow: ["Bash(openssl x509:*)"] }, ".claude/settings.local.json");
  settings({ ask: ["Bash(dig private*)"] }, "repo/.claude/settings.json");
  settings({ deny: ["Bash(dig private.test)"] }, "repo/.claude/settings.local.json");
  const decide = load().forWorkspace(root);
  const bash = (command: string) => decide(owner, "bash", { command });
  for (const command of ["dig", "dig host.test", "openssl x509 -text", "~/.claude/review.py 1", home + "/.claude/review.py 1"]) {
    expect(bash(command), command).toBe("allow");
  }
  expect(bash("dig host.test && openssl x509 -text")).toBe("allow");
  expect(bash("dig private.test")).toBe("deny");
  expect(bash("dig   private.test")).toBe("deny");
  expect(bash("git status | dig private.test")).toBe("deny");
  for (const command of ["digest", "dig private", "dig name; git push", "dig name\nother", "dig $(other)", "dig foo > file", "dig x & other"]) {
    expect(bash(command), command).toBe("ask");
  }
});

test("native and imported exceptions each cover only their own shell segment", () => {
  const { root, settings, load } = fixture();
  settings({ allow: ["Bash(dig:*)"], deny: ["Bash(blocked)"] });
  const decide = load().forWorkspace(root);
  const native = { bash: { "custom": "allow", "dig private": "ask" } } as const;
  const bash = (command: string) =>
    decideToolCall(native, "bash", { command }, (input) => decide(owner, "bash", input));
  expect(bash("custom && dig example.test")).toBe("allow");
  expect(bash("custom && dig private")).toBe("ask");
  expect(bash("custom && blocked")).toBe("deny");
  expect(bash("custom && other")).toBe("ask");
});

test("a project can restrict calls but only a trusted launch imports its grants", () => {
  const { root, settings, load } = fixture();
  settings({ allow: ["Bash(custom)"], deny: ["Bash(blocked)"], defaultMode: "acceptEdits" }, "repo/.claude/settings.json");
  const defaults = load();
  expect(defaults.summary).toContain("project grants skipped");
  const decide = defaults.forWorkspace(root);
  expect(decide(owner, "bash", { command: "custom" })).toBe("ask");
  expect(decide(owner, "bash", { command: "blocked" })).toBe("deny");
  expect(decide(owner, "edit", { path: "src/a.ts" })).toBe("ask");
  const trusted = load(true).forWorkspace(root);
  expect(trusted(owner, "bash", { command: "custom" })).toBe("allow");
  expect(trusted(owner, "edit", { path: "src/a.ts" })).toBe("allow");
  expect(trusted(owner, "write", { path: ".secondaxis/policy.json" })).toBe("ask");
  expect(trusted(owner, "edit", { path: "./src/../.claude/settings.json" })).toBe("ask");
});

test("path rules ignore payload text, check symlinks, and follow fork roots", () => {
  const { root, home, settings, load } = fixture();
  settings({
    allow: ["Edit(/src/**)"],
    deny: ["Read(./.env)", "Write(./src/private/**)", "Read(~/repo/secret)", "Read(/" + root + "/data/**)"],
  });
  const imported = load();
  const decide = imported.forWorkspace(root);
  expect(decide(owner, "edit", { path: "src/a.ts" })).toBe("allow");
  expect(decide(owner, "write", { path: "src/private/key" })).toBe("deny");
  expect(decide(owner, "read", { path: join(root, ".env") })).toBe("deny");
  expect(decide(owner, "read", { path: "secret" })).toBe("deny");
  expect(decide(owner, "read", { path: "data/list" })).toBe("deny");
  expect(decide(owner, "write", { path: "other", content: "src/a.ts" })).toBe("ask");
  expect(decide(owner, "write", { path: "../src/a.ts" })).toBe("ask");
  const fork = join(home, "fork");
  mkdirSync(fork);
  symlinkSync(home, join(fork, "src"));
  expect(imported.forWorkspace(fork)(owner, "edit", { path: "src/a.ts" })).toBe("ask");
});

test("load once per startup, keep the source read-only and separate the guest by principal", () => {
  const { root, home, settings, load } = fixture();
  settings({ allow: ["mcp__files__*"], deny: ["mcp__files__delete"], ask: ["mcp__files__upload"] });
  const before = readFileSync(join(home, ".claude/settings.json"), "utf8");
  const decide = load().forWorkspace(root);
  expect(readFileSync(join(home, ".claude/settings.json"), "utf8")).toBe(before);
  expect(decide(owner, "mcp__files__read", {})).toBe("allow");
  expect(decide(owner, "mcp__files__upload", {})).toBe("ask");
  expect(decide(owner, "mcp__files__delete", {})).toBe("deny");
  expect(decide(guest, "mcp__files__delete", {})).toBe("allow"); // native fallback, no host defaults
  settings({ deny: ["mcp__files__read"] });
  expect(decide(owner, "mcp__files__read", {})).toBe("allow");
  expect(load().forWorkspace(root)(owner, "mcp__files__read", {})).toBe("deny");
});

test("Codex workspace writes and simple inspection are automatic, unsandboxed execution is not", () => {
  const { root, settings, put, load } = fixture();
  settings({ ask: ["Edit(./review/**)"], deny: ["Read(.env)"] });
  put(".codex/config.toml", 'approval_policy="on-request"\nsandbox_mode="workspace-write"\napprovals_reviewer="guardian_subagent"\n[projects.example]\ntrust_level="trusted"');
  const policy = load();
  expect(policy.summary).toContain("workspace-write");
  expect(policy.summary).toContain("automatic review");
  const decide = policy.forWorkspace(root);
  expect(decide(owner, "write", { path: "app.ts" })).toBe("allow");
  expect(decide(owner, "edit", { path: "review/app.ts" })).toBe("ask");
  expect(decide(owner, "read", { path: ".env" })).toBe("deny");
  expect(decide(owner, "bash", { command: "git status --short" })).toBe("allow");
  expect(decide(owner, "bash", { command: "git push" })).toBe("ask");
  put(".codex/config.toml", 'approval_policy="never"\nsandbox_mode="read-only"');
  expect(load().forWorkspace(root)(owner, "write", { path: "app.ts" })).toBe("deny");
});

test("the live loop respects native overrides and still requires the registered capability owner", async () => {
  const { root, settings, load } = fixture();
  const name = "mcp__files__upload";
  settings({ allow: [name] });
  const ledger = new Ledger(":memory:");
  const broker = new CapabilityBroker();
  const calls: string[] = [];
  const approvals: Principal[] = [];
  const tool: ToolDef = {
    spec: { name, description: "test", inputSchema: { type: "object" } },
    grounded: false,
    capability: () => "mcp:files",
    run: async () => { calls.push("sent"); return "ok"; },
  };
  const provider = new FakeProvider(["one", "two", "three", "four", "five"].flatMap((id) => [
    FakeProvider.toolCall(id, name, {}), FakeProvider.text("done"),
  ]));
  let native: PolicyMap = {};
  const loop = new AgentLoop({
    ledger, broker, provider, sessionId: ledger.createSession(), tools: [tool],
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(root)),
    agent: { kind: "agent", id: "main" },
    policy: () => native,
    policyFallback: load().forWorkspace(root),
    onApprovalNeeded: async (id) => {
      const person = broker.getApproval(id)!.owner;
      approvals.push(person);
      broker.resolve(id, person, "denied");
      return { resolution: "denied", resolvedBy: person };
    },
  });
  await loop.runTurn(owner, "one");
  native = { "mcp__*": { "*": "deny" } };
  await loop.runTurn(owner, "two");
  native = { [name]: { "*": "ask" } };
  await loop.runTurn(owner, "three");
  const worker = { kind: "agent", id: "worker", onBehalfOf: owner.id } as const;
  await loop.runTurn(worker, "four");
  native = {};
  broker.registerCapability("mcp:files", guest);
  await loop.runTurn(owner, "five");
  expect(calls).toEqual(["sent"]);
  expect(approvals).toEqual([owner, owner, guest]);
});
