// Monitors: an agent's own scheduled wakeups. Fake clock and stub adapters
// throughout; no provider is contacted and no real timer fires a job.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Pool, type Principal, type ToolCtx, type ToolDef,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import {
  MonitorStore, monitorsTool, nextAfter, parseEvery, runDue, scheduleText, SKIPPED_BUSY, SKIPPED_OVERLAP, type MonitorHost,
} from "../src/monitors";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

function store(path = join(mkdtempSync(join(tmpdir(), "lm-monitors-")), "monitors.db")) {
  const s = new MonitorStore(path);
  cleanup.push(() => { try { s.close(); } catch { /* closed by the test */ } });
  return { s, path };
}
class FakeHost implements MonitorHost {
  jobs: { worker: string; sender: Principal; text: string; delivery: string }[] = [];
  keys = new Set<string>();
  states = new Map<string, ReturnType<MonitorHost["status"]>>();
  /** Monitor ids whose last wake is still queued or running. */
  running = new Set<string>();
  status(worker: string) { return this.states.get(worker) ?? "idle"; }
  open(_worker: string, monitor: string) { return this.running.has(monitor); }
  push(worker: string, sender: Principal, text: string, delivery: string) {
    if (this.keys.has(worker + "|" + delivery)) return null;
    this.keys.add(worker + "|" + delivery);
    this.jobs.push({ worker, sender, text, delivery });
    return this.jobs.length;
  }
}

test("schedules parse to bounded intervals and render for people", () => {
  expect(parseEvery("5h")).toBe(5 * H);
  expect(parseEvery("2h30m")).toBe(2.5 * H);
  expect(parseEvery("1d")).toBe(24 * H);
  expect(parseEvery(90)).toBe(90 * 60_000);
  for (const bad of ["0m", "31d", "soon", "", -5, "5x", "30s", 0.5]) expect(() => parseEvery(bad)).toThrow();
  expect(scheduleText({ kind: "every", everyMs: 5 * H })).toBe("Every 5 hours");
  expect(scheduleText({ kind: "every", everyMs: H })).toBe("Every hour");
  expect(scheduleText({ kind: "every", everyMs: 90 * 60_000 })).toBe("Every 90 minutes");
  expect(scheduleText({ kind: "once", at: T0 })).toBe("Once at " + new Date(T0).toISOString());
  expect(nextAfter(T0, 5 * H, T0)).toBe(T0 + 5 * H);
  expect(nextAfter(T0, 5 * H, T0 + 17 * H)).toBe(T0 + 20 * H);
});

test("1 minute is the shortest interval: 1m is accepted, anything below it is refused with the stated range", () => {
  const M = 60_000;
  expect(parseEvery("1m")).toBe(M);
  expect(parseEvery(1)).toBe(M);
  expect(parseEvery("15m")).toBe(15 * M);
  expect(scheduleText({ kind: "every", everyMs: M })).toBe("Every minute");
  for (const below of ["0m", 0.5, 0])
    expect(() => parseEvery(below)).toThrow("Monitors run between every minute and every 30 days.");
  expect(() => parseEvery("30s")).toThrow('Use every like "1m", "5h", "90m" or "1d".');
  const { s } = store();
  expect(s.create("ci", owner, { reason: "poll", every: "1m" }, T0)).toMatchObject({ nextWakeAt: T0 + M, scheduleText: "Every minute" });
  const m = s.create("ci", owner, { reason: "poll", every: "1h" }, T0);
  expect(s.update("ci", m.id, { every: "1m" }, T0 + 5 * M)).toMatchObject({ nextWakeAt: T0 + 6 * M, scheduleText: "Every minute" });
  expect(() => s.update("ci", m.id, { every: 0.5 }, T0)).toThrow("between every minute");
});

