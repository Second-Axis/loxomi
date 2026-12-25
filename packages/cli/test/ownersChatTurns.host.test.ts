// Task 1336: nothing that a teammate started runs in the owner's chat with the Orchestrator, and none of its text goes to
// an account that the owner didn't connect. The two hold on their own: every way in is tried with both, and once more with
// the first one switched off. The real host with stand-in accounts (chatsHost.ts). What counts is what an engine is given.
import { afterEach, expect, test } from "bun:test";
import { Ledger, NO_ACCOUNT, QUEUE_WAKE, type Attempt, type LedgerEvent, type Pool } from "@secondaxis/core";
import { OWNERS_CHAT } from "@secondaxis/server";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chatOf, cleanup, host, KABIR, next, RIYA, three, type Call, type Host } from "./chatsHost";

afterEach(cleanup);

const SECRET = "The blue folder stays between us", WORKER = "backend-lead", LEAD = "orchestrator";
type Person = { id: string; token: string };
/** A teammate and an admin, after the owner has said something in their own chat. */
async function people(h: Host): Promise<Person[]> {
  const { kabir, riya } = await three(h);
  expect((await h.http(h.O, "PUT", h.base + "/members/" + RIYA, { role: "admin" })).status).toBe(200);
  expect((await h.say(h.O, chatOf(h), SECRET)).status).toBe(202);
  await h.idle();
  return [{ id: KABIR, token: kabir }, { id: RIYA, token: riya }];
}
const settle = async (h: Host, ...after: number[]) => { for (const ms of [0, ...after, 0]) { h.roles.tick(Date.now() + ms); await h.idle(); } };
const wakesOf = (h: Host, session: string) => h.ledger.events(session).filter((e) => e.kind === QUEUE_WAKE).map((e) => e.payload as { task: number; reason: string });

/** A job as older versions of LM left it: from the owner's Orchestrator, but for this person. */
function left(h: Host, who: string, title: string, more: { assignee?: string; parent?: number } = {}) {
  const change = h.queue.create({ kind: "agent", id: LEAD }, { title, text: title + ".", assignee: WORKER, source: "agent", ...more });
  h.queue.stampInitiator(change.task.id, { kind: "user", id: who }, h.factory.definition.id);
  return change;
}
const start = (h: Host, change: ReturnType<typeof left>) => { h.factory.notify(LEAD, change); };

/** What the worker does with a job, by its title, and with a message to it, by its last word. */
const JOBS: Record<string, (call: Call, task: number) => Promise<unknown>> = {
  Publish: (call) => call("publish", { to: "example.test" }),
  Block: (call, task) => call("factory_task_update", { task, status: "blocked", note: "Which colour?" }),
  Finish: (call, task) => call("factory_task_update", { task, status: "done", result: "It is done" }),
  Review: (call, task) => call("factory_task_update", { task, status: "in_review", note: "Look at it" }),
  Drop: (call, task) => call("factory_task_update", { task, status: "cancelled", note: "No longer needed" }),
  Ask: (call, task) => call("factory_ask_owner", { task, action: "Publish it", changes: "Everybody can read it", canUndo: true, request: "ask" + task }),
};
let said = 0;
const script = (find: (agent: string) => unknown) => async (agent: string, t: Attempt, call: Call) => {
  const word = /\b(TELL|GIVE|HAND|FOUND|NAME)\b/.exec(t.prompt.trimEnd().split("\n").at(-1)!)?.[1], request = "r" + ++said;
  if (word === "TELL") await call("factory_send", { to: LEAD, kind: "message", text: "A word for you", direct: true, request });
  if (word === "GIVE") await call("factory_task_create", { title: "Look into the slow page", text: "It takes a minute.", assignee: LEAD, request, ownerText: "A slow page." });
  if (word === "HAND") await call("factory_send", { to: LEAD, kind: "assign", title: "Look into the login", text: "It fails.", request, ownerText: "A login that fails." });
  if (word === "FOUND") find(agent);
  if (word === "NAME") await call("factory_board_write", { action: "post", title: "A slow page", text: "@" + LEAD + " it takes a minute." });
  if (agent !== WORKER || word) return;
  const task = (await call("factory_tasks", { mine: true })).find((x: any) => x.assignee === WORKER && x.status === "queued" && JOBS[x.title]);
  if (task) await JOBS[task.title]!(call, task.id);
};

