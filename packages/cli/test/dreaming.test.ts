// When agents dream (task 704), on fake projects and a fake clock: at random, at their pace, within the maximum that all
// projects on the machine share, and never beside real work. The turns themselves are in dreaming.host.test.ts.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agentStore";
import { DAILY_MAX, DAY, DreamLog, Dreaming, dreamText, REST, UNSEEN_MAX, type DreamHost, type Finished, type Usage } from "../src/dreaming";

const M = 60_000, H = 60 * M, START = Date.parse("2026-12-01T08:00:00Z");
const open: (() => void)[] = [];
afterEach(() => { for (const close of open.splice(0)) close(); });

/** Projects on one machine. Every agent finishes a job every `every` ms. */
function machine(projects: number, agents: number, every = 5 * H) {
  const dir = mkdtempSync(join(tmpdir(), "lm-dreams-")), path = join(dir, "dreams.db");
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: START }, state = { free: true, waiting: 0, usage: { used: 20 } as Usage | undefined, on: true, asked: 0 };
  const dreams: { project: string; agent: string; at: number }[] = [];
  const all = Array.from({ length: projects }, (_, p) => {
    const project = "project-" + p, log = new DreamLog(path, project);
    open.push(() => log.close(clock.now));
    const names = Array.from({ length: agents }, (_, a) => "agent-" + a), busy = new Set<string>(), jobs = new Map<string, Finished[]>();
    const host: DreamHost = {
      setting: () => state.on ? { on: true, since: START } : undefined,
      idle: () => names.filter((n) => !busy.has(n)),
      finished: (agent, since) => (jobs.get(agent) ?? Array.from({ length: Math.floor((clock.now - START) / every) },
        (_, i) => ({ task: i + 1, title: "Job", ms: H, at: START + (i + 1) * every }))).filter((j) => j.at > since),
      asks: () => [],
      waiting: () => state.waiting > 0,
      room: async () => state.free,
      next: () => ({ model: "one model" }),
      usage: async () => { state.asked++; return state.usage; },
      start: (agent, at) => { dreams.push({ project, agent, at }); log.end(agent, at, at + M, true); return true; },
    };
    return { project, log, names, busy, jobs, host, dreaming: new Dreaming(host, log) };
  });
  const pass = async (ms: number, step = 5 * M) => {
    const before = dreams.length;
    for (const end = clock.now + ms; clock.now < end;) { clock.now += step; for (const p of all) await p.dreaming.look(clock.now); }
    return dreams.slice(before);
  };
  return { path, clock, state, dreams, all, pass };
}
const gaps = (at: number[]) => at.slice(1).map((t, i) => t - at[i]!);

test("over 7 days each of 8 agents dreams about once a day, at random times", async () => {
  const m = machine(1, 8);
  await m.pass(7 * DAY);
  const hours = new Set(m.dreams.map((d) => new Date(d.at).getUTCHours()));
  // 8 agents, 7 days: 56 at exactly one a day.
  expect(m.dreams.length).toBeGreaterThan(40);
  expect(m.dreams.length).toBeLessThan(70);
  expect(hours.size).toBeGreaterThan(15);
  for (const name of m.all[0]!.names) {
    const mine = m.dreams.filter((d) => d.agent === name).map((d) => d.at);
    expect(mine.length).toBeGreaterThanOrEqual(4);
    expect(mine.length).toBeLessThanOrEqual(10);
    expect(Math.min(...gaps(mine))).toBeGreaterThanOrEqual(REST);
    expect(Math.max(...gaps(mine))).toBeLessThan(REST + DAY + 2 * H);
    // No fixed rhythm.
    expect(Math.max(...gaps(mine)) - Math.min(...gaps(mine))).toBeGreaterThan(3 * H);
  }
});

test("three projects share one daily maximum, and none is left out", async () => {
  const m = machine(3, 15);
  await m.pass(7 * DAY);
  for (const d of m.dreams) expect(m.dreams.filter((o) => o.at > d.at - DAY && o.at <= d.at).length).toBeLessThanOrEqual(DAILY_MAX);
  expect(m.dreams.length).toBeGreaterThan(6 * DAILY_MAX);
  const per = m.all.map((p) => m.dreams.filter((d) => d.project === p.project).length);
  expect(Math.min(...per)).toBeGreaterThan(m.dreams.length / 6);
  // 45 agents, 24 places a day: whoever waits longest goes first, so everyone had one within the week.
  expect(new Set(m.dreams.map((d) => d.project + d.agent)).size).toBe(45);
  expect(m.all[0]!.dreaming.view(m.clock.now)).toMatchObject({ on: true, most: DAILY_MAX, today: m.dreams.filter((d) => d.at > m.clock.now - DAY).length });
});

