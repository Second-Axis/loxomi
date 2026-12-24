// Agents wake themselves and start their own work (task 668), end to end on a temporary host. The clock is ours, the
// engines are the real adapters with fake CLIs (ownWorkHost.ts).
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FactoryRuntime, Principal } from "@secondaxis/core";
import type { Monitor, MonitorStore } from "../src/monitors";
import { ownWorkHost, owner, type Engine, type Turn } from "./ownWorkHost";

type Host = Awaited<ReturnType<typeof ownWorkHost>>;
const open: Host[] = [];
afterEach(() => { for (const h of open.splice(0)) h.close(); });
const host = async (...a: Parameters<typeof ownWorkHost>) => { const h = await ownWorkHost(...a); open.push(h); return h; };
const M = 60_000, H = 60 * M, D = 24 * H;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const woken = (t: Turn) => /"Monitor (mon_\w+) /.exec(t.prompt)?.[1];
const factory = (h: Host) => (h.roles as unknown as { factory: FactoryRuntime }).factory;
const roleOf = (h: Host, name: string) => factory(h).isBatchWorker(name) ? "general worker" : factory(h).definition.agents.get(name)!.role;
const job = (title: string) => ({ request: title, jobs: [{ title, outcome: "Look once.", history: "None.", coordination: "None.", verify: "None.", candidates: [] }] });

for (const engine of ["claude", "codex"] as Engine[])
  test("every role on " + engine + " sets a one-time and a repeating wake-up, wakes, and sets the next one from the woken turn", async () => {
    const set = new Map<string, { once: string; every: string; next?: string }>(), woke = new Map<string, string[]>();
    const h: Host = await host(engine, async (t, { call }) => {
      const mon = woken(t);
      const mine = set.get(t.agent);
      if (mon && mine) {
        woke.set(t.agent, [...(woke.get(t.agent) ?? []), mon]);
        if (mon === mine.once) mine.next = (await call("monitors", { action: "create", reason: "One more look", at: new Date(h.clock.now + 2 * H).toISOString() })).monitor.id;
        return "nothing";
      }
      if (mine) return;
      // The first turn of each agent: a person's message, the setup task, its first check, an assignment, a job.
      const once = (await call("monitors", { action: "create", reason: "Look into a hunch", at: new Date(h.clock.now + 10 * M).toISOString() })).monitor.id;
      const every = (await call("monitors", { action: "create", reason: "Read the board", every: "1h" })).monitor.id;
      set.set(t.agent, { once, every });
      if (t.agent === "setup") {
        await call("factory_spawn", { id: "latency", name: "Latency", instructions: "Watch.", role: "watcher", monitors: [{ reason: "Check latency", every: "30d" }] });
        await call("factory_spawn", { id: "api", name: "API", instructions: "Own the API.", role: "engineer" });
      }
      if (t.agent === "orchestrator") {
        await call("factory_send", { to: "api", kind: "assign", text: "Look at the API", title: "Look at the API", request: "one" });
        await call("factory_dispatch", job("Look at the docs"));
      }
    }, { setup: true });
    await h.idle();
    await h.tick();
    await h.say("orchestrator", "Start");
    const agents = [...set.keys()];
    expect(agents.map((a) => roleOf(h, a)).sort()).toEqual(["coordinator", "engineer", "general worker", "setup", "watcher"]);
    // At most four agents check at the same time, so the rest have their turn a few seconds later.
    for (const wait of [10 * M, 50 * M, 71 * M]) { await h.tick(wait); for (let i = 0; i < 3; i++) await h.tick(5000); }
    for (const a of agents) {
      const mine = set.get(a)!;
      expect([a, mine.next !== undefined, woke.get(a)?.includes(mine.once), woke.get(a)?.includes(mine.every), woke.get(a)?.includes(mine.next!)])
        .toEqual([a, true, true, true, true]);
    }
    // Every turn of every role had the tool, on turns a person, another agent, the host and a wake-up started.
    expect(h.turns.filter((t) => !t.tools.includes("monitors")).map((t) => t.agent)).toEqual([]);
    expect(h.turns.every((t) => t.instructions.includes("You may wake yourself and start things on your own"))).toBe(true);
    // Claude Code is told that no person typed a wake-up.
    if (engine === "claude") expect(h.turns.filter((t) => woken(t) && !t.synthetic)).toEqual([]);
    expect(h.failures).toEqual([]);
    expect(h.asked).toEqual([]);
  }, 60_000);

