// Dreaming end to end (task 704): a temporary host, the real adapters with fake CLIs (ownWorkHost.ts), 10 agents and a
// clock of our own. When agents dream in general is in dreaming.test.ts, what proposals need in core's proposals.test.ts.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { FactoryRuntime, Principal, Proposal } from "@secondaxis/core";
import type { MonitorStore } from "../src/monitors";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts";
import { DAY, MOST, REST, UNSEEN_MAX, type Usage } from "../src/dreaming";
import { Room, type Reading } from "../src/room";
import { memoryKeys } from "./fakeClaudeOAuth";
import { ownWorkHost, owner, type Engine, type Hands, type Turn } from "./ownWorkHost";
import { turnTask } from "./turnTask";

// On a busy Mac, starting programs takes many times longer (task 1239).
setDefaultTimeout(60_000);
const M = 60_000, H = 60 * M, START = Date.parse("2026-12-01T08:00:00Z");
type Host = Awaited<ReturnType<typeof ownWorkHost>>;
const open: Host[] = [];
afterEach(() => { for (const h of open.splice(0)) h.close(); setSystemTime(); });

const dreaming = (t: Turn) => t.prompt.includes("Nobody ordered this turn, and it approves nothing.");
/** The one account of these hosts, so much used. */
const used = (percent: number): Usage[] => [{ account: "mine", label: "Mine", kind: "Claude", windows: [{ used: percent }] }];
const factory = (h: Host) => (h.roles as unknown as { factory: FactoryRuntime }).factory;
const monitors = (h: Host) => (h.roles as unknown as { monitors: MonitorStore }).monitors;
/** The job a turn's input is about. News of another job can join a running turn, whose first line still names the first. */
const given = (t: Turn) => Number((/"queueWake":\{(?:"task":(\d+))?/.exec(t.typed ?? ""))?.[1] ?? turnTask(t));
/** What the dream says about each proposal that needs this agent: its post, its title and what is asked. */
const asks = (t: Turn) => [...t.prompt.matchAll(/Post (\d+), “([^”]+)”\. ([^\\]+)/g)].map(([, id, title, ask]) => ({ id: Number(id), title: title!, ask: ask! }));
const idea = (title: string, evidence: number, touches: string[] = []) => ({ action: "propose", title, problem: "It cost me an hour.", evidence: "It happened in #" + evidence + ".",
  change: "Change it.", gain: "An hour per job.", measure: "Compare the next five jobs.", touches });

type Script = (t: Turn, hands: Hands, h: Host) => Promise<string | void>;
async function dreamHost(names: string[], script: Script, o: { engine?: Engine; usage?: () => Promise<Usage[]>; accounts?: Accounts; room?: Room; unattended?: boolean } = {}) {
  setSystemTime(START);
  const clock = { now: START };
  let h: Host;
  h = await ownWorkHost(o.engine ?? "claude", async (t, hands) => {
    if (t.prompt.includes("Hire them")) {
      for (const id of names) await hands.call("factory_spawn", { id, name: id, instructions: "Do your jobs.", role: "engineer" });
      await hands.call("factory_spawn", { id: "watcher", name: "Watcher", instructions: "Watch.", role: "watcher", monitors: [{ reason: "Look at the latency", every: "12h" }] });
      return;
    }
    return script(t, hands, h);
  }, { clock, ...(o.accounts ? { accounts: o.accounts } : { usage: o.usage ?? (async () => used(20)) }), ...(o.unattended ? { unattended: true } : {}), ...(o.room ? { room: o.room } : {}) });
  open.push(h);
  await h.say("orchestrator", "Hire them");
  expect(h.failures).toEqual([]);
  const order = (agent: string, title: string) => factory(h).queue.create(owner, { title, text: title, assignee: agent, source: "api", deliver: true }).task.id;
  // The full agent list reads every agent's history, which is slow a thousand times over.
  const inside = h.roles as unknown as { running: Set<string>; store: { count(name: string, status: string): number } };
  /** A job that was done, without the turn that did it. */
  const done = (agent: string, title: string, by: Principal = owner) => {
    const { id } = factory(h).queue.create(by, { title, text: title, assignee: agent, source: "api" }).task;
    factory(h).queue.update({ kind: "agent", id: agent }, id, { status: "done", result: "Done." });
    return id;
  };
  /** Lets time pass. Whoever is named in `long` may still be working afterwards. */
  const pass = async (ms: number, step = 20 * M, each?: () => void, long: string[] = []) => {
    for (const end = clock.now + ms; clock.now < end;) {
      setSystemTime(clock.now += step);
      each?.();
      h.roles.tick(clock.now);
      // The account's figure comes a moment later, and then a dream may start.
      for (let i = 0; i < 4; i++) await Promise.resolve();
      await Bun.sleep(0);
      const settled = () => [...h.roles.sessions.keys()].every((a) => long.includes(a) || (!inside.running.has(a) && !inside.store.count(a, "queued")));
      for (const end = performance.now() + 60_000; !settled();) { if (performance.now() > end) throw new Error("An agent hangs: " + h.failures.join("; ")); await Bun.sleep(5); }
    }
  };
  return { h, clock, order, done, pass };
}

test("a week with 10 agents: dreams keep their pace and place, and proposals pass, fail, wait for an answer or go to the owner", async () => {
  const names = ["api", "web", "docs", "tests", "ci", "release", "search", "unused"];
  const dreams: { agent: string; at: number }[] = [], real: { agent: string; at: number }[] = [], questions: string[] = [], refused: string[] = [];
  const posted = new Map<string, number>();
  // In an object: Bun 1.3.11 sometimes goes on reading the old value of a variable that a function captured.
  const plan = { used: 20 };
  let finish: () => void = () => {}, long = false, firstJob = 0;
  const { h, clock, order, done, pass } = await dreamHost(names, async (t, { call }) => {
    if (dreaming(t)) {
      dreams.push({ agent: t.agent, at: clock.now });
      const todo = asks(t);
      for (const { id, title, ask } of todo) {
        // An objection to its own proposal. This one never answers.
        if (ask.startsWith("This is yours")) continue;
        const critic = ask.includes("argue against");
        // Two votes by one agent, to see that they count once.
        if (title === "Split roles.ts by topic") for (let i = 0; i < 2; i++) await call("factory_board_write", { action: "support", id, text: "I looked at its tasks and it is right." });
        if (title === "Fewer notes" && critic) await call("factory_board_write", { action: "support", id, text: "I checked and found nothing wrong." });
        if (title === "Skip the second test run") await call("factory_board_write", { action: critic ? "oppose" : "support", id, text: critic ? "It found a bug in #" + firstJob + "." : "Yes." });
        if (title === "Push without asking") await call("factory_board_write", { action: "support", id, text: "It would save the owner a click." });
      }
      const mine = ({ api: ["Split roles.ts by topic"], docs: ["Fewer notes"], tests: ["Skip the second test run"], ci: ["Push without asking", "permissions", "approvals"] } as Record<string, string[]>)[t.agent];
      if (!mine || posted.has(mine[0]!)) return "Nothing to change.";
      const { posts } = await call("factory_board", { proposals: true });
      expect(posts.map((p: { title: string }) => p.title)).not.toContain(mine[0]);
      posted.set(mine[0]!, (await call("factory_board_write", idea(mine[0]!, firstJob, mine.slice(1)))).id);
      return "Proposed something.";
    }
    real.push({ agent: t.agent, at: clock.now });
    const task = given(t);
    if (t.agent === "orchestrator") {
      if (!task) return;
      const { task: row, request } = await call("factory_task", { task });
      if (!row.tags.includes("proposal") || row.children.length) return;
      if (/It touches ([^.]+)\./.test(request.text)) {
        // Somebody who wants to start at once is stopped by the host.
        const early = await call("factory_task_create", { title: "Build it right away", text: "Do it.", assignee: "ci", parent: task, request: "early" + questions.length }).then(() => "", (e: Error) => e.message);
        if (!early) return;
        refused.push(early);
        if (!questions.includes(row.title)) {
          questions.push(row.title);
          return void await call("factory_ask_owner", { task, action: "Let agents push without asking you", changes: "Pushes to dev start at once.", canUndo: true, request: "ask" + task });
        }
      }
      return void await call("factory_task_create", { title: row.title.replace("Decide: ", ""), text: "Do it.", assignee: "api", parent: task, request: "b" + task });
    }
    if (t.prompt.includes("Monitor mon_")) return "The latency is normal.";
    if (long && t.agent === "release") await new Promise<void>((r) => { finish = r; });
    if (task) await call("factory_task_update", { task, status: "done", result: "Done." });
  }, { usage: async () => used(plan.used) });
  h.roles.dreams(true);
  let n = 0;
  // Every working agent does a job every 9 hours. The coordinator orders those of one of them.
  const orders = () => { if (n++ % 9 === 0) for (const a of names) if (a !== "unused" && !(long && a === "release")) { const id = done(a, "Job " + n + " for " + a, a === "web" ? { kind: "agent", id: "orchestrator" } : owner); firstJob ||= id; } };
  const during = async (ms: number) => { const from = dreams.length; await pass(ms, H, orders, long ? ["release"] : []); return dreams.slice(from); };

  await during(2 * DAY);
  // One agent works on something for a day and a half. It never dreams meanwhile, the others do.
  long = true;
  order("release", "A long job");
  const beside = await during(1.5 * DAY);
  expect(beside.filter((d) => d.agent === "release")).toEqual([]);
  expect(beside.length).toBeGreaterThan(4);
  long = false;
  finish();
  await pass(20 * M);
  // Under load, and with little usage left.
  const { room } = h.roles;
  h.roles.room = () => ({ free: false, waiting: 0 });
  expect(await during(DAY / 2)).toEqual([]);
  h.roles.room = room;
  plan.used = 72;
  expect(await during(DAY / 2)).toEqual([]);
  expect(h.roles.dreams()).toMatchObject({ waits: "What is left on your account “Mine” is for real work: it is 72% used.", since: expect.any(Number) });
  plan.used = 20;
  await during(2.5 * DAY);

  // 7 days are over.
  for (const a of ["orchestrator", "watcher", ...names]) {
    const mine = dreams.filter((d) => d.agent === a).map((d) => d.at);
    // Everyone has turns of their own, also who had no job. One day of the seven had no room, and "release" was busy for a day and a half.
    expect([a, mine.length >= (a === "release" ? 3 : 6)]).toEqual([a, true]);
    for (const [i, at] of mine.slice(1).entries()) expect(at - mine[i]!).toBeGreaterThanOrEqual(REST);
    for (const at of mine) expect(mine.filter((o) => o > at - DAY && o <= at).length).toBeLessThanOrEqual(MOST);
  }
  expect(new Set(dreams.map((d) => new Date(d.at).getUTCHours())).size).toBeGreaterThan(8);
  // Never two at once, and never beside a real turn of the same agent.
  expect(new Set(dreams.map((d) => d.at)).size).toBe(dreams.length);

  // Two more days for what is still open, then nobody dreams any more: the switch is off.
  await during(3 * DAY);
  h.roles.dreams(false);
  expect(await during(2 * DAY)).toEqual([]);

  const about = (title: string): Proposal => factory(h).board.thread(posted.get(title)!).post.proposal!;
  const passed = factory(h).queue.list({ tag: "proposal", scope: "all" });
  expect(passed.map((t) => [t.title, t.assignee]).sort()).toEqual([["Decide: Push without asking", "orchestrator"], ["Decide: Split roles.ts by topic", "orchestrator"]]);
  expect(about("Split roles.ts by topic")).toMatchObject({ state: "building" });
  // One vote per agent, although each voted twice.
  const split = about("Split roles.ts by topic");
  expect(split.support).toBeLessThanOrEqual(split.active);
  expect(split.support).toBeGreaterThanOrEqual(split.needed);
  expect(about("Fewer notes")).toMatchObject({ state: "declined", support: 2 });
  expect(about("Fewer notes").reason).toContain("Not enough support");
  expect(about("Skip the second test run")).toMatchObject({ state: "declined", reason: "After 7 days it still had an objection without an answer." });
  expect(about("Skip the second test run").support).toBeGreaterThanOrEqual(about("Skip the second test run").needed);
  // The one about permissions is a question to the owner, and no work.
  expect(questions).toEqual(["Decide: Push without asking"]);
  expect(refused).toEqual([expect.stringContaining("touches permissions, approvals, so only the owner can allow it")]);
  const asked = passed.find((t) => t.title === "Decide: Push without asking")!;
  expect(asked).toMatchObject({ needsOwner: true, children: [] });
  // The host woke the coordinator for it once.
  expect(h.turns.filter((t) => t.agent === "orchestrator" && t.typed?.includes('"queueWake":{"task":' + asked.id + ","))).toHaveLength(1);
  expect(about("Push without asking")).toMatchObject({ state: "passed", touches: ["permissions", "approvals"] });
  // The owner says yes, and only then the coordinator can order the work.
  const { id: ask } = factory(h).queue.openAsk(asked.id)!;
  factory(h).queue.answerAsk(owner, asked.id, ask, { answer: "Approve", via: "queue" });
  await pass(5 * M, M);
  expect(factory(h).queue.get(asked.id)).toMatchObject({ needsOwner: false, children: [expect.any(Number)] });
  expect(about("Push without asking")).toMatchObject({ state: "building" });
  // Whoever had nothing to say wrote nothing.
  const wrote = new Set(factory(h).board.feed({}).posts.map((p) => p.agent));
  expect([...wrote].sort()).toEqual(["api", "ci", "docs", "tests"]);
  expect(h.failures).toEqual([]);
  expect(h.asked).toEqual([]);
}, 240_000);

/** Lets time pass until the first agent dreams. Its dream goes on until the test ends it. */
async function firstDream(engine: Engine, inDream: (hands: Hands, h: Host) => Promise<string | void>, after: (t: Turn, hands: Hands) => Promise<string | void> = async () => {}) {
  const seen: Turn[] = [];
  const d = await dreamHost(["api"], async (t, hands, h) => {
    if (!dreaming(t)) return after(t, hands);
    seen.push(t);
    return inDream(hands, h);
  }, { engine });
  d.done("api", "Split the parser");
  d.h.roles.dreams(true);
  const { running } = d.h.roles as unknown as { running: Set<string> };
  for (let i = 0; !seen.length && i < 200; i++) {
    setSystemTime(d.clock.now += 10 * M);
    d.h.roles.tick(d.clock.now);
    await Bun.sleep(1);
    await d.h.until("a dream or nobody at work", () => !!seen.length || !running.size);
  }
  return { ...d, seen };
}
const statuses = (h: Host, agent: string) => {
  const { store } = h.roles as unknown as { store: { count(name: string, status: string): number } };
  return Object.fromEntries(["done", "interrupted", "failed", "queued", "running"].map((s) => [s, store.count(agent, s)]));
};

for (const engine of ["claude", "codex"] as Engine[])
  test("in a dream on " + engine + " an agent takes part in the board, starts one thing of its own and can do nothing else", async () => {
    const tried: Record<string, string> = {};
    const { h, seen } = await firstDream(engine, async ({ call }) => {
      const attempt = async (what: string, tool: string, input: object) => { tried[what] = await call(tool, input).then(() => "ok", (e: Error) => e.message); };
      await attempt("read", "factory_task", { task: 1 });
      await attempt("note", "factory_task_update", { task: 1, note: "I was here" });
      await attempt("order", "factory_task_create", { title: "Start something big", text: "Now.", assignee: "watcher", request: "x" });
      await attempt("wake", "monitors", { action: "create", reason: "Look whether it helped", every: "1d" });
      // Claude Code can't call what it isn't given. Codex can try.
      if (engine === "codex") for (const tool of ["factory_dispatch", "factory_send", "factory_update"]) await attempt(tool, tool, { task: 1, state: "completed", text: "x", to: "watcher" });
      await attempt("own", "factory_task_create", { title: "Close the leftover ports", text: "Two test files leave them open.", assignee: "api", request: "own" });
      await attempt("another", "factory_task_create", { title: "And one more", text: "x", request: "another" });
      await attempt("write", "factory_board_write", { action: "post", title: "Hello", text: "@watcher look at this" });
      return "Done.";
    });
    await h.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.agent).toBe("api");
    expect(seen[0]!.prompt).toContain("#1 Split the parser");
    // Not even listed, so they cost nothing. Its own history is part of every conversation.
    expect(seen[0]!.tools.sort()).toEqual(["factory_board", "factory_board_write", "factory_task", "factory_task_create", "factory_task_update", "factory_tasks", "monitors", "recall_session"]);
    for (const what of ["read", "wake", "own", "write"]) expect([what, tried[what]]).toEqual([what, "ok"]);
    expect(tried.note).toContain("only take a task that nobody has");
    expect(tried.order).toContain("only create a task for yourself");
    expect(tried.another).toContain("One new task in such a turn is enough");
    if (engine === "codex") for (const tool of ["factory_dispatch", "factory_send", "factory_update"]) expect(tried[tool]).toMatch(/^(denied|error)/);
    // Its post names somebody. A dream wakes nobody at once.
    expect(factory(h).inbox("watcher").events.filter((e) => e.kind === "mention")).toEqual([]);
    expect(factory(h).queue.list({ scope: "all" }).map((t) => [t.title, t.assignee, t.status, t.tags]).sort()).toEqual([
      ["Close the leftover ports", "api", "queued", ["self-started"]], ["Split the parser", "api", "done", []]]);
    expect(h.asked).toEqual([]);
  }, 60_000);

