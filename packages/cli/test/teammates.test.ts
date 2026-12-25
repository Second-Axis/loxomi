// Teammates in agent chats, the CLI's parts (docs/factory-team.md): sign-ins kept across a host restart, which
// engine a teammate's turn runs on, and which tools and MCP servers count as the owner's own.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, WorkspaceManager, type Adapter, type Attempt, type Engine, type Pool, type Principal } from "@secondaxis/core";
import { modelRoute, switchable } from "../src/models";
import { ownerOnlyTools } from "../src/teamChat";
import { TeamStore } from "../src/teamCredentials";

const owner = { kind: "user", id: "aakash" } as const, kabir = { kind: "user", id: "kabir" } as const, riya = { kind: "user", id: "riya" } as const;
const FACTORY = "software-factory", DAY = 24 * 3_600_000;
const undo: (() => void)[] = [];
afterEach(() => { for (const f of undo.splice(0).reverse()) f(); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "lm-teammates-")); undo.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const bearer = (c: string) => "sah_" + c.repeat(32);

test("member sign-ins outlive a restart as hashes only; removal ends them for good; a month unused ends them too", () => {
  const dir = scratch();
  let now = 1_800_000_000_000;
  const keys = { get: async () => null, set: async () => {}, delete: async () => true } as unknown as typeof Bun.secrets;
  const start = () => { const s = new TeamStore(dir, FACTORY, owner, { keys, now: () => now }); undo.push(() => s.close()); return s; };
  const first = start();
  for (const id of ["kabir", "riya"]) {
    const code = first.setMember(owner, FACTORY, id, "user").enrollmentToken!;
    expect(first.verifier().verify(code)).toBeTruthy();
  }
  first.grants().save(bearer("k"), kabir); first.grants().save(bearer("r"), riya);
  first.grants().save(bearer("m"), { kind: "user", id: "mallory" });
  expect(first.grants().find(bearer("m"))).toBeNull();
  // Neither bearer is anywhere in the database.
  const text = readFileSync(join(dir, "team.db")).toString("latin1");
  for (const c of ["k", "r"]) expect(text).not.toContain(bearer(c));

  const next = start();
  expect(next.grants().find(bearer("k"))).toEqual(kabir);
  expect(next.grants().find(bearer("x"))).toBeNull();
  next.removeMember(owner, FACTORY, "kabir");
  expect(next.grants().find(bearer("k"))).toBeNull();
  next.setMember(owner, FACTORY, "kabir", "user");
  expect(start().grants().find(bearer("k"))).toBeNull();
  expect(start().grants().find(bearer("r"))).toEqual(riya);

  // Used within the month: it stays. Not used for a month: gone.
  const store = start(), g = store.grants();
  now += 29 * DAY; g.used(bearer("r"));
  now += 29 * DAY; expect(g.find(bearer("r"))).toEqual(riya);
  now += 2 * DAY; expect(g.find(bearer("r"))).toBeNull();
  const db = new Database(join(dir, "team.db"), { readonly: true });
  expect(db.query("SELECT count(*) n FROM member_grants").get()).toEqual({ n: 1 });
  db.close();
});

test("an agent set to a model of an engine the teammate has no account for runs their turn on Auto; the owner's stays on it", async () => {
  const ran: string[] = [], ledger = new Ledger(":memory:"), sessionId = ledger.createSession();
  undo.push(() => ledger.close());
  const pool: Pool = { limits: () => undefined, record() {}, accounts: async () => [{ provider: "claude", name: "c", tags: [] }, { provider: "codex", name: "x", tags: [] }] };
  let held: Engine[] = ["codex"];
  const provider = switchable(owner.id, choice => {
    const adapter: Adapter = { async run(t: Attempt) { ran.push(choice.arg); t.text("ok"); return { outcome: "end" }; } };
    return new AutoEngine({ owner: owner.id, pool, cwd: "/tmp", route: modelRoute({ preferred: "claude" }, choice), scope: choice.arg, members: () => true,
      accepts: () => true, adapters: { claude: adapter, codex: adapter } });
  }, "auto", undefined, () => held);
  const loop = new AgentLoop({ ledger, owner, sessionId, provider, broker: new CapabilityBroker(), agent: { kind: "agent", id: "lead" }, tools: [],
    workspaces: new WorkspaceManager("none", async () => { throw Error(); }) });
  loop.sessionModel(owner, "opus");
  const turn = async (who: Principal, by?: typeof kabir) => { ran.length = 0; await loop.runTurn(who, "go", by ? { initiator: by } : {}); return ran[0]; };
  const lead: Principal = { kind: "agent", id: "orchestrator" };
  expect(await turn(kabir)).toBe("auto");
  expect(await turn(lead, kabir)).toBe("auto");
  expect(await turn(owner)).toBe("claude-opus-5-6");
  expect(loop.sessionModel(owner)).toBe("claude-opus-5-6");
  held = ["claude"];
  expect(await turn(kabir)).toBe("claude-opus-5-6");
});

test("the owner's own MCP tools, search key and controls are withheld by name; the project's tools and the Queue's aren't", () => {
  const withheld = ownerOnlyTools(new Set(["mcp__jira__list_issues"]));
  for (const name of ["mcp__jira__list_issues", "web_search", "resolve_approval", "pending_approvals", "effort", "factory_spawn", "monitors", "skill_save"])
    expect([name, withheld(name)]).toEqual([name, true]);
  for (const name of ["mcp__github__list_prs", "bash", "read", "factory_dispatch", "factory_task_create", "ask_user", "memory_save"])
    expect([name, withheld(name)]).toEqual([name, false]);
});

test("an MCP server is the owner's unless the project commits one with that name", () => {
  const home = scratch(), project = join(home, "project");
  mkdirSync(join(project, ".secondaxis"), { recursive: true }); mkdirSync(join(home, ".secondaxis"));
  const server = { command: "true" };
  writeFileSync(join(home, ".secondaxis", "config.json"), JSON.stringify({ provider: "claude", model: "auto", mcpServers: { jira: server, github: server } }));
  writeFileSync(join(project, ".secondaxis", "mcp.json"), JSON.stringify({ mcpServers: { github: server, docs: server } }));
  // homedir() is read when the process starts, so the config is read in one with its own HOME.
  const p = Bun.spawnSync([process.execPath, "-e", `const { personalMcpServers, mcpServerSpecs } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))});
    console.log(JSON.stringify([personalMcpServers(${JSON.stringify(project)}), Object.keys(mcpServerSpecs(${JSON.stringify(project)})).sort()]))`],
    { env: { HOME: home, PATH: process.env.PATH ?? "" } });
  expect(JSON.parse(p.stdout.toString() || p.stderr.toString())).toEqual([["jira"], ["docs", "github", "jira"]]);
});
