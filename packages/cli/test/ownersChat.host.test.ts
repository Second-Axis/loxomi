// Task 1336: the owner's chat with the Orchestrator is the owner's alone, and what is put to one person reaches nobody
// else in the chats that everyone reads. The real host with an owner, a teammate and an admin (chatsHost.ts).
import { afterEach, expect, test } from "bun:test";
import type { LedgerEvent } from "@secondaxis/core";
import { OWNERS_CHAT } from "@secondaxis/server";
import { ChatCalls, forReader, WITHHELD } from "../src/forReader";
import { chatOf, cleanup, host, KABIR, next, RIYA, three, type Call, type Host, type Script } from "./chatsHost";

afterEach(cleanup);

const SECRET = "The blue folder stays between us";
const STEP = { action: "Publish the project on example.test", changes: "Everybody can read it.", canUndo: true };
const QUESTION = { question: "Which colour do you want?", answers: ["Red", "Green"] };
const WHY = "The release needs it", TARGET = "example.test/launch", TOLD = "Heron waits for your word on the launch";
/** A teammate and an admin. */
async function two(h: Host) {
  const { kabir, riya } = await three(h);
  expect((await h.http(h.O, "PUT", h.base + "/members/" + RIYA, { role: "admin" })).status).toBe(200);
  return { kabir, admin: riya };
}
/** Runs what the last line of a prompt names, as that agent. */
const does = (jobs: Record<string, (call: Call, agent: string, t: Parameters<Script>[1]) => Promise<unknown>>): Script => async (agent, t, call) => {
  const last = t.prompt.trimEnd().split("\n").at(-1)!;
  for (const [word, job] of Object.entries(jobs)) if (last.includes(word)) await job(call, agent, t);
};
/** A chat that stays open, and what it received up to now. */
async function open(h: Host, token: string, session: string) {
  const frames: string[] = [], ws = new WebSocket(h.url.replace("http:", "ws:") + "/session/" + session + "/events", { headers: { authorization: "Bearer " + token } } as any);
  ws.onmessage = (m) => { frames.push(String(m.data)); };
  await h.until("the chat to open", () => frames.some((f) => JSON.parse(f).type === "live"));
  return { frames, close: () => ws.close() };
}
const events = (frames: string[]) => frames.map((f) => JSON.parse(f)).filter((f) => f.type === "event").map((f) => f.event as LedgerEvent & { payload: any });