test("real work ends a dream at once: the owner's message and an assignment each get a turn of their own", async () => {
  for (const how of ["message", "assignment"] as const) {
    const real: Turn[] = [];
    let began = false;
    const { h, order } = await firstDream("claude", async () => { began = true; await new Promise(() => {}); }, async (t) => { if (t.agent === "api") real.push(t); });
    await h.until("the dream", () => began);
    // It counts as free, so a coordinator can hand it work.
    expect(factory(h).availableWorkers!()).toContain("api");
    const start = performance.now();
    if (how === "message") h.roles.ownerMessage(h.session("api"), owner, "Please stop and look at this");
    else { order("api", "An urgent job"); h.roles.tick(h.clock.now); }
    await h.until("the real turn", () => real.length > 0 && !statuses(h, "api").running);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(real).toHaveLength(1);
    // A clean turn: nothing of the dream is in it, and all tools are there.
    expect(dreaming(real[0]!)).toBe(false);
    expect(real[0]!.tools).toContain("factory_task_create");
    expect(statuses(h, "api")).toMatchObject({ interrupted: 1, done: 1, queued: 0 });
    // It counts for the day, and its job is looked at again next time.
    expect(h.roles.dreams()).toMatchObject({ today: 1 });
    h.close();
    open.splice(open.indexOf(h), 1);
  }
}, 60_000);