test("a 1-minute monitor never overlaps its own previous check: the tick is skipped and stays visible", () => {
  const M = 60_000;
  const { s } = store();
  const host = new FakeHost();
  const m = s.create("ci", owner, { reason: "poll", every: "1m" }, T0);
  runDue(s, host, T0 + M);
  expect(host.jobs).toHaveLength(1);
  // The check outlasts its interval: the worker is busy with it and its job is still open.
  host.states.set("ci", "busy");
  host.running.add(m.id);
  runDue(s, host, T0 + 2 * M);
  // Even a worker reported idle is not woken while this monitor's own job is open.
  host.states.set("ci", "idle");
  runDue(s, host, T0 + 3 * M);
  expect(host.jobs).toHaveLength(1);
  host.running.delete(m.id);
  // Busy with other work is recorded with a different reason.
  host.states.set("ci", "busy");
  runDue(s, host, T0 + 4 * M);
  host.states.set("ci", "idle");
  runDue(s, host, T0 + 5 * M);
  expect(host.jobs.map((j) => j.delivery)).toEqual(["monitor:" + m.id + ":" + (T0 + M), "monitor:" + m.id + ":" + (T0 + 5 * M)]);
  expect(s.get("ci", m.id).recentOutcomes).toEqual([
    { at: T0 + M, status: "ok" },
    { at: T0 + 2 * M, status: "skipped_busy", reason: SKIPPED_OVERLAP },
    { at: T0 + 3 * M, status: "skipped_busy", reason: SKIPPED_OVERLAP },
    { at: T0 + 4 * M, status: "skipped_busy", reason: SKIPPED_BUSY },
    { at: T0 + 5 * M, status: "ok" },
  ]);
  // Only the last ten decisions are kept.
  for (let k = 6; k < 20; k++) runDue(s, host, T0 + k * M);
  const recent = s.get("ci", m.id).recentOutcomes;
  expect(recent).toHaveLength(10);
  expect(recent.at(-1)).toEqual({ at: T0 + 19 * M, status: "ok" });
});

test("two 5-hour monitors wake once each when due, privately and keyed, and never early", () => {
  const { s } = store();
  const host = new FakeHost();
  const a = s.create("ci", { kind: "agent", id: "ci" }, { reason: "check the nightly build", every: "5h" }, T0);
  const b = s.create("ci", { kind: "agent", id: "ci" }, { reason: "check open PRs", every: "5h" }, T0);
  expect(a).toMatchObject({ state: "active", nextWakeAt: T0 + 5 * H, scheduleText: "Every 5 hours", revision: 1, createdBy: { kind: "agent", id: "ci" } });
  runDue(s, host, T0 + 5 * H - 1);
  expect(host.jobs).toEqual([]);
  runDue(s, host, T0 + 5 * H);
  expect(host.jobs.map((j) => j.delivery)).toEqual(["monitor:" + a.id + ":" + (T0 + 5 * H), "monitor:" + b.id + ":" + (T0 + 5 * H)]);
  expect(host.jobs.every((j) => j.sender.kind === "agent" && j.sender.id === "monitor:ci")).toBe(true);
  expect(host.jobs[0]!.text).toContain("check the nightly build");
  // The same pass again, or a retry, adds nothing.
  runDue(s, host, T0 + 5 * H);
  expect(host.jobs).toHaveLength(2);
  expect(s.get("ci", a.id)).toMatchObject({ nextWakeAt: T0 + 10 * H, lastWakeAt: T0 + 5 * H, lastOutcome: { status: "ok", at: T0 + 5 * H } });
});

test("a busy or paused worker is skipped, not stacked; a missing worker leaves the monitor waiting", () => {
  const { s } = store();
  const host = new FakeHost();
  const m = s.create("ci", owner, { reason: "watch", every: "5h" }, T0);
  host.states.set("ci", "busy");
  runDue(s, host, T0 + 5 * H);
  expect(host.jobs).toEqual([]);
  expect(s.get("ci", m.id)).toMatchObject({ nextWakeAt: T0 + 10 * H, lastWakeAt: null, lastOutcome: { status: "skipped_busy" } });
  host.states.set("ci", "paused");
  runDue(s, host, T0 + 10 * H);
  expect(s.get("ci", m.id).lastOutcome!.status).toBe("skipped_paused");
  host.states.set("ci", "missing");
  runDue(s, host, T0 + 15 * H);
  expect(s.get("ci", m.id).nextWakeAt).toBe(T0 + 15 * H);
  host.states.set("ci", "idle");
  runDue(s, host, T0 + 15 * H + 1);
  expect(host.jobs).toHaveLength(1);
});