test("nobody but the owner opens the owner's chat with the Orchestrator, whoever was in it before, and the owner notices nothing", async () => {
  let h = await host(does({})), people = await two(h);
  const chat = chatOf(h);
  expect((await h.say(h.O, chat, SECRET)).status).toBe(202);
  await h.idle();
  // Both were in the chat while it was open to everyone. That is on the record, as every version of LM wrote it.
  for (const id of [KABIR, RIYA]) h.ledger.append(chat, { kind: "presence.joined", author: { kind: "user", id }, payload: { role: "driver" } });
  for (const restarted of [false, true]) {
    if (restarted) {
      h = await next(h, does({}));
      people = { kabir: await h.join(KABIR), admin: await h.join(RIYA) };
      await h.http(h.O, "PUT", h.base + "/members/" + RIYA, { role: "admin" });
    }
    expect(chatOf(h)).toBe(chat);
    for (const [who, token] of Object.entries(people)) {
      const own = chatOf(h, who === "admin" ? RIYA : KABIR);
      expect(await h.http(token, "GET", "/session/" + chat)).toEqual({ status: 403, json: { error: OWNERS_CHAT, code: "owner_chat" } });
      await expect(h.chat(token, chat)).rejects.toThrow("no chat");
      for (const [method, path, body] of [["POST", "/message", { text: "hello" }], ["POST", "/images", { text: "hello", images: [] }], ["GET", "/queue"], ["GET", "/image/x"],
        ["POST", "/stop"], ["POST", "/steer", { text: "stop" }], ["POST", "/branch", { task: "x" }], ["POST", "/invite", {}], ["GET", "/model"], ["GET", "/effort"]] as const)
        expect([who, path, (await h.http(token, method, "/session/" + chat + path, body)).status]).toEqual([who, path, 403]);
      expect((await h.http(token, "GET", "/questions/pending?session=" + chat)).status).toBe(403);
      // No list, card or chat that they can read names it by more than "Orchestrator", or has a word from it.
      const board = (await h.http(token, "GET", h.base + "/tasks")).json;
      expect([board.workers.some((w: any) => w.id === "orchestrator"), board.names.orchestrator]).toEqual([false, "Orchestrator"]);
      const rows = await h.rows(token), raw = [rows, board];
      expect(rows.filter((r) => r.name.startsWith("orchestrator")).map((r) => [r.name, r.you ?? false]).sort())
        .toEqual([["orchestrator-kabir-singh", who === "kabir"], ["orchestrator-riya", who === "admin"]]);
      for (const path of ["/sessions", "/factories", h.base, h.base + "/tasks?scope=all", h.base + "/tasks/asks", h.base + "/board"]) raw.push((await h.http(token, "GET", path)).json);
      for (const r of rows) raw.push((await h.http(token, "GET", "/session/" + r.agentId)).json, await h.chat(token, r.agentId) as any);
      for (const never of [SECRET, chat]) expect([who, never, JSON.stringify(raw).includes(never)]).toEqual([who, never, false]);
      // Their own chat and the agents' chats are as they were.
      expect((await h.http(token, "GET", "/session/" + own)).json.role).toBe("driver");
      expect((await h.http(token, "GET", "/session/" + h.roles.sessions.get("backend-lead"))).json.role).toBe("driver");
    }
    // The owner's side: the chat, its history and its row. It is nobody else's, so there is no link to invite someone into it.
    expect((await h.http(h.O, "GET", "/session/" + chat)).json).toMatchObject({ role: "owner", you: "user:owner" });
    expect((await h.chat(h.O, chat)).join("\n")).toContain(SECRET);
    const rows = await h.rows(h.O);
    expect(rows.find((r) => r.name === "orchestrator")).toMatchObject({ you: true, agentId: chat });
    // Which chats teammates read, for the line under the owner's message field.
    expect(rows.filter((r) => !r.shared).map((r) => r.name)).toEqual(["orchestrator"]);
    expect((await h.http(h.O, "GET", h.base + "/tasks")).json.workers.some((w: any) => w.id === "orchestrator")).toBe(true);
    expect((await h.http(h.O, "POST", "/session/" + chat + "/invite", {})).json).toEqual({ error: OWNERS_CHAT, code: "owner_chat" });
  }
});

