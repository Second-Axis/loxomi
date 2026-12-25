// Task 702 on a real temporary host: Roles, HarnessServer, the Queue routes and the real factory tools, with stub agents
// and injected measurements. No provider is contacted and the machine is never loaded.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, EngineCut, Ledger, LocalWorkspace, WorkspaceManager, type Adapter, type Attempt, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { Room } from "../src/room";
import { factoryCommand } from "../src/factoryInit";
import { taskQueueApi } from "../src/taskQueueApi";
import { opensWakes } from "./opensWakes";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
const GB = 1024 ** 3;
const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

/** A big machine by default, so only what a test changes decides. */
const big = () => ({ cpu: 10 as number | null, cores: 256, load: 2, used: 20, total: 1024, reads: 0, dead: false });
type Machine = ReturnType<typeof big>;
type Call = (tool: string, input: object) => Promise<any>;

/** Every worker holds its job until release(), then closes it or does `end`. The coordinator dispatches `jobs` when a message says so. */
async function host(o: { home?: string; machine?: Machine; shared?: string; parallelWorkers?: number; candidates?: string[]; end?: (task: number, call: Call) => Promise<unknown> } = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "lm-room-host-")), cwd = join(home, "project"), machine = o.machine ?? big();
  if (!o.home) {
    mkdirSync(cwd, { recursive: true });
    await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  }
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, o.parallelWorkers ? { parallelWorkers: o.parallelWorkers } : {
    room: new Room({ stepMs: 4, machine: "this Mac", ...(o.shared ? { shared: o.shared } : {}), measure: async () => {
      machine.reads++;
      return machine.dead ? { cpu: null, cores: null, load: null, memory: null }
        : { cpu: machine.cpu, cores: machine.cores, load: machine.load, memory: { used: machine.used * GB, total: machine.total * GB } };
    } }) });
  const working = new Set<string>(), ran: { agent: string; task: number }[] = [], aborted: string[] = [], replies: string[] = [];
  const free: (() => void)[] = [];
  let peak = 0, receipt: any, n = 0, jobs = 0;
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    factories: taskQueueApi(roles.taskHost()!, (p) => p.id === owner.id ? "owner" : "user"),
    makeLoop(sessionId, l, broker, awaitApproval) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t: Attempt) {
        const call: Call = async (tool, input) => {
          const out = await t.call({ id: crypto.randomUUID(), tool: "factory_" + tool, input });
          if (/^(denied|error)/i.test(out)) throw new Error(out);
          return JSON.parse(out);
        };
        if (role.name === "orchestrator") {
          const batch = jobs;
          jobs = 0;
          if (batch) receipt = await call("dispatch", { request: "batch-" + ++n, jobs: Array.from({ length: batch }, (_, i) => ({
            title: "Job " + i, outcome: "Do " + i, history: "None", coordination: "None", verify: "Test", candidates: o.candidates ?? [] })) });
          replies.push(t.prompt.slice(-40));
          t.text("Here is the status.");
          return { outcome: "end" };
        }
        const task = Number([...t.prompt.matchAll(/"task":(\d+)/g)].at(-1)?.[1] ?? 0);
        ran.push({ agent: role.name, task });
        working.add(role.name);
        peak = Math.max(peak, working.size);
        const stop = () => aborted.push(role.name);
        t.signal?.addEventListener("abort", stop);
        await new Promise<void>((done) => free.push(done));
        t.signal?.removeEventListener("abort", stop);
        if (task) await (o.end?.(task, call) ?? call("task_update", { task, status: "done", result: "Done" }));
        working.delete(role.name);
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: "claude" },
        adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) },
        pool: { async accounts() { return [{ provider: "claude", name: "max", tags: [] }]; }, limits() { return undefined; }, record() {} } });
      return new AgentLoop({ ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name }, tools: role.tools,
        roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
        onApprovalNeeded: awaitApproval });
    },
  });
  const { url } = server.start();
  roles.bind(server, 0, false);
  let closed = false;
  const stop = () => { if (closed) return; closed = true; for (const f of free.splice(0)) f(); roles.stop(); server.stop(); ledger.close(); };
  cleanup.push(stop);
  const http = async (method: string, path: string, body?: unknown, token = server.ownerToken) => {
    const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const until = async (test: () => boolean, what: string) => {
    for (let i = 0; i < 1500; i++) { if (test()) return; await Bun.sleep(4); }
    throw new Error("Not reached: " + what + " " + JSON.stringify({ working: working.size, done: ran.length }));
  };
  const base = "/factories/" + roles.teamScope()!.factory;
  return { home, roles, machine, working, ran, aborted, replies, http, until, stop, url,
    dispatch: (count: number) => { jobs = count; roles.ownerMessage(roles.sessions.get("orchestrator")!, owner, "Do these " + count + " jobs"); },
    say: (text: string, agent = "orchestrator") => roles.ownerMessage(roles.sessions.get(agent)!, owner, text),
    /** End this many running jobs, the oldest first. */
    release: (count = Infinity) => { for (const f of free.splice(0, count)) f(); },
    /** Time for anything that would start to start. */
    settle: async () => { for (let i = 0; i < 4; i++) { roles.tick(Date.now()); await Bun.sleep(15); } },
    tasks: async () => (await http("GET", base + "/tasks?scope=open")).json,
    get peak() { return peak; }, get receipt() { return receipt; }, get closed() { return ran.length - working.size; } };
}