for (const engine of ["claude", "codex"] as Engine[])
  test("an idle general worker on " + engine + " wakes itself and does a small job of its own, start to end, with no order", async () => {
    let worker = "", mine = 0;
    const h: Host = await host(engine, async (t, { call, edit }) => {
      if (t.agent === "orchestrator" && !worker) return void await call("factory_dispatch", job("Look at the docs"));
      if (t.agent === "orchestrator") return;
      if (woken(t)) {
        mine = (await call("factory_task_create", { title: "Fix the typo in the read-me", text: "The read-me says teh.", assignee: t.agent, request: "typo" })).task.id;
        await call("factory_task_update", { task: mine, status: "in_progress" });
        const tree = join(h.cwd, ".worktrees", "typo");
        git(h.cwd, "worktree", "add", "-q", "-b", "agent/typo", tree);
        await edit(join(tree, "README.md"), "the read-me\n");
        git(tree, "commit", "-qam", "Fix the typo in the read-me");
        await call("factory_task_update", { task: mine, status: "done", result: "Fixed on agent/typo." });
        return "Fixed a typo.";
      }
      worker = t.agent;
      const given = Number(/delivers shared queue task (\d+)/.exec(t.instructions)![1]);
      await call("monitors", { action: "create", reason: "The read-me has a typo", at: new Date(h.clock.now + H).toISOString() });
      await call("factory_task_update", { task: given, status: "done", result: "The docs are fine." });
    });
    git(h.cwd, "init", "-q", "-b", "main");
    writeFileSync(join(h.cwd, "README.md"), "teh read-me\n");
    git(h.cwd, "add", "README.md");
    git(h.cwd, "commit", "-qm", "first");
    await h.say("orchestrator", "Have somebody look at the docs");
    expect(factory(h).isBatchWorker(worker)).toBe(true);
    const before = h.turns.length;
    await h.tick(H);
    // One turn, the worker's own. The coordinator had none.
    expect(h.turns.slice(before).map((t) => [t.agent, !!woken(t)])).toEqual([[worker, true]]);
    const task = h.queue().get(mine);
    expect(task).toMatchObject({ status: "done", assignee: worker, requester: { kind: "agent", id: worker }, tags: ["self-started"] });
    expect(h.queue().detail(mine).result?.text).toBe("Fixed on agent/typo.");
    expect(git(h.cwd, "show", "agent/typo:README.md")).toBe("the read-me\n");
    expect(readFileSync(join(h.cwd, "README.md"), "utf8")).toBe("teh read-me\n");
    // The job it was given is not marked.
    expect(h.queue().list({ scope: "all" }).filter((t) => t.id !== mine && t.tags.includes("self-started"))).toEqual([]);
    expect(h.failures).toEqual([]);
    expect(h.asked).toEqual([]);
  }, 60_000);

for (const engine of ["claude", "codex"] as Engine[])
  test("a step that needs the owner still asks the owner on a self-started turn on " + engine, async () => {
    const answers: string[] = [];
    const h: Host = await host(engine, async (t, { call, ask }) => {
      if (woken(t)) {
        const id = (await call("factory_task_create", { title: "Tidy the old branches", text: "They are merged.", assignee: t.agent, request: "tidy" })).task.id;
        await call("factory_task_update", { task: id, status: "in_progress" });
        answers.push(await ask("git push --force origin main"));
        return "Asked.";
      }
      if (t.agent === "api") return void await call("monitors", { action: "create", reason: "Tidy up", at: new Date(h.clock.now + H).toISOString() });
      if (!t.prompt.includes("Start")) return;
      await call("factory_spawn", { id: "api", name: "API", instructions: "Own the API.", role: "engineer" });
      await call("factory_send", { to: "api", kind: "assign", text: "Look at the API", title: "Look at the API", request: "one" });
    });
    await h.say("orchestrator", "Start");
    expect(h.failures).toEqual([]);
    h.clock.now += H;
    h.roles.tick(h.clock.now);
    await h.until("the approval", () => h.asked.length > 0);
    // It waits: nobody but the owner can answer.
    await Bun.sleep(100);
    expect(answers).toEqual([]);
    const [waiting] = h.broker.pendingFor(owner);
    expect((await h.api("/approvals/" + waiting!.id + "/resolve", { method: "POST", body: { resolution: "denied" } })).status).toBe(200);
    await h.idle();
    expect(answers).toEqual(["deny"]);
    expect(h.asked).toHaveLength(1);
  }, 60_000);

