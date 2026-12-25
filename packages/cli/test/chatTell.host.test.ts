// Task 1433: what an Orchestrator tells the person of its chat, in a turn that no person started, shows in that chat. The
// real host with stand-in accounts (chatsHost.ts). Each chat is read as an app reads it, from the socket.
import { afterEach, expect, test } from "bun:test";
import { chatOf, cleanup, host, KABIR, next, three, type Host, type Script } from "./chatsHost";
import { turnFacts } from "./turnTask";

afterEach(cleanup);

/** The last wake in the prompt is this turn's. Earlier ones are its history. */
const reason = (prompt: string) => [...prompt.matchAll(/"queueWake":\{[^{}]*"reason":"([^"]*)"/g)].at(-1)?.[1];
type Facts = [agent: string, reason: string | undefined, chat: string | undefined, waiting: boolean];
/** Closed until the person's own turn is over: a result that comes earlier joins it, and there every word shows. */
let turnOver = Promise.withResolvers<void>();
/** The Orchestrator orders one job per message. `after` is its turn when a wake comes. */
const team = (after: Script, facts: Facts[] = []): Script => async (agent, t, call) => {
  const f = turnFacts(t), why = t.wake ? reason(t.prompt) : undefined;
  facts.push([agent, why, f.chat, !!f.waiting]);
  if (agent.startsWith("orchestrator")) {
    if (t.wake) return after(agent, t, call);
    const order = [...t.prompt.matchAll(/ORDER (\w+)/g)].at(-1);
    if (order) await call("factory_send", { to: "backend-lead", kind: "assign", title: "Do the job " + order[1], text: "Do the job " + order[1] + ".", request: "order-" + order[1] });
    return;
  }
  await turnOver.promise;
  await call("factory_task_update", { task: f.task, status: "done", result: "RESULT" });
};
/** chat_tell answers in words, not JSON. */
const tell = (t: Parameters<Script>[1], text: string) => t.call({ id: crypto.randomUUID(), tool: "chat_tell", input: { text } });
const seen = async (h: Host, token: string, person?: string) => (await h.chat(token, chatOf(h, person))).map((f) => JSON.parse(f)).filter((f) => f.type === "event").map((f) => f.event);
const said = (events: any[]) => events.filter((e) => e.kind.startsWith("message.") || e.payload?.error).map((e) => e.payload?.error ?? e.payload);
/** What an app that is open the whole time gets. */
const live = (h: Host, token: string, session: string) => {
  const events: any[] = [], ws = new WebSocket(h.url.replace("http:", "ws:") + "/session/" + session + "/events", { headers: { authorization: "Bearer " + token } } as any);
  ws.onmessage = (m) => { const f = JSON.parse(String(m.data)); if (f.type === "event") events.push(f.event); };
  return new Promise<{ events: any[]; close(): void }>((done) => { ws.onopen = () => done({ events, close: () => ws.close() }); });
};
const order = async (h: Host, token: string, text: string, person?: string) => {
  turnOver = Promise.withResolvers<void>();
  await h.say(token, chatOf(h, person), text);
  await h.until("the end of the person's turn", () => h.ledger.last(chatOf(h, person), "turn.completed"));
  turnOver.resolve();
  await settle(h);
};
const settle = async (h: Host) => { for (let i = 0; i < 4; i++) { h.roles.tick(Date.now()); await h.idle(); } };

test("the report about a finished job shows in the chat, live, after a reload and after a restart, and nothing else of that turn does", async () => {
  const facts: Facts[] = [];
  let told = false;
  const h = await host(team(async (_, t) => { if (!told) { told = true; expect(await tell(t, "Done: the job is finished.")).toContain("in the chat now"); } }, facts));
  const open = await live(h, h.O, chatOf(h));
  await order(h, h.O, "ORDER a");
  const now = await seen(h, h.O);
  // The stand-in ends every turn with "done". Only the one that answers the person shows.
  expect(said(now)).toEqual(["ORDER a", "done", "Done: the job is finished."]);
  // An app would show "Thinking…" until it sees the end of that turn.
  expect(now.at(-1).kind).toBe("turn.completed");
  expect(now.filter((e) => e.kind.startsWith("ext.queue.") || JSON.stringify(e).includes("chat_tell"))).toEqual([]);
  expect(now.find((e) => e.payload === "Done: the job is finished.")).toMatchObject({ kind: "message.agent", author: { kind: "agent", id: "orchestrator" } });
  open.close();
  expect(open.events.map((e) => e.id)).toEqual(now.map((e) => e.id));
  // Each agent knew whether the person sees its words, and the Orchestrator that they wait. LM asked nothing.
  expect(facts).toContainEqual(["orchestrator", undefined, undefined, false]);
  expect(facts).toContainEqual(["backend-lead", "assigned", "hidden", false]);
  const wakes = facts.filter(([a, why]) => a === "orchestrator" && why);
  expect(wakes[0]).toEqual(["orchestrator", wakes[0]![1], "hidden", true]);
  expect(wakes.some(([, why]) => why === "untold")).toBe(false);
  expect(h.errors).toEqual([]);
  const r = await next(h, team(async () => {}));
  expect(said(await seen(r, r.O))).toEqual(["ORDER a", "done", "Done: the job is finished."]);
});

test("a turn with nothing to say leaves no trace, and LM asks once about a job that a person ordered", async () => {
  const why: (string | undefined)[] = [];
  const h = await host(team(async (_, t) => { why.push(reason(t.prompt)); }));
  await order(h, h.O, "ORDER a");
  expect(why.filter((w) => w === "untold")).toEqual(["untold"]);
  expect(said(await seen(h, h.O))).toEqual(["ORDER a", "done"]);
  // Work that nobody ordered in the chat is never asked about.
  h.factory.notify("backend-lead", h.queue.create({ kind: "agent", id: "backend-lead" }, { text: "Noticed", assignee: "orchestrator", source: "agent" }));
  await settle(h);
  expect(why.filter((w) => w === "untold")).toHaveLength(1);
  expect(h.queue.awaited("orchestrator")).toEqual([]);
});

for (const killed of [false, true])
  test("LM's question comes once per job, also after the host " + (killed ? "is killed" : "stops") + " and starts again", async () => {
    const why: (string | undefined)[] = [], quiet = team(async (_, t) => { why.push(reason(t.prompt)); });
    const asked = () => why.filter((w) => w === "untold").length;
    let h = await host(quiet);
    await order(h, h.O, "ORDER a");
    expect(asked()).toBe(1);
    h = await next(h, quiet, killed);
    await settle(h);
    expect(asked()).toBe(1);
    // The next job has a question of its own.
    turnOver = Promise.withResolvers<void>();
    await h.say(h.O, chatOf(h), "ORDER b");
    await h.until("the end of the person's second turn", () => said(h.ledger.events(chatOf(h)).filter((e) => !e.internal)).filter((x) => x === "done").length === 2);
    turnOver.resolve();
    await settle(h);
    expect(asked()).toBe(2);
    expect(said(await seen(h, h.O))).toEqual(["ORDER a", "done", "ORDER b", "done"]);
  });

test("LM's one question gets the report into the chat", async () => {
  const h = await host(team(async (_, t) => { if (reason(t.prompt) === "untold") await tell(t, "It is finished."); }));
  await order(h, h.O, "ORDER a");
  expect(said(await seen(h, h.O))).toEqual(["ORDER a", "done", "It is finished."]);
});

test("a teammate's report is in the teammate's chat only", async () => {
  const h = await host(team(async (agent, t) => { await tell(t, "Finished for " + agent); }));
  const { kabir } = await three(h);
  await order(h, kabir, "ORDER b", KABIR);
  expect(said(await seen(h, kabir, KABIR))).toContain("Finished for orchestrator-kabir-singh");
  expect(said(await seen(h, h.O))).toEqual([]);
  expect(h.roles.forSession(h.roles.sessions.get("backend-lead")!)!.tools.some((t) => t.spec.name === "chat_tell")).toBe(false);
});

test("the owner's report reaches no teammate, and none of a teammate's chat goes into the owner's", async () => {
  const h = await host(team(async (agent, t) => { if (reason(t.prompt) !== "untold") await tell(t, "Finished for " + agent); }));
  const { kabir, riya } = await three(h);
  await order(h, h.O, "ORDER a");
  await order(h, kabir, "ORDER b", KABIR);
  expect(said(await seen(h, h.O))).toEqual(["ORDER a", "done", "Finished for orchestrator"]);
  expect(said(await seen(h, kabir, KABIR))).toEqual(["ORDER b", "done", "Finished for orchestrator-kabir-singh"]);
  // Nobody else opens the owner's chat (task 1336), so nobody else gets a report there. A teammate's own chat has none of it.
  for (const token of [kabir, riya]) {
    await expect(h.chat(token, chatOf(h))).rejects.toThrow("no chat");
    expect((await h.http(token, "GET", "/session/" + chatOf(h) + "/events")).status).toBe(403);
  }
});

for (const [whose, creator] of [["another agent", undefined], ["a teammate", KABIR]] as const)
  test("a person hears how a finished job ended that they had opened again in their chat, also if " + whose + " had created it", async () => {
    let task = 0;
    turnOver = Promise.withResolvers<void>();
    const h = await host(async (agent, t, call) => {
      const said = t.prompt.split("\n").at(-1)!;
      if (agent === "backend-lead") {
        await turnOver.promise;
        await call("factory_task_update", { task: turnFacts(t).task, status: "done", result: "RESULT" });
      } else if (!agent.startsWith("orchestrator")) return;
      else if (t.wake) await tell(t, "Told by " + agent);
      else if (said.includes("ORDER")) ({ id: task } = (await call("factory_task_create", { title: "Do the job", text: "Do it.", assignee: "backend-lead", request: "job" })).task);
      else if (said.includes("AGAIN")) await call("factory_task_update", { task, status: "queued", note: "Again, please." });
    });
    const { kabir } = await three(h);
    if (creator) await order(h, kabir, "ORDER", creator);
    else {
      const by = { kind: "agent" as const, id: "frontend-lead" };
      ({ id: task } = h.queue.create(by, { title: "Do the job", text: "Do it.", assignee: "backend-lead", source: "agent" }).task);
      h.queue.update({ kind: "agent", id: "backend-lead" }, task, { status: "done", result: "FIRST" });
    }
    const theirs = creator ? said(await seen(h, kabir, creator)) : [], before = h.runs.length;
    await order(h, h.O, "AGAIN");
    expect(h.queue.get(task).status).toBe("done");
    expect(said(await seen(h, h.O))).toEqual(["AGAIN", "done", "Told by orchestrator"]);
    expect(h.queue.awaited("orchestrator")).toEqual([]);
    // Nothing in the owner's chat runs on a teammate's account.
    expect(h.runs.slice(before).filter((r) => r.agent === "orchestrator").map((r) => r.account)).toEqual(["owner-codex", "owner-codex"]);
    if (creator) expect(said(await seen(h, kabir, creator)).slice(0, theirs.length)).toEqual(theirs);
    expect(h.errors).toEqual([]);
  });

test("a person who waits sees that the turn about their job failed", async () => {
  const h = await host(team(async () => { throw new Error("The model is gone"); }));
  await order(h, h.O, "ORDER a");
  const now = await seen(h, h.O), failures = now.filter((e) => e.payload?.error);
  expect(failures.map((e) => [e.kind, e.payload.stopReason, e.payload.error])).toEqual([["turn.completed", "error",
    "“Do the job a” has ended, but the Orchestrator's turn about it failed, so it can't tell you more here. Its card in the Queue has the result."]]);
  expect(said(now).slice(0, 2)).toEqual(["ORDER a", "done"]);
});

test("in a turn whose words show anyway, chat_tell sends nothing", async () => {
  const answers: string[] = [];
  const h = await host(async (_, t) => { answers.push(await tell(t, "Twice?")); });
  await h.say(h.O, chatOf(h), "Hello");
  await settle(h);
  expect(answers).toEqual(["Not sent: the person sees what you write in this turn. Say it in your reply."]);
  expect(said(await seen(h, h.O))).toEqual(["Hello", "done"]);
});

test("what a person writes while the Orchestrator is in a turn they don't see gets a turn of its own, and they see all of that one", async () => {
  const facts: Facts[] = [], inTurn = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
  const h = await host(team(async (_, t, call) => {
    inTurn.resolve();
    await written.promise;
    // A message that could join this turn would do so here.
    await call("factory_tasks", {});
    t.text("REMARK");
  }, facts));
  turnOver = Promise.withResolvers<void>();
  await h.say(h.O, chatOf(h), "ORDER a");
  await h.until("the end of the person's turn", () => h.ledger.last(chatOf(h), "turn.completed"));
  turnOver.resolve();
  await inTurn.promise;
  expect((await h.say(h.O, chatOf(h), "How is it going?")).json).toMatchObject({ queued: true });
  written.resolve();
  await settle(h);
  const now = said(await seen(h, h.O));
  expect(now).toEqual(["ORDER a", "done", "How is it going?", "done"]);
  expect(facts.filter(([a, why]) => a === "orchestrator" && !why).map(([, , chat]) => chat)).toEqual([undefined, undefined]);
});

test("what the owner writes to a worker in a turn they don't see joins it, and they see what the worker writes from then on", async () => {
  const inTurn = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
  const h = await host(async (agent, t, call) => {
    const f = turnFacts(t);
    if (agent === "orchestrator" && !t.wake) await call("factory_send", { to: "backend-lead", kind: "assign", title: "Do the job", text: "Do the job.", request: "order" });
    if (agent !== "backend-lead") return;
    expect(f.chat).toBe("hidden");
    t.text("BEFORE");
    inTurn.resolve();
    await written.promise;
    await call("factory_task_update", { task: f.task, status: "done", result: "RESULT" });
    t.text("AFTER");
  });
  const worker = h.roles.sessions.get("backend-lead")!;
  await h.say(h.O, chatOf(h), "Go");
  await inTurn.promise;
  expect((await h.say(h.O, worker, "Which colour?")).json).toMatchObject({ steered: true });
  written.resolve();
  await settle(h);
  const events = (await h.chat(h.O, worker)).map((f) => JSON.parse(f)).filter((f) => f.type === "event").map((f) => f.event);
  expect(said(events).join(" ")).toMatch(/^Which colour\? .*AFTER/);
  expect(said(events).join(" ")).not.toContain("BEFORE");
  expect(events.at(-1).kind).toBe("turn.completed");
});