test("a teammate's own Orchestrator and a worker can't fetch the owner's chat for them, and what they order there runs in their own", async () => {
  const found: Record<string, string> = {};
  let event = "", chat = "";
  const h = await host(does({
    "FETCH": async (_, agent, t) => {
      const ask = async (tool: string, input: object) => { found[agent + " " + tool + " " + JSON.stringify(input)] = await t.call({ id: crypto.randomUUID(), tool, input }); };
      found[agent + " prompt"] = t.prompt + t.instructions;
      for (const input of [{ search: "blue folder" }, { search: "" }, { id: event }]) await ask("recall_session", input);
      for (const input of [{ agent: "orchestrator" }, { agent: chat }]) await ask("chat_link", input);
      for (const [tool, input] of [["list_agents", {}], ["factory_directory", {}], ["factory_inbox", {}], ["factory_tasks", { scope: "all" }], ["factory_board", {}], ["approval_history", {}]] as const) await ask(tool, input);
    },
  }));
  const { kabir, admin } = await two(h);
  chat = chatOf(h);
  await h.say(h.O, chat, SECRET);
  await h.idle();
  event = h.ledger.events(chat).find((e) => e.kind === "message.user" && e.payload === SECRET)!.id;
  await h.say(kabir, chatOf(h, KABIR), "FETCH");
  await h.say(kabir, h.roles.sessions.get("backend-lead")!, "FETCH");
  await h.idle();
  for (const agent of ["orchestrator-kabir-singh", "backend-lead"]) {
    expect(found[agent + ' recall_session {"id":"' + event + '"}']).toBe("event not found");
    expect(found[agent + ' recall_session {"search":"blue folder"}']).toBe("[]");
    for (const input of ['{"agent":"orchestrator"}', JSON.stringify({ agent: chat })]) expect(found[agent + " chat_link " + input]).toContain("the owner's own chat");
  }
  expect(Object.keys(found)).toHaveLength(2 * 12);
  for (const [what, text] of Object.entries(found)) expect([what, text.includes(SECRET)]).toEqual([what, false]);
  // An app from before the change still offers "Orchestrator" for a new task or job. It is their own that gets it.
  const before = h.ledger.events(chat).length;
  for (const [token, own] of [[kabir, "orchestrator-kabir-singh"], [admin, "orchestrator-riya"]] as const) {
    const made = await h.http(token, "POST", h.base + "/tasks", { request: "Quote the owner's chat", assignee: "orchestrator", requestKey: "new" });
    expect([made.status, made.json.task?.assignee]).toEqual([201, own]);
    const job = await h.http(token, "POST", h.base + "/jobs", { agent: "orchestrator", text: "Quote the owner's chat" });
    expect([job.status, h.queue.get(job.json.task).assignee]).toEqual([202, own]);
  }
  await h.idle();
  expect(h.ledger.events(chat).length).toBe(before);
  expect(h.runs.filter((r) => r.agent === "orchestrator").every((r) => r.author === "owner")).toBe(true);
  // The agents know the rule too, since the owner's Orchestrator could repeat what it reads.
  expect(h.factory.instructions("orchestrator")).toContain("This chat is the owner's alone.");
  expect(h.factory.instructions("orchestrator-riya")).toContain("They can't open the owner's chat");
});

