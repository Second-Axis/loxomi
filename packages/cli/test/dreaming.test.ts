// When agents dream (tasks 704 and 1202), on fake projects and a fake clock: soon after something waits for them, at most once an
// hour, three times a day by themselves, and never beside real work. The turns themselves are in dreaming.host.test.ts.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agentStore";
import { ASKED, choose, DAY, dreamCall, DreamLog, Dreaming, dreamText, FREE, MOST, REST, SETTLE, UNSEEN_MAX, type DreamHost, type Usage, type Waits } from "../src/dreaming";

// Some tests go through days of many agents in steps of minutes: up to 350,000 small reads and writes, so nothing but computing.
// That takes a second or two, and many times longer on a busy Mac (task 1472).
setDefaultTimeout(60_000);
const M = 60_000, H = 60 * M, START = Date.parse("2026-12-01T08:00:00Z");
const open: (() => void)[] = [];
afterEach(() => { for (const close of open.splice(0)) close(); });

const NONE: Waits = { asks: [], board: [], tasks: [], jobs: [] };
const seen = (used: number, more: Partial<Usage> = {}): Usage => ({ account: "one", label: "One", kind: "Claude", windows: [{ used }], ...more });
const unseen = (near?: "refused" | "warned"): Usage => ({ account: "token", label: "token", kind: "Claude", near });
const reply = (at: number) => ({ kind: "reply" as const, id: 7, post: 5, name: "Heron", title: "Tests", line: "Why?", at });

/** Projects on one machine. waits: what waits for an agent, as LM finds it. */
function machine(projects: number, agents: number, waits: (agent: string, since: number, now: number) => Partial<Waits> = () => ({})) {
  const dir = mkdtempSync(join(tmpdir(), "lm-dreams-")), path = join(dir, "dreams.db");
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: START }, state = { room: true as true | string, waiting: 0, usage: [seen(20)] as Usage[], on: true, asked: 0, inUse: true, waits };
  const dreams: { project: string; agent: string; at: number; text: string; account: string }[] = [];
  const all = Array.from({ length: projects }, (_, p) => {
    const project = "project-" + p, log = new DreamLog(path, project);
    open.push(() => log.close(clock.now));
    const names = Array.from({ length: agents }, (_, a) => "agent-" + a), busy = new Set<string>();
    const host: DreamHost = {
      setting: () => state.on ? { on: true, since: START } : undefined,
      agents: () => names,
      idle: () => names.filter((n) => !busy.has(n)),
      waits: (agent, since) => ({ ...NONE, ...state.waits(agent, since, clock.now) }),
      watches: () => false,
      inUse: () => state.inUse,
      waiting: () => state.waiting > 0,
      room: async () => state.room,
      model: () => "auto",
      usage: async () => { state.asked++; return state.usage; },
      start: (agent, at, text, account) => { dreams.push({ project, agent, at, text, account }); log.end(agent, at, at + M, true); return true; },
    };
    return { project, log, names, busy, host, dreaming: new Dreaming(host, log) };
  });
  const pass = async (ms: number, step = 5 * M) => {
    const before = dreams.length;
    for (const end = clock.now + ms; clock.now < end;) { clock.now += step; for (const p of all) p.log.tell(false, clock.now, state.on); for (const p of all) await p.dreaming.look(clock.now); }
    return dreams.slice(before);
  };
  return { path, clock, state, dreams, all, pass };
}
const gaps = (at: number[]) => at.slice(1).map((t, i) => t - at[i]!);

test("with nothing waiting each agent has three turns a day of its own, at random times, and none in a project nobody uses", async () => {
  const m = machine(1, 8);
  await m.pass(7 * DAY);
  for (const name of m.all[0]!.names) {
    const mine = m.dreams.filter((d) => d.agent === name).map((d) => d.at);
    for (let day = 0; day < 6; day++) expect([2, 3, 4]).toContain(mine.filter((at) => at >= START + day * DAY && at < START + (day + 1) * DAY).length);
    expect(mine.length).toBeGreaterThanOrEqual(7 * FREE - 2);
    expect(mine.length).toBeLessThanOrEqual(7 * FREE + 1);
    expect(Math.min(...gaps(mine))).toBeGreaterThanOrEqual(REST);
    // No fixed rhythm.
    expect(Math.max(...gaps(mine)) - Math.min(...gaps(mine))).toBeGreaterThan(3 * H);
  }
  expect(new Set(m.dreams.map((d) => new Date(d.at).getUTCHours())).size).toBe(24);
  expect(m.dreams[0]!.text).toContain("This turn is yours.");
  m.state.inUse = false;
  expect(await m.pass(2 * DAY)).toEqual([]);
});

