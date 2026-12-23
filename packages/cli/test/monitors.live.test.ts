// Monitors on a running host (task 43). Creating, changing and removing a
// monitor takes effect on the next tick of the same bound host, with no
// rebind or restart; a check never overlaps the same monitor's previous one;
// and a later restart neither loses nor duplicates a wake. Fake clock and stub
// adapters; no provider is contacted.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Pool, type Principal, type ToolCtx, type ToolDef,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { LIVE_CHANGES_RULE, Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { SKIPPED_OVERLAP } from "../src/monitors";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const M = 60_000;
const T0 = 1_800_000_000_000;
const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

type Clock = { now: number };
type Gate = { hold: boolean; release: () => void };

async function workspace() {
  const home = mkdtempSync(join(tmpdir(), "lm-monitor-live-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return { home, cwd };
}

/** One host process: a bound Roles and server. Opening it again is a restart. */
function open(home: string, cwd: string, clock: Clock, gate: Gate) {
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { now: () => clock.now });
  const runs: { agent: string; author: string; prompt: string; at: number }[] = [];
  const pool: Pool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      let author = "";
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: role.name, author, prompt: t.prompt, at: clock.now });
        if (gate.hold) await new Promise<void>((r) => (gate.release = r));
        t.text("checked, nothing wrong");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool });
      const provider = { id: engine.id, authorize: (a: Principal) => engine.authorize(a),
        run: (req: Parameters<AutoEngine["run"]>[0]) => { author = req.author.kind + ":" + req.author.id; return engine.run(req); } };
      return new AgentLoop({ ledger: l, sessionId, provider, broker, agent: { kind: "agent", id: role.name }, tools: [],
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)) });
    },
  });
  const { url } = server.start();
  roles.bind(server, 0, false);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    gate.release();
    server.stop();
    roles.stop();
    ledger.close();
  };
  cleanup.unshift(close);
  const use = async (agent: string, input: unknown) => {
    const tool = roles.forSession(roles.sessions.get(agent)!)!.tools.find((t: ToolDef) => t.spec.name === "monitors")!;
    return String(await tool.run(input, { author: owner, sessionId: roles.sessions.get(agent)!,
      workspace: async () => { throw new Error("no"); } } as unknown as ToolCtx));
  };
  const idle = async () => {
    for (let i = 0; i < 400; i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
      if (jobs.every((j) => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };
  /** Advance the fake clock to `at` and run one host tick, as the 5 s interval does. */
  const tickAt = async (at: number) => {
    clock.now = at;
    roles.tick(at);
    await idle();
  };
  const monitors = async (agent: string) => {
    const res = await fetch(url + "/agents/" + agent + "/monitors", { headers: { authorization: "Bearer " + server.ownerToken } });
    return (await res.json()).monitors as { id: string; scheduleText: string; nextWakeAt: number | null;
      lastOutcome: { status: string; reason?: string } | null; recentOutcomes: { at: number; status: string; reason?: string }[] }[];
  };
  return { roles, runs, use, idle, tickAt, monitors, close };
}

const checks = <R extends { author: string }>(runs: R[]) => runs.filter((r) => r.author === "agent:monitor:orchestrator");

test("live: a monitor created, changed and removed on a running host takes effect at the next tick, with no restart", async () => {
  const { home, cwd } = await workspace();
  const clock = { now: T0 };
  const gate: Gate = { hold: false, release: () => {} };
  const h = open(home, cwd, clock, gate);
  await h.tickAt(T0);
  expect(checks(h.runs)).toEqual([]);

  // (a) Created while the host runs: the shortest interval, one minute, fires on time three times.
  const created = JSON.parse(await h.use("orchestrator", { action: "create", reason: "check the PR list", every: "1m" })).monitor;
  expect(created).toMatchObject({ scheduleText: "Every minute", nextWakeAt: T0 + M, state: "active" });
  await h.tickAt(T0 + M - 1);
  expect(checks(h.runs)).toEqual([]);
  for (const k of [1, 2, 3]) await h.tickAt(T0 + k * M);
  expect(checks(h.runs).map((r) => r.at)).toEqual([T0 + M, T0 + 2 * M, T0 + 3 * M]);
  expect(checks(h.runs)[0]!.prompt).toContain("check the PR list");

  // (b) Changed: the next wake follows the new schedule from the moment of the change.
  const changed = JSON.parse(await h.use("orchestrator", { action: "update", id: created.id, every: "5m" })).monitor;
  expect(changed).toMatchObject({ scheduleText: "Every 5 minutes", nextWakeAt: T0 + 8 * M });
  for (const k of [4, 5, 6, 7]) await h.tickAt(T0 + k * M);
  expect(checks(h.runs)).toHaveLength(3);
  await h.tickAt(T0 + 8 * M);
  expect(checks(h.runs)).toHaveLength(4);

  // (c) Removed: no further wake, however long the host keeps running.
  expect(JSON.parse(await h.use("orchestrator", { action: "remove", id: created.id })).removed).toBe(created.id);
  for (const k of [13, 18, 60]) await h.tickAt(T0 + k * M);
  expect(checks(h.runs)).toHaveLength(4);
  expect(await h.monitors("orchestrator")).toEqual([]);
});

test("live: a check that outlasts its 1-minute interval is never overlapped; the skipped tick is recorded and visible", async () => {
  const { home, cwd } = await workspace();
  const clock = { now: T0 };
  const gate: Gate = { hold: false, release: () => {} };
  const h = open(home, cwd, clock, gate);
  const m = JSON.parse(await h.use("orchestrator", { action: "create", reason: "slow check", every: "1m" })).monitor;
  await h.tickAt(T0 + M);
  // The second check runs for longer than a minute.
  gate.hold = true;
  clock.now = T0 + 2 * M;
  h.roles.tick(clock.now);
  for (let i = 0; i < 200 && checks(h.runs).length < 2; i++) await Bun.sleep(5);
  expect(checks(h.runs)).toHaveLength(2);
  // Its next two ticks fall due while it still runs: both skipped, nothing queued behind it.
  for (const at of [T0 + 3 * M, T0 + 3 * M + 5000, T0 + 4 * M]) { clock.now = at; h.roles.tick(at); }
  await Bun.sleep(20);
  expect(checks(h.runs)).toHaveLength(2);
  gate.hold = false;
  gate.release();
  await h.idle();
  await h.tickAt(T0 + 5 * M);
  expect(checks(h.runs).map((r) => r.at)).toEqual([T0 + M, T0 + 2 * M, T0 + 5 * M]);
  const [view] = await h.monitors("orchestrator");
  expect(view!.id).toBe(m.id);
  expect(view!.recentOutcomes).toEqual([
    { at: T0 + M, status: "ok" },
    { at: T0 + 2 * M, status: "ok" },
    { at: T0 + 3 * M, status: "skipped_busy", reason: SKIPPED_OVERLAP },
    { at: T0 + 4 * M, status: "skipped_busy", reason: SKIPPED_OVERLAP },
    { at: T0 + 5 * M, status: "ok" },
  ]);
});

test("live: (d) a later normal restart keeps the monitor on its schedule and never duplicates a wake", async () => {
  const { home, cwd } = await workspace();
  const clock = { now: T0 };
  const gate: Gate = { hold: false, release: () => {} };
  let h = open(home, cwd, clock, gate);
  const m = JSON.parse(await h.use("orchestrator", { action: "create", reason: "check after restart", every: "1m" })).monitor;
  await h.tickAt(T0 + M);
  await h.tickAt(T0 + M); // the same due time again adds nothing
  expect(checks(h.runs)).toHaveLength(1);
  h.close();

  // The host restarts half a minute later. Nothing is due yet.
  h = open(home, cwd, clock, gate);
  await h.tickAt(T0 + M + 30_000);
  expect(checks(h.runs)).toEqual([]);
  await h.tickAt(T0 + 2 * M);
  await h.tickAt(T0 + 2 * M + 5000);
  expect(checks(h.runs).map((r) => r.at)).toEqual([T0 + 2 * M]);
  h.close();

  // Down for ten minutes: one wake on the original phase, not ten.
  h = open(home, cwd, clock, gate);
  await h.tickAt(T0 + 12 * M + 30_000);
  await h.tickAt(T0 + 12 * M + 35_000);
  expect(checks(h.runs)).toHaveLength(1);
  const [view] = await h.monitors("orchestrator");
  expect(view).toMatchObject({ id: m.id, nextWakeAt: T0 + 13 * M });
  expect(view!.recentOutcomes.map((o) => o.at)).toEqual([T0 + M, T0 + 2 * M, T0 + 12 * M + 30_000]);
});

test("every factory agent is told that agents, monitors and schedules apply live, and the tools state the 1-minute minimum", async () => {
  const { home, cwd } = await workspace();
  const h = open(home, cwd, { now: T0 }, { hold: false, release: () => {} });
  const session = h.roles.sessions.get("orchestrator")!;
  const role = h.roles.forSession(session)!;
  expect(role.instructions()).toContain(LIVE_CHANGES_RULE);
  expect(LIVE_CHANGES_RULE).toContain("Never ask the owner to restart LM");
  const monitors = role.tools.find((t: ToolDef) => t.spec.name === "monitors")!;
  expect(monitors.spec.description).toContain('every ("1m", "5h", "90m", "1d"; 1 minute to 30 days)');
  expect(monitors.spec.description).toContain("LM never needs a restart for a monitor");
  const spawn = role.tools.find((t: ToolDef) => t.spec.name === "factory_spawn");
  if (spawn) expect(spawn.spec.description).toContain('every ("1m", "6h", "1d"; 1 minute to 30 days)');
  expect(JSON.parse(await h.use("orchestrator", { action: "create", reason: "x", every: "1m" })).monitor.scheduleText).toBe("Every minute");
  expect(await h.use("orchestrator", { action: "create", reason: "x", every: "0m" })).toBe(
    "error: invalid_schedule: Monitors run between every minute and every 30 days.");
});