/** Every way something can reach the owner's chat, with the reason their own Orchestrator is then woken for. */
const WAYS: Record<string, { reason: RegExp; go(h: Host, who: Person): unknown; later?: number[] }> = {
  "a worker's message": { reason: /message/, go: (h, who) => h.say(who.token, h.roles.sessions.get(WORKER)!, "TELL") },
  "a task that a worker gives": { reason: /assigned/, go: (h, who) => h.say(who.token, h.roles.sessions.get(WORKER)!, "GIVE") },
  "an assignment that a worker sends": { reason: /assigned/, go: (h, who) => h.say(who.token, h.roles.sessions.get(WORKER)!, "HAND") },
  "a problem that a worker found": { reason: /assigned/, go: (h, who) => h.say(who.token, h.roles.sessions.get(WORKER)!, "FOUND") },
  "a name on the message board": { reason: /mention/, go: (h, who) => h.say(who.token, h.roles.sessions.get(WORKER)!, "NAME") },
  "a call that waits for the owner": { reason: /approval_waiting/, later: [121_000], go: async (h, who) => {
    expect((await h.http(who.token, "POST", h.base + "/tasks", { request: "Publish it.", title: "Publish", assignee: WORKER, requestKey: "p" })).status).toBe(201);
    await h.until("the approval", () => h.queue.approvals.open().length);
    h.roles.tick(Date.now() + 121_000);
    await h.until("the wake", () => h.queue.approvals.untold(Date.now() + 121_000).length === 0);
    await Bun.sleep(50);
    for (const a of h.server.liveApprovals({ kind: "user", id: "owner" })) h.server.resolveApproval(a.id, { kind: "user", id: "owner" }, "denied", "once");
  } },
  "a question to the owner": { reason: /owner_ask/, go: (h, who) => start(h, left(h, who.id, "Ask")) },
  "a blocked job": { reason: /blocked/, go: (h, who) => start(h, left(h, who.id, "Block")) },
  "a result": { reason: /result|done/, go: (h, who) => start(h, left(h, who.id, "Finish")) },
  "a job to look at": { reason: /in_review/, go: (h, who) => start(h, left(h, who.id, "Review")) },
  "a job that was dropped": { reason: /cancelled/, go: (h, who) => start(h, left(h, who.id, "Drop")) },
  "a part of a larger job that is done": { reason: /dependency_done|result|done/, go: (h, who) => {
    const whole = left(h, who.id, "The whole", { assignee: LEAD }).task.id;
    start(h, left(h, who.id, "Finish", { parent: whole }));
  } },
  "a job that stands still": { reason: /blocked|stuck/, later: [120_000, 3600_000, 7200_000], go: (h, who) => start(h, left(h, who.id, "Say nothing")) },
  "a wait that is over": { reason: /wait_over/, go: (h, who) => {
    const other = left(h, who.id, "The other").task.id, waits = left(h, who.id, "This one waits", { assignee: LEAD }).task.id;
    h.queue.update({ kind: "agent", id: LEAD }, waits, { status: "blocked", note: "Waits", waitingFor: [other] });
    h.queue.update({ kind: "system", id: "loxomi" }, other, { status: "done", result: "Done" });
  } },
  "LM's question whether the person knows": { reason: /untold/, go: (h, who) => {
    const { task } = left(h, who.id, "Ordered long ago");
    h.factory.askToTell(LEAD, task.id);
  } },
  "what the person writes on a task": { reason: /message/, go: async (h, who) => {
    const { task } = left(h, who.id, "An old one", { assignee: LEAD });
    expect((await h.http(who.token, "POST", h.base + "/tasks/" + task.id + "/messages", { text: "Any news?", requestKey: "m" })).status).toBe(201);
  } },
  "a job that an older LM had queued": { reason: /assigned/, go: (h, who) => {
    const { task } = left(h, who.id, "Queued before", { assignee: LEAD });
    (h.roles as any).push(LEAD, { kind: "user", id: who.id }, "Queued before.", { delivery: "task:" + task.id });
    (h.roles as any).drain(LEAD);
  } },
  "a notice that an older LM had written": { reason: /message/, go: (h, who) => {
    const { task } = left(h, who.id, "Noticed before", { assignee: "frontend-lead" }), db = (h.factory as any).db;
    db.run("INSERT INTO events(sender,recipient,kind,task,text,reason,initiator) VALUES(?,?,'message',?,'A notice','message',?)",
      [WORKER, LEAD, task.id, JSON.stringify({ kind: "user", id: who.id })]);
  } },
};