test("what waits gets a turn within minutes, a few in a row get one, and then the agent rests for an hour", async () => {
  const at: number[] = [], m = machine(1, 3, (agent, since) => agent === "agent-1" ? { board: at.filter((t) => t > since).map(reply) } : {});
  m.state.inUse = false;
  expect(await m.pass(DAY)).toEqual([]);
  const first = m.clock.now;
  at.push(first, first + 3 * M, first + 6 * M);
  const [turn, ...more] = await m.pass(H, M);
  expect(more).toEqual([]);
  expect(turn).toMatchObject({ agent: "agent-1", account: "one", at: first + SETTLE });
  expect(turn!.text.match(/Heron answered you in/g)).toHaveLength(3);
  // The next one waits until the hour is over, however much is written.
  at.push(turn!.at + 5 * M);
  const [next] = await m.pass(H, M);
  expect(next!.at).toBe(turn!.at + REST);
  // Somebody writes all the time: one an hour, and a maximum a day.
  m.state.waits = (agent, _, now) => agent === "agent-1" ? { board: [reply(now - 30 * M)] } : {};
  const busy = await m.pass(3 * DAY);
  for (const d of busy) expect(busy.filter((o) => o.at > d.at - DAY && o.at <= d.at).length).toBeLessThanOrEqual(MOST);
  expect(busy.length).toBeGreaterThanOrEqual(3 * MOST - 1);
  expect(Math.min(...gaps(busy.map((d) => d.at)))).toBeGreaterThanOrEqual(REST);
});

test("somebody who waits for an answer goes first, scheduled checks wake nobody, and an open post wakes only a few", async () => {
  const m = machine(1, 8);
  m.state.inUse = false;
  m.state.waits = (agent, since) => {
    const at = START + H;
    if (at <= since || m.clock.now < at) return {};
    if (agent === "agent-6") return { asks: [{ kind: "argue", proposal: 3, title: "Fewer notes", at: at + 9 * M }] };
    if (agent === "agent-7") return { jobs: [{ title: "Your scheduled check: Latency", at, quiet: true }] };
    return { board: [{ ...reply(at), kind: "post" }] };
  };
  const turns = await m.pass(DAY);
  expect(turns[0]!.at).toBe(START + H + SETTLE);
  expect(turns.map((d) => d.agent)).toContain("agent-6");
  expect(turns.map((d) => d.agent)).not.toContain("agent-7");
  // agent-6 saw the post in its turn too.
  expect(turns).toHaveLength(ASKED);
  // At the moment both are due, the one who is asked by name is first.
  const n = machine(1, 8);
  n.state.inUse = false;
  n.state.waits = (agent, since) => START + H > since && n.clock.now > START + H + SETTLE ? agent === "agent-6" ? { board: [reply(START + H)] } : { board: [{ ...reply(START + M), kind: "thread" }] } : {};
  expect((await n.pass(2 * H))[0]!.agent).toBe("agent-6");
});

test("each project has its own turns: two busy ones beside it take none from the third", async () => {
  const alone = machine(1, 4), three = machine(3, 4);
  three.all.forEach((p, i) => { if (i) p.host.waits = () => ({ ...NONE, board: [reply(three.clock.now - 30 * M)] }); });
  await alone.pass(3 * DAY);
  await three.pass(3 * DAY);
  const of = (project: number) => three.dreams.filter((d) => d.project === "project-" + project);
  expect(of(0).map((d) => [d.agent, d.at])).toEqual(alone.dreams.map((d) => [d.agent, d.at]));
  expect([of(1).length, of(2).length].every((n) => n > 2 * of(0).length)).toBe(true);
});