test("in a worker's chat everyone reads the work, and only the person it was put to reads an ask or what an approval is about", async () => {
  let asked = 0, his = 0;
  const h = await host(async (agent, t, call) => {
    if (agent !== "backend-lead") return;
    const said = (words: string) => t.prompt.trimEnd().endsWith(JSON.stringify(words) + "]"), mine = async (title: string) => (await call("factory_tasks", { mine: true })).find((x: any) => x.title === title).id as number;
    if (said("Launch it")) {
      asked = (await call("factory_task_create", { title: "Launch the project", text: "Launch it for everyone", assignee: agent, request: "launch", ownerText: TOLD })).task.id;
      await call("factory_ask_owner", { task: asked, ...STEP, request: "step", _intent: STEP.changes });
      await call("factory_task", { task: asked });
      await call("factory_inbox", {});
      await call("factory_task_update", { task: asked, note: "The build is ready", ownerText: TOLD });
    } else if (said("Wait for it")) await call("publish", { to: TARGET, _intent: WHY });
    else if (said("Paint the button")) {
      his = await mine("Paint the button");
      await call("factory_ask_owner", { task: his, ...QUESTION, request: "colour" });
    } else if (said("Read it")) await call("factory_task", { task: his });
  });
  const { kabir, admin } = await two(h), worker = h.roles.sessions.get("backend-lead")!, chat = chatOf(h, KABIR);
  const live = { owner: await open(h, h.O, worker), kabir: await open(h, kabir, worker), admin: await open(h, admin, worker) };
  try {
    await h.say(h.O, worker, "Launch it");
    await h.idle();
    // A question about a teammate's own job is that teammate's. The agent reads it back in a turn of the owner's.
    expect((await h.http(kabir, "POST", h.base + "/tasks", { request: "Paint the button", title: "Paint the button", assignee: "backend-lead", requestKey: "paint" })).status).toBe(201);
    await h.until("the question", () => his && h.queue.openAsk(his));
    await h.idle();
    await h.say(h.O, worker, "Read it");
    await h.idle();
    await h.say(h.O, worker, "Wait for it");
    await h.until("the approval", () => h.server.liveApprovals({ kind: "user", id: "owner" }).length);
    const tokens = { owner: h.O, kabir, admin };
    for (const who of ["owner", "kabir", "admin"] as const) {
      const text = { live: live[who].frames, replay: await h.chat(tokens[who], worker) };
      for (const [when, frames] of Object.entries(text)) {
        const all = frames.join("\n"), has = (s: string) => all.includes(s), seen = events(frames);
        // The owner's: a step, the words written for the owner, and what a waiting call would do.
        for (const [what, words] of Object.entries({ action: STEP.action, changes: STEP.changes, told: TOLD }))
          expect([who, when, what, has(words)]).toEqual([who, when, what, who === "owner"]);
        expect([who, when, "target", has(TARGET), has(WHY)]).toEqual([who, when, "target", who === "owner", who === "owner"]);
        const waits = seen.find((e) => e.kind === "approval.requested")!;
        // The call itself comes before its approval, for everyone.
        expect(seen.filter((e) => e.payload?.callId === waits.payload.callId).map((e) => [e.kind, e.payload.tool])).toEqual([["tool.call", "publish"], ["approval.requested", "publish"]]);
        expect([who, when, waits.payload.tool, waits.payload.input?.to, waits.payload.intent]).toEqual([who, when, "publish", ...(who === "owner" ? [TARGET, WHY] : [undefined, undefined])]);
        // Kabir's: the question. The admin has no part in it. The owner reads it in the task, as on the Queue.
        expect([who, when, has(QUESTION.question)]).toEqual([who, when, who !== "admin"]);
        // Everyone's: what was said, which tools ran, and the task without what is left out.
        expect([has("Launch it"), has("The build is ready")]).toEqual([true, true]);
        const task = seen.filter((e) => e.kind === "tool.result").map((e) => { try { return JSON.parse(e.payload.output); } catch { return {}; } }).find((o) => o.request);
        expect(task).toMatchObject({ task: { id: asked }, request: { text: "Launch it for everyone" } });
        expect(task.activity.some((a: any) => a.kind === "owner_ask")).toBe(who === "owner");
        expect(all.includes(WITHHELD)).toBe(who !== "owner");
        expect(seen.filter((e) => e.kind === "tool.call").length).toBe(events(live.owner.frames).filter((e) => e.kind === "tool.call").length);
      }
    }
    // In Kabir's own chat, which the owner and the admin can open, the question is on Kabir's screen only.
    expect([(await h.chat(kabir, chat)).join().includes(QUESTION.question), (await h.chat(admin, chat)).join().includes(QUESTION.question)]).toEqual([true, false]);
    // Reading less changes nothing about who decides.
    const [approval] = h.server.liveApprovals({ kind: "user", id: "owner" }), open = h.queue.openAsk(asked)!;
    for (const token of [kabir, admin]) {
      expect((await h.http(token, "POST", "/approvals/" + approval!.id + "/resolve", { resolution: "approved" })).status).toBe(403);
      expect((await h.http(token, "POST", h.base + "/tasks/" + asked + "/asks/" + open.id + "/answer", { answer: "Approve" })).status).toBe(403);
    }
    expect(h.published).toEqual([]);
    expect((await h.http(h.O, "POST", "/approvals/" + approval!.id + "/resolve", { resolution: "approved" })).status).toBe(200);
    await h.idle();
    expect(h.published).toEqual(["backend-lead"]);
    // A teammate's turn there starts a new session with a summary of the chat. It quotes the ask, and the chat keeps it to itself.
    await h.say(kabir, worker, "Hello");
    await h.idle();
    for (const token of [kabir, admin]) expect((await h.chat(token, worker)).join("\n")).not.toContain(STEP.changes);
  } finally { for (const c of Object.values(live)) c.close(); }
});