test("only the owner's orders use the owner's AWS profile without asking: never an agent's own wake-up, nor work that came from it", async () => {
  const saw: [string, boolean][] = [], senders: [Principal, string][] = [];
  const h: Host = await host("claude", async (t, { call }) => {
    const s = h.session(t.agent);
    const uses = () => h.roles.forSession(s)!.ownerContinuation([...senders].reverse().find(([, session]) => session === s)![0]);
    const send = (to: string, text: string) => call("factory_send", { to, kind: "assign", text, title: text, request: text });
    const task = Number(/delivers shared queue task (\d+)/.exec(t.instructions)?.[1]);
    if (t.agent === "orchestrator" && t.prompt.includes("Start")) {
      for (const id of ["api", "web"]) await call("factory_spawn", { id, name: id, instructions: "Own it.", role: "engineer" });
      await call("monitors", { action: "create", reason: "Check the bill as the owner asked", at: new Date(h.clock.now + H).toISOString() });
      return void await send("api", "Given work");
    }
    if (t.agent === "orchestrator") return woken(t) ? void saw.push(["a check the owner ordered", uses()]) : undefined;
    if (woken(t)) {
      saw.push(["own wake-up", uses()]);
      await send("web", "An idea");
      // Part of the open work it was given: that is still the owner's.
      const part = await call("factory_task_create", { title: "Part of given work", text: "x", assignee: "web", parent: given, request: "part" });
      expect(part.task.tags).toEqual([]);
      return;
    }
    const title = h.queue().get(task).title;
    saw.push([title, uses()]);
    if (title === "Given work") {
      given = task;
      await call("factory_task_update", { task, status: "in_progress" });
      await call("monitors", { action: "create", reason: "A hunch", at: new Date(h.clock.now + 2 * H).toISOString() });
    }
    // The idea goes on to another agent and back. It stays an idea.
    if (title === "An idea") await send("api", "More of the idea");
  }, { aws: true });
  let given = 0;
  const live = (h.roles as unknown as { activeDeliveries: WeakMap<Principal, string> }).activeDeliveries, set = live.set.bind(live);
  live.set = (who, session) => { senders.push([who, session]); return set(who, session); };
  await h.say("orchestrator", "Start");
  await h.tick(H);
  await h.tick(H);
  expect(h.failures).toEqual([]);
  expect(Object.fromEntries(saw)).toEqual({ "Given work": true, "a check the owner ordered": true, "own wake-up": false, "An idea": false,
    "Part of given work": true, "More of the idea": false });
  expect(h.queue().list({ scope: "all", tag: "self-started" }).map((t) => t.title).sort()).toEqual(["An idea", "More of the idea"]);
}, 60_000);

test("wake-ups that do nothing slow down, real work brings the pace back, and an ordered check keeps its pace", async () => {
  let act = false;
  const h: Host = await host("claude", async (t, { call }) => {
    if (t.agent === "orchestrator" && t.prompt.includes("Start"))
      return void await call("factory_spawn", { id: "ordered", name: "Ordered", instructions: "Watch.", role: "watcher", monitors: [{ reason: "Check", every: "1h" }] });
    if (t.agent === "orchestrator" && t.prompt.includes("Read the board now and then")) {
      if (act) await call("factory_board_write", { action: "post", title: "An idea", text: "What if?" });
      return "nothing";
    }
    if (t.agent === "orchestrator" && woken(t)) return void await call("monitors", { action: "create", reason: "Read the board now and then", every: "1m" });
  });
  await h.say("orchestrator", "Start");
  await h.idle();
  // The first one comes from given work. From its turn the agent sets one of its own, every minute.
  const store = (h.roles as unknown as { monitors: MonitorStore }).monitors;
  store.create("orchestrator", { kind: "agent", id: "orchestrator" }, { reason: "Think", at: new Date(h.clock.now + M).toISOString() }, h.clock.now, owner, { self: "work" });
  await h.tick(M);
  const all = async () => (await h.api("/monitors")).json.monitors as (Monitor & { workerName: string })[];
  const own = async () => (await all()).find((m) => m.reason.startsWith("Read"))!;
  const begin = h.clock.now;
  const wakes = () => h.turns.filter((t) => t.prompt.includes("Read the board now and then")).length;
  const checks = () => h.turns.filter((t) => t.agent === "ordered").length;
  const until = async (end: number) => {
    for (;;) {
      const next = Math.min(...(await all()).map((m) => m.nextWakeAt ?? Infinity));
      if (next > end) { await h.tick(end - h.clock.now); return; }
      await h.tick(Math.max(0, next - h.clock.now));
    }
  };
  await until(begin + D);
  // Every minute would be 1,440 wake-ups in a day. The ordered check ran at once and then every hour.
  expect([wakes(), checks()]).toEqual([11, 25]);
  expect(await own()).toMatchObject({ self: "idea", slowed: 12, worker: "orchestrator" });
  const last = h.turns.filter((t) => t.prompt.includes("Read the board now and then")).at(-1)!;
  expect(last.prompt).toContain("wake-ups did nothing, so LM waits longer between them until you do something.");
  // It does something: from then on it wakes every minute again.
  act = true;
  await until((await own()).nextWakeAt!);
  expect(await own()).not.toHaveProperty("slowed");
  const from = wakes();
  await until(h.clock.now + 5 * M);
  expect(wakes() - from).toBe(5);
}, 60_000);