/** Nothing of the owner's chat went to anybody else's account, and nobody else's turn ran there. */
function closed(h: Host, since: { runs: number; chat: number }) {
  const ownersRuns = h.runs.filter((r) => r.agent === LEAD);
  expect(ownersRuns.map((r) => [r.author, r.account]).filter(([who, account]) => who !== "owner" || account !== "owner-codex")).toEqual([]);
  expect(h.runs.filter((r) => r.account !== "owner-codex" && (r.prompt + r.instructions).includes(SECRET)).map((r) => [r.agent, r.account])).toEqual([]);
  return h.ledger.events(chatOf(h)).slice(since.chat);
}

for (const engine of ["codex", "claude"] as const) for (const rule of [true, false])
  for (const [way, { reason, go, later = [] }] of Object.entries(WAYS))
    test(`${engine}, ${rule ? "" : "only the lock, "}${way}: it stays out of the owner's chat`, async () => {
      const h: Host = await host(script((agent) => h.factory.notify(agent, h.factory.report(agent, { key: "slow-" + ++said, title: "Make the tests fast", text: "They take an hour." }).change!)),
        undefined, undefined, undefined, { engine });
      const all = await people(h);
      // The first rule switched off, as if a wake had found a way past it.
      if (!rule) (h.roles as any).orderedFrom = (agent: string) => agent;
      for (const who of all) {
        const own = chatOf(h, who.id), before = { runs: h.runs.length, chat: h.ledger.events(chatOf(h)).length }, had = wakesOf(h, own).length;
        await go(h, who);
        await settle(h, ...later);
        const seen = closed(h, before);
        if (!rule) continue;
        // Not a turn, a message or a wake there. LM's card for the owner is an event of its own, and so is a receipt.
        expect(seen.filter((e) => !/^ext\.(owner\.ask|approval\.relay|agent\.(sent|delivered)$)/.test(e.kind)).map((e) => e.kind)).toEqual([]);
        expect([who.id, wakesOf(h, own).slice(had).map((w) => w.reason).filter((r) => reason.test(r)).length > 0]).toEqual([who.id, true]);
        expect(h.runs.slice(before.runs).filter((r) => r.agent === h.factory.orchestratorOf(who.id)).map((r) => [r.author, r.account.startsWith("sub-")])[0]).toEqual([who.id, true]);
      }
      // Without the rule something did get as far as the lock. Otherwise this proves nothing.
      if (!rule) expect(h.ledger.events(chatOf(h)).some((e) => e.kind === "turn.completed" && (e.payload as any).code === "initiator_refused")).toBe(true);
      // The owner goes on as before.
      const count = h.runs.length;
      await h.say(h.O, chatOf(h), "And now?");
      await h.idle();
      expect(h.runs.slice(count).map((r) => [r.agent, r.author, r.account])).toContainEqual([LEAD, "owner", "owner-codex"]);
    }, 30_000);