test("60 jobs with plenty of room: more than 20 work at once, step by step, and free workers are used again before new ones", async () => {
  const h = await host();
  h.dispatch(60);
  await h.until(() => h.working.size === 60, "60 at once");
  console.log("Agents at once with plenty of room:", h.peak);
  // The first starts right away. The rest wait in line and start by themselves.
  expect(h.receipt.assignments[0].worker).toStartWith("worker-");
  expect(h.receipt.assignments.at(-1)).toMatchObject({ worker: null, waitingFor: "room on this machine", spawned: false });
  expect((await h.tasks()).agents).toEqual({ working: 60, max: 999 });
  h.release();
  await h.until(() => h.working.size === 0, "all done");
  await h.settle();
  h.dispatch(60);
  await h.until(() => h.ran.length === 120 && h.working.size === 60, "the second batch");
  expect(new Set(h.ran.map((r) => r.agent)).size).toBe(60);
  expect(new Set(h.ran.map((r) => r.task)).size).toBe(120);
  expect(h.aborted).toEqual([]);
});

for (const [what, full, reason] of [
  ["little memory", { used: 953 }, "Waiting for room on this Mac: memory 93% used."],
  ["a busy CPU", { cpu: 97 }, "Waiting for room on this Mac: CPU 97% used."],
] as const) test(`${what}: jobs wait with the reason, one works, the coordinator answers, and they start by themselves later`, async () => {
  const h = await host({ machine: { ...big(), ...full } });
  h.dispatch(12);
  await h.until(() => h.working.size === 1, "one job");
  await h.settle();
  expect(h.working.size).toBe(1);
  const { tasks, agents } = await h.tasks();
  console.log("Queue cards:", JSON.stringify(tasks.slice(0, 3).map((t: any) => [t.id, t.assignee, t.waiting])));
  const waiting = tasks.filter((t: any) => t.waiting);
  expect([waiting.length, new Set(waiting.map((t: any) => t.waiting))]).toEqual([11, new Set([reason])]);
  expect(waiting.every((t: any) => t.assignee === null)).toBe(true);
  expect(agents).toEqual({ working: 1, max: 999 });
  // No worker was made for a job that can't start.
  expect(h.roles.factoryAgents().filter((a) => a.name.startsWith("worker-"))).toHaveLength(1);
  const before = h.replies.length;
  h.say("How is it going?");
  await h.until(() => h.replies.length === before + 1, "the coordinator's answer");
  expect(h.working.size).toBe(1);
  // One job ends, still no room: exactly one other takes its place, on the same worker.
  h.release(1);
  await h.until(() => h.ran.length === 2, "the next job");
  await h.settle();
  expect([h.working.size, h.ran[1]!.agent]).toEqual([1, h.ran[0]!.agent]);
  Object.assign(h.machine, big());
  await h.until(() => h.working.size === 11, "all waiting jobs");
  // Room runs out again: whatever works goes on.
  Object.assign(h.machine, full);
  await h.settle();
  expect([h.working.size, h.aborted]).toEqual([11, []]);
});