test("the switch ends a running dream, and one that hangs ends after 10 minutes", async () => {
  for (const how of ["switch", "time"] as const) {
    let began = false;
    const { h, clock } = await firstDream("claude", async () => { began = true; await new Promise(() => {}); });
    await h.until("the dream", () => began);
    if (how === "switch") h.roles.dreams(false);
    else { h.roles.tick(clock.now += 9 * M); await Bun.sleep(50); expect(statuses(h, "api").running).toBe(1); h.roles.tick(clock.now += 2 * M); }
    await h.until("the end", () => !statuses(h, "api").running);
    expect(statuses(h, "api")).toMatchObject({ interrupted: 1, queued: 0 });
    h.close();
    open.splice(open.indexOf(h), 1);
  }
}, 60_000);

test("on a full machine, or one that can't be measured, nobody dreams, although an agent may work there", async () => {
  const free: Reading = { cpu: 10, cores: 14, load: 2, memory: { used: 10 * 1024 ** 3, total: 64 * 1024 ** 3 } };
  let reading: Reading = { ...free, cpu: 97 }, reads = 0;
  const room = new Room({ measure: async () => { reads++; return reading; } });
  const { h, clock, done, order } = await dreamHost(["api"], async () => {}, { room });
  const { running } = h.roles as unknown as { running: Set<string> };
  done("api", "Split the parser");
  h.roles.dreams(true);
  const look = async (until?: () => boolean) => {
    const before = reads;
    setSystemTime(clock.now += 2 * M);
    h.roles.tick(clock.now);
    // The first answer after a quiet time takes a second, and one look ends before the next.
    await Bun.sleep(1500);
    if (until) await h.until("the turn", until);
    await h.until("nobody at work", () => !running.size);
    return reads - before;
  };
  // Long overdue. The watcher's check is too, and goes first.
  clock.now += 3 * DAY;
  await look(() => h.turns.some((t) => t.agent === "watcher"));
  expect(await look()).toBeGreaterThan(0);
  reading = { cpu: null, cores: null, load: null, memory: null };
  expect(await look()).toBeGreaterThan(0);
  expect(h.turns.filter(dreaming)).toEqual([]);
  // The same machine still lets one agent do real work.
  order("api", "A job");
  await look(() => h.turns.some((t) => t.agent === "api"));
  expect(h.turns.filter((t) => t.agent === "api")).toHaveLength(1);
  reading = free;
  await look(() => h.turns.some(dreaming));
  expect(h.turns.filter(dreaming)).toHaveLength(1);
}, 60_000);

