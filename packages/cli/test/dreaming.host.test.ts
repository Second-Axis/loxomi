// Dreaming end to end (task 704): a temporary host, the real adapters with fake CLIs (ownWorkHost.ts), 10 agents and a
// clock of our own. When agents dream in general is in dreaming.test.ts, what proposals need in core's proposals.test.ts.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { FactoryRuntime, Principal, Proposal } from "@secondaxis/core";
import type { MonitorStore } from "../src/monitors";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts";
import { DAILY_MAX, DAY, UNSEEN_MAX, type Usage } from "../src/dreaming";
import { Room, type Reading } from "../src/room";
import { memoryKeys } from "./fakeClaudeOAuth";
import { ownWorkHost, owner, type Engine, type Hands, type Turn } from "./ownWorkHost";

const M = 60_000, H = 60 * M, START = Date.parse("2026-12-01T08:00:00Z");
type Host = Awaited<ReturnType<typeof ownWorkHost>>;
const open: Host[] = [];
afterEach(() => { for (const h of open.splice(0)) h.close(); setSystemTime(); });

const dreaming = (t: Turn) => t.prompt.includes("LM wakes you about once a day");
const factory = (h: Host) => (h.roles as unknown as { factory: FactoryRuntime }).factory;
const monitors = (h: Host) => (h.roles as unknown as { monitors: MonitorStore }).monitors;
/** The job a turn's input is about. News of another job can join a running turn, whose instructions still name the first. */
const given = (t: Turn) => Number((/"queueWake":\{(?:"task":(\d+))?/.exec(t.typed ?? "") ?? /delivers shared queue task (\d+)/.exec(t.instructions))?.[1]);
/** What the dream says about each proposal that needs this agent: its post, its title and what is asked. */
const asks = (t: Turn) => [...t.prompt.matchAll(/Post (\d+), “([^”]+)”\. ([^\\]+)/g)].map(([, id, title, ask]) => ({ id: Number(id), title: title!, ask: ask! }));
const idea = (title: string, evidence: number, touches: string[] = []) => ({ action: "propose", title, problem: "It cost me an hour.", evidence: "It happened in #" + evidence + ".",
  change: "Change it.", gain: "An hour per job.", measure: "Compare the next five jobs.", touches });

type Script = (t: Turn, hands: Hands, h: Host) => Promise<string | void>;
async function dreamHost(names: string[], script: Script, o: { engine?: Engine; usage?: () => Promise<Usage | undefined>; accounts?: Accounts; room?: Room; unattended?: boolean } = {}) {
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
  }, { clock, ...(o.accounts ? { accounts: o.accounts } : { usage: o.usage ?? (async () => ({ used: 20 })) }), ...(o.unattended ? { unattended: true } : {}), ...(o.room ? { room: o.room } : {}) });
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
  }, { usage: async () => ({ used: plan.used }) });
  h.roles.dreams(true);
  let n = 0;
  // Every working agent does a job every 9 hours. The coordinator orders those of one of them.
  const orders = () => { if (n++ % 27 === 0) for (const a of names) if (a !== "unused" && !(long && a === "release")) { const id = done(a, "Job " + n + " for " + a, a === "web" ? { kind: "agent", id: "orchestrator" } : owner); firstJob ||= id; } };
  const during = async (ms: number) => { const from = dreams.length; await pass(ms, 20 * M, orders, long ? ["release"] : []); return dreams.slice(from); };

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
  expect(h.roles.dreams().waits).toContain("72% used");
  plan.used = 20;
  await during(2.5 * DAY);

  // 7 days are over.
  for (const a of ["orchestrator", "watcher", ...names]) {
    const mine = dreams.filter((d) => d.agent === a).map((d) => d.at);
    if (a === "unused") { expect(mine).toEqual([]); continue; }
    // One day of the seven had no room, and "release" was busy for a day and a half.
    expect([a, mine.length >= (a === "release" ? 1 : 3) && mine.length <= 9]).toEqual([a, true]);
    for (const [i, at] of mine.slice(1).entries()) expect(at - mine[i]!).toBeGreaterThanOrEqual(DAY / 2);
  }
  expect(new Set(dreams.map((d) => new Date(d.at).getUTCHours())).size).toBeGreaterThan(8);
  for (const d of dreams) expect(dreams.filter((o) => o.at > d.at - DAY && o.at <= d.at).length).toBeLessThanOrEqual(DAILY_MAX);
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
}, 120_000);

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
  test("in a dream on " + engine + " an agent reads the Queue and the board and writes on the board, and has nothing else", async () => {
    const tried: Record<string, string> = {};
    const { h, seen } = await firstDream(engine, async ({ call }) => {
      const attempt = async (tool: string, input: object) => { tried[tool] = await call(tool, input).then(() => "ok", (e: Error) => e.message); };
      await attempt("factory_task", { task: 1 });
      // Claude Code can't call what it isn't given. Codex can try.
      if (engine === "codex") {
        await attempt("factory_task_create", { title: "Start something big", text: "Now.", assignee: "api", request: "x" });
        await attempt("factory_task_update", { task: 1, note: "I was here" });
        await attempt("monitors", { action: "create", reason: "Again", every: "1h" });
      }
      await attempt("factory_board_write", { action: "post", title: "Hello", text: "@watcher look at this" });
      return "Nothing to change.";
    });
    await h.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.agent).toBe("api");
    expect(seen[0]!.prompt).toContain("#1 Split the parser");
    // Not even listed, so they cost nothing. Its own history is part of every conversation.
    expect(seen[0]!.tools.sort()).toEqual(["factory_board", "factory_board_write", "factory_task", "factory_tasks", "recall_session"]);
    expect(tried.factory_task).toBe("ok");
    expect(tried.factory_board_write).toBe("ok");
    if (engine === "codex") for (const tool of ["factory_task_create", "factory_task_update", "monitors"]) expect(tried[tool]).toMatch(/^(denied|error)/);
    // Its post names somebody, but a dream wakes nobody.
    expect(factory(h).inbox("watcher").events.filter((e) => e.kind === "mention")).toEqual([]);
    expect(h.turns.filter((t) => t.agent === "watcher" && !t.prompt.includes("Monitor mon_"))).toEqual([]);
    expect(factory(h).queue.list({ scope: "all" })).toHaveLength(1);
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
    expect(real[0]!.prompt).not.toContain("LM wakes you about once a day");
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
    { cwd: h.cwd, env: { ...process.env, HOME: h.home }, stdout: "pipe", stderr: "pipe" });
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
  await both("LM can't see how much of the account is used, so agents stop at 6 dreams in 24 hours and don't dream while a limit is near.");
  expect(await lmDreaming(h)).toMatch(/^Dreaming is on in this project\. \d of at most 6 dreams in the last 24 hours/);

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
    expect((await shown()).waits).toBeUndefined();
  }
  expect(h.failures).toEqual([]);
}, 120_000);