test("their own Orchestrator can't write into the owner's chat, and learns what to do instead", async () => {
  const answers: string[] = [];
  const h = await host(async (agent, t) => {
    if (!agent.startsWith(LEAD + "-") || !t.prompt.trimEnd().endsWith('"Pass it on"]')) return;
    const ask = async (tool: string, input: object) => { answers.push(await t.call({ id: crypto.randomUUID(), tool, input })); };
    for (const direct of [true, false]) await ask("factory_send", { to: "Orchestrator", kind: "message", text: "Please look at this", direct, request: "s" + direct + agent });
    await ask("factory_task_create", { title: "Look into the slow page", text: "It is slow.", assignee: LEAD, request: "c" + agent, ownerText: "A slow page." });
    await ask("factory_board_write", { action: "post", title: "A slow page", text: "@" + LEAD + " it takes a minute." });
  });
  for (const who of await people(h)) {
    const before = { runs: h.runs.length, chat: h.ledger.events(chatOf(h)).length };
    answers.length = 0;
    await h.say(who.token, chatOf(h, who.id), "Pass it on");
    await settle(h, 120_000);
    for (const text of answers.slice(0, 3)) expect(text).toMatch(/The chat of orchestrator is the owner's alone.*use factory_ask_owner/s);
    expect(JSON.parse(answers[3]!)).toMatchObject({ notWoken: [{ agent: LEAD }] });
    expect(closed(h, before)).toEqual([]);
    expect(h.runs.slice(before.runs).map((r) => [r.agent, r.author])).toEqual([[h.factory.orchestratorOf(who.id), who.id]]);
    // The rule is in its instructions too.
    expect(h.runs.at(-1)!.instructions).toContain("you can't message orchestrator");
  }
});

test("whoever started the turn decides: the owner's word on a teammate's job reaches the owner's Orchestrator, on the owner's account", async () => {
  const h = await host(script(() => {})), [kabir] = await people(h);
  await h.say(h.O, h.roles.sessions.get(WORKER)!, "TELL");
  await settle(h);
  expect(wakesOf(h, chatOf(h)).map((w) => w.reason)).toEqual(["message"]);
  // The worker's turn after the owner's answer to a teammate's job runs as that teammate's, so its news does too.
  const { task } = left(h, kabir!.id, "Say nothing");
  h.factory.queue.message({ kind: "user", id: "owner" }, task.id, { text: "Go on" });
  const by = h.factory.turnInitiatorOf;
  h.factory.turnInitiatorOf = () => ({ kind: "user", id: "owner", work: kabir!.id });
  h.factory.notify(WORKER, { task, revision: task.revision, replay: false, wakes: [{ target: LEAD, task: task.id, revision: task.revision, reason: "message" }] });
  h.factory.turnInitiatorOf = by;
  await settle(h);
  expect(h.runs.at(-1)).toMatchObject({ agent: LEAD, author: "owner", account: "owner-codex" });
  expect(h.runs.filter((r) => r.author !== "owner")).toEqual([]);
});

test("a teammate without a chat gets one for the wake. Where someone left the project, nothing runs, and the owner's inbox has it", async () => {
  const h = await host(script(() => {})), [kabir, riya] = await people(h);
  // As if LM had never made the chat.
  const id = h.factory.orchestratorOf(KABIR), inner = h.factory as any;
  for (const known of [inner.chats, inner.members, h.roles.sessions, (h.roles as any).profiles]) known.delete(id);
  inner.db.run("DELETE FROM person_orchestrators WHERE person=?", [KABIR]);
  expect(h.factory.orchestratorOf(KABIR)).toBe(LEAD);
  const before = { runs: h.runs.length, chat: h.ledger.events(chatOf(h)).length };
  start(h, left(h, kabir!.id, "Block"));
  await settle(h);
  closed(h, before);
  expect(h.factory.orchestratorOf(KABIR)).toBe(id);
  expect(wakesOf(h, chatOf(h, KABIR)).map((w) => w.reason)).toEqual(["blocked"]);

  const change = left(h, riya!.id, "Say nothing"), runs = h.runs.length;
  expect((await h.http(h.O, "DELETE", h.base + "/members/" + RIYA)).status).toBe(200);
  await h.idle();
  const heard = wakesOf(h, chatOf(h)).length;
  h.factory.notify(WORKER, { ...change, wakes: [{ target: LEAD, task: change.task.id, revision: change.revision, reason: "result" }] });
  await settle(h);
  expect(h.runs.slice(runs).filter((r) => r.author !== "owner")).toEqual([]);
  expect(wakesOf(h, chatOf(h)).slice(heard).filter((w) => w.task === change.task.id)).toEqual([]);
  expect(inner.db.query("SELECT count(*) AS n FROM events WHERE recipient=? AND task=? AND reason='result'").get(LEAD, change.task.id).n).toBe(1);
});

for (const engine of ["codex", "claude"] as const)
  test(engine + ": when only an account that a teammate shares has room, the owner's chats wait and the agents' chats go on", async () => {
    let full = false;
    const lent = { provider: engine, name: "sub-kabirs", tags: ["subscription"], holder: "user:" + KABIR, lent: true as const };
    const pool = (p: Pool): Pool => ({ ...p, accounts: async (author, initiator) => [...await p.accounts(author, initiator), ...(initiator?.id === "owner" ? [lent] : [])],
      limits: (name) => full && name === "owner-codex" ? { used: 100, resetsAt: Date.now() + 3600_000 } : p.limits(name) });
    const h = await host(async () => {}, undefined, undefined, undefined, { engine, pool });
    await people(h);
    const plain = (await h.http(h.O, "POST", "/session")).json.sessionId as string;
    await h.say(h.O, plain, SECRET);
    await h.until("the plain chat", () => h.runs.some((r) => r.agent === "main"));
    full = true;
    const runs = h.runs.length;
    // The Orchestrator's next message waits, and no turn starts for it (usedUpPlan.team.host.test.ts). A plain chat keeps nothing.
    await h.say(h.O, chatOf(h), "Go on");
    const waits = async () => (await h.http(h.O, "GET", "/session/" + chatOf(h) + "/queue")).json.inputs[0]?.waits;
    await h.until("the reason", async () => /used up/.test((await waits())?.text));
    expect((await waits()).text).toMatch(/^Your (Codex|Claude) plan is used up until .* This chat runs only on your own accounts, never on one that others share with you\. Your message waits and is answered then\./);
    for (const chat of [plain]) {
      await h.say(h.O, chat, "Go on");
      const last = () => h.ledger.events(chat).filter((e: LedgerEvent) => e.kind === "turn.completed").at(-1)?.payload as { code?: string; error?: string } | undefined;
      await h.until("the refusal", () => last()?.code === NO_ACCOUNT);
      expect(last()!.error).toMatch(/^Your (Codex|Claude) plan is used up until .* This chat runs only on your own accounts, never on one that others share with you\. Send your message again/);
      expect(h.ledger.events(chat).filter((e) => e.kind === "session.compacted")).toEqual([]);
    }
    expect(h.runs.length).toBe(runs);
    // An agent's chat is everybody's, so a shared account may run it.
    await h.say(h.O, h.roles.sessions.get(WORKER)!, "Go on");
    await h.until("the agent's turn", () => h.runs.length > runs);
    expect(h.runs.slice(runs).map((r) => [r.agent, r.account])).toEqual([[WORKER, "sub-kabirs"]]);
    expect(h.runs.filter((r) => r.account !== "owner-codex" && r.prompt.includes(SECRET))).toEqual([]);
  });

/** Pelican's two changes of the team's files. */
const CHANGES: Record<string, (files: string) => void> = {
  "the lead now does the work itself": (files) => edit(join(files, "agents", LEAD, "agent.json"), (a) => { a.role = "engineer"; delete a.workerRole; }),
  "somebody else leads now": (files) => {
    const boss = join(files, "agents", "boss");
    mkdirSync(boss);
    writeFileSync(join(boss, "AGENT.md"), readFileSync(join(files, "agents", LEAD, "AGENT.md")));
    writeFileSync(join(boss, "agent.json"), readFileSync(join(files, "agents", LEAD, "agent.json")));
    edit(join(boss, "agent.json"), (a) => { a.name = "Boss"; if ("id" in a) a.id = "boss"; });
    edit(join(files, "agents", LEAD, "agent.json"), (a) => { a.role = "engineer"; delete a.workerRole; a.reportsTo = "boss"; });
    for (const id of readdirSync(join(files, "agents"))) if (id !== "boss") edit(join(files, "agents", id, "agent.json"), (a) => { a.reportsTo = "boss"; });
  },
};
const edit = (file: string, change: (value: any) => void) => { const value = JSON.parse(readFileSync(file, "utf8")); change(value); writeFileSync(file, JSON.stringify(value)); };

for (const [what, change] of Object.entries(CHANGES)) for (const marked of [true, false])
  test(`${what}: the old chat stays the owner's, ${marked ? "which LM had marked" : "also when the first start with the mark comes after the change"}`, async () => {
    let h = await host(script(() => {}));
    await people(h);
    const chat = chatOf(h), files = join(h.roles.teamScope()!.dir, "..", "factory");
    expect(h.ledger.isOwners(chat)).toBe(true);
    if (!marked) {
      (h.ledger as any).db.run("DELETE FROM owner_sessions");
      (h.roles as any).store.saveSetting("ownersChats", false);
    }
    change(files);
    h = await next(h, script(() => {}));
    expect(h.roles.sessions.get(LEAD)).toBe(chat);
    const now = await Promise.all([KABIR, RIYA].map(async (id) => ({ id, token: await h.join(id) })));
    await h.http(h.O, "PUT", h.base + "/members/" + RIYA, { role: "admin" });
    for (const who of now) {
      expect(await h.http(who.token, "GET", "/session/" + chat)).toEqual({ status: 403, json: { error: OWNERS_CHAT, code: "owner_chat" } });
      await expect(h.chat(who.token, chat)).rejects.toThrow("no chat");
      expect((await h.say(who.token, chat, "Hello")).status).toBe(403);
      expect((await h.rows(who.token)).some((r) => r.name === LEAD || r.agentId === chat)).toBe(false);
      // No job of theirs runs there either, whichever way it comes.
      const before = h.runs.length;
      const job = await h.http(who.token, "POST", h.base + "/tasks", { request: "Quote the chat", title: "Quote the chat", assignee: LEAD, requestKey: "q" });
      expect([201, 403]).toContain(job.status);
      start(h, left(h, who.id, "Say nothing", { assignee: LEAD }));
      await settle(h, 120_000);
      expect(h.runs.slice(before).filter((r) => r.agent === LEAD || r.prompt.includes(SECRET))).toEqual([]);
    }
    // The owner's chat goes on for the owner, on the owner's account.
    expect((await h.chat(h.O, chat)).join("\n")).toContain(SECRET);
    await h.say(h.O, chat, "Still here?");
    await h.idle();
    expect(h.runs.at(-1)).toMatchObject({ agent: LEAD, author: "owner", account: "owner-codex" });
  });

test("where nobody ever coordinated, the lead's chat is an agent's chat like the others", async () => {
  let h = await host(script(() => {}));
  const files = join(h.roles.teamScope()!.dir, "..", "factory");
  // A team like that from the start: nothing has been said in any chat yet.
  (h.ledger as any).db.run("DELETE FROM owner_sessions");
  (h.roles as any).store.saveSetting("ownersChats", false);
  CHANGES["the lead now does the work itself"]!(files);
  h = await next(h, script(() => {}));
  const { kabir } = await three(h);
  expect((await h.http(kabir, "GET", "/session/" + chatOf(h))).json.role).toBe("driver");
  expect((await h.say(kabir, chatOf(h), "Hello")).status).toBe(202);
  await h.idle();
  expect(h.runs.map((r) => [r.agent, r.author, r.account.startsWith("sub-")])).toEqual([[LEAD, KABIR, true]]);
});

test("the mark stays with the chat after a reset of the agents, and other projects' chats are left alone", () => {
  const ledger = new Ledger(":memory:"), [mine, other] = [ledger.createSession(), ledger.createSession()];
  ledger.append(mine!, { kind: "message.agent", author: { kind: "agent", id: LEAD }, payload: "Hi" });
  ledger.append(other!, { kind: "message.user", author: { kind: "agent", id: LEAD }, payload: "A message to a worker" });
  expect(ledger.sessionsOfAgent(LEAD)).toEqual([mine!]);
  ledger.keepForOwner(mine!); ledger.keepForOwner(mine!); ledger.keepForOwner("unknown");
  ledger.archiveSessions([mine!]);
  expect([mine!, other!, "unknown"].map((s) => ledger.isOwners(s))).toEqual([true, false, false]);
  ledger.close();
});