test("Maximum agents: 999, then 3, then 999 again, without a restart, kept over one, and only the owner may change it", async () => {
  const h = await host();
  const get = async () => (await h.http("GET", "/agents/settings")).json;
  expect(await get()).toEqual({ version: 1, maxAgents: 999, defaultMaxAgents: 999, working: 0, dreaming: expect.objectContaining({ on: false }) });
  expect((await h.http("PATCH", "/agents/settings", { maxAgents: 3 })).json.maxAgents).toBe(3);
  h.dispatch(10);
  await h.until(() => h.working.size === 3, "three");
  await h.settle();
  expect(h.working.size).toBe(3);
  const cards = (await h.tasks()).tasks.filter((t: any) => t.waiting);
  expect([cards.length, cards[0].waiting]).toEqual([7, "Waiting: 3 of 3 agents are working."]);
  // An owner's own message to an agent is answered at once, also at the maximum.
  h.say("What are you doing?", "backend-lead");
  await h.until(() => h.working.has("backend-lead"), "the answer to the owner");
  for (const bad of [{ maxAgents: 0 }, { maxAgents: 2.5 }, { maxAgents: "9" }, { maxAgents: null }, {}, { maxAgents: 5, other: 1 }])
    expect((await h.http("PATCH", "/agents/settings", bad)).status).toBe(400);
  for (const method of ["GET", "PATCH"]) expect((await h.http(method, "/agents/settings", method === "PATCH" ? { maxAgents: 9 } : undefined, "someone-else")).status).toBe(403);
  expect((await get()).maxAgents).toBe(3);
  h.stop();
  const again = await host({ home: h.home });
  expect((await again.http("GET", "/agents/settings")).json.maxAgents).toBe(3);
  await again.http("PATCH", "/agents/settings", { maxAgents: 999 });
  const at = Date.now();
  await again.until(() => again.working.size >= 7, "the jobs that waited over the restart");
  console.log("From 3 to 999: every waiting job started after", Date.now() - at, "ms");
});

test("two hosts on one simulated machine share its room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-room-shared-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // Room for 9 agents that just started: 85% of 36 GB is 30.6 GB.
  const machine = { ...big(), used: 26, total: 36 };
  const one = await host({ machine, shared: join(dir, "room.db") }), two = await host({ machine, shared: join(dir, "room.db") });
  one.dispatch(20);
  two.dispatch(20);
  await one.until(() => one.working.size + two.working.size >= 9, "nine together");
  await Promise.all([one.settle(), two.settle()]);
  console.log("Two hosts together:", one.working.size + two.working.size, [one.working.size, two.working.size]);
  expect(one.working.size + two.working.size).toBe(9);
  expect(Math.min(one.working.size, two.working.size)).toBeGreaterThan(0);
  expect((await one.tasks()).tasks.find((t: any) => t.waiting).waiting).toMatch(/^Waiting for room on this Mac: memory 72% used, and 9 agents/);
});

test("a measurement that fails: two agents, the page says so, and it goes on once the machine can be read", async () => {
  const h = await host({ machine: { ...big(), dead: true } });
  h.dispatch(8);
  await h.until(() => h.working.size === 2, "two");
  await h.settle();
  const { agents, tasks } = await h.tasks();
  const said = "LM can't measure this Mac's memory and CPU, so a job starts only while fewer than 2 agents work.";
  expect([h.working.size, agents]).toEqual([2, { working: 2, max: 999, problem: said }]);
  expect(tasks.find((t: any) => t.waiting).waiting).toBe("Waiting: " + said);
  h.machine.dead = false;
  await h.until(() => h.working.size === 8, "all");
  expect((await h.tasks()).agents).toEqual({ working: 8, max: 999 });
});

test("work that already began goes before new jobs, and a job given to one agent says why it waits", async () => {
  const h = await host({ machine: { ...big(), cpu: 97 } });
  h.dispatch(3);
  await h.until(() => h.working.size === 1, "one job");
  const queue = h.roles.taskHost()!.queue;
  const made = queue.create(owner, { title: "Look at the login page", text: "Look", assignee: "frontend-lead", source: "api", request: "one", deliver: true });
  h.roles.taskHost()!.deliver(made.task.id);
  await h.settle();
  expect((await h.tasks()).tasks.find((t: any) => t.id === made.task.id)).toMatchObject({ assignee: "frontend-lead", waiting: "Waiting for room on this Mac: CPU 97% used." });
  expect(h.roles.room()).toEqual({ free: false, waiting: 3, reason: "Waiting for room on this Mac: CPU 97% used." });
  h.release(1);
  await h.until(() => h.ran.length === 2, "the next");
  expect(h.ran[1]!.agent).toBe("frontend-lead");
});

/** Jobs A, B and C work, then the machine is full. A stops because it waits for B. B then ends as `b` says. C works on.
 *  minutes(n): the host's checks over that time. Returns its notes that say that a job is not moving. */
