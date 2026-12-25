// A used-up plan, from the engine's refusal to the work that goes on after the reset (task 1494). A temporary host with the
// real adapters, the real quota records and stand-ins for both engines. No account is touched. Time is set forward, not waited for.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timeText, type Account, type Limits } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { taskQueueApi } from "../src/taskQueueApi";
import { ownWorkHost, type Engine, type Plan, type Script } from "./ownWorkHost";

const close: (() => void)[] = [];
afterEach(() => { for (const c of close.splice(0).reverse()) c(); setSystemTime(); });
const M = 60_000, H = 60 * M;
const clock = { get now() { return Date.now(); }, set now(_: number) { /* setSystemTime */ } };
type Told = { plan?: Plan | undefined; accounts: Account[]; probe?: () => Promise<Limits | undefined> };
/** A host with one account whose plan the test fills and empties. starts: how often an engine was started for a turn. */
async function host(engine: Engine, script: Script) {
  const dir = mkdtempSync(join(tmpdir(), "lm-used-up-")), accounts = new Accounts(dir);
  close.push(() => rmSync(dir, { recursive: true, force: true }));
  accounts.token = async () => "fake-oauth";
  const now: Told = { accounts: [{ provider: engine, name: "mine", tags: [] }] }, starts: string[] = [], probes: string[] = [];
  accounts.list = () => now.accounts;
  let ended = 0;
  const open = async (again?: string) => {
    const h = await ownWorkHost(engine, script, { accounts, clock, plan: (agent) => { starts.push(agent); return now.plan; },
      server: (roles) => ({ factories: taskQueueApi(roles.taskHost()!, () => "owner") }),
      probe: async (a) => { probes.push(a.name); return now.probe?.(); }, ...(again ? { again } : {}) });
    const mine = ++ended;
    close.push(() => { if (mine === ended) h.close(); });
    const events = (agent: string) => (h.roles as any).ledger.events(h.session(agent)) as any[];
    const chat = (agent: string) => events(agent).filter((e) => !e.internal);
    const check = async () => { h.roles.tick(Date.now()); await Bun.sleep(20); await h.still(); };
    return Object.assign(h, {
      now, starts, probes, events, chat,
      failed: (agent: string) => chat(agent).filter((e) => e.kind === "turn.completed" && e.payload.stopReason === "error").map((e) => e.payload),
      /** What the person's page lists as waiting. */
      waiting: async (agent = "orchestrator") => (await h.api("/session/" + h.session(agent) + "/queue")).json.inputs as any[],
      async write(text: string, key: string, agent = "orchestrator") {
        const r = await h.api("/session/" + h.session(agent) + "/message", { method: "POST", body: { text, requestKey: key } });
        await h.still();
        return r;
      },
      /** The Mac's clock moves on in one jump, as after sleep. Then the host's own check runs that often, every 5 seconds. */
      async later(ms: number, ticks = 1) {
        setSystemTime(new Date(Date.now() + ms));
        for (let i = 0; i < ticks; i++) { await check(); setSystemTime(new Date(Date.now() + 5000)); }
      },
      check,
      async card(id: number) { return (await h.api("/factories/" + h.roles.taskHost()!.factory + "/tasks?scope=all")).json.tasks.find((t: any) => t.id === id) as any; },
      restart: async () => { h.stop(); return open(h.home); },
    });
  };
  return open();
}
type H = Awaited<ReturnType<typeof host>>;
const job = (title: string) => ({ request: title, jobs: [{ title, outcome: "Do it.", history: "None.", coordination: "None.", verify: "None.", candidates: [] }] });
const wakeOf = (prompt: string) => Number(/"task":(\d+)/.exec(prompt)?.[1]);