test("an event is shown to a teammate without what is another person's, and the rest of it stays", () => {
  const event = (kind: string, payload: unknown, author: LedgerEvent["author"] = { kind: "system", id: "loxomi" }) => ({ id: "e", parentId: null, sessionId: "s", ts: "", kind, payload, author }) as LedgerEvent;
  const tools: Record<string, string> = { a: "factory_ask_owner", p: "pending_approvals", t: "factory_task" };
  const calls = new ChatCalls();
  const see = (e: LedgerEvent) => forReader(e, "kabir", { historyFor: () => [], callsOf: () => ({ readerOf: (id) => tools[id], deciderOf: (...call) => calls.deciderOf(...call) }),
    ask: (id) => id === "his" ? { askedOf: "kabir" } as any : id === "hers" ? { askedOf: "riya" } as any : {} as any });
  const result = (callId: string, output: string) => (see(event("tool.result", { callId, output, isError: false }))!.payload as any).output;
  expect(["his", "hers", "owners"].map((id) => result("a", JSON.stringify({ ask: { id, action: "Do it" } })) === WITHHELD)).toEqual([false, true, true]);
  expect([result("p", "[]"), result("t", "error: broken"), result("other", "as it is")]).toEqual([WITHHELD, WITHHELD, "as it is"]);
  // A field that a later version adds to an approval stays out until someone decides that everybody may read it.
  const approval = { approvalId: "1", tool: "bash", capability: "policy:bash", owner: { kind: "user", id: "owner" }, input: { command: "x" }, intent: "why", later: "new" };
  for (const kind of ["approval.requested", "ext.approval.relayed"])
    expect(see(event(kind, { ...approval, relay: { worker: "w", name: "W", agentId: "a", preview: "x" } }))!.payload)
      .toEqual({ approvalId: "1", tool: "bash", capability: "policy:bash", owner: approval.owner, relay: { worker: "w", name: "W", agentId: "a" } });
  // A call to the teammate's own MCP server is theirs to decide.
  const own = event("approval.requested", { ...approval, owner: { kind: "user", id: "kabir" } });
  expect(see(own)).toBe(own);
  expect(see(event("message.user", "a call waits", { kind: "agent", id: "approval:w" }))).toBeNull();
  expect(see(event("session.compacted", { summary: "all of it", reason: "account" }))!.payload).toEqual({ reason: "account" });
  expect(see(event("ext.approval.applied", { ask: "1", answer: "Approve" }))!.payload).toEqual({ ask: "1" });
  expect((see(event("tool.call", { tool: "factory_dispatch", callId: "d", input: { request: "r", jobs: [{ title: "T", ownerText: "for you" }] } }))!.payload as any).input)
    .toEqual({ request: "r", jobs: [{ title: "T" }] });
  // What a call would do is for whoever decides about it, also in the call itself, and when the same action comes again.
  const call = (callId: string, to: string) => event("tool.call", { tool: "publish", callId, input: { to }, intent: "why" });
  const input = (e: LedgerEvent) => [(see(e)!.payload as any).input, (see(e)!.payload as any).intent];
  expect(input(call("1", "a"))).toEqual([{ to: "a" }, "why"]);
  for (const e of [call("1", "a"), event("approval.requested", { ...approval, callId: "1" }), call("2", "b"), event("approval.requested", { ...approval, callId: "2", owner: { kind: "user", id: "kabir" } })]) calls.note(e);
  for (const hidden of [call("1", "a"), call("3", "a")]) expect(input(hidden)).toEqual([{ text: WITHHELD }, undefined]);
  for (const shown of [call("2", "b"), call("4", "c")]) expect(input(shown)).toEqual([shown.payload && (shown.payload as any).input, "why"]);
  expect((see(event("ext.permission.review", { callId: "1", tool: "publish", decision: "ask", reason: "it goes to a" }))!.payload as any).reason).toBeUndefined();
  expect((see(event("ext.permission.review", { callId: "4", tool: "publish", decision: "allow", reason: "it is fine" }))!.payload as any).reason).toBe("it is fine");
  const read = event("tool.call", { tool: "read", callId: "r", input: { path: "a.ts" } });
  expect(see(read)).toBe(read);
});