/** What `lm agents dreaming` prints. */
async function lmDreaming(h: Host, ...args: string[]) {
  const run = Bun.spawn([process.execPath, "-e", "import { agentsCommand } from " + JSON.stringify(new URL("../src/agentCommand.ts", import.meta.url).pathname) +
    "; await agentsCommand(" + JSON.stringify(["dreaming", ...args]) + ").catch((e) => { console.log(e.message); process.exit(1); });"],
    { cwd: h.cwd, env: { ...process.env, HOME: h.home, TZ: "UTC" }, stdout: "pipe", stderr: "pipe" });
  return (await new Response(run.stdout).text() + await new Response(run.stderr).text()).trim();
}

/** The accounts of a computer with these Claude setup tokens. Nothing can read their usage. */
async function setupTokens(...names: string[]) {
  const root = mkdtempSync(join(tmpdir(), "lm-dream-accounts-")), accounts = new Accounts(root, memoryKeys());
  open.push({ close: () => rmSync(root, { recursive: true, force: true }) } as Host);
  accounts.ignore("codex-local");
  for (const name of names) await accounts.add({ provider: "claude", name, tags: [] }, "sk-ant-oat01-" + "dummy".repeat(10)); // gitleaks:allow (fake)
  return accounts;
}
/** What Claude Code reports about a limit in the middle of a turn, and how it ends a turn that was refused. */
const limit = (status: string, left: number) => ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: Math.floor((Date.now() + left) / 1000) } });
const REFUSED = { type: "result", subtype: "success", is_error: true, result: "You've hit your limit" };