for (const engine of ["claude", "codex"] as Engine[]) {
  const name = engine === "claude" ? "Claude" : "Codex";

  test(name + ": a message waits, says why, and is answered after the reset without another word", async () => {
    const h = await host(engine, async () => "Hello."), resetsAt = Math.round(Date.now() / 1000 + 4 * 60) * 1000;
    h.now.plan = { resetsAt };
    await h.write("Hi there", "k1");
    const text = `Your ${name} plan is used up until ${timeText(resetsAt)}. Your message waits and is answered then. To go on sooner, connect another account in Settings › Accounts.`;
    expect(h.failed("orchestrator")).toMatchObject([{ code: "no_account", error: text, noAccount: { whose: "owner", connect: "another", until: resetsAt, waits: true } }]);
    // It stands in the chat already, and its author can still take it back.
    expect(await h.waiting()).toMatchObject([{ requestKey: "k1", waits: { text, connect: "another", received: true } }]);
    const started = h.starts.length;
    // A second one never reaches the engine, which is known to be empty.
    await h.write("And another", "k2");
    await h.later(M, 5);
    expect(h.starts.length).toBe(started);
    expect(h.chat("orchestrator").filter((e) => e.kind === "message.user").map((e) => e.payload)).toEqual(["Hi there"]);
    const [, second] = await h.waiting();
    expect(second).toMatchObject({ requestKey: "k2", waits: { text } });
    expect(second.waits.received).toBeUndefined();
    expect(h.turns).toEqual([]);
    h.now.plan = undefined;
    await h.later(4 * M, 3);
    expect(h.turns.map((t) => t.typed ?? t.prompt).length).toBe(2);
    expect(h.turns[0]!.prompt).toContain("Hi there");
    expect(h.turns[0]!.prompt).toContain("the plan it ran on was used up. There is room again.");
    expect(h.turns[1]!.prompt).toContain("And another");
    expect(h.chat("orchestrator").filter((e) => e.kind === "message.agent").map((e) => e.payload)).toEqual(["Hello.", "Hello."]);
    expect(await h.waiting()).toEqual([]);
  }, 20_000);

  for (const known of [true, false]) test(name + ": both kinds of waiting message can be taken back, and the agent hears so in " + (known ? "a conversation that goes on" : "a new one"), async () => {
    const h = await host(engine, async () => "Hello."), resetsAt = Date.now() + 4 * M;
    if (known) await h.write("Hi", "k0");
    h.turns.length = 0;
    h.now.plan = { resetsAt };
    await h.write("In the chat", "k1");
    await h.write("Not in the chat yet", "k2");
    const back = (key: string) => h.api("/session/" + h.session("orchestrator") + "/queue/" + key, { method: "DELETE" });
    expect([(await back("k1")).status, (await back("k2")).status, (await back("k2")).status]).toEqual([200, 200, 404]);
    expect(h.events("orchestrator").filter((e) => e.kind === "message.dropped").map((e) => [e.payload.requestKey, e.payload.reason])).toEqual([["k1", "removed"], ["k2", "removed"]]);
    h.now.plan = undefined;
    await h.later(5 * M, 3);
    expect(h.turns).toEqual([]);
    expect(await h.waiting()).toEqual([]);
    for (const [text, key] of [["Next", "k3"], ["And then", "k4"]] as const) await h.write(text, key);
    const [next, then] = h.turns.map((t) => t.prompt);
    const said = `This message was taken back by its author before you were done with it. Don't act on it: ["user","owner","In the chat"]`;
    expect(next!.split(said).length).toBe(2);
    expect(next!.replace(said, "")).not.toContain("In the chat");
    expect(next).not.toContain("Not in the chat yet");
    expect(then).not.toContain("In the chat");
  }, 20_000);

  test(name + ": without a time for the full window LM says so, looks again without a model, and then goes on", async () => {
    const h = await host(engine, async () => "Hello."), week = Date.now() + 5 * 24 * H;
    h.now.plan = { figures: [{ usedPercent: 41, resetsAt: week }] };
    h.now.probe = async () => ({ used: 100 });
    await h.write("Hi", "k1");
    expect(h.failed("orchestrator")[0]).toMatchObject({ error: `Your ${name} plan is used up. ${name} didn't say when it has room again. Your message waits, and LM looks again every few minutes. To go on sooner, connect another account in Settings › Accounts.` });
    expect(h.failed("orchestrator")[0].noAccount.until).toBeUndefined();
    const started = h.starts.length;
    await h.later(2 * M, 2);
    expect([h.starts.length, h.probes]).toEqual([started, []]);
    await h.later(4 * M, 2);
    // Codex is asked for its figures. A Claude account without a readable usage can only be tried: a refusal costs nothing.
    if (engine === "codex") expect([h.starts.length, h.probes, h.failed("orchestrator").length]).toEqual([started, ["mine"], 1]);
    expect(h.turns).toEqual([]);
    h.now.plan = undefined;
    h.now.probe = async () => ({ used: 3 });
    await h.later(6 * M, 2);
    expect(h.turns.length).toBe(1);
    expect(h.chat("orchestrator").filter((e) => e.kind === "message.agent").map((e) => e.payload)).toEqual(["Hello."]);
  }, 20_000);

  for (const how of ["", " Also after a restart, on a Mac that slept through the reset."]) test(name + ": a job that loses its plan in the middle is finished after the reset, and whoever ordered it hears so." + how, async () => {
    const resetsAt = Math.round(Date.now() / 1000 + 4 * 60) * 1000;
    let h: H, lost = false;
    const script: Script = async (t, { call, limit }) => {
      if (t.agent === "orchestrator") { if (!/queueWake/.test(t.prompt)) await call("factory_dispatch", job("Write the page")); return; }
      const task = wakeOf(t.prompt);
      if (lost) { await call("factory_task_update", { task, status: "done", result: "The page is written." }); return; }
      await call("factory_task_update", { task, status: "in_progress", ownerText: "I'm writing the page now." });
      lost = true;
      h.now.plan = { resetsAt };
      limit({ resetsAt });
    };
    h = await host(engine, script);
    await h.write("Write the page, please", "k1");
    const [task] = h.queue().list({ scope: "open" });
    // It waits. It is not blocked, has not failed, and nobody has to do anything.
    expect(task).toMatchObject({ title: "Write the page", status: "in_progress", blocker: null });
    const text = `Your ${name} plan is used up until ${timeText(resetsAt)}. The work goes on by itself then. To go on sooner, connect another account in Settings › Accounts.`;
    expect((await h.card(task!.id)).message).toMatchObject({ state: "waiting", headline: "You don't need to do anything", text, line: `Your ${name} plan is used up until ${timeText(resetsAt)}.`, connect: "another" });
    expect(JSON.stringify(h.queue().detail(task!.id).activity)).not.toMatch(/Codex|Claude|idle/);
    const started = h.starts.length;
    if (how) { h = await h.restart(); await h.check(); } else await h.later(M, 5);
    expect(h.starts.length).toBe(started);
    h.now.plan = undefined;
    await h.later(8 * H, 6);
    await h.idle();
    expect(h.queue().get(task!.id)).toMatchObject({ status: "done" });
    const again = h.turns.filter((t) => t.agent !== "orchestrator").at(-1)!;
    expect(again.prompt).toContain("Your last turn stopped in the middle because the plan it ran on was used up. There is room again. Go on with it now. First check what it already did");
    // Before, this news got lost for good.
    expect(h.turns.filter((t) => t.agent === "orchestrator" && t.prompt.includes('"task":' + task!.id)).length).toBeGreaterThan(0);
    expect(h.failures).toEqual([]);
  }, 30_000);

  test(name + ": a new account ends the wait before the reset, and without any account LM says that one is missing", async () => {
    const h = await host(engine, async () => "Hello."), mine = h.now.accounts;
    h.now.accounts = [];
    await h.write("Hi", "k1");
    // Nothing was started, so the message isn't in the chat yet.
    expect([h.starts, h.chat("orchestrator")]).toEqual([[], []]);
    expect((await h.waiting())[0].waits).toMatchObject({ connect: "first",
      text: "No Claude or Codex account is connected yet, and agents need one to work. Connect one in Settings › Accounts. Your message waits and is answered then." });
    h.now.accounts = mine;
    await h.later(11_000, 2);
    expect(h.turns.length).toBe(1);
    expect(h.turns[0]!.prompt).toContain("Hi");
  }, 20_000);
}

