import { expect, test } from "bun:test";
import fs from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentLoop, CapabilityBroker, coreTools, FakeProvider, Ledger, LocalWorkspace, type Principal,
} from "@secondaxis/core";
import { loadDeveloperPolicy } from "../src/policyImport";

// The sibling packages provide a real read-only fixture, independent of
// the developer's home, project settings and temporary directory.
const home = resolve(import.meta.dir, "../..");
const root = join(home, "core");
const other = join(home, "cli", "src");
const owner = { kind: "user", id: "owner" } as const;
const guest = { kind: "user", id: "guest", name: owner.id } as const;
const noReview = () => { throw Error("unexpected review"); };
const local = () => loadDeveloperPolicy(root, owner.id, home, false).localSession(root, noReview);

test("a local owner can request sibling directory names without approving a shell command", async () => {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const loop = new AgentLoop({
    ledger, sessionId, agent: { kind: "agent", id: "main" }, broker: new CapabilityBroker(),
    tools: coreTools(), ...local(),
    provider: new FakeProvider([
      FakeProvider.toolCall("list", "ls", { path: other }),
      FakeProvider.toolCall("file", "read", { path: join(other, "main.ts") }),
      FakeProvider.text("done"),
    ]),
  });
  try {
    await loop.runTurn(owner, "List the sibling project");
    const events = ledger.branch(sessionId);
    expect(events.some((e) => e.kind === "approval.requested" || e.kind === "ext.permission.review")).toBe(false);
    const results = events.filter((e) => e.kind === "tool.result").map((e) => e.payload as { output: string });
    expect(results[0]?.output.split("\n").sort()).toEqual(fs.readdirSync(other).sort());
    expect(results[1]?.output).toStartWith("denied by policy:");
  } finally {
    ledger.close();
  }
});

test("a native policy denial still overrides the owner listing permission", async () => {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const loop = new AgentLoop({
    ledger, sessionId, agent: { kind: "agent", id: "main" }, broker: new CapabilityBroker(),
    tools: coreTools(), ...local(), policy: { ls: { "*": "deny" } },
    provider: new FakeProvider([
      FakeProvider.toolCall("list", "ls", { path: other }),
      FakeProvider.text("done"),
    ]),
  });
  try {
    await loop.runTurn(owner, "List the sibling project");
    const events = ledger.branch(sessionId);
    expect(events.some((e) => e.kind === "workspace.attached")).toBe(false);
    const result = events.find((e) => e.kind === "tool.result")?.payload as { output: string };
    expect(result.output).toStartWith("denied by policy:");
  } finally {
    ledger.close();
  }
});

test("the exception is limited to native ls by the local owner", async () => {
  const { localAccess, workspaces } = local();
  const classify = (who: Principal, tool: string, path: string) => localAccess.classify(who, tool, { path });
  const ws = await workspaces.ensure();
  expect(classify(owner, "ls", "src")).toBe("allow");
  expect(classify(owner, "ls", other)).toBe("allow");
  for (const tool of ["read", "edit", "write"]) expect(classify(owner, tool, other)).toBe("deny");
  for (const who of [guest, { kind: "agent", id: "worker", onBehalfOf: owner.id }] as Principal[]) {
    expect(classify(who, "ls", other)).toBe("deny");
    await expect(ws.ls(other, who)).rejects.toThrow("escapes root");
  }
  await expect(ws.ls(other)).rejects.toThrow("escapes root");
  await expect(new LocalWorkspace(root).ls(other, owner)).rejects.toThrow("escapes root");
  await expect(ws.readFile(join(other, "main.ts"))).rejects.toThrow("escapes root");
});

test("only project paths under Codex worktrees are eligible, with no links or traversal", async () => {
  const { localAccess, workspaces } = local();
  const ws = await workspaces.ensure();
  const listing = (path: string) => localAccess.classify(owner, "ls", { path });
  const project = join(home, ".codex/worktrees/example");
  expect(listing(join(project, "packages/cli/src"))).toBe("allow");
  for (const path of [
    ".codex", ".codex/worktrees-backup", ".codex/sessions", ".ssh", ".claude", ".aws",
    ".codex/worktrees/example/.git", ".codex/worktrees/example/.env.local", "cli/src/../src",
  ]) {
    const value = home + "/" + path;
    expect(listing(value), path).toBe("deny");
    await expect(ws.ls(value, owner)).rejects.toThrow("escapes root");
  }
  expect(listing(resolve(home, ".."))).toBe("deny");
  expect(listing("../cli/src")).toBe("deny");
  const link = join(home, "cli/node_modules/@secondaxis/core");
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
    expect(listing(link)).toBe("deny");
    await expect(ws.ls(link, owner)).rejects.toThrow("escapes root");
  }
});

test("explicit user rules still deny or require confirmation for external directories", () => {
  const policy = loadDeveloperPolicy(root, owner.id, home, false, (path) => {
    if (path === join(home, ".claude/settings.json")) return JSON.stringify({
      permissions: { deny: ["Read(~/cli/src/**)"], ask: ["Read(~/cli/test)"] },
    });
    return path.endsWith(".toml") ? "" : "{}";
  });
  expect(policy.summary).toContain("Claude 2 rules");
  const { localAccess } = policy.localSession(root, noReview);
  for (const [path, expected] of [[other, "deny"], [join(home, "cli/test"), "ask"]] as const) {
    expect(policy.forWorkspace(root)(owner, "ls", { path })).toBe(expected);
    expect(localAccess.classify(owner, "ls", { path })).toBe(expected);
  }
});