test("on Claude setup tokens agents dream up to the lower maximum, and a warning or a refusal in real work stops it until the reset", async () => {
  const names = ["api", "web", "docs", "tests", "ci", "release", "search", "ops"], dreams: number[] = [];
  let says: object[] = [];
  const { h, clock, order, done, pass } = await dreamHost(names, async (t, { call, send }) => {
    if (dreaming(t)) { dreams.push(clock.now); await send(limit("allowed", 5 * H)); return "Nothing to change."; }
    for (const message of says.splice(0)) await send(message);
    const task = given(t);
    if (task) await call("factory_task_update", { task, status: "done", result: "Done." });
  }, { accounts: await setupTokens("one", "two") });
  h.roles.dreams(true);
  let n = 0;
  const work = () => { if (n++ % 27 === 0) for (const a of names) done(a, "Job " + n + " for " + a); };
  const during = async (ms: number) => { const from = dreams.length; await pass(ms, 20 * M, work); return dreams.length - from; };
  const shown = async () => (await h.api("/agents/settings")).json.dreaming, both = async (line: string) => { expect(Object.values(await shown())).toContain(line); expect(await lmDreaming(h)).toContain(line); };

  await during(4 * DAY);
  for (const at of dreams) expect(dreams.filter((o) => o > at - DAY && o <= at).length).toBeLessThanOrEqual(UNSEEN_MAX);
  expect(dreams.length).toBeGreaterThan(2 * UNSEEN_MAX);
  expect(await shown()).toMatchObject({ most: UNSEEN_MAX });
  await both("LM can't see how much of the account is used, so agents in this project stop at 6 turns in 24 hours.");
  expect(await lmDreaming(h)).toMatch(/^Dreaming is on in this project\. For all other projects on this computer it is off\.\n6 turns in the last 24 hours, at most 12 for each agent\. Last one: .+\nNobody dreams now, since /);

  for (const [status, words] of [["allowed_warning", "is close to a limit"], ["rejected", "has reached a limit"]] as const) {
    says = [limit(status, 30 * H), ...(status === "rejected" ? [REFUSED] : [])];
    order("api", "A job that meets the limit");
    await pass(20 * M);
    expect(says).toEqual([]);
    expect(await during(29 * H)).toBe(0);
    await both("LM can't see how much of the account is used, and one of your Claude accounts " + words + ". LM waits until that limit resets.");
    // The refused job itself went on, on the other account.
    expect(factory(h).queue.list({ scope: "all" }).filter((t) => t.status !== "done")).toEqual([]);
    expect(await during(DAY)).toBeGreaterThan(0);
    expect((await shown()).waits).not.toContain(words);
  }
  expect(h.failures).toEqual([]);
}, 120_000);

test("a dream that its account refuses ends there, and real work moves on to the next account", async () => {
  const seen: string[] = [], accounts = await setupTokens("one", "two");
  let refuse = true;
  const { h, order, done, pass } = await dreamHost(["api"], async (t, { send, call }) => {
    if (t.agent !== "api") return;
    seen.push(dreaming(t) ? "dream" : "work");
    if (refuse) { refuse = false; await send(limit("rejected", H)); await send(REFUSED); }
    const task = given(t);
    if (task) await call("factory_task_update", { task, status: "done", result: "Done." });
  }, { accounts });
  done("api", "Split the parser");
  h.roles.dreams(true);
  await pass(2 * DAY);
  // One try. What waited is looked at again later, on an account that has room.
  const before = seen.length;
  expect(new Set(seen)).toEqual(new Set(["dream"]));
  expect(statuses(h, "api")).toEqual({ interrupted: 1, done: before - 1, failed: 0, queued: 0, running: 0 });
  refuse = true;
  order("api", "A job");
  await pass(20 * M);
  expect(seen.slice(before)).toEqual(["work", "work"]);
}, 60_000);

test("the owner switches it in Settings or with lm agents dreaming, for one project or for all without a choice of their own", async () => {
  const { h, pass, done } = await dreamHost(["api"], async () => {}, { usage: async () => used(72) });
  const settings = (body?: object, token?: string) => h.api("/agents/settings", { ...(body ? { method: "PATCH", body } : {}), ...(token ? { token } : {}) });
  const view = async () => (await settings()).json.dreaming, lm = (...args: string[]) => lmDreaming(h, ...args);
  const off = { on: false, own: null, all: false, today: 0, most: MOST * 4, each: MOST, last: null, next: null, jobs: { started: 0, finished: 0 } };
  expect(await view()).toEqual(off);
  expect(await lm()).toStartWith("Dreaming is off in this project, like in all projects on this computer without a choice of their own.");
  for (const bad of [{ dreaming: "on" }, { dreamingAll: null }, { dreaming: 1 }, { dreams: true }]) expect((await settings(bad)).status).toBe(400);
  expect((await settings({ dreaming: true }, "someone-else")).status).toBe(403);
  expect((await settings({ dreamingAll: true }, "someone-else")).status).toBe(403);
  expect(await view()).toEqual(off);
  expect(await lm("on")).toStartWith("Dreaming is on in this project. For all other projects on this computer it is off.");
  expect((await settings()).json).toMatchObject({ maxAgents: 8, dreaming: { on: true, own: true, all: false } });
  // Why nobody dreams now, and since when, is said in both places.
  done("api", "Split the parser");
  await pass(2 * DAY, 6 * H);
  expect(await view()).toMatchObject({ waits: expect.stringContaining("“Mine”"), since: START + 6 * H });
  expect(await lm()).toContain("Nobody dreams now, since " + new Date(START + 6 * H).toLocaleString() + ". What is left on your account “Mine” is for real work: it is 72% used.");
  // The project's own choice counts before the one for all.
  expect((await settings({ dreaming: false })).json.dreaming).toMatchObject({ on: false, own: false });
  expect(await lm("on", "--all")).toStartWith("Dreaming is off in this project. For all other projects on this computer it is on.");
  expect(await lm("follow")).toStartWith("Dreaming is on in this project, like in all projects");
  expect(await view()).toMatchObject({ on: true, own: null, all: true });
  expect((await settings({ dreamingAll: false })).json.dreaming).toMatchObject({ on: false, own: null, all: false });
  for (const wrong of [["sometimes"], ["follow", "--all"], ["--all"]]) expect(await lm(...wrong)).toContain("lm agents dreaming [on|off|follow]");
}, 60_000);