test("a message that waited more than a day is sent only when its author says so", async () => {
  const h = await host("codex", async () => "Hello."), resetsAt = Date.now() + 50 * H;
  h.now.plan = { resetsAt };
  await h.write("What's the weather?", "k1");
  await h.write("And tomorrow?", "k2");
  expect((await h.waiting()).map((i) => i.waits.text)).toEqual(Array(2).fill(`Your Codex plan is used up until ${timeText(resetsAt)}. Your message waits. That is more than a day, so LM asks you then before it sends it. To go on sooner, connect another account in Settings › Accounts.`));
  h.now.plan = undefined;
  await h.later(51 * H, 4);
  expect(h.turns).toEqual([]);
  const waits = (await h.waiting()).map((i) => i.waits);
  expect(waits).toMatchObject([{ ready: true, received: true }, { ready: true }]);
  expect(waits[0].text).toStartWith("There is room again. This message has waited since ");
  const send = (key: string) => h.api("/session/" + h.session("orchestrator") + "/queue/" + key + "/send", { method: "POST" });
  expect((await send("k2")).status).toBe(202);
  await h.still();
  expect(h.turns.map((t) => /And tomorrow/.test(t.prompt))).toEqual([true]);
  // The other one still waits, also after a restart.
  const again = await h.restart();
  await again.later(M, 3);
  expect((await again.waiting()).map((i) => [i.requestKey, i.waits.ready])).toEqual([["k1", true]]);
  expect((await again.write("Something new", "k3")).status).toBe(202);
  expect(again.turns.map((t) => /Something new/.test(t.prompt))).toEqual([true]);
}, 30_000);