test("a dream that its account refuses ends there, while real work moves on to the next account", async () => {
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
  // One try. Its job is looked at again later, on an account that has room.
  expect(seen).toEqual(["dream", "dream"]);
  expect(statuses(h, "api")).toMatchObject({ interrupted: 1, done: 1, failed: 0, queued: 0 });
  refuse = true;
  order("api", "A job");
  await pass(20 * M);
  expect(seen.slice(2)).toEqual(["work", "work"]);
}, 60_000);

test("the owner switches it in Settings or with lm agents dreaming, for one project", async () => {
  const { h, pass, done } = await dreamHost(["api"], async () => {}, { usage: async () => ({ used: 72 }) });
  const settings = (body?: object, token?: string) => h.api("/agents/settings", { ...(body ? { method: "PATCH", body } : {}), ...(token ? { token } : {}) });
  const lm = (...args: string[]) => lmDreaming(h, ...args);
  expect((await settings()).json.dreaming).toEqual({ on: false, today: 0, most: DAILY_MAX, last: null });
  expect(await lm()).toStartWith("Dreaming is off");
  for (const bad of [{ dreaming: "on" }, { dreaming: null }, { dreaming: 1 }]) expect((await settings(bad)).status).toBe(400);
  expect((await settings({ dreaming: true }, "someone-else")).status).toBe(403);
  expect((await settings()).json.dreaming.on).toBe(false);
  expect(await lm("on")).toStartWith("Dreaming is on");
  expect((await settings()).json).toMatchObject({ maxAgents: 8, dreaming: { on: true, today: 0, most: DAILY_MAX } });
  // Why nobody dreams now is said in both places.
  done("api", "Split the parser");
  await pass(2 * DAY, 6 * H);
  expect((await settings()).json.dreaming.waits).toContain("72% used");
  expect(await lm()).toContain("72% used");
  expect((await settings({ dreaming: false })).json.dreaming).toEqual({ on: false, today: 0, most: DAILY_MAX, last: null });
  expect(await lm("sometimes")).toContain("lm agents dreaming [on|off]");
  expect(await lm()).toStartWith("Dreaming is off");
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