test("no dream without a finished job since the last one, on a busy agent, without room, while a job waits anywhere, or when it is off", async () => {
  const m = machine(2, 8), [one, two] = m.all;
  one!.jobs.set("agent-0", []);
  one!.jobs.set("agent-1", [{ task: 1, title: "The only one", at: START + H }]);
  one!.busy.add("agent-2");
  const first = await m.pass(4 * DAY);
  const of = (dreams: typeof first, agent: string) => dreams.filter((d) => d.project === "project-0" && d.agent === agent).length;
  expect([of(first, "agent-0"), of(first, "agent-1"), of(first, "agent-2")]).toEqual([0, 1, 0]);
  expect(of(first, "agent-3")).toBeGreaterThan(2);

  m.state.free = false;
  expect(await m.pass(DAY)).toEqual([]);
  m.state.free = true;
  m.state.waiting = 1;
  expect(await m.pass(DAY)).toEqual([]);
  m.state.waiting = 0;
  // Only the other project has a job waiting. It says so at every tick, until its host is gone.
  const before = m.dreams.length;
  for (let i = 0; i < 300; i++) { two!.log.tell(true, m.clock.now + 5 * M); await m.pass(5 * M); }
  expect(m.dreams.length).toBe(before);
  expect((await m.pass(H)).length).toBeGreaterThan(0);
  two!.log.tell(true, m.clock.now);
  two!.log.tell(false, m.clock.now);
  expect(one!.log.waits(m.clock.now)).toBe(false);

  m.state.on = false;
  expect(await m.pass(3 * DAY)).toEqual([]);
  expect(one!.dreaming.view(m.clock.now)).toMatchObject({ on: false, today: 0 });
});

test("without plenty of usage left nobody dreams, the owner sees why, and LM asks the accounts only now and then", async () => {
  const m = machine(1, 8), view = () => m.all[0]!.dreaming.view(m.clock.now);
  m.state.usage = { used: 50 };
  expect(await m.pass(2 * DAY)).toEqual([]);
  expect(view().waits).toBe("The account is 50% used. LM waits until it is below 50%.");
  // Every 15 minutes at most, and once for all 8 agents, because they share a model.
  expect(m.state.asked).toBeLessThanOrEqual(4 * 48);
  m.state.usage = undefined;
  expect(await m.pass(DAY)).toEqual([]);
  expect(view()).toMatchObject({ most: DAILY_MAX, waits: "None of your own accounts can run a turn now." });
  m.all[0]!.host.usage = async () => { throw new Error("a broken file"); };
  expect(await m.pass(DAY)).toEqual([]);
  expect(view().waits).toContain("LM couldn't look at your accounts.");
  m.all[0]!.host.usage = async () => ({ used: 49.9 });
  expect((await m.pass(H)).length).toBeGreaterThan(0);
  expect(view().waits).toBeUndefined();
  expect(view().less).toBeUndefined();
});

test("where usage can't be seen agents dream less, in all projects together, and not at all while a limit is near", async () => {
  const m = machine(3, 8), view = () => m.all[0]!.dreaming.view(m.clock.now), unseen = (near?: "refused" | "warned") => ({ kind: "Claude", near });
  m.state.usage = unseen();
  await m.pass(7 * DAY);
  for (const d of m.dreams) expect(m.dreams.filter((o) => o.at > d.at - DAY && o.at <= d.at).length).toBeLessThanOrEqual(UNSEEN_MAX);
  // All of the lower maximum is used, and no project is left out.
  expect(m.dreams.length).toBeGreaterThan(6 * UNSEEN_MAX);
  expect(new Set(m.dreams.map((d) => d.project)).size).toBe(3);
  expect(view()).toEqual({ on: true, today: expect.any(Number), most: UNSEEN_MAX, last: expect.any(Number),
    less: "LM can't see how much of the account is used, so agents stop at 6 dreams in 24 hours and don't dream while a limit is near." });

  for (const [near, what] of [["warned", "is close to a limit"], ["refused", "has reached a limit"]] as const) {
    m.state.usage = unseen(near);
    expect(await m.pass(2 * DAY)).toEqual([]);
    expect(view()).toMatchObject({ most: UNSEEN_MAX, waits: "LM can't see how much of the account is used, and one of your Claude accounts " + what + ". LM waits until that limit resets." });
    expect(view().less).toBeUndefined();
  }
  // Everyone is overdue by now, and still not more than the lower maximum dream.
  m.state.usage = unseen();
  expect((await m.pass(DAY)).length).toBeLessThanOrEqual(UNSEEN_MAX);
  // A figure lifts it.
  m.state.usage = { used: 20 };
  expect((await m.pass(DAY)).length).toBeGreaterThan(UNSEEN_MAX);
  expect(view().most).toBe(DAILY_MAX);
  expect(view().less).toBeUndefined();
});

