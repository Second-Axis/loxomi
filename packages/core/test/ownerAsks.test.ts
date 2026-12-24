// Asks: one question a job puts to the owner, answered once by the owner only.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ANSWER_LABEL, CHOICE_LABEL, FactoryRuntime, loadFactory, ownerAnswerOf, QUEUE_WAKE, QueueError, queueWakeOf, wakeInput, wakeReference, type Principal, type ToolCtx } from "../src";

const temp: string[] = [], runtimes = new Set<FactoryRuntime>();
function start(db = ":memory:", unattended = false) {
  const runtime = new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), db);
  runtime.unattended = unattended;
  runtimes.add(runtime);
  return runtime;
}
function stop(runtime: FactoryRuntime) {
  runtime.close();
  runtimes.delete(runtime);
}
function dbFile() {
  const dir = mkdtempSync(join(tmpdir(), "owner-asks-"));
  temp.push(dir);
  return join(dir, "factory.db");
}
afterEach(() => {
  for (const runtime of runtimes) stop(runtime);
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const as = (runtime: FactoryRuntime, id: string) => {
  const bound = runtime.bind(id, id + "-session");
  return async (name: string, args: object) => {
    const tool = bound.tools.find((t) => t.spec.name === "factory_" + name);
    if (!tool) throw new Error("No tool " + name);
    return JSON.parse(await tool.run(args, { sessionId: id + "-session" } as ToolCtx));
  };
};
const owner: Principal = { kind: "user", id: "owner" };
const lead: Principal = { kind: "agent", id: "orchestrator" }, worker: Principal = { kind: "agent", id: "backend-lead" }, peer: Principal = { kind: "agent", id: "frontend-lead" };
const question = { action: "Make the repository public", changes: "Anyone can read the code and its history", canUndo: false };
function job(r: FactoryRuntime, status?: string) {
  const id = r.queue.create(lead, { text: "Publish", assignee: "backend-lead", source: "agent" }).task.id;
  if (status) r.queue.update(worker, id, { status });
  return id;
}
const owed = (r: FactoryRuntime) => r.queue.unfinishedAnswers().map((a) => [a.ask.id, a.stage]);
const refused = (run: () => unknown, code: QueueError["code"]) => {
  try { run(); } catch (error) { return expect((error as QueueError).code).toBe(code); }
  throw new Error("Was not refused");
};

test("a worker files one ask: the task is flagged, the coordinator is told, and a retry files nothing new", async () => {
  const r = start(), id = job(r), call = as(r, "backend-lead");
  const filed = await call("ask_owner", { task: id, ...question, request: "public" });
  expect(filed.ask).toMatchObject({ task: id, ...question, answers: ["Approve", "Deny"], by: worker, worker: "backend-lead", state: "open" });
  expect(filed.task.needsOwner).toBe(true);
  expect(filed.notify.map((n: { target: string }) => n.target)).toEqual(["orchestrator"]);
  expect(r.wakeOf(filed.notify[0].event)).toMatchObject({ task: id, reason: "owner_ask", from: "backend-lead" });
  const again = await call("ask_owner", { task: id, ...question, request: "public" });
  expect([again.ask.id, again.replay, again.notify]).toEqual([filed.ask.id, true, []]);
  // The coordinator judges it from the task alone.
  expect(r.queue.detail(id).activity.at(-1)).toMatchObject({ kind: "owner_ask", text: question.action, ask: filed.ask.id, state: "open",
    changes: question.changes, canUndo: false, answers: ["Approve", "Deny"] });
  // Agents do not get the owner's view on the task itself.
  expect(r.queue.get(id)).not.toHaveProperty("ownerAsk");
  expect(r.queue.forOwner(id).ownerAsk?.id).toBe(filed.ask.id);
});

test("one open ask per task, only from its worker or the coordinator, never on a closed task, and with usable answers", () => {
  const r = start(), id = job(r);
  refused(() => r.queue.ask(peer, id, question), "forbidden");
  refused(() => r.queue.ask(owner, id, question), "forbidden");
  // The host alone supplies a step's buttons, whatever the agent offers.
  for (const answers of [[], ["Approve", "Deny"], ["Yes", "No"], ["Deny\u200b"]]) refused(() => r.queue.ask(worker, id, { ...question, answers }), "invalid");
  refused(() => r.queue.ask(worker, id, { ...question, canUndo: undefined }), "invalid");
  refused(() => r.queue.ask(worker, id, { ...question, action: " " }), "invalid");
  expect(r.queue.get(id).needsOwner).toBe(false);
  const { ask } = r.queue.ask(lead, id, { ...question, coordinator: "orchestrator" });
  expect(ask).toMatchObject({ kind: "step", answers: ["Approve", "Deny"], by: lead, worker: "backend-lead" });
  // A changed action is a new question, so the first one has to go.
  refused(() => r.queue.ask(worker, id, { ...question, action: "Delete the repository" }), "conflict");
  expect(r.queue.asks(id)).toEqual([ask]);
  r.queue.update(worker, id, { status: "done", result: "Done without it." });
  expect(r.queue.getAsk(ask.id).state).toBe("closed");
  expect(r.queue.get(id).needsOwner).toBe(false);
  refused(() => r.queue.ask(worker, id, question), "conflict");
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" }), "ask_closed");
});

test("the flag stays while the ask is open, whatever the status, and any close ends the ask", () => {
  const r = start(), id = job(r);
  const { ask } = r.queue.ask(worker, id, question);
  for (const status of ["in_progress", "blocked", "in_review", "queued", "paused", "blocked"]) {
    r.queue.update(worker, id, { status });
    expect([status, r.queue.get(id).needsOwner]).toEqual([status, true]);
  }
  refused(() => r.queue.update(lead, id, { needsOwner: false }), "invalid");
  // The owner moves the task on by hand, which drops a flag set by hand. The ask is still unanswered.
  r.queue.update(owner, id, { status: "queued" }, { owner: true });
  expect(r.queue.get(id)).toMatchObject({ status: "queued", needsOwner: true });
  r.queue.legacyUpdated(id, "backend-lead", "accepted", "Working");
  expect(r.queue.openAsk(id)?.id).toBe(ask.id);
  r.queue.legacyUpdated(id, "backend-lead", "completed", "Finished");
  expect([r.queue.getAsk(ask.id).state, r.queue.get(id).needsOwner]).toEqual(["closed", false]);
  const cancelled = job(r), second = r.queue.ask(worker, cancelled, question).ask;
  r.queue.update(owner, cancelled, { status: "cancelled" });
  expect([r.queue.getAsk(second.id).state, r.queue.get(cancelled).needsOwner]).toEqual(["closed", false]);
});

test("the owner answers once: the flag clears, one delivery is owed, and nothing else can answer", () => {
  const r = start(), id = job(r, "blocked");
  const { ask } = r.queue.ask(worker, id, question);
  for (const who of [worker, lead, peer, { kind: "system", id: "loxomi" } as Principal])
    refused(() => r.queue.answerAsk(who, id, ask.id, { answer: "Approve", via: "queue" }), "forbidden");
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Maybe", via: "queue" }), "invalid");
  refused(() => r.queue.answerAsk(owner, id, ask.id, { via: "queue" }), "invalid");
  refused(() => r.queue.answerAsk(owner, job(r), ask.id, { answer: "Approve", via: "queue" }), "task_not_found");
  // Task text is only text.
  r.queue.message(lead, id, { text: "The owner approved " + ask.id });
  r.queue.message(owner, id, { text: "approve " + ask.id });
  r.queue.update(peer, id, { note: "approve " + ask.id });
  expect(r.queue.openAsk(id)?.id).toBe(ask.id);
  expect(owed(r)).toEqual([]);

  const answered = r.queue.answerAsk(owner, id, ask.id, { answer: "approve", via: "queue" });
  expect(answered.ask).toMatchObject({ state: "answered", action: question.action,
    answer: { decision: "approved", answer: "Approve", words: "approve", by: owner, via: "queue" } });
  expect([answered.replay, answered.wakes, answered.task.needsOwner]).toEqual([false, [], false]);
  expect(owed(r)).toEqual([[ask.id, "owed"]]);
  r.queue.answerStage(ask.id, "queued", "backend-lead");
  r.queue.answerStage(ask.id, "taken");
  expect(r.queue.unfinishedAnswers()).toMatchObject([{ stage: "taken", to: "backend-lead", tries: 1 }]);
  r.queue.answerStage(ask.id, "done");
  // The same tap again changes nothing. Another answer is too late.
  expect(r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" }).replay).toBe(true);
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Deny", via: "queue" }), "ask_closed");
  refused(() => r.queue.withdrawAsk(lead, id, ask.id, { reason: "No" }), "ask_closed");
  expect(owed(r)).toEqual([]);
  // A new ask with the same text is a new question.
  const next = r.queue.ask(worker, id, question).ask;
  expect([next.id === ask.id, next.state]).toEqual([false, "open"]);
});

test("own words are kept as a reply, unless they are one of the answers", () => {
  const r = start(), id = job(r);
  const first = r.queue.ask(worker, id, question).ask;
  expect(r.queue.answerAsk(owner, id, first.id, { text: "go ahead, but keep the wiki private", via: "queue" }).ask.answer)
    .toMatchObject({ decision: "reply", answer: "go ahead, but keep the wiki private", words: "go ahead, but keep the wiki private" });
  const second = r.queue.ask(worker, id, question).ask;
  expect(r.queue.answerAsk(owner, id, second.id, { text: "deny", via: "queue" }).ask.answer).toMatchObject({ decision: "denied", answer: "Deny" });
});

test("a question has its own answers, and none of them is recorded or delivered as an approval", async () => {
  const r = start(), id = job(r), call = as(r, "backend-lead");
  const choice = { question: "Which licence does the project get?" };
  for (const answers of [undefined, [], ["MIT"], ["a", "b", "c", "d", "e"], ["Yes", "yes"], ["Yes", "\uff39es"], ["Yes", "x".repeat(41)], ["Yes", 1], ["Yes", " "], "Yes",
    ["Approve", "Later"], ["Yes", "deny"], ["Yes", "Approved"], ["Yes", "De\u200bny"]]) refused(() => r.queue.ask(worker, id, { ...choice, answers }), "invalid");
  // A step can't hide in a question, and a question has no change to approve.
  for (const extra of [{ action: "Delete it" }, { changes: "Gone" }, { canUndo: true }]) refused(() => r.queue.ask(worker, id, { ...choice, answers: ["Yes", "No"], ...extra }), "invalid");
  const { ask } = await call("ask_owner", { task: id, ...choice, answers: ["Yes", " No, not  yet "], request: "licence" });
  expect(ask).toEqual({ id: ask.id, task: id, kind: "question", action: choice.question, answers: ["Yes", "No, not yet"], by: worker, worker: "backend-lead", at: ask.at, state: "open" });
  // No chat text decides a question, and the owner picks only what is offered.
  refused(() => r.queue.answerAskFromChat(owner, ask, "approved", "yes " + ask.id), "forbidden");
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" }), "invalid");
  const answered = r.queue.answerAsk(owner, id, ask.id, { answer: "yes", via: "queue" }).ask;
  expect(answered.answer).toMatchObject({ decision: "chose", answer: "chose: Yes", words: "yes" });
  expect(r.queue.detail(id).activity.at(-1)).toMatchObject({ kind: "owner_ask", state: "answered", answer: "chose: Yes" });
  const [, line] = wakeInput({ eventId: "e", task: id, revision: 3, reason: "owner_answer", answer: ownerAnswerOf(answered)! }).split("\n");
  expect(line).toStartWith(CHOICE_LABEL);
  expect(line).not.toContain(ANSWER_LABEL);
  expect(JSON.parse(line!.slice(CHOICE_LABEL.length)).ownerAnswer).toMatchObject({ kind: "question", decision: "chose", answer: "chose: Yes" });
});

test("text with characters the owner can't see is refused by name, and ordinary text in any language is kept as it is", () => {
  const r = start(), id = job(r);
  const why = (input: object) => { try { r.queue.ask(worker, id, input); } catch (error) { return (error as Error).message; } return "filed"; };
  const swap = "Copy the database from \u2067\u2066PROD\u2069 to \u2066STAGING\u2069\u2069";
  expect(why({ ...question, action: swap })).toStartWith("action contains U+2067 (right-to-left isolate)");
  for (const [text, name] of [["Delete the \u202Etset\u202C database", "U+202E"], ["Push to ma\u200Bin", "U+200B"], ["Delete prod\b\b\b\btest", "U+0008"], ["\u001b[8mand the backups\u001b[0m", "U+001B"],
    ["Publish the docs\u{E0020}\u{E0061}", "U+E0020"], ["one\rtwo", "U+000D"], ["a\u2028b", "U+2028"], ["\u3164", "U+3164"]] as const)
    for (const field of ["action", "changes"]) expect([field, why({ ...question, [field]: "x " + text + " x" })]).toEqual([field, expect.stringContaining(field + " contains " + name)]);
  expect(why({ question: "Which\u200d one?", answers: ["A", "B"] })).toContain("question contains U+200D (zero-width joiner)");
  expect(why({ question: "Which one?", answers: ["A", "Den\u200by"] })).toContain("answers contains U+200B (zero-width space)");
  expect(r.queue.asks(id)).toEqual([]);
  const words = "Größe ändern:\n\t\u201cשלום\u201d, 日本語 🚀 it\u2019s done\u00a0now";
  expect(r.queue.ask(worker, id, { ...question, action: words.replace("\n", "\r\n") }).ask.action).toBe(words);
});

test("an answer that can't reach a worker any more puts the same question to the owner again, once", () => {
  const r = start(), id = job(r);
  const { ask } = r.queue.ask(worker, id, question);
  expect(r.queue.askAgain(ask, "Not answered yet")).toBeUndefined();
  const { ask: answered } = r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" });
  r.queue.answerStage(ask.id, "queued", "backend-lead");
  expect(r.queue.askAgain(answered, "It never arrived.")).toBeNumber();
  const next = r.queue.openAsk(id)!;
  expect(next).toMatchObject({ ...question, kind: "step", answers: ["Approve", "Deny"], by: worker, state: "open", again: "It never arrived." });
  expect([next.id === ask.id, r.queue.get(id).needsOwner, owed(r)]).toEqual([false, true, []]);
  // The old yes is spent: it opens nothing twice, and it is no answer to the new question.
  expect(r.queue.askAgain(answered, "Again")).toBeUndefined();
  expect(r.queue.getAsk(ask.id).state).toBe("answered");
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Deny", via: "queue" }), "ask_closed");
  expect(r.queue.openAsks().map((a) => a.id)).toEqual([next.id]);
  // Nobody has the task: it says so once, and the answer waits for the next agent.
  const { ask: second } = r.queue.answerAsk(owner, id, next.id, { answer: "Approve", via: "queue" });
  r.queue.update(lead, id, { assignee: null });
  expect([r.queue.answerRecipient(second), r.queue.answerWaits(second), r.queue.answerWaits(second)]).toEqual([null, expect.any(Number), undefined]);
  r.queue.update(lead, id, { assignee: "frontend-lead" });
  expect([r.queue.answerRecipient(second), owed(r)]).toEqual(["frontend-lead", [[next.id, "owed"]]]);
});

test("the coordinator withdraws an ask that needs no owner, and the worker gets the reason and the answer", async () => {
  const r = start(), id = job(r);
  const { ask } = r.queue.ask(worker, id, { ...question, coordinator: "orchestrator" });
  refused(() => r.queue.withdrawAsk(peer, id, ask.id, { reason: "Not needed" }), "forbidden");
  const out = await as(r, "orchestrator")("withdraw_ask", { task: id, ask: ask.id, reason: "This is a test repository", answer: "Go on with the copy" });
  expect(out.ask).toMatchObject({ state: "withdrawn", withdrawn: { by: lead, reason: "This is a test repository", answer: "Go on with the copy" } });
  expect(out.task.needsOwner).toBe(false);
  expect(r.wakeOf(out.notify[0].event)).toMatchObject({ task: id, reason: "ask_withdrawn", from: "orchestrator" });
  expect(ownerAnswerOf(r.queue.getAsk(ask.id))).toBeUndefined();
  expect(owed(r)).toEqual([]);
  refused(() => r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" }), "ask_closed");
  // The worker may take back its own.
  const own = r.queue.ask(worker, id, question).ask;
  expect(r.queue.withdrawAsk(worker, id, own.id, { reason: "No longer needed" }).wakes).toEqual([]);
});

test("a run without an owner has no ask tools", () => {
  const names = (unattended: boolean) => start(":memory:", unattended).bind("backend-lead", "s").tools.map((t) => t.spec.name).filter((n) => n.includes("ask_owner") || n.includes("withdraw_ask"));
  expect(names(false)).toEqual(["factory_ask_owner", "factory_withdraw_ask"]);
  expect(names(true)).toEqual([]);
});

test("the answer reaches the model only from a complete host record on the wake", () => {
  const r = start(), id = job(r);
  const { ask } = r.queue.ask(worker, id, question);
  r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" });
  const answer = ownerAnswerOf(r.queue.getAsk(ask.id))!;
  const wake = { eventId: "task:" + id + ":ask:" + ask.id, task: id, revision: 3, reason: "owner_answer", answer };
  const [reference, line] = wakeInput(wake).split("\n");
  expect(reference).toEndWith(wakeReference(wake));
  expect(line).toStartWith(ANSWER_LABEL);
  expect(JSON.parse(line!.slice(ANSWER_LABEL.length))).toEqual({ ownerAnswer: { ask: ask.id, task: id, kind: "step", action: question.action,
    decision: "approved", answer: "Approve", words: "Approve", by: "owner", at: answer.at, via: "queue" } });
  expect(queueWakeOf({ kind: QUEUE_WAKE, payload: JSON.parse(JSON.stringify(wake)) })?.answer).toEqual(answer);
  for (const bad of [{ ...answer, decision: "yes" }, { ...answer, action: undefined }, { ...answer, via: "task" }, { ...answer, kind: "choice" }, "Approve", null])
    expect(queueWakeOf({ kind: QUEUE_WAKE, payload: { ...wake, answer: bad } })).not.toHaveProperty("answer");
  const { answer: _, ...plain } = wake;
  expect(wakeInput(plain)).not.toContain(ANSWER_LABEL);
});

test("the owner's reply shows as sent, then received, and goes once the worker acts", () => {
  const r = start(), id = job(r, "blocked");
  r.queue.message(peer, id, { text: "Any news?" });
  r.queue.message(owner, id, { text: "A member's words", fromOwner: false });
  expect(r.queue.forOwner(id)).toEqual({});
  const sent = r.queue.message(owner, id, { text: "go ahead", fromOwner: true });
  expect(sent.wakes.map((w) => w.target)).toEqual(["backend-lead"]);
  expect(r.queue.forOwner(id).ownerReply).toMatchObject({ received: false });
  // An older wake, or another agent's, is not the worker reading it.
  r.queue.ownerReplyReceived(id, "backend-lead", sent.revision - 1);
  r.queue.ownerReplyReceived(id, "frontend-lead", sent.revision);
  r.queue.update(worker, id, { note: "Written before I read the reply" });
  expect(r.queue.forOwner(id).ownerReply).toMatchObject({ received: false });
  r.queue.ownerReplyReceived(id, "backend-lead", sent.revision);
  expect(r.queue.forOwner(id).ownerReply).toMatchObject({ received: true, receivedAt: expect.any(String) });
  r.queue.update(worker, id, { status: "in_progress" });
  expect(r.queue.forOwner(id)).toEqual({});
});

test("a Factory database from before asks upgrades in place, and asks survive a restart", () => {
  const path = dbFile(), old = new Database(path);
  old.exec(readFileSync(join(import.meta.dir, "fixtures/factory-db-before-asks.sql"), "utf8"));
  const before = old.query("SELECT id,status,title,needs_owner,revision,text,blocker FROM tasks ORDER BY id").all();
  const history = old.query("SELECT * FROM task_activity ORDER BY id").all();
  old.close();
  let r = start(path);
  // The flagged task keeps its flag and its history, and has no question of its own.
  expect(r.queue.get(2)).toMatchObject({ status: "blocked", needsOwner: true });
  expect(r.queue.forOwner(2)).toEqual({});
  expect(r.queue.asks(2)).toEqual([]);
  const { ask } = r.queue.ask(worker, 2, question);
  stop(r);
  r = start(path);
  expect(r.queue.openAsks()).toEqual([ask]);
  r.queue.answerAsk(owner, 2, ask.id, { answer: "Approve", via: "queue" });
  stop(r);
  r = start(path);
  expect(owed(r)).toEqual([[ask.id, "owed"]]);
  stop(r);
  const db = new Database(path);
  expect(db.query("SELECT id,status,title,needs_owner,revision,text,blocker FROM tasks WHERE id<>2 ORDER BY id").all())
    .toEqual(before.filter((t) => (t as { id: number }).id !== 2));
  expect(db.query("SELECT * FROM task_activity ORDER BY id LIMIT ?").all(history.length)).toEqual(history);
  db.close();
});