test("restart: an outage of many intervals wakes once on the original phase; a crash after queueing never duplicates", () => {
  const { s, path } = store();
  const host = new FakeHost();
  const m = s.create("ci", owner, { reason: "watch", every: "5h" }, T0);
  s.close();
  const again = new MonitorStore(path);
  cleanup.push(() => again.close());
  // Down for 23 hours: four wakes were missed.
  runDue(again, host, T0 + 23 * H);
  expect(host.jobs).toHaveLength(1);
  expect(again.get("ci", m.id).nextWakeAt).toBe(T0 + 25 * H);
  // The host queued the next wake and died before recording it.
  host.push("ci", { kind: "agent", id: "monitor:ci" }, "x", "monitor:" + m.id + ":" + (T0 + 25 * H));
  runDue(again, host, T0 + 25 * H);
  expect(host.jobs).toHaveLength(2);
  expect(again.get("ci", m.id)).toMatchObject({ nextWakeAt: T0 + 30 * H, lastOutcome: { status: "ok" } });
});

test("pause, resume, edit and remove; one-shot waits for a busy worker then completes", () => {
  const { s } = store();
  const host = new FakeHost();
  const m = s.create("ci", owner, { reason: "watch", every: "5h" }, T0);
  const paused = s.setPaused("ci", m.id, true, T0 + H);
  expect(paused).toMatchObject({ state: "paused", nextWakeAt: null, revision: 2 });
  runDue(s, host, T0 + 50 * H);
  expect(host.jobs).toEqual([]);
  expect(() => s.setPaused("ci", m.id, false, T0 + 50 * H, 1)).toThrow("changed");
  expect(s.setPaused("ci", m.id, false, T0 + 50 * H, 2)).toMatchObject({ state: "active", nextWakeAt: T0 + 55 * H });
  expect(s.update("ci", m.id, { every: "1d", reason: "daily check" }, T0 + 51 * H)).toMatchObject({ nextWakeAt: T0 + 75 * H, scheduleText: "Every day", reason: "daily check" });
  expect(() => s.update("ci", m.id, {}, T0)).toThrow("Nothing to change");

  const once = s.create("ci", owner, { reason: "look at the release", at: new Date(T0 + 60 * H).toISOString() }, T0 + 51 * H);
  host.states.set("ci", "busy");
  runDue(s, host, T0 + 60 * H);
  runDue(s, host, T0 + 60 * H + 5000);
  expect(s.get("ci", once.id)).toMatchObject({ state: "active", nextWakeAt: T0 + 60 * H, lastOutcome: { status: "skipped_busy" } });
  host.states.set("ci", "idle");
  runDue(s, host, T0 + 61 * H);
  runDue(s, host, T0 + 62 * H);
  expect(host.jobs.map((j) => j.delivery)).toEqual(["monitor:" + once.id + ":" + (T0 + 60 * H)]);
  expect(() => s.get("ci", once.id)).toThrow("not found");
  expect(s.list("ci").map((x) => x.id)).toEqual([m.id]);
  expect(s.remove("ci", m.id).id).toBe(m.id);
  expect(s.list("ci")).toEqual([]);
});

test("the tool is self-scoped: another agent's monitor is not found, members cannot schedule, input is bounded", async () => {
  const { s } = store();
  let now = T0;
  const tool = (worker: string, guard: (ctx: ToolCtx, write: boolean) => string | null = () => null) =>
    monitorsTool({ store: s, worker, now: () => now, guard });
  const call = async (t: ToolDef, input: unknown, author: Principal = { kind: "agent", id: "x" }) =>
    String(await t.run(input, { author, sessionId: "s", workspace: async () => { throw new Error("no"); } } as unknown as ToolCtx));
  const ci = tool("ci");
  const review = tool("review");
  const created = JSON.parse(await call(ci, { action: "create", reason: "every five hours check CI", every: "5h" })).monitor;
  expect(created.worker).toBe("ci");
  expect(JSON.parse(await call(review, { action: "list" })).monitors).toEqual([]);
  for (const action of ["update", "pause", "resume", "remove"])
    expect(await call(review, { action, id: created.id, reason: "hijack" })).toContain("not_found");
  expect(s.get("ci", created.id)).toMatchObject({ reason: "every five hours check CI", state: "active", revision: 1 });
  // No input names a worker; an extra field cannot redirect the call.
  expect((ci.spec.inputSchema as { additionalProperties: boolean }).additionalProperties).toBe(false);

  const guarded = tool("ci", (ctx, write) => write && ctx.author.kind === "user" && ctx.author.id !== "owner" ? "denied: member" : null);
  expect(await call(guarded, { action: "create", reason: "x", every: "15m" }, { kind: "user", id: "kabir" })).toBe("denied: member");
  expect(await call(guarded, { action: "list" }, { kind: "user", id: "kabir" })).toContain(created.id);

  expect(await call(ci, { action: "create", reason: "", every: "5h" })).toContain("invalid");
  expect(await call(ci, { action: "create", reason: "x", every: "5h", at: new Date(T0 + H).toISOString() })).toContain("exactly one");
  expect(await call(ci, { action: "create", reason: "x", at: new Date(T0 - 1).toISOString() })).toContain("future");
  expect(await call(ci, { action: "create", reason: "x".repeat(501), every: "5h" })).toContain("500");
  for (let i = 1; i < 10; i++) await call(ci, { action: "create", reason: "m" + i, every: "1h" });
  expect(await call(ci, { action: "create", reason: "one too many", every: "1h" })).toContain("limit");
  now += H;
  expect(await call(ci, { action: "dance" })).toBe("error: unknown action");
});