test("off until the owner switches it on, and never on a benchmark host", async () => {
  for (const unattended of [false, true]) {
    const d = await dreamHost(["api"], async () => {}, { unattended });
    d.done("api", "Split the parser");
    if (unattended) d.h.roles.dreams(true);
    await d.pass(3 * DAY, 2 * H);
    expect(d.h.turns.filter(dreaming)).toEqual([]);
    expect(d.h.roles.dreams()).toMatchObject({ on: false, today: 0 });
    d.h.close();
    open.splice(open.indexOf(d.h), 1);
  }
}, 60_000);

test("a change in use wakes its author a week later to measure it, in a turn with all tools", async () => {
  const woken: string[] = [];
  const { h, done, pass } = await dreamHost(["api", "web"], async (t, { call }) => {
    if (!t.prompt.includes("Monitor mon_") || t.agent !== "api") return;
    woken.push(t.prompt);
    expect(t.tools).toContain("factory_task_create");
    const id = Number(/post (\d+),/.exec(t.prompt)![1]);
    await call("factory_board_write", { action: "outcome", id, text: "The next five jobs took as long as before.", gained: false });
  });
  const f = factory(h), first = done("api", "One");
  done("web", "Two");
  const { id } = f.proposals.propose("api", idea("Split roles.ts by topic", first));
  f.proposals.judge("web", id, "support", { text: "I looked and it is right." });
  await pass(5 * M, M);
  const [task] = f.queue.list({ tag: "proposal", scope: "all" });
  f.queue.update({ kind: "agent", id: "orchestrator" }, task!.id, { status: "done", result: "In use." });
  await pass(5 * M, M);
  expect(monitors(h).list("api")).toMatchObject([{ self: "idea", schedule: { kind: "once" }, reason: expect.stringContaining("has been in use for 7 days") }]);
  await pass(6 * DAY, 6 * H);
  expect(woken).toEqual([]);
  await pass(1.5 * DAY, 6 * H);
  expect(woken).toHaveLength(1);
  expect(f.board.thread(id).post.proposal).toMatchObject({ state: "in_use", gained: false });
  expect(h.failures).toEqual([]);
}, 60_000);

/** Every agent's dreams, with the time. In them it does what `act` says. */
async function team(names: string[], act: (t: Turn, hands: Hands, h: Host) => Promise<string | void>, work: (t: Turn, hands: Hands, task: number) => Promise<string | void> = async (_t, { call }, task) => {
  await call("factory_task_update", { task, status: "done", result: "Done." });
}) {
  const dreams: { agent: string; at: number; text: string }[] = [];
  const d = await dreamHost(names, async (t, hands, h) => {
    if (dreaming(t)) { dreams.push({ agent: t.agent, at: d.clock.now, text: t.prompt }); return act(t, hands, h); }
    const task = given(t);
    if (task) return work(t, hands, task);
  });
  return { ...d, dreams, agents: ["orchestrator", "setup", "watcher", ...names] };
}

test("nothing waits: no model call. A reply reaches its author within the hour, and a proposal everyone", async () => {
  const { h, clock, dreams, agents, pass } = await team(["api", "web", "docs", "tests", "ci", "release"], async () => "Nothing.");
  // The team was made just now, but nobody has used the Queue.
  h.roles.dreams(true);
  const before = h.turns.length;
  await pass(3 * DAY, H);
  // The watcher's own check is all that ran.
  expect(h.turns.slice(before).filter((t) => !t.prompt.includes("Monitor mon_"))).toEqual([]);
  const f = factory(h), { id: post } = f.board.post("api", { title: "Ports", text: "Which ports do your tests use?" });
  const { id: comment } = f.board.comment("web", { parent: post, text: "Mine use 4310." });
  const from = clock.now;
  await pass(H, 5 * M);
  expect(dreams.filter((d) => d.agent === "api")).toHaveLength(1);
  expect(dreams[0]!.text).toContain("answered you in post " + post + ", comment " + comment);
  expect(dreams[0]!.at - from).toBeLessThanOrEqual(H);
  // A proposal is seen by everyone who can judge it, one after the other.
  const { id: job } = f.queue.create(owner, { title: "One", text: "x", assignee: "api", source: "api" }).task;
  f.queue.update({ kind: "agent", id: "api" }, job, { status: "done", result: "Done." });
  dreams.length = 0;
  const { id } = f.proposals.propose("api", idea("Split roles.ts by topic", job)), at = clock.now;
  await pass(2 * H, 5 * M);
  const asked = new Map(dreams.filter((d) => d.text.includes("Post " + id + ", ")).map((d) => [d.agent, d.at - at]));
  expect([...asked.keys()].sort()).toEqual(agents.filter((a) => a !== "api").sort());
  expect(Math.max(...asked.values())).toBeLessThanOrEqual(2 * H);
  // Whoever only looks can report to the coordinator, and gets no task of its own.
  expect(h.turns.find((t) => t.agent === "watcher" && dreaming(t))!.tools.sort()).toEqual(["factory_board", "factory_board_write", "factory_report", "factory_task", "factory_tasks", "monitors", "recall_session"]);
}, 60_000);

