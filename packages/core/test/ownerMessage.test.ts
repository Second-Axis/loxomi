// The message on a ticket: what the owner reads instead of a task's order, notes and result.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FactoryRuntime, loadFactory, UNATTRIBUTED, type OwnerMessage, type Principal, type ToolCtx } from "../src";
import { firstLine, ownerText } from "../src/factory/ownerMessage";

const temp: string[] = [], runtimes = new Set<FactoryRuntime>();
function start(db = ":memory:", unattended = false) {
  const runtime = new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), db);
  runtime.unattended = unattended;
  runtimes.add(runtime);
  return runtime;
}
afterEach(() => {
  for (const runtime of runtimes) runtime.close();
  runtimes.clear();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const as = (runtime: FactoryRuntime, id: string) => {
  const bound = runtime.bind(id, id + "-session");
  return async (name: string, args: object) => JSON.parse(await bound.tools.find((t) => t.spec.name === "factory_" + name)!
    .run(args, { sessionId: id + "-session" } as ToolCtx));
};
const owner: Principal = { kind: "user", id: "owner" }, system: Principal = { kind: "system", id: "loxomi" };
const lead: Principal = { kind: "agent", id: "orchestrator" }, worker: Principal = { kind: "agent", id: "backend-lead" }, peer: Principal = { kind: "agent", id: "frontend-lead" };
const LEAD = "Orchestrator", BACK = "Backend Lead", FRONT = "Frontend Lead";
const member = { owner: false as const, id: "ana", admin: true, ownerId: "owner" };
const job = (r: FactoryRuntime, title = "Clean copy of the code", assignee: string | null = "backend-lead", by: Principal = lead) =>
  r.queue.create(by, { text: "Order with src/x.ts and 1234abc", title, assignee, source: "agent" }).task.id;
const read = (r: FactoryRuntime, id: number) => r.ownerMessage(id, "owner");
const says = (m: OwnerMessage) => [m.label, m.headline, m.text];
const NOTHING = "You don't need to do anything";
/** The owner writes on a task, as the host does it. */
const write = (r: FactoryRuntime, id: number, text: string) => {
  const to = r.replyTo(id);
  return r.queue.message(owner, id, { text, fromOwner: true, ...(to ? { recipient: to } : {}) });
};

test("the names in these tests are the team's", () => {
  const r = start();
  expect(["orchestrator", "backend-lead", "frontend-lead"].map((id) => r.nameOf(id))).toEqual([LEAD, BACK, FRONT]);
});

test("a task without a text says honestly how it stands, in each state", () => {
  const r = start(), id = job(r), set = (by: Principal, change: object) => r.queue.update(by, id, change);
  expect(says(read(r, id))).toEqual(["Working", NOTHING, BACK + " has this and starts on it next."]);
  set(worker, { status: "in_progress" });
  expect(says(read(r, id))).toEqual(["Working", NOTHING, BACK + " is working on this."]);
  set(worker, { status: "in_review" });
  expect(says(read(r, id))).toEqual(["Working", NOTHING, "The work is done and is being checked."]);
  set(worker, { status: "blocked", note: "Which of src/a.ts and src/b.ts?" });
  expect(says(read(r, id))).toEqual(["Waiting for other work", NOTHING, `${BACK} stopped and needs to know how to go on. ${LEAD} decides how it goes on.`]);
  set(lead, { status: "paused" });
  expect(says(read(r, id))).toEqual(["Waiting for other work", NOTHING, LEAD + " paused this."]);
  set(worker, { status: "done", result: "Merged 1234abc" });
  expect(says(read(r, id))).toEqual(["Done", NOTHING, BACK + " finished this."]);
  const other = job(r);
  r.queue.update(owner, other, { status: "cancelled" });
  expect(says(read(r, other))).toEqual(["Cancelled", NOTHING, "You cancelled this."]);
  expect(read(r, other).by).toBeNull();
});

test("an agent's words show while they are true, and never after the state has changed", async () => {
  const r = start(), front = as(r, "orchestrator"), back = as(r, "backend-lead");
  const { task } = await front("task_create", { text: "Order", title: "Clean copy of the code", assignee: "backend-lead", request: "1",
    ownerText: "Puts your code on a public page without private data. You can then share the link." });
  const id = task.id as number;
  expect(read(r, id)).toMatchObject({ about: "Puts your code on a public page without private data. You can then share the link.",
    text: BACK + " has this and starts on it next.", by: null });
  await back("task_update", { task: id, status: "in_progress", ownerText: "The list of private files is ready.\nNow the copy is made." });
  expect(read(r, id)).toMatchObject({ label: "Working", headline: NOTHING, text: "The list of private files is ready. Now the copy is made.",
    line: "The list of private files is ready.", by: { id: "backend-lead", name: BACK } });
  // A plain note or message changes nothing about the state.
  r.queue.update(worker, id, { note: "3 of 5" });
  expect(read(r, id).by?.id).toBe("backend-lead");
  r.queue.update(worker, id, { status: "blocked", note: "Old reason" });
  expect(read(r, id)).toMatchObject({ by: null, text: `${BACK} stopped and needs to know how to go on. ${LEAD} decides how it goes on.` });
  await back("task_update", { task: id, status: "done", result: "Merged", ownerText: "The public copy is up." });
  expect(says(read(r, id))).toEqual(["Done", NOTHING, "The public copy is up."]);
  // It is on the record for whoever opens the activity.
  expect(r.queue.detail(id).activity.at(-1)).toMatchObject({ kind: "owner_text", text: "The public copy is up." });
});

test("a job that waits names the work and who does it, and drops the reason once that work has ended", () => {
  const r = start(), id = job(r), first = job(r, "Jobs can ask the owner", "frontend-lead"), second = job(r, "Names for agents", null);
  r.queue.update(worker, id, { status: "blocked", note: "Waits for the asks", waitingFor: [first],
    ownerText: "The part that asks you has to be ready first." });
  expect(read(r, id)).toMatchObject({ label: "Waiting for other work", headline: NOTHING, text: "The part that asks you has to be ready first." });
  r.queue.update(peer, first, { status: "in_progress" });
  expect(read(r, id).by?.id).toBe("backend-lead");
  r.queue.update(worker, id, { waitingFor: [first, second] });
  expect(read(r, id).text).toBe("This waits for “Jobs can ask the owner” and “Names for agents”.");
  r.queue.update(worker, id, { waitingFor: [first] });
  expect(read(r, id).text).toBe(`This waits for “Jobs can ask the owner”, which ${FRONT} is working on.`);
  r.queue.update(worker, id, { ownerText: "The part that asks you has to be ready first." });
  r.queue.update(lead, first, { needsOwner: true });
  expect(read(r, id).text).toBe("The part that asks you has to be ready first.");
  const later = Date.now() + 5;
  while (Date.now() < later) { /* the next change is newer than the text */ }
  r.queue.update(peer, first, { status: "done", result: "ok" });
  const over = "“Jobs can ask the owner” is done, so this can go on. ";
  const now = (text: string) => expect(read(r, id)).toMatchObject({ label: "Waiting for other work", headline: NOTHING, text: over + text, line: over + text, by: null });
  now(`It goes on when ${BACK} picks it up.`);
  r.currentTaskOf = (agent) => agent === "backend-lead" ? second : undefined;
  now(BACK + " is on “Names for agents” right now.");
  r.currentTaskOf = () => undefined;
  r.roomReason = (numbers) => numbers ? "Waiting for room on this Mac: memory 93% used." : "Waiting for room on the project's computer.";
  r.heldTasks = () => new Map([[id, undefined]]);
  now("Waiting for room on this Mac: memory 93% used.");
  expect(r.ownerMessage(id, "owner", member).text).toEndWith("so this can go on. Waiting for room on the project's computer.");
  // While something else is still open, that is what it waits for.
  r.queue.update(worker, id, { waitingFor: [first, second] });
  expect(read(r, id).text).toBe("This waits for “Names for agents”, which nobody has started yet.");
});

test("a queued job says what it waits for", () => {
  const r = start(), id = job(r), other = job(r, "Faster start");
  r.currentTaskOf = (agent) => agent === "backend-lead" ? other : undefined;
  expect(says(read(r, id))).toEqual(["Waiting for other work", NOTHING, BACK + " starts this after “Faster start”."]);
  r.queue.update(worker, id, { status: "in_progress" });
  expect(says(read(r, id))).toEqual(["Working", NOTHING, BACK + " has started this and is on “Faster start” right now."]);
  expect(says(read(r, job(r, "Later", null)))).toEqual(["Waiting for other work", NOTHING, `Nobody has started this yet. ${LEAD} decides when it starts.`]);
  const mine = r.queue.create(owner, { text: "Tidy up", source: "api" }).task.id;
  expect(says(read(r, mine)).slice(0, 2)).toEqual(["Waiting for other work", "Nobody is working on this yet"]);
  expect(read(r, mine).line).toBe("Nobody is working on this yet.");
});

test("a dispatched job carries the owner's text, and one in line says that it starts by itself", () => {
  const r = start();
  r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
  r.availableWorkers = () => ["backend-lead"];
  const plan = (title: string, more: object = {}) => ({ title, outcome: "o", history: "h", coordination: "c", verify: "v", candidates: ["backend-lead"], wait: true, ownerText: title + " for you.", ...more });
  const { assignments } = r.dispatch("orchestrator", "1", [plan("First"), plan("Second")]);
  const [first, second] = assignments.map((a) => a.task) as [number, number];
  expect(read(r, first)).toMatchObject({ about: "First for you.", label: "Working" });
  expect(read(r, second)).toMatchObject({ about: "Second for you.", label: "Waiting for other work", text: `This starts by itself when ${BACK} is free.` });
  // With a host that measures its machine, its own sentence is the reason, also for a worker whose next turn waits.
  r.roomReason = (numbers) => numbers ? "Waiting for room on this Mac: memory 93% used." : "Waiting for room on the project's computer.";
  expect(read(r, second).text).toBe(`Waiting for ${BACK}, because nobody else may do this job.`);
  r.queue.update(worker, first, { status: "in_progress" });
  expect(read(r, first).label).toBe("Working");
  r.heldTasks = () => new Map([[first, undefined]]);
  expect(says(read(r, first))).toEqual(["Waiting for other work", "You don't need to do anything", "Waiting for room on this Mac: memory 93% used."]);
  expect(r.ownerMessage(first, "owner", member).text).toBe("Waiting for room on the project's computer.");
  expect(() => r.dispatch("orchestrator", "2", [plan("Third", { ownerText: "See `x`." })])).toThrow("code or a commit id");
});

test("a parent counts its parts", () => {
  const r = start(), id = job(r, "Sharing", "orchestrator", owner);
  const parts = ["a", "b", "c"].map((title) => r.queue.create(lead, { text: title, title, parent: id, assignee: "backend-lead", source: "agent" }).task.id);
  r.queue.update(lead, id, { status: "in_progress" });
  r.queue.update(worker, parts[0]!, { status: "done", result: "ok" });
  r.queue.update(lead, parts[2]!, { status: "cancelled" });
  expect(read(r, id)).toMatchObject({ text: LEAD + " is working on this.", progress: "1 of 2 parts done" });
  r.queue.update(lead, id, { status: "done", result: "ok" });
  expect(read(r, id).progress).toBeUndefined();
});

test("an open question and an approval name the agent that asks", () => {
  const r = start(), id = job(r);
  const { ask } = r.queue.ask(worker, id, { action: "Make the repository public", changes: "Anyone can read it", canUndo: false });
  expect(read(r, id)).toMatchObject({ state: "you", label: "Waiting for you", headline: BACK + " needs your approval", text: "It happens only if you approve it.", replyTo: { id: "backend-lead" } });
  r.queue.update(worker, id, { ownerText: "The copy is ready. Making it public can't be undone, so it is your call." });
  expect(read(r, id)).toMatchObject({ headline: BACK + " needs your approval", text: "The copy is ready. Making it public can't be undone, so it is your call." });
  r.queue.answerAsk(owner, id, ask.id, { answer: "Approve", via: "queue" });
  expect(read(r, id)).toMatchObject({ state: "working", headline: NOTHING, by: null });
  r.queue.ask(worker, id, { question: "Which name?", answers: ["One", "Two"] });
  expect(read(r, id).headline).toBe(BACK + " needs your answer");
});

test("a flag set by hand shows the coordinator's reason until the owner has answered", () => {
  const r = start(), id = job(r);
  r.queue.update(worker, id, { status: "in_progress", note: "Half done" });
  r.queue.update(lead, id, { needsOwner: true, note: "Needs you: sign in to the store, so the build can go out." });
  expect(read(r, id)).toMatchObject({ state: "you", headline: LEAD + " needs you", text: "Sign in to the store, so the build can go out.",
    by: { id: "orchestrator" }, replyTo: { id: "orchestrator", name: LEAD } });
  const { wakes, revision } = write(r, id, "Signed in");
  expect(wakes).toEqual([{ target: "orchestrator", task: id, revision, reason: "owner_reply" }]);
  expect(says(read(r, id))).toEqual(["Waiting for other work", NOTHING + " more now", "This goes on when " + LEAD + " has acted on your reply."]);
  r.queue.ownerReplyReceived(id, "orchestrator", revision);
  expect(read(r, id)).toMatchObject({ text: "This goes on when " + LEAD + " has acted on your reply.", reply: { state: "read" } });
  // Its answer says that it still needs something.
  r.queue.update(lead, id, { ownerText: "The sign-in has run out again. Please sign in once more." });
  expect(read(r, id)).toMatchObject({ state: "you", text: "The sign-in has run out again. Please sign in once more.", reply: { state: "answered", text: "Signed in" } });
  r.queue.update(lead, id, { needsOwner: false });
  expect(read(r, id)).toMatchObject({ state: "working", by: null });
});

test("a first line is a whole sentence", () => {
  expect(firstLine("Decisions, 11:20 AM PT Dec 23: 1. Merge it. 2. Wait.")).toBe("Decisions, 11:20 AM PT Dec 23: 1. Merge it.");
  expect(firstLine("Version 1.2 is out at 10.30. Then the rest.")).toBe("Version 1.2 is out at 10.30.");
  expect(firstLine("He said “go.” Then we went.")).toBe("He said “go.”");
  expect(firstLine("Plan B. Smith signs it. Done")).toBe("Plan B. Smith signs it.");
  expect(firstLine("no end " + "x".repeat(500))).toHaveLength(507);
});

test("a long or technical note behind a flag is not put before the owner", async () => {
  const r = start(), id = job(r), call = as(r, "orchestrator");
  r.queue.update(lead, id, { needsOwner: true, note: "Decisions, 11:20 AM PT Dec 23: 1. Merge 83cbd761. 2. Wait. 3. Ask. 4. Go." });
  expect(read(r, id).text).toBe(LEAD + " marked this for you but did not say in plain words what to do. Reply to ask.");
  await expect(call("task_update", { task: id, needsOwner: true, note: "x" })).rejects.toThrow("Say in ownerText exactly what the owner has to do");
  await call("task_update", { task: id, needsOwner: true, note: "x", ownerText: "Open the email from Amazon and press Confirm. Until then nobody hears about an outage." });
  expect(read(r, id)).toMatchObject({ state: "you", text: "Open the email from Amazon and press Confirm. Until then nobody hears about an outage.", by: { id: "orchestrator" } });
  // The worker goes on with the rest. The owner still has to do the same thing.
  r.queue.update(worker, id, { status: "in_progress", ownerText: "The rest is half done." });
  expect(read(r, id)).toMatchObject({ state: "you", text: "Open the email from Amazon and press Confirm. Until then nobody hears about an outage." });
});

test("a flag without a reason says so, never an older note", () => {
  const r = start(), id = job(r);
  r.queue.update(worker, id, { status: "blocked", note: "Old reason about the build" });
  r.queue.update(lead, id, { needsOwner: true });
  expect(read(r, id)).toMatchObject({ state: "you", text: LEAD + " marked this for you but did not say why. Reply to ask." });
});

test("a job the owner ordered and that nobody else can move waits for the owner", () => {
  const r = start(), id = r.queue.create(owner, { text: "Tidy up", assignee: "backend-lead", source: "api" }).task.id;
  r.queue.update(worker, id, { status: "blocked", note: "Which folder?" });
  expect(says(read(r, id))).toEqual(["Waiting for you", BACK + " needs your reply", BACK + " stopped and needs to know how to go on. Reply to ask why, or to say what to do."]);
  r.queue.update(worker, id, { ownerText: "Two folders look alike. Tell me which one to tidy." });
  expect(says(read(r, id))).toEqual(["Waiting for you", BACK + " needs your reply", "Two folders look alike. Tell me which one to tidy."]);
  const { revision } = write(r, id, "The first");
  expect(says(read(r, id))).toEqual(["Waiting for other work", NOTHING, "This goes on when " + BACK + " has acted on your reply."]);
  r.queue.ownerReplyReceived(id, "backend-lead", revision);
  r.queue.update(worker, id, { status: "in_progress" });
  r.queue.update(system, id, { status: "blocked", note: "The subscription has reached its limit. Retry this when it has room again." });
  expect(read(r, id)).toMatchObject({ state: "you", act: "retry", headline: "This stopped and needs you", text: "The subscription has reached its limit. Retry this when it has room again." });
  // The host's own reason, but the coordinator deals with it.
  const theirs = job(r);
  r.queue.update(system, theirs, { status: "blocked", note: "Delivery refused." });
  expect(says(read(r, theirs))).toEqual(["Waiting for other work", NOTHING, `Delivery refused. ${LEAD} decides how it goes on.`]);
});

test("a worker that went idle is named, not the host's instruction to it", () => {
  const r = start();
  r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
  r.availableWorkers = () => [];
  const { task: id } = r.send("orchestrator", "backend-lead", "assign", "Order", "1", undefined, false, "Faster start", "LM opens faster.");
  r.reconcileDispatches(Date.now() + 120_000, () => true);
  // Its notice has not been read yet, so it isn't idle.
  expect(r.queue.get(id!).status).toBe("queued");
  const db = (r as unknown as { db: Database }).db;
  db.run("INSERT INTO cursors(recipient,last) VALUES('backend-lead',1000)");
  r.reconcileDispatches(Date.now() + 120_000, () => true);
  expect(r.queue.get(id!).status).toBe("blocked");
  expect(read(r, id!)).toMatchObject({ about: "LM opens faster.", text: `${BACK} stopped without a result. ${LEAD} decides how it goes on.` });
});

test("the owner's reply goes to the agent that asked, then the one with the task, then the coordinator", () => {
  const r = start(), id = job(r, "Clean copy", "frontend-lead");
  const target = () => r.replyTo(id);
  expect(target()).toBe("frontend-lead");
  r.queue.update(lead, id, { needsOwner: true, note: "Needs you: pay" });
  expect(target()).toBe("orchestrator");
  r.queue.update(lead, id, { needsOwner: false });
  r.queue.ask(peer, id, { action: "Publish", changes: "Public", canUndo: false });
  expect(target()).toBe("frontend-lead");
  // A finished task still reaches the agent that did it, and one that nobody has the coordinator.
  const done = job(r);
  r.queue.update(worker, done, { status: "done", result: "ok" });
  expect(write(r, done, "And the other one?").wakes.map((w) => w.target)).toEqual(["backend-lead"]);
  expect(r.replyTo(job(r, "Unassigned", null))).toBe("orchestrator");
});

test("a retired agent's task sends the reply to the coordinator and keeps the agent's name", () => {
  const r = start();
  r.spawn("orchestrator", "heron", "Heron", "Do the job.");
  const id = job(r, "Clean copy", "heron");
  r.queue.update({ kind: "agent", id: "heron" }, id, { status: "done", result: "ok", ownerText: "The copy is up." });
  expect(read(r, id)).toMatchObject({ text: "The copy is up.", by: { id: "heron", name: "Heron" }, replyTo: { id: "heron" } });
  r.retire("orchestrator", "heron", "No more work");
  expect(read(r, id)).toMatchObject({ text: "The copy is up.", by: { id: "heron", name: "Heron" }, replyTo: { id: "orchestrator", name: LEAD } });
  expect(write(r, id, "Is it public?").wakes).toMatchObject([{ target: "orchestrator", reason: "owner_reply" }]);
});

test("an owed reply moves to the coordinator when its reader is gone", () => {
  const r = start();
  r.spawn("orchestrator", "heron", "Heron", "Do the job.");
  const id = job(r, "Clean copy", "heron");
  r.queue.update({ kind: "agent", id: "heron" }, id, { status: "done", result: "ok" });
  const [wake] = write(r, id, "Is it public?").wakes;
  r.queue.oweWake(owner, wake!);
  r.retire("orchestrator", "heron", "No more work");
  expect(r.queue.unreadReplies()).toEqual([{ task: id, to: "heron", waked: true }]);
  expect(r.queue.oweReply(id, r.replyTo(id)!)).toBe(true);
  expect(r.queue.owedWakes()).toMatchObject([{ target: "orchestrator", task: id, reasons: "owner_reply" }]);
  expect(read(r, id).reply).toMatchObject({ to: { id: "orchestrator" }, state: "sent" });
  // Once an agent has answered, nobody gets it again.
  r.queue.ownerReplyReceived(id, "orchestrator", r.queue.owedWakes()[0]!.revision);
  expect(r.queue.unreadReplies()).toEqual([]);
  r.queue.update(lead, id, { ownerText: "Yes, it is public." });
  expect(r.queue.oweReply(id, "backend-lead")).toBe(false);
});

test("the ticket shows what became of the owner's words: sent, read, and the agent's answer", () => {
  const r = start(), id = job(r);
  r.queue.update(worker, id, { status: "done", result: "ok", ownerText: "The copy is up." });
  const { revision } = write(r, id, "Is it public?");
  expect(read(r, id)).toMatchObject({ state: "done", text: "The copy is up.", reply: { text: "Is it public?", to: { name: BACK }, state: "sent" } });
  r.queue.ownerReplyReceived(id, "backend-lead", revision);
  expect(read(r, id).reply!.state).toBe("read");
  // A note is an answer too, for an agent that did not renew the message.
  r.queue.update(worker, id, { note: "Yes, since noon." });
  expect(read(r, id)).toMatchObject({ text: "The copy is up.", reply: { state: "answered", answer: { text: "Yes, since noon.", by: { name: BACK } } } });
  r.queue.update(worker, id, { ownerText: "The copy is public since noon." });
  expect(read(r, id)).toMatchObject({ text: "The copy is public since noon.", reply: { state: "answered" } });
  expect(read(r, id).reply!.answer).toBeUndefined();
  // The next words start over.
  write(r, id, "Thanks. Take it down again.");
  expect(read(r, id).reply).toMatchObject({ text: "Thanks. Take it down again.", state: "sent" });
});

test("a retry of the same reply reaches nobody twice, even when the reader has changed", () => {
  const r = start(), id = job(r);
  const send = (recipient: string) => r.queue.message(owner, id, { text: "Go on", request: "k", fromOwner: true, recipient });
  expect(send("backend-lead").replay).toBe(false);
  expect(send("orchestrator").replay).toBe(true);
  expect(r.queue.detail(id).activity.filter((a) => a.kind === "message")).toHaveLength(1);
});

test("a teammate reads the state and no words between the owner and the agents", () => {
  const r = start(), id = job(r), other = job(r, "Bigger plan", "frontend-lead");
  r.queue.update(worker, id, { status: "blocked", waitingFor: [other], ownerText: "Your bank details are missing." });
  write(r, id, "They are 12345");
  const m = r.ownerMessage(id, "owner", member), all = JSON.stringify(m);
  // The whole Queue is theirs to read, so the work it waits for has a name.
  expect(m.text).toBe("This waits for “Bigger plan”, which Frontend Lead starts later.");
  for (const secret of ["bank", "12345"]) expect(all).not.toContain(secret);
  expect([m.replyTo, m.reply, m.about]).toEqual([undefined, undefined, undefined]);
  r.queue.update(lead, id, { needsOwner: true, note: "Needs you: bank details" });
  const waiting = r.ownerMessage(id, "owner", member);
  expect([waiting.label, waiting.headline, waiting.text]).toEqual(["Waiting for the owner", "Waiting for the owner", "This goes on when the owner has answered."]);
  r.queue.update(owner, id, { status: "cancelled" }, { owner: true });
  expect(r.ownerMessage(id, "owner", member).text).toBe("The owner cancelled this.");
});

test("work that can't be billed yet offers Adopt beside the message", () => {
  const r = start(), id = job(r);
  const db = (r as unknown as { db: Database }).db;
  r.queue.update(system, id, { status: "blocked", needsOwner: true, note: "x" });
  db.run("UPDATE task_activity SET data=json_object('code',?) WHERE task=? AND kind='note'", [UNATTRIBUTED, id]);
  expect(read(r, id)).toMatchObject({ state: "you", act: "adopt", headline: "Decide whether this runs" });
  expect(r.ownerMessage(id, "owner", member).act).toBeUndefined();
});

test("a text for the owner is short and plain", () => {
  expect(ownerText("  Two  things.\nThen “This.” Done at 10.30, in v1.2. ")).toBe("Two things. Then “This.” Done at 10.30, in v1.2.");
  for (const [value, why] of [["", "is a short text"], ["One. Two. Three. Four.", "three sentences"], ["x".repeat(401), "too long"], ["Run `bun`", "code"],
    ["Commit 83cbd761 is up", "code"], ["Pay\u202eno", "can't see"], [3, "is a short text"]] as const) expect(() => ownerText(value)).toThrow(why);
  // Plain numbers and words are neither.
  expect(ownerText("12000000 people read the facade")).toBeTruthy();
});

test("an unattended run has no text for an owner", () => {
  const params = (r: FactoryRuntime) => ["factory_task_create", "factory_task_update", "factory_send", "factory_update"].map((name) => {
    const { inputSchema } = r.bind("orchestrator", "s").tools.find((t) => t.spec.name === name)!.spec;
    return [Object.hasOwn((inputSchema as { properties: object }).properties, "ownerText"), (inputSchema as { required: string[] }).required.includes("ownerText")];
  });
  expect(params(start(":memory:", true))).toEqual([[false, false], [false, false], [false, false], [false, false]]);
  expect(params(start())).toEqual([[true, true], [true, false], [true, false], [true, false]]);
});

test("a database from before keeps its tasks readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "owner-message-"));
  temp.push(dir);
  const file = join(dir, "factory.db");
  let r = start(file);
  const id = job(r);
  r.queue.update(worker, id, { status: "blocked", note: "Old words" });
  r.close(); runtimes.delete(r);
  const db = new Database(file);
  db.exec("ALTER TABLE tasks DROP COLUMN about; ALTER TABLE tasks DROP COLUMN owner_text;");
  db.close();
  r = start(file);
  expect(read(r, id).text).toBe(`${BACK} stopped and needs to know how to go on. ${LEAD} decides how it goes on.`);
  r.queue.update(worker, id, { ownerText: "I need a decision." });
  r.close(); runtimes.delete(r);
  expect(read(start(file), id).text).toBe("I need a decision.");
});