test("no turn for a busy agent, without room, while a job waits anywhere, or when it is off, and LM says why and since when", async () => {
  const m = machine(2, 8, (_, __, now) => ({ board: [reply(now - 30 * M)] })), [one, two] = m.all, view = () => one!.dreaming.view(m.clock.now);
  one!.busy.add("agent-2");
  expect((await m.pass(DAY)).filter((d) => d.project === "project-0" && d.agent === "agent-2")).toEqual([]);
  expect(view().waits).toBeUndefined();
  expect(view().next).toBeGreaterThanOrEqual(m.clock.now);

  const since = m.clock.now + 5 * M;
  m.state.room = "Waiting for room on this Mac: memory 93% used.";
  expect(await m.pass(H)).toEqual([]);
  m.state.room = "Waiting for room on this Mac: memory 95% used.";
  expect(await m.pass(DAY)).toEqual([]);
  // The words are the newest. The time stays the one when it began.
  expect(view()).toMatchObject({ waits: "Waiting for room on this Mac: memory 95% used.", since });
  m.state.room = true;
  m.state.waiting = 1;
  expect(await m.pass(DAY)).toEqual([]);
  expect(view()).toMatchObject({ waits: "A job waits for room in this project, and real work goes first.", since });
  m.state.waiting = 0;
  // Only the other project has a job waiting. It says so at every tick, until its host is gone.
  const before = m.dreams.length;
  for (let i = 0; i < 300; i++) { m.clock.now += 5 * M; two!.log.tell(true, m.clock.now); await one!.dreaming.look(m.clock.now); }
  expect(m.dreams.length).toBe(before);
  expect(view().waits).toBe("A job waits for room in another project on this computer, and real work goes first.");
  expect((await m.pass(H)).length).toBeGreaterThan(0);
  expect(view().waits).toBeUndefined();

  m.state.on = false;
  expect(await m.pass(3 * DAY)).toEqual([]);
  expect(view()).toMatchObject({ on: false, today: 0, next: null });
});

test("the account rule: free below half, on pace with the time up to 80%, and never above", () => {
  const now = START, week = (used: number, passed: number, more = {}): Usage => seen(used, { windows: [{ used, minutes: 10080, resetsAt: now + (1 - passed) * 7 * DAY, at: now, live: true, ...more }] });
  expect(choose([week(49, 0.01)], now)).toEqual({ account: "one" });
  // 60% used after 70% of the week is on pace. After 40% it isn't, until 60% of the week has passed.
  expect(choose([week(60, 0.7)], now)).toEqual({ account: "one" });
  expect(choose([week(60, 0.6)], now)).toEqual({ account: "one" });
  expect(choose([week(60, 0.4)], now)).toEqual({ waits: "What is left on your account “One” is for real work: it is 60% used, after 40% of its week.", until: now + 0.2 * 7 * DAY });
  expect(choose([week(80, 0.9)], now)).toEqual({ account: "one" });
  expect(choose([week(81, 0.99)], now)).toEqual({ waits: "What is left on your account “One” is for real work: it is 81% used.", until: now + 0.01 * 7 * DAY });
  // Every window counts, and the last one to open says when it ends.
  const both = seen(0, { windows: [{ used: 85, minutes: 300, resetsAt: now + H }, { used: 60, minutes: 10080, resetsAt: now + 0.6 * 7 * DAY, at: now, live: true }, { used: 3, minutes: 10080, resetsAt: now + DAY }] });
  expect(choose([both], now)).toMatchObject({ waits: expect.stringContaining("60% used, after 40% of its week"), until: now + 0.2 * 7 * DAY });
  // Measured after 40% of the week and read three days later: the clock alone makes it no better. LM reads this one only with a turn.
  const old = { at: now - 3 * DAY, live: undefined };
  expect(choose([week(60, 0.4 + 3 / 7, old)], now)).toEqual({ waits: "What is left on your account “One” is for real work: it is 60% used, after 40% of its week.", until: now + (0.6 - 3 / 7) * 7 * DAY });
  expect(choose([week(60, 0.9, { at: now - DAY, live: undefined })], now)).toEqual({ account: "one" });
  expect(choose([week(60, 0.9, { at: undefined })], now)).toMatchObject({ waits: expect.stringContaining("60% used.") });
  // A warning is a no, whatever the figure and the pace.
  expect(choose([{ ...week(78, 0.95), near: "warned" }], now)).toEqual({ waits: "What is left on your account “One” is for real work: it is 78% used and is close to a limit.", until: now + 0.05 * 7 * DAY });
  // LM doesn't know how long this window is, so half is the limit.
  expect(choose([seen(50)], now)).toEqual({ waits: "What is left on your account “One” is for real work: it is 50% used.", until: undefined });
  expect(choose([seen(50, { windows: [{ used: 55, resetsAt: now + H }] })], now)).toMatchObject({ until: now + H });
});