test("a task an agent gives itself: one at a time, after given work, in an ordinary job, and LM asks once what its result leaves open", async () => {
  const said: Record<string, string> = {}, jobs: { task: number; t: Turn }[] = [], closed: any[] = [];
  let mine = 0;
  const { h, order, dreams, pass, clock } = await team(["api", "web"], async (t, { call }) => {
    if (t.agent !== "api") return "Nothing.";
    if (!mine) {
      const made = await call("factory_task_create", { title: "Close the leftover test ports", text: "Two files leave them open.", assignee: "api", request: "own" });
      mine = made.task.id;
      said.similar = made.similar.map((s: { title: string }) => s.title).join();
      return void (said.start = made.startNote);
    }
    said.second ??= await call("factory_task_create", { title: "Something else", text: "x", assignee: "api", request: "second" }).then(() => "created", (e: Error) => e.message);
  }, async (t, { call }, task) => {
    // The coordinator leaves the finding where it is.
    if (t.agent !== "api") return;
    jobs.push({ task, t });
    closed.push(await call("factory_task_update", { task, status: "done", result: "Fixed.\n\nNot changed: web.test.ts has the same fault." }));
    // Its answer to LM's question: a task that it does not take on itself.
    if (jobs.length === 1) closed.push(await call("factory_task_create", { title: "Close leftover ports in the test files", text: "x", request: "seen" + task }));
    if (task === mine) closed.push(await call("factory_task_update", { task, status: "in_progress" }), await call("factory_task_update", { task, status: "done", result: "Not changed: web.test.ts has the same fault." }));
  });
  const f = factory(h);
  h.roles.dreams(true);
  order("api", "Split the parser");
  await pass(M, M);
  expect(jobs.map((j) => j.task)).toEqual([1]);
  // The finding without anybody on it is marked as started by an agent.
  expect(f.queue.get(2)).toMatchObject({ assignee: null, tags: ["self-started"], status: "queued" });
  // The first dream has a finished job to look back at. Its task waits while the agent has given work.
  let given: number | undefined;
  await pass(3 * H, 5 * M, () => { if (mine && given === undefined && f.queue.get(mine).status === "queued") given = order("api", "Given work"); });
  expect(said.start).toBe("Unless you begin it now, LM starts it as a job of its own once your given work is done.");
  expect(jobs.map((j) => j.task).slice(0, 3)).toEqual([1, given!, mine]);
  const own = jobs[2]!.t;
  expect(own.prompt).toContain('"reason":"own"');
  // An ordinary job: every tool, and nothing of the dream in its conversation.
  expect(own.tools).toContain("factory_dispatch");
  expect(dreaming(own)).toBe(false);
  expect(f.queue.get(mine)).toMatchObject({ status: "done", tags: ["self-started"] });
  // LM asks at the first closing, and not again when the job was reopened.
  const asks = closed.filter((c) => c.openPoints);
  expect(asks.slice(0, 3).map((c) => c.task.id)).toEqual([1, given, mine]);
  expect(new Set(asks.map((c) => c.task.id)).size).toBe(asks.length);
  expect(asks[0]).toMatchObject({ task: { status: "done" }, openPoints: ["web.test.ts has the same fault."], openPointsNote: expect.stringContaining("nobody needs to act as long as") });
  // Both new tasks name the same outcome, and LM says so when the second one is made.
  expect(said.similar).toBe("Close leftover ports in the test files");
  expect(h.roles.dreams().jobs.finished).toBeGreaterThanOrEqual(1);
  expect(dreams.some((d) => d.text.includes("Your result left open: “web.test.ts has the same fault.”"))).toBe(true);
  expect(clock.now).toBeGreaterThan(START);
  expect(h.asked).toEqual([]);
}, 60_000);

test("while its own task is open, whatever else an agent finds is saved without an assignee, and the coordinator gets it once", async () => {
  const made: any[] = [], told: number[] = [], took: string[] = [];
  let assign = true;
  const { h, pass } = await team(["api", "web"], async (t, { call }) => {
    if (t.agent === "api" && made.length < 2) made.push(await call("factory_task_create", { title: ["Ports stay open after a failed test", "Totals are rounded twice"][made.length]!, text: "x", assignee: "api", request: "s" + made.length }));
    return "Nothing.";
  }, async (t, { call }, task) => {
    if (t.agent === "orchestrator") {
      if (!t.prompt.includes('"reason":"noticed"')) return;
      told.push(task);
      await call("factory_task_update", assign ? { task, assignee: "web", ownerText: "Web closes the ports." } : { task, status: "cancelled", result: "The totals are right." });
      return void (assign = false);
    }
    took.push(t.agent + " " + task);
    if (t.agent === "web") await call("factory_task_update", { task, status: "done", result: "Done." });
  });
  const f = factory(h), api = { kind: "agent" as const, id: "api" };
  // It has one that it began, and waits for nobody.
  const own = f.queue.create(api, { title: "Measure the start time", text: "x", assignee: "api", source: "agent", ownIdeaFor: owner }).task.id;
  f.queue.update(api, own, { status: "in_progress" });
  h.roles.dreams(true);
  await pass(DAY, 10 * M);
  for (const m of made) expect([m.task.assignee, m.assigneeNote]).toEqual([null, "You have an open task of your own, #" + own + ". So this one is saved without an assignee, and your coordinator decides about it."]);
  expect(made).toHaveLength(2);
  const [ports, totals] = made.map((m) => m.task.id as number);
  expect(told).toEqual([ports!, totals!]);
  expect(took.filter((x) => x.startsWith("web"))).toEqual(["web " + ports]);
  expect(f.queue.get(ports!)).toMatchObject({ assignee: "web", status: "done", tags: ["self-started"] });
  expect([f.queue.get(totals!).assignee, f.queue.get(totals!).status]).toEqual([null, "cancelled"]);
  // What it can't go on with takes no place.
  expect(f.queue.ownOpen("api")).toMatchObject({ id: own });
  f.queue.update(api, own, { status: "blocked", note: "Which Mac?" });
  expect(f.queue.ownOpen("api")).toBeUndefined();
  expect(h.failures).toEqual([]);
}, 60_000);