const ENGINEERS = ["ada", "ben", "cleo"];
/** Three agents that finish what they get. */
const team = (engine: Engine) => host(engine, async (t, { call }) => {
  if (t.agent !== "orchestrator") await call("factory_task_update", { task: wakeOf(t.prompt), status: "done", result: "Done." });
  else if (t.prompt.includes("Hire them")) for (const id of ENGINEERS) await call("factory_spawn", { id, name: id, instructions: "Do your jobs.", role: "engineer" });
}).then(async (h) => { await h.write("Hire them", "hire"); await h.idle(); h.starts.length = 0; return h; });

test("after the reset the most urgent job starts first, and never all in the same moment", async () => {
  const h = await team("codex"), resetsAt = Date.now() + 4 * M, agents = ENGINEERS;
  h.now.plan = { resetsAt };
  const { queue } = h.roles.taskHost()!, ids: Record<string, number> = {};
  for (const [i, urgency] of (["low", "normal", "urgent"] as const).entries()) {
    const { task } = queue.create({ kind: "user", id: "owner" }, { text: "Job " + urgency, title: "The " + urgency + " job", assignee: agents[i]!, urgency, source: "api", deliver: true });
    ids[urgency] = task.id;
    h.roles.taskHost()!.deliver(task.id);
    await h.still();
  }
  // Only the first found out by a start. The others stood still at once.
  expect(h.starts.length).toBe(1);
  for (const id of Object.values(ids)) expect((await h.card(id)).message.state).toBe("waiting");
  h.now.plan = undefined;
  const done: string[][] = [];
  setSystemTime(new Date(resetsAt + 1000));
  for (let i = 0; i < 5; i++) {
    await h.check();
    done.push(Object.entries(ids).filter(([, id]) => queue.get(id).status === "done").map(([u]) => u));
  }
  expect(done[0]).toEqual(["urgent"]);
  expect([...done[1]!].sort()).toEqual(["normal", "urgent"]);
  expect(done.at(-1)!.length).toBe(3);
}, 30_000);

test("if the plan is empty again at the first start, the others never start", async () => {
  const h = await team("claude"), resetsAt = Date.now() + 4 * M, agents = ENGINEERS;
  h.now.plan = { resetsAt };
  for (const [i, agent] of agents.entries()) await h.write("Hi " + i, "k" + i, agent);
  expect(h.starts.length).toBe(1);
  h.now.plan = { resetsAt: resetsAt + 5 * H };
  await h.later(5 * M, 5);
  expect(h.starts.length).toBe(2);
  expect((await h.waiting(agents[2])).at(0).waits.text).toContain(timeText(Math.round((resetsAt + 5 * H) / 1000) * 1000));
}, 20_000);

test("two accounts, one of them empty: the other takes over as before, and nothing waits", async () => {
  const h = await host("codex", async () => "Hello.");
  h.now.accounts = [{ provider: "codex", name: "mine", tags: [] }, { provider: "codex", name: "second", tags: [] }];
  let first = true;
  Object.defineProperty(h.now, "plan", { get() { const p = first ? { resetsAt: Date.now() + 4 * M } : undefined; first = false; return p; } });
  await h.write("Hi", "k1");
  expect(h.chat("orchestrator").filter((e) => e.kind === "message.agent").map((e) => e.payload)).toEqual(["Hello."]);
  expect([await h.waiting(), h.failed("orchestrator")]).toEqual([[], []]);
}, 20_000);