test("a turn runs on the account with the most left, and one that LM can't see into comes last", () => {
  const account = (name: string, used: number, kind = "Claude"): Usage => seen(used, { account: name, label: name, kind });
  expect(choose([account("a", 40), account("b", 10), account("c", 70)], START)).toEqual({ account: "b" });
  // The preferred engine's accounts come first in the list, and are used while one of them may.
  expect(choose([account("a", 40), account("codex", 1, "Codex")], START)).toEqual({ account: "a" });
  expect(choose([account("a", 70), account("codex", 1, "Codex")], START)).toEqual({ account: "codex" });
  expect(choose([unseen(), account("codex", 1, "Codex")], START)).toEqual({ account: "codex" });
  expect(choose([unseen("warned"), account("b", 10)], START)).toEqual({ account: "b" });
  // One without a figure can belong to the same plan as the full one beside it. One of another kind can't.
  expect(choose([account("a", 95), unseen()], START)).toMatchObject({ waits: expect.stringContaining("The first with room again is “a”: it is 95% used.") });
  expect(choose([account("codex", 95, "Codex"), unseen()], START)).toEqual({ account: "token", blind: true });
  expect(choose([unseen("refused")], START)).toEqual({ waits: "LM can't see how much of the account is used, and one of your Claude accounts has reached a limit. LM waits until that limit resets." });
  // All are held back: the one that is first to have room again is named.
  const until = (name: string, at: number): Usage => seen(90, { account: name, label: name, windows: [{ used: 90, resetsAt: at }] });
  expect(choose([until("Work", START + 9 * H), until("Private", START + 2 * H)], START))
    .toEqual({ waits: "What is left on your accounts is for real work. The first with room again is “Private”: it is 90% used.", until: START + 2 * H });
  expect(choose([], START)).toEqual({ waits: "None of your own accounts can run a turn now." });
});

test("without plenty of usage left nobody dreams, the owner sees why and until when, and LM asks the accounts only now and then", async () => {
  const m = machine(1, 8), view = () => m.all[0]!.dreaming.view(m.clock.now), end = START + 5 * DAY;
  m.state.usage = [seen(90, { windows: [{ used: 90, resetsAt: end }] })];
  expect(await m.pass(2 * DAY)).toEqual([]);
  expect(view()).toMatchObject({ waits: "What is left on your account “One” is for real work: it is 90% used.", since: START + 5 * M, until: end });
  // Every 15 minutes at most, and once for all 8 agents, because they share a model.
  expect(m.state.asked).toBeLessThanOrEqual(4 * 48 + 1);
  m.all[0]!.host.usage = async () => { throw new Error("a broken file"); };
  expect(await m.pass(DAY)).toEqual([]);
  expect(view().waits).toContain("LM couldn't look at your accounts.");
  expect(view().until).toBeUndefined();
  m.all[0]!.host.usage = async () => [seen(49.9)];
  expect((await m.pass(DAY)).length).toBeGreaterThan(0);
  expect(view().waits).toBeUndefined();
  expect(view().less).toBeUndefined();
});