async function blockedPair(b: (a: number, b: number, call: Call) => Promise<unknown>) {
  let A = 0, B = 0, blocked = false;
  const done = (task: number, call: Call) => call("task_update", { task, status: "done", result: "Done" });
  const h = await host({ end: (task, call) => {
    if (task === B) return b(A, B, call);
    if (task !== A || blocked) return done(task, call);
    blocked = true;
    return call("task_update", { task, status: "blocked", note: "Needs the other part.", waitingFor: [B] });
  } });
  h.dispatch(3);
  await h.until(() => h.working.size === 3, "three jobs");
  [A, B] = h.ran.map((r) => r.task) as [number, number];
  const queue = h.roles.taskHost()!.queue;
  h.release(1);
  await h.until(() => queue.get(A).status === "blocked" && h.working.size === 2, "A blocked");
  h.machine.cpu = 97;
  h.release(1);
  await h.until(() => queue.get(B).status !== "in_progress" && queue.get(B).status !== "queued" && h.working.size === 1, "B ended");
  await h.settle();
  const now = Date.now();
  return { h, A, B, card: async () => (await h.tasks()).tasks.find((t: any) => t.id === A),
    minutes(n: number) {
      for (let m = 0; m <= n; m++) h.roles.tick(now + m * 60_000);
      return [A, B].flatMap((id) => queue.detail(id).activity).filter((a) => a.kind === "note" && a.text!.includes("not moving")).map((a) => a.text!);
    } };
}

test("a blocked job whose dependency has closed and that waits for room is not stuck, and its card says what it waits for", async () => {
  const { h, A, B, card, minutes } = await blockedPair(async (a, b, call) => {
    await call("task_message", { task: a, text: "My part is ready. Go on.", request: "ready" });
    return call("task_update", { task: b, status: "done", result: "Done" });
  });
  const title = h.roles.taskHost()!.queue.get(B).title, text = `“${title}” is done, so this can go on. Waiting for room on this Mac: CPU 97% used.`;
  expect(minutes(8)).toEqual([]);
  expect(await card()).toMatchObject({ status: "blocked", waiting: "Waiting for room on this Mac: CPU 97% used.", message: { state: "waiting", text, line: text } });
  h.machine.cpu = 10;
  await h.until(() => h.ran.length === 4, "A goes on by itself");
  expect(h.ran[3]!.task).toBe(A);
});

test("on a full machine LM itself gets a job going whose dependency has closed, and two that wait for each other are still reported", async () => {
  // Nobody tells A that B is done.
  const { h, A, minutes, card } = await blockedPair((_, b, call) => call("task_update", { task: b, status: "done", result: "Done" }));
  expect(minutes(8)).toEqual([]);
  expect((await card()).message.line).toEndWith(" is done, so this can go on. Waiting for room on this Mac: CPU 97% used.");
  expect(h.ran).toHaveLength(3);
  h.machine.cpu = 10;
  await h.until(() => h.ran.length === 4, "A goes on by itself");
  expect(h.ran[3]!.task).toBe(A);
  const pair = await blockedPair((a, b, call) => call("task_update", { task: b, status: "blocked", note: "Needs the first part.", waitingFor: [a] }));
  expect(pair.minutes(2)).toEqual([]);
  const [both] = pair.minutes(4);
  expect(both).toStartWith("These 2 jobs are not moving.");
  expect([both!.includes("waits for #" + pair.B), both!.includes("waits for #" + pair.A)]).toEqual([true, true]);
});

test("the host flag still sets a fixed number for benchmarks, and the page can't change it", async () => {
  const h = await host({ parallelWorkers: 4 });
  h.dispatch(10);
  await h.until(() => h.working.size === 4, "four");
  await h.settle();
  expect(h.working.size).toBe(4);
  expect((await h.http("GET", "/agents/settings")).json).toEqual({ version: 1, maxAgents: 4, defaultMaxAgents: 999, fixed: true, working: 4, dreaming: expect.objectContaining({ on: false }) });
  expect((await h.http("PATCH", "/agents/settings", { maxAgents: 9 })).status).toBe(409);
  expect((await h.tasks()).tasks.find((t: any) => t.waiting).waiting).toBe("Waiting: 4 of 4 agents are working.");
});

test("a job whose CLI ended early goes on only once there is room again, and once", async () => {
  const cut: number[] = [], log = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => log.mockRestore());
  const h = await host({ end: async (task, call) => {
    if (!cut.length) { cut.push(task); throw new EngineCut("The CLI ended.", { by: "other", exitCode: null, signal: "SIGKILL" }); }
    await call("task_update", { task, status: "done", result: "Done" });
  } });
  h.dispatch(2);
  await h.until(() => h.working.size === 2, "both at work");
  h.machine.used = 950;
  h.release(1);
  await h.until(() => cut.length === 1, "one is cut off");
  await h.settle();
  // The other one still works, and memory is 93% used.
  expect(h.ran).toHaveLength(2);
  h.machine.used = 20;
  await h.until(() => h.ran.length === 3, "it goes on");
  expect(h.ran[2]!.task).toBe(cut[0]!);
  h.release();
  await h.until(() => h.working.size === 0, "all done");
  await h.settle();
  expect(h.ran).toHaveLength(3);
  expect((await h.tasks()).tasks.filter((t: { status: string }) => t.status === "in_progress" || t.status === "queued")).toEqual([]);
});