test("each agent goes by the account it would run on, and Settings says what holds before anyone is due", async () => {
  const m = machine(1, 4), [p] = m.all, plans: Record<string, Usage> = { full: { used: 80 }, unseen: { kind: "Claude" }, plenty: { used: 10 } };
  const on: Record<string, string> = { "agent-0": "full", "agent-1": "unseen", "agent-2": "plenty", "agent-3": "unseen" }, asked: string[] = [];
  p!.host.next = (agent) => ({ model: "one model", last: on[agent] });
  p!.host.usage = async ({ last }) => { asked.push(last!); return plans[last!]; };
  await m.pass(5 * M);
  expect(m.dreams).toEqual([]);
  expect(asked.sort()).toEqual(["full", "plenty", "unseen"]);
  expect(p!.dreaming.view(m.clock.now)).toMatchObject({ most: DAILY_MAX, less: expect.stringMatching(/^LM can't see how much of some accounts is used, so agents on them stop at 6 dreams/) });
  await m.pass(4 * DAY);
  expect(new Set(m.dreams.map((d) => d.agent))).toEqual(new Set(["agent-1", "agent-2", "agent-3"]));
  // Whoever has finished something is on a full account: nobody dreams, and that is what it says.
  for (const a of p!.names.slice(1)) on[a] = "full";
  on["agent-0"] = "plenty";
  p!.jobs.set("agent-0", []);
  expect(await m.pass(DAY)).toEqual([]);
  expect(p!.dreaming.view(m.clock.now)).toMatchObject({ waits: "The account is 80% used. LM waits until it is below 50%." });
});

test("one dream at a time on the machine, and a host that died in one doesn't block the others", () => {
  const { path, all: [one, two], clock } = machine(2, 1);
  expect(one!.log.begin("a", clock.now)).toBe(true);
  expect(two!.log.begin("b", clock.now + M)).toBe(false);
  one!.log.end("a", clock.now, clock.now + 2 * M, true);
  expect(two!.log.begin("b", clock.now + 3 * M)).toBe(true);
  // Its host is killed here. A dream has 10 minutes at most.
  expect(one!.log.begin("a", clock.now + 5 * M)).toBe(false);
  expect(one!.log.begin("a", clock.now + 15 * M)).toBe(true);
  // The next host of that project finds it cut short: it counts, but its jobs are looked at again.
  const next = new DreamLog(path, "project-1");
  expect(next.last("b")).toEqual({ at: clock.now + 3 * M, complete: -Infinity });
  expect(next.count(clock.now + 15 * M)).toBe(3);
  next.close(clock.now + 16 * M);
});

test("a file that can't be read keeps everyone awake and the host running", async () => {
  const m = machine(1, 1);
  const bad = join(m.path + "-bad");
  writeFileSync(bad, "this is not a database, and it is long enough to be taken for one by nobody ".repeat(20));
  const log = new DreamLog(bad, "p"), dreaming = new Dreaming(m.all[0]!.host, log);
  await expect(dreaming.look(START + 3 * DAY)).rejects.toThrow();
  expect(m.dreams).toEqual([]);
});

test("the text names the jobs, what others wait for, and that nothing is the normal case", () => {
  const jobs = Array.from({ length: 12 }, (_, i) => ({ task: i + 1, title: "Job " + (i + 1), ms: 100 * M, at: i }));
  const text = dreamText([...jobs, { title: "Your scheduled check: Watch the queue", at: 20 }], [
    { kind: "argue", proposal: 31, title: "Fewer notes" }, { kind: "answer", proposal: 32, title: "Mine", comments: [40, 41] },
    { kind: "measure", proposal: 33, title: "Old one", how: "Count rebases." }, { kind: "judge", proposal: 34, title: "Shorter tests" }]);
  expect(text).toContain("Nobody ordered this turn, and it approves nothing.");
  expect(text).toContain("(3 more are left out)");
  expect(text).toContain("- Your scheduled check: Watch the queue\n- #12 Job 12 (2 h from order to end)");
  expect(text).not.toContain("#3 ");
  expect(text).toContain("Post 31, “Fewer notes”. You are the one asked to argue against it.");
  expect(text).toContain("objections 40, 41 have no answer");
  expect(text).toContain("You wanted to measure: Count rebases.");
  expect(text).toContain("answer “Nothing to change.” and stop");
  expect(dreamText(jobs.slice(0, 1), [])).not.toContain("Proposals that need you");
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