test("where usage can't be seen a few turns a day are shared equally, and there is none while a limit is near", async () => {
  const m = machine(3, 8, (_, __, now) => ({ board: [reply(now - 30 * M)] })), view = () => m.all[0]!.dreaming.view(m.clock.now), each = UNSEEN_MAX / 3;
  m.state.usage = [unseen()];
  await m.pass(4 * DAY);
  for (const d of m.dreams) expect(m.dreams.filter((o) => o.at > d.at - DAY && o.at <= d.at).length).toBeLessThanOrEqual(UNSEEN_MAX);
  for (const p of m.all) expect(m.dreams.filter((d) => d.project === p.project).length).toBeGreaterThanOrEqual(3 * each);
  expect(view()).toMatchObject({ on: true, most: each, waits: "LM can't see how much of the account is used, so agents in this project stop at " + each + " turns in 24 hours." });
  for (const [near, what] of [["warned", "is close to a limit"], ["refused", "has reached a limit"]] as const) {
    m.state.usage = [unseen(near)];
    expect(await m.pass(2 * DAY)).toEqual([]);
    expect(view().waits).toBe("LM can't see how much of the account is used, and one of your Claude accounts " + what + ". LM waits until that limit resets.");
  }
  // Everyone is overdue by now, and still not more than the few.
  m.state.usage = [unseen()];
  expect((await m.pass(DAY)).length).toBeLessThanOrEqual(UNSEEN_MAX);
  // A figure lifts it.
  m.state.usage = [seen(20)];
  expect((await m.pass(DAY)).length).toBeGreaterThan(3 * 8 * (MOST - 2));
  expect(view()).toMatchObject({ most: 8 * MOST, each: MOST });
  expect(view().less).toBeUndefined();
});

test("one turn at a time in a project, whatever others do, and a host that died in one doesn't block it", () => {
  const { path, all: [one, two], clock } = machine(2, 1);
  expect(one!.log.begin("a", clock.now)).toBe(true);
  expect(one!.log.begin("c", clock.now + M)).toBe(false);
  expect(two!.log.begin("b", clock.now + M)).toBe(true);
  one!.log.end("a", clock.now, clock.now + 2 * M, true);
  expect(one!.log.begin("c", clock.now + 3 * M, { free: true })).toBe(true);
  // Its host is killed here. A dream has 10 minutes at most.
  expect(one!.log.begin("a", clock.now + 5 * M)).toBe(false);
  expect(one!.log.begin("a", clock.now + 15 * M)).toBe(true);
  // The next host of that project finds it cut short: it counts, but what waited is looked at again.
  const next = new DreamLog(path, "project-1");
  expect(next.last("b")).toEqual({ at: clock.now + M, complete: -Infinity, free: -Infinity });
  expect(next.turns(clock.now + 15 * M)).toHaveLength(1);
  expect(next.turns(clock.now + 15 * M, "nobody")).toEqual([]);
  next.close(clock.now + 16 * M);
});

test("the choice for all projects and an older LM's file", () => {
  const m = machine(2, 1), [one, two] = m.all;
  expect(one!.log.everywhere()).toBeUndefined();
  one!.log.chooseEverywhere(true, START);
  expect(two!.log.everywhere()).toEqual({ on: true, since: START });
  two!.log.chooseEverywhere(false, START + M);
  expect(one!.log.everywhere()).toEqual({ on: false, since: START + M });
});

test("in such a turn an agent creates one task, for itself or for nobody, or takes one that nobody has", () => {
  const me = (who: unknown) => who === "api", call = (tool: string, input: Record<string, unknown>, created = 0, has: string | null = null) => () => dreamCall(tool, input, me, created, () => has);
  expect(call("factory_task_create", { title: "x", assignee: "api" })).not.toThrow();
  expect(call("factory_task_create", { title: "x" })).not.toThrow();
  expect(call("factory_task_create", { title: "x", assignee: "web" })).toThrow("only create a task for yourself");
  expect(call("factory_task_create", { title: "x", parent: 4 })).toThrow("only create a task for yourself");
  expect(call("factory_task_create", { title: "x" }, 1)).toThrow("One new task");
  expect(call("factory_task_update", { task: 4, assignee: "api", _intent: "Take it" })).not.toThrow();
  expect(call("factory_task_update", { task: 4, assignee: "api" }, 0, "web")).toThrow("only take a task that nobody has");
  for (const input of [{ task: 4, note: "x" }, { task: 4, assignee: "web" }, { task: 4, assignee: "api", status: "done" }]) expect(call("factory_task_update", input)).toThrow("only take a task");
  expect(call("factory_board_write", { action: "post" })).not.toThrow();
});

test("a file that can't be read keeps everyone awake and the host running", async () => {
  const m = machine(1, 1);
  const bad = join(m.path + "-bad");
  writeFileSync(bad, "this is not a database, and it is long enough to be taken for one by nobody ".repeat(20));
  const log = new DreamLog(bad, "p"), dreaming = new Dreaming(m.all[0]!.host, log);
  await expect(dreaming.look(START + 3 * DAY)).rejects.toThrow();
  expect(m.dreams).toEqual([]);
});

