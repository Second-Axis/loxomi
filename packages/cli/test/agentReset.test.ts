import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "@secondaxis/core";
import { atomicFile, privateDir } from "../src/accounts";
import { agentsCommand } from "../src/agentCommand";
import { resetAgents, resetOptions } from "../src/agentReset";
import { AgentStore } from "../src/agentStore";
import { nextPrompt } from "../src/agentPrompt";
import { Roles, agentSessions, location } from "../src/roles";

test("only an explicit workspace-wide reset is valid", async () => {
  expect(resetOptions(["--all"])).toEqual({ yes: false });
  expect(resetOptions(["--all", "--yes"])).toEqual({ yes: true });
  for (const args of [[], ["--yes"], ["worker"], ["--all", "worker"], ["--all", "--all"], ["--all", "--yes", "--yes"]]) {
    await expect(agentsCommand(["reset", ...args])).rejects.toThrow("Usage: lm agents reset --all");
  }
});

test("resetting a workspace with no agent state does nothing", () => {
  expect(resetAgents(join(tmpdir(), crypto.randomUUID()), "/test/project")).toBeNull();
});

const owner = { kind: "user", id: "owner" } as const;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lm-reset-"));
  const cwd = privateDir(join(root, "workspace"));
  const other = join(root, "second");
  const ledger = new Ledger(join(root, "sessions.db"));
  const store = new AgentStore(root, cwd);
  const session = ledger.createSession();
  const worker = ledger.createSession();
  const solo = ledger.createSession();
  const sibling = ledger.createSession();
  const profile = {
    name: "triage", description: "Check failures", access: "coding", session: worker,
    mode: "webhook", intervalMinutes: null, next: null, paused: false,
  } as const;
  store.save(profile);
  store.save({ ...profile, name: "orchestrator", access: "builtin", mode: "on-demand", session });
  store.writeSkill(profile, "Check failing tests", true);
  store.ensureKey(profile.name);
  store.writePrompt("orchestrator", nextPrompt(null, "set", "Delegate tests", undefined, new Date().toISOString()));
  store.push("triage", owner, "a queued job");
  store.close();
  for (const id of [session, worker, solo, sibling])
    ledger.append(id, { kind: "message.user", author: owner, payload: "hello" });
  privateDir(join(root, "servers"));
  // Simulate a worker saved just before the binding could be published.
  atomicFile(location(cwd, root), { sessions: { orchestrator: session } });
  atomicFile(location(other, root), { sessions: { orchestrator: sibling } });
  return { root, cwd, other, ledger, session, worker, solo, sibling, dir: store.dir };
}

test("reset archives private worker data and only this workspace's chats, then starts with fresh identities", () => {
  const { root, cwd, other, ledger, session, worker, solo, sibling, dir } = fixture();
  const project = join(cwd, "source.txt");
  writeFileSync(project, "keep edits");
  const roles = join(root, "roles.json");
  atomicFile(roles, { orchestrator: { deny: ["write"], ask: [], accepts: [] } });
  const backup = resetAgents(root, cwd)!;
  expect(backup.sessions).toBe(2);
  expect(statSync(backup.backup).mode & 0o077).toBe(0);
  expect(existsSync(join(backup.backup, "server.json"))).toBeTrue();
  const archived = join(backup.backup, "agents");
  expect(existsSync(join(archived, "triage", "SKILL.md"))).toBeTrue();
  expect(existsSync(join(archived, "keys", "triage.key"))).toBeTrue();
  const db = new Database(join(archived, "agents.db"), { readonly: true });
  expect(db.query("SELECT name FROM prompts").all()).toEqual([{ name: "orchestrator" }]);
  expect(db.query("SELECT status FROM jobs").all()).toEqual([{ status: "queued" }]);
  db.close();
  expect(existsSync(join(dir, "triage"))).toBeFalse();
  expect(existsSync(join(dir, "keys"))).toBeFalse();
  expect(existsSync(location(cwd, root))).toBeFalse();
  expect(existsSync(location(other, root))).toBeTrue();
  expect(agentSessions(root).get(sibling)).toBe("orchestrator");
  expect(ledger.sessions().map(s => s.id).sort()).toEqual([solo, sibling].sort());
  expect(ledger.events(worker)).toHaveLength(1);
  expect(readFileSync(project, "utf8")).toBe("keep edits");
  expect(resetAgents(root, cwd)).toBeNull();
  const fresh = new Roles(ledger, cwd, root);
  try {
    expect([...fresh.sessions.keys()]).toEqual(["orchestrator"]);
    const id = fresh.sessions.get("orchestrator")!;
    expect(id).not.toBe(session);
    expect(ledger.branch(id)).toEqual([]);
    expect(fresh.forSession(id)!.gate("write", {})).toBe("deny");
    expect(fresh.manage("prompt_show", { name: "orchestrator" })).toMatchObject({ revision: 0 });
  } finally {
    fresh.stop();
    ledger.close();
  }
});

test("a live host, an interrupted reset or a conflicting registration blocks reset", () => {
  const { root, cwd, other, ledger, session, dir } = fixture();
  const live = new Roles(ledger, cwd, root);
  const before = ledger.sessions();
  try {
    expect(() => resetAgents(root, cwd)).toThrow("already running");
  } finally { live.stop(); }
  atomicFile(location(other, root), { sessions: { orchestrator: session } });
  expect(() => resetAgents(root, cwd)).toThrow("different workspace");
  writeFileSync(join(dir, "reset.pending"), "old backup");
  expect(() => resetAgents(root, cwd)).toThrow("interrupted");
  expect(() => new Roles(ledger, cwd, root)).toThrow("interrupted");
  expect(ledger.sessions()).toEqual(before);
  expect(existsSync(join(dir, "agents.db"))).toBeTrue();
  expect(existsSync(location(cwd, root))).toBeTrue();
  ledger.close();
});

test("ledger failure puts the original agent directory and server binding back", () => {
  const { root, cwd, ledger, dir } = fixture();
  const db = new Database(join(root, "sessions.db"));
  db.exec("CREATE TRIGGER reject_archive BEFORE INSERT ON archived_sessions BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  db.close();
  expect(() => resetAgents(root, cwd)).toThrow("test failure");
  expect(ledger.sessions()).toHaveLength(4);
  expect(existsSync(join(dir, "reset.pending"))).toBeFalse();
  expect(existsSync(location(cwd, root))).toBeTrue();
  const original = new AgentStore(root, cwd);
  expect(original.load()).toHaveLength(2);
  expect(original.prompt("orchestrator")?.text).toBe("Delegate tests");
  expect(original.count("triage", "queued")).toBe(1);
  expect(existsSync(original.skill("triage"))).toBeTrue();
  original.close();
  ledger.close();
});