for (const first of [false, true]) test("the owner's yes counts once and for its step, also when " + (first ? "its own turn finds the plan empty" : "the plan was known to be empty and LM restarts"), async () => {
  const STEP = { action: "Publish the page", changes: "Everybody can read it", canUndo: false }, resetsAt = Date.now() + 4 * M;
  const steps: string[] = [];
  let h: H, task = 0;
  h = await host("claude", async (t, { call }) => {
    if (t.agent === "orchestrator") { if (/Write the page/.test(t.typed ?? t.prompt) && !task) await call("factory_dispatch", job("Write the page")); return; }
    task ||= wakeOf(t.prompt);
    if (!t.prompt.includes('"ownerAnswer"')) {
      if (steps.length || h.queue().openAsk(task)) return;
      await call("factory_ask_owner", { task, ...STEP, request: "one" });
      return;
    }
    steps.push(/"decision":"(\w+)"/.exec(t.prompt)![1]!);
    await call("factory_task_update", { task, status: "done", result: "It is public." });
  });
  await h.write("Write the page", "k1");
  await h.until("the ask", () => !!task && !!h.queue().openAsk(task));
  await h.still();
  h.now.plan = { resetsAt };
  if (!first) await h.write("Hi", "k2");
  const ask = h.queue().openAsk(task)!, started = h.starts.length;
  h.queue().answerAsk({ kind: "user", id: "owner" }, task, ask.id, { answer: "Approve", via: "queue" });
  await h.later(M, 3);
  expect(h.starts.length).toBe(started + (first ? 1 : 0));
  expect(steps).toEqual([]);
  expect((await h.card(task)).message).toMatchObject({ state: "waiting", text: expect.stringContaining("The work goes on by itself then.") });
  if (!first) h = await h.restart();
  h.now.plan = undefined;
  await h.later(5 * M, 6);
  await h.idle();
  expect(steps).toEqual(["approved"]);
  expect(h.queue().get(task)).toMatchObject({ status: "done", needsOwner: false });
  await h.later(M, 5);
  expect(steps.length).toBe(1);
  // Nobody was asked again.
  expect(h.queue().detail(task).activity.filter((a: any) => a.kind === "ask").length).toBeLessThanOrEqual(1);
}, 30_000);

for (const how of ["an own turn", "a running turn"]) test("a result that the Orchestrator should have heard in " + how + " reaches it after the reset", async () => {
  const resetsAt = Date.now() + 4 * M;
  let h: H, busy = "", joined = () => {};
  const both = new Promise<void>((r) => { joined = r; });
  h = await host("codex", async (t, { call, limit }) => {
    if (t.agent === "orchestrator") {
      if (/Write the page/.test(t.prompt) && !busy) {
        await call("factory_dispatch", job("Write the page"));
        busy = "ordered";
        if (how === "a running turn") { await both; await Bun.sleep(100); h.now.plan = { resetsAt }; limit({ resetsAt }); }
      }
      return;
    }
    await call("factory_task_update", { task: wakeOf(t.prompt), status: "done", result: "The page is written." });
    if (how === "an own turn") h.now.plan = { resetsAt }; else joined();
  });
  await h.write("Write the page", "k1");
  const [task] = h.queue().list({ scope: "all" });
  expect(task!.status).toBe("done");
  // The last wake in a prompt is that turn's. Earlier ones are its history.
  const heard = () => h.turns.filter((t) => t.agent === "orchestrator").flatMap((t) => [...t.prompt.matchAll(/\{"queueWake":\{"task":\d+[^{}]*"reason":"(\w+)"/g)].slice(-1).map((m) => m[1])), before = heard();
  h.now.plan = undefined;
  await h.later(5 * M, 6);
  await h.idle();
  // "untold": this stand-in says nothing to the person, so LM asks it about that once (task 1433).
  expect([before, heard().filter((why) => why !== "untold").length, heard().filter((why) => why === "untold").length]).toEqual([[], 1, 1]);
  // Nothing in the person's chat says that something failed.
  expect(h.chat("orchestrator").filter((e) => e.kind === "turn.completed" && e.payload.stopReason === "error" && e.payload.code !== "no_account")).toEqual([]);
}, 30_000);