test("the text names what waits, what was left open and what the agent can do", () => {
  const jobs = Array.from({ length: 12 }, (_, i) => ({ task: i + 1, title: "Job " + (i + 1), ms: 100 * M, at: i, ...(i === 11 ? { result: "Done.\n\nNot changed: two more test files have the same fault." } : {}) }));
  const waits: Waits = { jobs: [...jobs, { title: "Your scheduled check: Watch the queue", at: 20, quiet: true }], tasks: [{ id: 40, title: "Close the leftover ports", at: 1 }], board: [reply(3), { ...reply(4), id: 9, post: 9, kind: "post" }], asks: [
    { kind: "argue", proposal: 31, title: "Fewer notes", at: 1 }, { kind: "answer", proposal: 32, title: "Mine", comments: [40, 41], at: 1 },
    { kind: "measure", proposal: 33, title: "Old one", how: "Count rebases.", at: 1 }, { kind: "judge", proposal: 34, title: "Shorter tests", at: 1 }] };
  const text = dreamText({ waits, free: false, watches: false });
  expect(text).toStartWith("LM looks every hour whether something waits for you, and something does. Nobody ordered this turn, and it approves nothing.");
  expect(text).toContain("- Heron answered you in post 5, comment 7, “Tests”: “Why?”\n- Heron wrote, and nobody has answered yet, post 9, “Tests”");
  expect(text).toContain("- Your scheduled check: Watch the queue\n- #12 Job 12 (2 h from order to end). Your result left open: “two more test files have the same fault.”");
  expect(text).toContain("- and 7 more");
  expect(text).not.toContain("#3 ");
  expect(text).toContain("Post 31, “Fewer notes”. You are the one asked to argue against it.");
  expect(text).toContain("objections 40, 41 have no answer");
  expect(text).toContain("You wanted to measure: Count rebases.");
  expect(text).toContain("Noticed by an agent, and nobody has taken it:\n- #40 Close the leftover ports");
  expect(text).toContain("create one task for yourself");
  expect(text).toContain("If you have none, write nothing and stop.");
  // Its own turn asks more, and brings up what it left open before.
  const own = dreamText({ waits: { ...NONE, own: { id: 50, title: "Mine" } }, earlier: jobs, free: true, watches: false });
  expect(own).toContain("This turn is yours.");
  expect(own).toContain("Left open in your results before that:\n- #12 Job 12: “two more test files have the same fault.”");
  expect(own).toContain("You have an open task of your own, #50 “Mine”, so take no other one now.");
  expect(own).not.toContain("On the message board:");
  // Whoever only looks takes no work.
  const watcher = dreamText({ waits, free: false, watches: true });
  expect(watcher).toContain("report it to your coordinator with factory_report");
  expect(watcher).not.toContain("create one task");
});

test("a dream that a stopped or killed host left behind is over, while real work goes on", () => {
  const root = mkdtempSync(join(tmpdir(), "lm-dreams-"));
  open.push(() => rmSync(root, { recursive: true, force: true }));
  const sender = { kind: "agent" as const, id: "monitor:api" }, count = (s: AgentStore, name: string) => ["running", "queued", "interrupted", "removed"].map((x) => s.count(name, x));
  const killed = new AgentStore(root, "/project");
  killed.push("api", sender, "Look back", { delivery: "dream:1" });
  killed.take("api");
  killed.push("web", sender, "Look back", { delivery: "dream:1" });
  killed.push("docs", { kind: "user", id: "owner" }, "Real work", { delivery: "task:1" });
  killed.take("docs");
  // It ended without a word: nothing was settled.
  (killed as unknown as { db: { close(): void } }).db.close();
  const next = new AgentStore(root, "/project");
  next.claim();
  expect([count(next, "api"), count(next, "web")]).toEqual([[0, 0, 1, 0], [0, 0, 0, 1]]);
  expect(next.interrupted.map((id) => next.job(id)!.target)).toEqual(["docs"]);
  // The same at an ordinary stop.
  next.push("api", sender, "Look back", { delivery: "dream:2" });
  next.take("api");
  next.close();
  const last = new AgentStore(root, "/project");
  expect(count(last, "api")).toEqual([0, 0, 2, 0]);
  last.close();
});