test("an agent that goes on with its own task in the same turn isn't started a second time, and nobody's task is taken by whoever is free", async () => {
  const turns: string[] = [];
  let own = 0, finding = 0;
  const { h, pass } = await dreamHost(["api", "web"], async (t, { call }) => {
    if (t.agent === "api" && t.prompt.includes("Monitor mon_")) {
      turns.push("wake-up");
      if (own) return;
      own = (await call("factory_task_create", { title: "Measure the start time", text: "x", assignee: "api", request: "own" })).task.id;
      await call("factory_task_update", { task: own, status: "in_progress" });
      return void await call("factory_task_update", { task: own, status: "done", result: "It is 4 s." });
    }
    if (dreaming(t)) {
      if (t.agent !== "web" || !finding || !t.prompt.includes("#" + finding + " Ports stay open after a failed test")) return;
      // Its coordinator left it, so it shows up in the look of others.
      await call("factory_task_update", { task: finding, assignee: "web" });
      return void (finding = -finding);
    }
    const task = given(t);
    turns.push(t.agent + " " + task + (t.prompt.includes('"reason":"own"') ? " own" : ""));
    if (t.agent === "web") await call("factory_task_update", { task, status: "done", result: "Done." });
  });
  const f = factory(h);
  h.roles.dreams(true);
  monitors(h).create("api", { kind: "agent", id: "api" }, { reason: "Look at the start time", at: new Date(h.clock.now + H).toISOString() }, h.clock.now, owner, { self: "idea" });
  await pass(4 * H, 10 * M);
  expect(own).toBeGreaterThan(0);
  expect(turns.filter((x) => x.startsWith("api " + own))).toEqual([]);
  finding = f.queue.create({ kind: "agent", id: "api" }, { title: "Ports stay open after a failed test", text: "x", source: "agent", ownIdeaFor: owner }).task.id;
  const id = finding;
  await pass(DAY, 10 * M);
  expect(turns).toContain("web " + id + " own");
  expect(f.queue.get(id)).toMatchObject({ assignee: "web", status: "done" });
  expect(h.failures).toEqual([]);
}, 60_000);

/** Section C of task 1202: a project that has nothing to do with LM, whose agents were told nothing about the board. */
for (const names of [["api", "web", "docs"], ["api", "web"]])
  test("a fresh project with a team of " + names.length + ": what one agent notices in a job is answered within the hour, taken up and finished", async () => {
    let noticed = 0, post = 0, answered = 0, task = 0, finished = 0, started = "";
    const clockOf = () => d.clock.now;
    const d = await team(names, async (t, { call }) => {
      // It finds what it noticed in its last result, and tells the others.
      const left = /Your result left open: “([^”]+)”/.exec(t.prompt)?.[1];
      if (t.agent === "api" && left && !post) return void (post = (await call("factory_board_write", { action: "post", title: "The totals are rounded twice", text: left + " Does the page rely on it?" })).id);
      if (t.agent !== "api" && post && !answered && t.prompt.includes("post " + post + ",")) {
        await call("factory_board_write", { action: "comment", parent: post, text: "No. I'll take it." });
        answered = clockOf();
        const { task: made } = await call("factory_task_create", { title: "Round the invoice totals once", text: "See the thread.", assignee: t.agent, request: "take" });
        task = made.id;
        started = t.agent;
      }
    }, async (t, { call }, id) => {
      if (id === task) { finished = clockOf(); expect(t.agent).toBe(started); }
      else noticed = clockOf();
      await call("factory_task_update", { task: id, status: "done", result: id === task ? "It rounds once now. Tests pass." : "The export works.\n\nNoticed: invoice totals are rounded twice." });
    });
    // What LM tells every agent is all they have.
    d.h.roles.dreamsEverywhere(true);
    expect(d.h.roles.dreams()).toMatchObject({ on: true, own: null, all: true });
    d.order("api", "Export invoices as a file");
    await d.pass(4 * H, 5 * M);
    expect(noticed).toBeGreaterThan(0);
    expect(post).toBeGreaterThan(0);
    const posted = Date.parse(factory(d.h).board.thread(post).post.at);
    expect(posted - noticed).toBeLessThanOrEqual(H);
    expect(answered - posted).toBeLessThanOrEqual(H);
    expect(finished - answered).toBeLessThanOrEqual(H);
    expect(factory(d.h).queue.get(task)).toMatchObject({ status: "done", tags: ["self-started"], assignee: started });
    expect(d.h.roles.dreams().jobs).toEqual({ started: 1, finished: 1 });
    expect(d.h.failures).toEqual([]);
  }, 60_000);