test("host: a due monitor wakes its own worker once through the job queue; busy skips; owner routes; cross-agent and member writes are refused", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-monitor-host-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  let now = T0;
  const roles = new Roles(ledger, cwd, home, undefined, { now: () => now });
  const runs: { agent: string; author: string; account: string }[] = [];
  let release: () => void = () => {};
  let hold = false;
  const pool: Pool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      let author = "";
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: role.name, author, account: t.account.name });
        if (hold) await new Promise<void>((r) => (release = r));
        t.text("checked");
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
  cleanup.push(() => { release(); server.stop(); ledger.close(); rmSync(home, { recursive: true, force: true }); });
  const names = roles.factoryAgents().map((a) => a.name);
  const other = names.find((n) => n !== "orchestrator")!;
  const toolOf = (agent: string) => roles.forSession(roles.sessions.get(agent)!)!.tools.find((t: ToolDef) => t.spec.name === "monitors")!;
  const use = async (agent: string, input: unknown, author: Principal = owner, sessionId = roles.sessions.get(agent)!) =>
    String(await toolOf(agent).run(input, { author, sessionId, workspace: async () => { throw new Error("no"); } } as unknown as ToolCtx));
  const idle = async () => {
    for (let i = 0; i < 400; i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
      if (jobs.every((j) => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };

  const created = JSON.parse(await use("orchestrator", { action: "create", reason: "every five hours check CI", every: "5h" })).monitor;
  // Another agent's tool, a foreign session and a member turn are all refused.
  expect(await use(other, { action: "remove", id: created.id })).toContain("not_found");
  expect(await use("orchestrator", { action: "list" }, owner, roles.sessions.get(other)!)).toBe("denied: unregistered session");
  expect(await use("orchestrator", { action: "create", reason: "x", every: "15m" }, { kind: "user", id: "kabir" })).toContain("denied");
  // Neither can an agent turn delivering a member's work: its wakes would bill the owner.
  const delivering = (roles as unknown as { delivering: Map<string, Principal> }).delivering;
  delivering.set("orchestrator", { kind: "user", id: "kabir" });
  expect(await use("orchestrator", { action: "create", reason: "x", every: "15m" }, { kind: "agent", id: "orchestrator" })).toContain("denied");
  delivering.delete("orchestrator");
  // An agent call with no known initiator cannot write either.
  expect(await use("orchestrator", { action: "create", reason: "x", every: "15m" }, { kind: "agent", id: "orchestrator" })).toContain("denied");
  // The owner's monitor records the owner as its initiator.
  expect(created.initiator).toEqual({ kind: "user", id: owner.id });

  roles.tick(T0 + 5 * H - 1);
  await idle();
  expect(runs).toEqual([]);
  now = T0 + 5 * H;
  roles.tick(now);
  roles.tick(now);
  await idle();
  expect(runs).toEqual([{ agent: "orchestrator", author: "agent:monitor:orchestrator", account: "owner-max" }]);
  // Only the scheduled worker woke.
  const wake = ledger.events(roles.sessions.get("orchestrator")!).filter((e) => e.kind === "message.user" && e.author.kind === "agent");
  expect(wake.map((e) => e.author.id)).toEqual(["monitor:orchestrator"]);
  for (const n of names.filter((x) => x !== "orchestrator"))
    expect(ledger.events(roles.sessions.get(n)!).some((e) => e.kind === "message.user")).toBe(false);

  // Busy: a long turn is running when the next wake falls due.
  hold = true;
  const second = JSON.parse(await use("orchestrator", { action: "create", reason: "hourly", every: "1h" })).monitor;
  now = T0 + 6 * H;
  roles.tick(now);
  for (let i = 0; i < 200 && runs.length < 2; i++) await Bun.sleep(5);
  expect(runs).toHaveLength(2);
  now = T0 + 10 * H;
  roles.tick(now);
  release();
  hold = false;
  await idle();
  expect(runs).toHaveLength(2);

  // Owner view and controls over HTTP; the agent's own name scopes everything.
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: await res.json() };
  };
  const list = await call(server.ownerToken, "GET", "/agents/orchestrator/monitors");
  expect(list.status).toBe(200);
  expect(list.json.version).toBe(1);
  const byId = Object.fromEntries(list.json.monitors.map((m: { id: string }) => [m.id, m]));
  expect(byId[created.id]).toMatchObject({ worker: "orchestrator", scheduleText: "Every 5 hours", state: "active",
    nextWakeAt: T0 + 15 * H, lastOutcome: { status: "skipped_busy" }, caps: { canPause: true, canResume: true, canRemove: true } });
  expect(byId[second.id]).toMatchObject({ lastWakeAt: T0 + 6 * H, nextWakeAt: T0 + 11 * H, lastOutcome: { status: "skipped_busy" } });
  expect((await call(server.ownerToken, "GET", "/agents/" + other + "/monitors")).json.monitors).toEqual([]);
  expect((await call(server.ownerToken, "GET", "/agents/nobody/monitors")).json.code).toBe("agent_not_found");
  expect((await call("not-the-owner", "GET", "/agents/orchestrator/monitors")).status).toBe(403);
  expect((await call(server.ownerToken, "PATCH", "/agents/" + other + "/monitors/" + created.id, { paused: true })).status).toBe(404);
  const paused = await call(server.ownerToken, "PATCH", "/agents/orchestrator/monitors/" + created.id, { paused: true, revision: 1 });
  expect(paused.json.monitor).toMatchObject({ state: "paused", nextWakeAt: null });
  expect((await call(server.ownerToken, "PATCH", "/agents/orchestrator/monitors/" + created.id, { paused: false, revision: 1 })).json.code).toBe("stale");
  expect((await call(server.ownerToken, "DELETE", "/agents/orchestrator/monitors/" + second.id)).json.removed).toBe(second.id);
  expect((await call(server.ownerToken, "DELETE", "/agents/orchestrator/monitors/" + second.id)).status).toBe(404);
  now = T0 + 100 * H;
  roles.tick(now);
  await idle();
  expect(runs).toHaveLength(2);

  // Monitors from an older host have no initiator. One created by the owner is proven
  // from its stored creator and keeps waking; one with no provable creator is paused and kept.
  const legacyStore = (roles as unknown as { monitors: MonitorStore }).monitors;
  const raw = (legacyStore as unknown as { db: import("bun:sqlite").Database }).db;
  const proven = legacyStore.create("orchestrator", owner, { reason: "legacy owner", every: "1h" }, now);
  const orphan = legacyStore.create("orchestrator", { kind: "agent", id: "orchestrator" }, { reason: "legacy agent", every: "1h" }, now);
  raw.run("UPDATE monitors SET initiator = NULL WHERE id IN (?, ?)", [proven.id, orphan.id]);
  now += H;
  roles.tick(now);
  await idle();
  expect(runs).toHaveLength(3);
  expect(legacyStore.get("orchestrator", proven.id).initiator).toEqual({ kind: "user", id: owner.id });
  const held = legacyStore.get("orchestrator", orphan.id);
  expect(held).toMatchObject({ state: "paused", initiator: null, lastOutcome: { reason: expect.stringContaining("initiator_unattributed") } });
  expect((await call(server.ownerToken, "GET", "/agents/orchestrator/monitors")).json.monitors.map((m: { id: string }) => m.id)).toContain(orphan.id);
  // The owner resumes it: adopted, it wakes for the owner on its next interval.
  const resumed = await call(server.ownerToken, "PATCH", "/agents/orchestrator/monitors/" + orphan.id, { paused: false, revision: held.revision });
  expect(resumed.json.monitor).toMatchObject({ state: "active", initiator: { kind: "user", id: owner.id } });
  legacyStore.remove("orchestrator", proven.id);
  now += H;
  roles.tick(now);
  await idle();
  expect(runs).toHaveLength(4);
});
