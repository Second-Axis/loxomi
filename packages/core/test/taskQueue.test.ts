import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FactoryRuntime, loadFactory, type Principal, type ToolCtx, type TurnStart } from "../src";

const template = join(import.meta.dir, "./fixtures/lead-team");
const temp: string[] = [];
const runtimes = new Set<FactoryRuntime>();
function start(db = ":memory:") {
  const runtime = new FactoryRuntime(loadFactory(template), db);
  runtimes.add(runtime);
  return runtime;
}
function stop(runtime: FactoryRuntime) {
  runtime.close();
  runtimes.delete(runtime);
}
function dbFile() {
  const dir = mkdtempSync(join(tmpdir(), "task-queue-"));
  temp.push(dir);
  return join(dir, "factory.db");
}
afterEach(() => {
  for (const runtime of runtimes) stop(runtime);
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function asAgent(runtime: FactoryRuntime, id: string) {
  const session = id + "-session";
  const bound = runtime.bind(id, session);
  const call = async (name: string, args: object) => {
    const tool = bound.tools.find((t) => t.spec.name === "factory_" + name);
    if (!tool) throw new Error("No tool " + name);
    return JSON.parse(await tool.run(args, { sessionId: session } as ToolCtx));
  };
  return { ...bound, call };
}
const aakash: Principal = { kind: "user", id: "aakash", name: "Aakash" };
const kabir: Principal = { kind: "user", id: "kabir@example.com" };
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/task-queue.json"), "utf8"));

test("a direct human request is one task with verbatim text, author and the addressee as default assignee", () => {
  const r = start();
  const text = "  Fix the login redirect.\nKeep the old cookie name.  ";
  const change = r.queue.create(aakash, { text, assignee: "frontend-lead", source: "chat", deliver: true });
  const detail = r.queue.detail(change.task.id);
  expect(detail.request).toMatchObject({ text, author: aakash, source: "chat" });
  expect(detail.task).toMatchObject({
    assignee: "frontend-lead", requester: aakash, status: "queued", legacyState: "queued", urgency: "normal",
    tags: [], revision: 1, title: "Fix the login redirect.", needsOwner: false, parent: null, children: [],
  });
  // A direct human request is delivered as the human's own job, not as a wake.
  expect(change.wakes).toEqual([]);
  expect(r.queue.pendingDeliveries()).toEqual([change.task.id]);
  expect(r.queue.owed(change.task.id)).toMatchObject({ target: "frontend-lead", author: aakash, text });
  r.queue.delivered(change.task.id);
  expect(r.queue.owed(change.task.id)).toBeNull();
  // The legacy inbox still shows it, with only the legacy columns.
  expect(r.openTasks("frontend-lead")).toEqual([
    { id: change.task.id, issuer: "user:aakash", worker: "frontend-lead", state: "queued", brief: text },
  ]);
  // LM's line about a turn has ids and enums only, never request text. The instructions don't change with the Queue.
  const agent = asAgent(r, "frontend-lead"), instructions = agent.roleInstructions(), row = [change.task.id, 1, "queued", "normal", "frontend-lead", "user:aakash", 0];
  expect(agent.turnFacts()).toEqual({ queue: { rows: [row], open: [change.task.id] } } as never);
  expect(instructions).not.toContain("Keep the old cookie name");
  r.queue.create(kabir, { text: "Second task", source: "api", assignee: "frontend-lead" });
  expect(agent.roleInstructions()).toBe(instructions);
});

test("any worker can list, read, claim, reassign, update and finish any task with no hierarchy", async () => {
  const r = start();
  const backlog = r.queue.create(kabir, { text: "Write the release notes", source: "api", urgency: "low", tags: ["docs"] }).task;
  expect(backlog.assignee).toBeNull();
  const ci = asAgent(r, "ci-management");
  const orch = asAgent(r, "orchestrator");
  const front = asAgent(r, "frontend-lead");
  expect((await ci.call("tasks", { assignee: "none" })).map((t: { id: number }) => t.id)).toEqual([backlog.id]);
  // A worker with no reporting relationship claims it.
  const claimed = await ci.call("task_update", { task: backlog.id, assignee: "ci-management", status: "in_progress", revision: 1 });
  expect(claimed.task).toMatchObject({ assignee: "ci-management", status: "in_progress", participants: ["ci-management"] });
  expect(claimed.notify).toEqual([]); // claiming your own task wakes no one
  // A stale write is refused, the current task is unchanged.
  await expect(front.call("task_update", { task: backlog.id, urgency: "urgent", revision: 1 })).rejects.toThrow("Stale");
  // Orchestrator has no special queue rights, and no fewer.
  const moved = await orch.call("task_update", { task: backlog.id, assignee: "frontend-lead", urgency: "high" });
  expect(moved.notify.map((n: { target: string }) => n.target)).toEqual(["frontend-lead"]);
  await front.call("task_update", { task: backlog.id, note: "Drafted section one" });
  const done = await front.call("task_update", { task: backlog.id, status: "done", result: "Notes are in docs/release.md" });
  expect(done.task.status).toBe("done");
  expect(done.notify).toEqual([]); // the requester is a human; they read the task
  const detail = await ci.call("task", { task: backlog.id });
  expect(detail.result).toMatchObject({ text: "Notes are in docs/release.md", author: { kind: "agent", id: "frontend-lead" } });
  expect(detail.activity.map((a: { kind: string }) => a.kind)).toEqual([
    "created", "assigned", "status", "assigned", "urgency", "note", "result", "status",
  ]);
  expect(detail.activity.map((a: { revision: number }) => a.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect((await ci.call("task", { task: backlog.id, since: 6 })).activity.map((a: { kind: string }) => a.kind)).toEqual(["result", "status"]);
  await expect(ci.call("task_update", { task: backlog.id, assignee: "nobody" })).rejects.toThrow("Unknown assignee");
  await expect(ci.call("task_update", { task: 99999, note: "x" })).rejects.toThrow("Task not found");
});

test("a worker's handoff identifies the committed revision while keeping the original activity body", async () => {
  const db = dbFile();
  const r = start(db);
  const orch = asAgent(r, "orchestrator");
  const back = asAgent(r, "backend-lead");
  const { task: { id: task } } = await orch.call("task_create", { request: "api", text: "Build the API", assignee: "backend-lead" });
  const held = await back.call("task_update", { task, status: "blocked", note: "Waiting for a fixture" });
  const event = held.notify[0].event;
  expect(r.wakeOf(event)).toMatchObject({ task, revision: held.revision, reason: "blocked" });
  expect(r.inbox("orchestrator").events[0]?.body).toBe("Waiting for a fixture");
  const done = await back.call("task_update", { task, status: "done", result: "API verified" });
  expect(done.notify[0].event).toBe(event);
  await back.call("task_update", { task, note: "A later unrelated note" });
  stop(r);
  const restored = start(db);
  expect(restored.wakeOf(event)).toMatchObject({ task, revision: done.revision, reason: "result" });
  expect(restored.inbox("orchestrator").events[0]?.body).toBe("API verified");
});

test("reopening completed work wakes its assignee once, restores monitoring and keeps the prior result in history", async () => {
  const r = start();
  r.availableWorkers = () => ["backend-lead"];
  const orch = asAgent(r, "orchestrator");
  const back = asAgent(r, "backend-lead");
  const { task: { id: task } } = await orch.call("task_create", { request: "api", text: "Build the API", assignee: "backend-lead" });
  await r.deliverNext("backend-lead", async () => {});
  await back.call("task_update", { task, status: "done", result: "Unit tests passed" });
  r.reconcileDispatches(Date.now() + 65_000, () => true);
  const args = { task, note: "Verify integration after the interface changed", status: "in_progress", request: "follow-up" };
  const opened = await orch.call("task_update", args);
  expect(opened.notify.map((n: { target: string }) => n.target)).toEqual(["backend-lead"]);
  expect(r.wakeOf(opened.notify[0].event)).toMatchObject({ task, revision: opened.revision });
  expect(await orch.call("task_update", args)).toMatchObject({ replay: true, notify: [] });
  expect((await orch.call("task_update", { task, status: "in_progress" })).notify).toEqual([]);
  const detail = r.queue.detail(task);
  expect(detail.result).toBeNull();
  expect(detail.activity.filter(a => a.kind === "result").map(a => a.text)).toEqual(["Unit tests passed"]);
  expect(await r.deliverNext("backend-lead", async () => {})).toBe(true);
  expect(await r.deliverNext("backend-lead", async () => {})).toBe(false);
  r.reconcileDispatches(Date.now() + 65_000, () => true);
  expect(r.queue.get(task).status).toBe("blocked");
});

test("a worker resuming its own task does not receive a second turn or inherit a stale result", async () => {
  const r = start();
  const worker = asAgent(r, "backend-lead");
  const { task: { id: task } } = await worker.call("task_create", { request: "api", text: "Test the API", assignee: "backend-lead" });
  await worker.call("task_update", { task, status: "done", result: "First run" });
  const reopened = await worker.call("task_update", { task, status: "queued" });
  expect(reopened.notify).toEqual([]);
  expect(r.queue.detail(task).result).toBeNull();
  await worker.call("task_update", { task, status: "done", result: "Second run" });
  expect(r.queue.detail(task).result?.text).toBe("Second run");
  expect(r.queue.detail(task).activity.filter(a => a.kind === "result").length).toBe(2);
});

test("a clarification cannot demote an undelivered assignment into an unrelated live turn", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const created = await orch.call("task_create", { request: "api", text: "Verify the API", assignee: "backend-lead" });
  const task = created.task.id;
  const detail = await orch.call("task_message", { task, text: "Include the CLI", request: "cli" });
  const event = created.notify[0].event;
  expect(detail.notify[0].event).toBe(event);
  expect(r.steerable(event)).toBe(false);
  expect(r.wakeOf(event)).toMatchObject({ task, revision: detail.revision, reason: "assigned" });
});

test("a change during delivery stays queued after the host acknowledges the earlier revision", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const { task: { id: task } } = await orch.call("task_create", { request: "api", text: "Verify the API", assignee: "backend-lead" });
  const received: number[] = [];
  await r.deliverNext("backend-lead", async e => {
    received.push(r.wakeOf(e.id)!.revision!);
    for (const request of ["client", "server"])
      await orch.call("task_message", { task, text: "Include " + request, request });
    expect(r.wakeOf(e.id)!.revision).toBe(1);
  });
  expect(await r.deliverNext("backend-lead", async e => {
    received.push(r.wakeOf(e.id)!.revision!);
    expect(r.steerable(e.id)).toBe(true);
  })).toBe(true);
  expect(received).toEqual([1, 3]);
  expect(await r.deliverNext("backend-lead", async () => {})).toBe(false);
});

test("peer delegation with linked split, coalesced notices and a dependent result wake", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const front = asAgent(r, "frontend-lead");
  const back = asAgent(r, "backend-lead");
  const parent = r.queue.create(aakash, { text: "Ship the queue", assignee: "orchestrator", source: "chat", deliver: true }).task;
  const child = await orch.call("task_create", {
    text: "Build the API", assignee: "backend-lead", parent: parent.id, urgency: "urgent", request: "split-1",
  });
  expect(child.notify).toHaveLength(1);
  expect(child.notify[0].target).toBe("backend-lead");
  // A replay returns the same task and creates nothing.
  const replay = await orch.call("task_create", {
    text: "Build the API", assignee: "backend-lead", parent: parent.id, urgency: "urgent", request: "split-1",
  });
  expect(replay).toMatchObject({ replay: true, notify: [] });
  expect(replay.task.id).toBe(child.task.id);
  await expect(orch.call("task_create", { text: "Different", request: "split-1" })).rejects.toThrow("Conflicting");
  expect(r.queue.get(parent.id).children).toEqual([child.task.id]);
  expect(r.queue.get(child.task.id)).toMatchObject({ parent: parent.id, requester: { kind: "agent", id: "orchestrator" } });

  // Two messages before backend-lead reads: one pending notice, rewritten to the latest revision.
  await front.call("task_message", { task: child.task.id, text: "Use ISO timestamps", to: ["backend-lead"], request: "m1" });
  await front.call("task_message", { task: child.task.id, text: "And no-store headers", to: ["backend-lead"], request: "m2" });
  const inbox = r.inbox("backend-lead").events.filter((e) => e.task === child.task.id);
  expect(inbox.filter((e) => e.sender === "frontend-lead")).toHaveLength(1);
  const latest = r.queue.get(child.task.id).revision;
  expect(inbox.find((e) => e.sender === "frontend-lead")!.text).toBe(
    "Task " + child.task.id + " revision " + latest + " · message. Read the latest with factory_task.");
  // The latest notice covers both messages. Read after the previously seen revision.
  const changes = await back.call("task", { task: child.task.id, since: child.task.revision, changesOnly: true });
  expect(changes.task.revision).toBe(latest);
  expect(changes.activity.filter((a: { kind: string }) => a.kind === "message")
    .map((a: { text: string }) => a.text)).toEqual(["Use ISO timestamps", "And no-store headers"]);
  // The notice carries no peer text. The task keeps it.
  expect(inbox.some((e) => e.text.includes("ISO"))).toBe(false);
  expect((await back.call("task", { task: child.task.id })).activity.filter((a: { kind: string }) => a.kind === "message")
    .map((a: { text: string }) => a.text)).toEqual(["Use ISO timestamps", "And no-store headers"]);
  expect((await back.call("task", { task: child.task.id })).activity.find((a: { kind: string }) => a.kind === "message"))
    .toMatchObject({ to: ["backend-lead"], recipient: { kind: "agent", id: "backend-lead" }, actor: { kind: "agent", id: "frontend-lead" } });

  // Progress does not wake anyone. Review and done wake the requesting agent;
  // done also wakes whoever owns the parent outcome.
  expect((await back.call("task_update", { task: child.task.id, status: "in_progress", note: "started" })).notify).toEqual([]);
  expect((await back.call("task_update", { task: child.task.id, status: "in_review" })).notify.map((n: { target: string }) => n.target)).toEqual(["orchestrator"]);
  const done = await back.call("task_update", { task: child.task.id, status: "done", result: "API at /factories/:id/tasks" });
  expect(done.notify.map((n: { target: string }) => n.target)).toEqual(["orchestrator"]);
  expect(r.queue.get(parent.id).revision).toBe(2); // the delegation is on the parent's history
});

test("legacy assign, update and messages extend the same records compatibly", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const back = asAgent(r, "backend-lead");
  // A queue task reserves its id, so a later legacy assignment cannot collide.
  const queued = r.queue.create(aakash, { text: "first", assignee: "backend-lead", source: "chat" }).task;
  const sent = await orch.call("send", { to: "backend-lead", kind: "assign", text: "Legacy brief\nwith detail", request: "a1" });
  expect(sent.task).not.toBe(queued.id);
  expect(r.queue.get(sent.task)).toMatchObject({ assignee: "backend-lead", status: "queued", source: "agent", title: "Legacy brief" });
  await back.call("update", { task: sent.task, state: "accepted", text: "on it" });
  expect(r.queue.get(sent.task)).toMatchObject({ status: "in_progress", legacyState: "accepted" });
  await back.call("send", { to: "orchestrator", kind: "message", text: "Question about scope", request: "q1", task: sent.task });
  expect(r.inbox("orchestrator").events.at(-1)!.text).toContain("Read the latest with factory_task");
  // Replay of a task message is deduped; a changed body under the same key conflicts.
  expect((await back.call("send", { to: "orchestrator", kind: "message", text: "Question about scope", request: "q1", task: sent.task })).replay).toBe(true);
  await expect(back.call("send", { to: "orchestrator", kind: "message", text: "Other", request: "q1", task: sent.task })).rejects.toThrow("Conflicting");
  await back.call("update", { task: sent.task, state: "completed", text: "Full report text" });
  expect(r.queue.detail(sent.task).result!.text).toBe("Full report text");
  expect(r.queue.get(sent.task)).toMatchObject({ status: "done", legacyState: "completed" });
  // A legacy update on a human-requested task does not try to deliver to the human.
  await back.call("update", { task: queued.id, state: "accepted", text: "ok" });
  expect(await back.call("update", { task: queued.id, state: "completed", text: "done" })).toMatchObject({ recipient: null });
  // Cancelled stays historical.
  const c = await orch.call("send", { to: "backend-lead", kind: "assign", text: "Drop me", request: "a2" });
  await orch.call("update", { task: c.task, state: "cancelled", text: "not needed" });
  await expect(back.call("task_update", { task: c.task, status: "queued" })).rejects.toThrow("historical");
  expect((await back.call("tasks", { scope: "all", status: "cancelled" })).map((t: { id: number }) => t.id)).toEqual([c.task]);
});

test("older databases migrate in place and everything survives a restart", async () => {
  const file = dbFile();
  // An older host's schema and rows.
  const factoryId = loadFactory(template).id;
  const old = new Database(file, { create: true });
  old.exec(`
    CREATE TABLE factory(id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL);
    CREATE TABLE events(id INTEGER PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      kind TEXT NOT NULL, task INTEGER, text TEXT NOT NULL, request TEXT,
      created INTEGER DEFAULT (unixepoch()), UNIQUE(sender, request));
    CREATE TABLE cursors(recipient TEXT PRIMARY KEY, last INTEGER NOT NULL);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, issuer TEXT NOT NULL, worker TEXT NOT NULL, state TEXT NOT NULL, brief TEXT NOT NULL);
  `);
  old.run("INSERT INTO factory VALUES (1, ?)", [factoryId]);
  old.run("INSERT INTO events(id,sender,recipient,kind,task,text,request) VALUES (7,'orchestrator','backend-lead','assign',7,'Old brief','k')");
  old.run("INSERT INTO tasks VALUES (7,'orchestrator','backend-lead','accepted','Old brief')");
  old.run("INSERT INTO cursors VALUES ('backend-lead', 7)");
  old.close();

  let r = start(file);
  expect(r.queue.get(7)).toMatchObject({ status: "in_progress", legacyState: "accepted", assignee: "backend-lead",
    requester: { kind: "agent", id: "orchestrator" }, revision: 1, title: "Old brief" });
  expect(r.openTasks("backend-lead")).toEqual([{ id: 7, issuer: "orchestrator", worker: "backend-lead", state: "accepted", brief: "Old brief" }]);
  const human = r.queue.create(aakash, { text: "After upgrade", assignee: "frontend-lead", source: "chat", deliver: true }).task;
  expect(human.id).toBeGreaterThan(7);
  r.queue.update(asPrincipal("backend-lead"), 7, { note: "still going" });
  stop(r);

  r = start(file);
  expect(r.queue.get(7).revision).toBe(2);
  expect(r.queue.pendingDeliveries()).toEqual([human.id]); // an unconfirmed delivery is still owed after restart
  expect(await r.deliverNext("backend-lead", async () => {})).toBe(false); // cursor 7 survived
  // Reopening is idempotent: no duplicate migration or revision bump.
  stop(r);
  r = start(file);
  expect(r.queue.get(7).revision).toBe(2);
  expect(r.queue.detail(7).activity.map((a) => a.kind)).toEqual(["note"]);
});

test("owed deliveries settle once the task leaves queued or in progress", () => {
  const r = start();
  const t = r.queue.create(aakash, { text: "x", assignee: "backend-lead", source: "chat", deliver: true }).task;
  r.queue.update(aakash, t.id, { status: "cancelled" });
  expect(r.queue.owed(t.id)).toBeNull();
  expect(r.queue.pendingDeliveries()).toEqual([]);
});

test("the shared fixture matches the produced summary shape", () => {
  const r = start();
  const parent = r.queue.create(aakash, { text: "Fix login redirect", assignee: "frontend-lead", urgency: "high", tags: ["auth"], source: "chat" }).task;
  const keys = Object.keys(fixture.normal).sort();
  expect(Object.keys(r.queue.get(parent.id)).sort()).toEqual(keys.filter((k) => k !== "active" && k !== "caps"));
  expect(Object.keys(fixture.hard).sort()).toEqual(keys);
  for (const s of [fixture.normal.status, fixture.hard.status]) expect(["queued", "in_progress", "blocked", "in_review", "done", "paused", "cancelled"]).toContain(s);
});

function asPrincipal(id: string): Principal {
  return { kind: "agent", id };
}

test("plain peer messages attach to the current or single shared task, otherwise open a private conversation task", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const front = asAgent(r, "frontend-lead");
  const back = asAgent(r, "backend-lead");
  const current = new Map<string, number>();
  r.currentTaskOf = (agent) => current.get(agent);
  const parent = r.queue.create(aakash, { text: "Ship it", assignee: "frontend-lead", source: "chat" }).task;
  const child = (await front.call("task_create", { text: "API part", assignee: "backend-lead", parent: parent.id, request: "c" })).task;
  const lastEvent = (to: string) => r.inbox(to).events.at(-1)!;

  // 1. Current task: backend-lead is delivering the child and frontend-lead is involved.
  current.set("backend-lead", child.id);
  const sent = await back.call("send", { to: "frontend-lead", kind: "message", text: "FULL REPORT: API done, see diff", request: "r1" });
  expect(sent).toMatchObject({ task: child.id, attributed: "current", replay: false });
  expect(lastEvent("frontend-lead").text).toBe("Task " + child.id + " revision " + sent.revision + " · message. Read the latest with factory_task.");
  expect(r.inbox("frontend-lead").events.some((e) => e.text.includes("FULL REPORT"))).toBe(false);
  const held = r.queue.detail(child.id).activity.filter((a) => a.kind === "message");
  expect(held).toEqual([expect.objectContaining({ text: "FULL REPORT: API done, see diff", actor: { kind: "agent", id: "backend-lead" }, to: ["frontend-lead"] })]);

  // Replay: same attribution and activity, no second activity or notice.
  const events = r.inbox("frontend-lead").events.length;
  expect(await back.call("send", { to: "frontend-lead", kind: "message", text: "FULL REPORT: API done, see diff", request: "r1" }))
    .toMatchObject({ id: sent.id, task: child.id, revision: sent.revision, attributed: "current", replay: true });
  expect(r.queue.detail(child.id).activity.filter((a) => a.kind === "message")).toHaveLength(1);
  expect(r.inbox("frontend-lead").events).toHaveLength(events);
  await expect(back.call("send", { to: "frontend-lead", kind: "message", text: "changed", request: "r1" })).rejects.toThrow("Conflicting");

  // 3. The recipient is not involved in the sender's current task: a separate
  // private conversation task, and nothing is added to the unrelated task.
  const before = r.queue.get(child.id);
  const direct = await back.call("send", { to: "orchestrator", kind: "message", text: "Unrelated question", request: "r2" });
  expect(direct).toMatchObject({ attributed: "conversation", replay: false });
  expect(direct.task).not.toBe(child.id);
  const convo = r.queue.get(direct.task);
  expect(convo).toMatchObject({ requester: { kind: "agent", id: "backend-lead" }, assignee: "orchestrator", source: "agent",
    visibility: "private", tags: ["conversation"] });
  expect(r.queue.detail(direct.task).request.text).toBe("Unrelated question");
  expect(lastEvent("orchestrator")).toMatchObject({ kind: "message", task: direct.task,
    text: "Task " + direct.task + " revision " + direct.revision + " · message. Read the latest with factory_task." });
  // The inbox fallback shows the full body to its own recipient only.
  expect(lastEvent("orchestrator").body).toBe("Unrelated question");
  expect(r.inbox("frontend-lead").events.some((e) => JSON.stringify(e).includes("Unrelated question"))).toBe(false);
  expect(r.queue.get(child.id)).toMatchObject({ revision: before.revision, participants: before.participants });
  expect(r.inbox("orchestrator").events.some((e) => e.text.includes("API part"))).toBe(false);
  // Replay: the same conversation, no second task, activity or notice.
  const tasks = r.queue.list({ scope: "all" }).length;
  const orchEvents = r.inbox("orchestrator").events.length;
  expect(await back.call("send", { to: "orchestrator", kind: "message", text: "Unrelated question", request: "r2" }))
    .toMatchObject({ id: direct.id, task: direct.task, revision: direct.revision, attributed: "conversation", replay: true });
  expect(r.queue.list({ scope: "all" })).toHaveLength(tasks);
  expect(r.inbox("orchestrator").events).toHaveLength(orchEvents);

  // 2. No current task: the single shared open task is used.
  current.clear();
  const shared = await front.call("send", { to: "backend-lead", kind: "message", text: "Shared note", request: "r3" });
  expect(shared).toMatchObject({ task: child.id, attributed: "shared" });

  // Ambiguous: a second shared task → a separate conversation; neither shared task changes.
  const second = (await front.call("task_create", { text: "Second shared", assignee: "backend-lead", request: "c2" })).task;
  const revs = [r.queue.get(child.id).revision, r.queue.get(second.id).revision];
  const ambiguous = await front.call("send", { to: "backend-lead", kind: "message", text: "Which task?", request: "r4" });
  expect(ambiguous.attributed).toBe("conversation");
  expect([child.id, second.id]).not.toContain(ambiguous.task);
  expect([r.queue.get(child.id).revision, r.queue.get(second.id).revision]).toEqual(revs);
  expect(lastEvent("backend-lead").text).not.toContain("Which task?");

  // direct: true never attaches, even when a current task matches.
  current.set("backend-lead", child.id);
  const forced = await back.call("send", { to: "frontend-lead", kind: "message", text: "Plain on purpose", request: "r5", direct: true });
  expect(forced.attributed).toBe("conversation");
  expect(r.queue.detail(forced.task).request.text).toBe("Plain on purpose");

  // Unchanged: explicit task and assign.
  const explicit = await back.call("send", { to: "orchestrator", kind: "message", text: "On parent", request: "r6", task: parent.id });
  expect(explicit.task).toBe(parent.id);
  expect(explicit.attributed).toBeUndefined();
  const assigned = await orch.call("send", { to: "backend-lead", kind: "assign", text: "New brief", request: "r7" });
  expect(lastEvent("backend-lead")).toMatchObject({ kind: "assign", text: "New brief", task: assigned.task });
});

test("workload: exact counts past list caps, each task once, subtasks flat, other Factories isolated", async () => {
  const r = start();
  const other = start();
  const orch = asAgent(r, "orchestrator");
  for (let i = 0; i < 60; i++) r.queue.create(aakash, { text: "Bulk " + i, assignee: "backend-lead", source: "chat" });
  const parent = r.queue.create(aakash, { text: "Parent", assignee: "backend-lead", source: "chat" }).task;
  await asAgent(r, "backend-lead").call("task_create", { text: "Sub", assignee: "backend-lead", parent: parent.id, request: "s" });
  other.queue.create(aakash, { text: "Other Factory", assignee: "backend-lead", source: "chat" });
  // The task list is capped by its limit; the workload is not.
  expect(await orch.call("tasks", { assignee: "backend-lead", status: "queued" })).toHaveLength(50);
  const w = r.queue.workload("backend-lead");
  expect(w.counts).toMatchObject({ queued: 62, open: 62 });
  expect(new Set(w.ids.queued).size).toBe(62);
  expect(w).toMatchObject({ idsComplete: true, parentsWithOpenSubtasks: 1 });
  // IDs past the cap say so; the count stays exact.
  const capped = r.queue.workload("backend-lead", 10);
  expect(capped.counts.queued).toBe(62);
  expect(capped.ids.queued).toHaveLength(10);
  expect(capped.idsComplete).toBe(false);
  // Another Factory's records never mix in.
  expect(other.queue.workload("backend-lead").counts.queued).toBe(1);
  // Unknown or idle workers report zero, not missing.
  expect(r.queue.workload("pr-review").counts.open).toBe(0);
  // Legacy factory_update transitions map onto the same buckets.
  const legacy = await orch.call("send", { to: "frontend-lead", kind: "assign", text: "Legacy brief", request: "l" });
  expect(r.queue.workload("frontend-lead").counts.queued).toBe(1);
  await asAgent(r, "frontend-lead").call("update", { task: legacy.task, state: "accepted", text: "on it" });
  expect(r.queue.workload("frontend-lead").counts).toMatchObject({ queued: 0, inProgress: 1 });
  await asAgent(r, "frontend-lead").call("update", { task: legacy.task, state: "blocked", text: "need input" });
  expect(r.queue.workload("frontend-lead").counts).toMatchObject({ inProgress: 0, blocked: 1, open: 1 });
  await asAgent(r, "frontend-lead").call("update", { task: legacy.task, state: "accepted", text: "unblocked" });
  await asAgent(r, "frontend-lead").call("update", { task: legacy.task, state: "completed", text: "done" });
  expect(r.queue.workload("frontend-lead").counts.open).toBe(0);
});

test("initiator: set once at creation from host facts, inherited by agent writes, resolved for legacy rows", async () => {
  const r = start();
  const human = r.queue.create(kabir, { text: "Member asks", assignee: "orchestrator", source: "member" }).task;
  expect(r.queue.initiatorOf(human.id)).toEqual({ initiator: { kind: "user", id: kabir.id }, factory: r.definition.id });
  // An agent write inside a turn inherits that turn's initiator.
  r.turnInitiatorOf = (agent) => agent === "orchestrator" ? { kind: "user", id: kabir.id } : undefined;
  const orch = asAgent(r, "orchestrator");
  const child = (await orch.call("task_create", { text: "Delegate", assignee: "backend-lead", request: "c1" })).task;
  expect(r.queue.initiatorOf(child.id)?.initiator).toEqual({ kind: "user", id: kabir.id });
  // Without a turn, a subtask inherits its parent's initiator.
  r.turnInitiatorOf = undefined;
  const sub = (await asAgent(r, "backend-lead").call("task_create", { text: "Sub", assignee: "frontend-lead", parent: child.id, request: "s1" })).task;
  expect(r.queue.initiatorOf(sub.id)?.initiator).toEqual({ kind: "user", id: kabir.id });
  // Reassignment and status changes never rewrite it.
  r.queue.update(aakash, sub.id, { assignee: "pr-review", status: "blocked" });
  expect(r.queue.initiatorOf(sub.id)?.initiator).toEqual({ kind: "user", id: kabir.id });
  // Tool input cannot set it.
  r.turnInitiatorOf = () => ({ kind: "user", id: aakash.id });
  await expect(orch.call("task_create", { text: "Spoof", assignee: "backend-lead", request: "x", initiator: { kind: "user", id: "mallory" } } as object))
    .rejects.toThrow();
  r.turnInitiatorOf = undefined;
  // An agent-only chain has no initiator; a legacy row resolves through its human requester.
  const orphan = (await orch.call("task_create", { text: "Orphan", assignee: "backend-lead", request: "o" })).task;
  expect(r.queue.initiatorOf(orphan.id)).toBeNull();
  const db = r["db"] as Database;
  db.run("UPDATE tasks SET initiator=NULL, initiator_factory=NULL WHERE id=?", [human.id]);
  expect(r.queue.initiatorOf(human.id)).toEqual({ initiator: { kind: "user", id: kabir.id }, factory: null });
  // Events written in a turn are stamped with its initiator.
  r.turnInitiatorOf = () => ({ kind: "user", id: kabir.id });
  const sent = await orch.call("send", { to: "backend-lead", kind: "message", text: "Note", request: "n1", direct: true });
  expect(r.eventInitiator(sent.id)).toEqual({ kind: "user", id: kabir.id });
});

// ------------------------------------------------------------------ #595

const BASE = Date.parse("2026-12-01T00:00:00.000Z");
/** Closed tasks at fixed times; pairs share a millisecond, so id breaks the tie. */
function closedTasks(r: FactoryRuntime, count: number, requester: Principal = aakash, at = (i: number) => BASE + Math.floor(i / 2) * 1000) {
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    setSystemTime(new Date(at(i)));
    const t = r.queue.create(requester, { text: "closed " + requester.id + " " + i, assignee: "frontend-lead", source: "api" }).task;
    r.queue.update(aakash, t.id, i % 4 === 0 ? { status: "cancelled" } : { status: "done", result: "ok " + i });
    ids.push(t.id);
  }
  return ids;
}

test("#595 history: 60 closed + 3 open → open is whole; closed pages are 50 then 10, newest first, next null at the end; an update never shifts the next page", () => {
  try {
    const r = start();
    const q = r.queue;
    const closed = closedTasks(r, 60);
    setSystemTime(new Date(BASE + 90_000));
    const open = [0, 1, 2].map((i) => q.create(aakash, { text: "open " + i, assignee: "backend-lead", source: "api" }).task.id);
    expect(q.list().map((t) => t.id).sort((a, b) => a - b)).toEqual(open);
    const newest = [...closed].reverse();
    const first = q.closed();
    expect(first.tasks.map((t) => t.id)).toEqual(newest.slice(0, 50));
    expect(first.tasks.every((t) => t.status === "done" || t.status === "cancelled")).toBe(true);
    expect(first.next).toMatch(/^[A-Za-z0-9_-]+$/);
    // A concurrent update: one row already seen and one not yet seen are bumped to now.
    setSystemTime(new Date(BASE + 100_000));
    q.update({ kind: "agent", id: "backend-lead" }, newest[3]!, { note: "late note on a seen row" });
    q.update({ kind: "agent", id: "backend-lead" }, newest[55]!, { note: "late note on an unseen row" });
    const second = q.closed({ before: first.next! });
    // The seen row is not repeated; the unseen one moved ahead of the cursor; the rest are unchanged.
    expect(second.tasks.map((t) => t.id)).toEqual(newest.slice(50).filter((id) => id !== newest[55]));
    expect(second.next).toBeNull();
    // A fresh first page starts with the two bumped rows (same ms: higher id first).
    expect(q.closed({ limit: 2 }).tasks.map((t) => t.id)).toEqual([newest[55]!, newest[3]!].sort((a, b) => b - a));
    // Status narrows within closed; limits and cursors are validated.
    expect(q.closed({ status: "cancelled", limit: 100 }).tasks.map((t) => t.id).sort((a, b) => a - b)).toEqual(closed.filter((_, i) => i % 4 === 0));
    expect(q.closed({ limit: 100 }).tasks).toHaveLength(60);
    for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { status: "queued" }, { before: "not a cursor!" },
      { before: Buffer.from('{"a":1}').toString("base64url") }, { before: Buffer.from("[1]").toString("base64url") },
      { before: Buffer.from("[1,0]").toString("base64url") }])
      expect(() => q.closed(bad as never)).toThrow();
  } finally {
    setSystemTime();
  }
});

test("#595 history: a closed page is full whoever asked for the tasks; factory_tasks pages status \"closed\" the same way", async () => {
  try {
    const r = start();
    const q = r.queue;
    // Interleaved: kabir's closed tasks and the owner's.
    const all: number[] = [];
    for (let i = 0; i < 60; i++)
      all.push(...closedTasks(r, 1, kabir, () => BASE + i * 2000), ...closedTasks(r, 1, aakash, () => BASE + i * 2000 + 1000));
    const page = q.closed({ limit: 100 });
    expect(page.tasks.map((t) => t.id)).toEqual([...all].reverse().slice(0, 100));
    const rest = q.closed({ limit: 100, before: page.next! });
    expect(rest.tasks.map((t) => t.id)).toEqual([...all].reverse().slice(100));
    expect(rest.next).toBeNull();
    expect(q.closed().tasks.length).toBe(50);
    // The worker tool: status "closed" returns {tasks, next}; other statuses keep the plain list.
    const lead = asAgent(r, "orchestrator");
    const one = await lead.call("tasks", { status: "closed", limit: 70 });
    expect(one.error ?? null).toBeNull();
    expect([one.tasks.length, typeof one.next]).toEqual([70, "string"]);
    const two = await lead.call("tasks", { status: "closed", limit: 70, before: one.next });
    expect([two.tasks.length, two.next]).toEqual([50, null]);
    expect(new Set([...one.tasks, ...two.tasks].map((t: { id: number }) => t.id)).size).toBe(120);
    expect(Array.isArray(await lead.call("tasks", { status: "done" }))).toBe(true);
  } finally {
    setSystemTime();
  }
});

test("#595 titles: a 2,000-character multi-line request derives a one-line title of at most 120; explicit titles are kept and capped", () => {
  const r = start();
  const long = "\n  \n  Ship   the\tnew billing " + "export ".repeat(300) + "\nsecond line\n" + "x".repeat(200);
  expect(long.length).toBeGreaterThan(2000);
  const derived = r.queue.create(aakash, { text: long, source: "api" }).task;
  expect(derived.titleSource).toBe("derived");
  expect(derived.title.length).toBeLessThanOrEqual(120);
  expect(derived.title.startsWith("Ship the new billing export export")).toBe(true);
  expect(derived.title.endsWith("…")).toBe(true);
  expect(derived.title).not.toContain("\n");
  expect(r.queue.detail(derived.id).request.text).toBe(long);
  const short = r.queue.create(aakash, { text: "Short request\nmore", source: "api" }).task;
  expect([short.title, short.titleSource]).toEqual(["Short request", "derived"]);
  const named = r.queue.create(aakash, { text: long, title: "  Billing   export ships ", source: "api" }).task;
  expect([named.title, named.titleSource]).toEqual(["Billing export ships", "explicit"]);
  const capped = r.queue.create(aakash, { text: "x", title: "y".repeat(150), source: "api" }).task;
  expect([capped.title.length, capped.title.endsWith("…"), capped.titleSource]).toEqual([120, true, "explicit"]);
});

test("#595 retitle: requester, assignee, coordinator and owner may; an unrelated agent may not; recorded, revision bumped, request unchanged, no wakes", async () => {
  const r = start();
  const backend = asAgent(r, "backend-lead");
  const created = await backend.call("task_create", { text: "Fix the flaky upload test\ndetails", assignee: "frontend-lead", request: "t1" });
  const id = created.task.id;
  const title = async (agent: string, value: string) => asAgent(r, agent).call("task_update", { task: id, title: value });
  // An unrelated agent (neither requester, assignee nor coordinator) is refused, and nothing changes.
  await expect(title("pr-review", "Upload test is stable")).rejects.toThrow("retitle");
  expect(r.queue.get(id).revision).toBe(1);
  for (const [who, value] of [["backend-lead", "Upload test is stable"], ["frontend-lead", "Upload test passes 100 runs"],
    ["orchestrator", "Upload test green in CI"]] as const)
    expect((await title(who, value)).notify).toEqual([]);
  const owned = r.queue.update(aakash, id, { title: "Owner: uploads are reliable" });
  expect(owned.wakes).toEqual([]);
  const detail = r.queue.detail(id);
  expect(detail.task).toMatchObject({ title: "Owner: uploads are reliable", titleSource: "explicit", revision: 5 });
  expect(detail.request.text).toBe("Fix the flaky upload test\ndetails");
  expect(detail.activity.filter((a) => a.kind === "retitled").map((a) => [a.actor.id, a.from, a.to])).toEqual([
    ["backend-lead", "Fix the flaky upload test", "Upload test is stable"],
    ["frontend-lead", "Upload test is stable", "Upload test passes 100 runs"],
    ["orchestrator", "Upload test passes 100 runs", "Upload test green in CI"],
    ["aakash", "Upload test green in CI", "Owner: uploads are reliable"],
  ]);
  // The same title again changes nothing; bad lengths are refused.
  expect(r.queue.update(aakash, id, { title: "Owner:  uploads are reliable " }).revision).toBe(5);
  for (const bad of ["abc", "z".repeat(121), 7]) expect(() => r.queue.update(aakash, id, { title: bad })).toThrow();
  expect(r.queue.get(id).revision).toBe(5);
});

test("#595 titles: legacy rows are explicit only when neither derivation produces their title; derived ones move to the 120 rule", () => {
  const file = dbFile();
  let r = start(file);
  const line = "Investigate the intermittent 502s on the gateway under load " + "and report back ".repeat(6);
  const oldRule = r.queue.create(aakash, { text: line, source: "api" }).task.id;
  const custom = r.queue.create(aakash, { text: line, source: "api" }).task.id;
  const current = r.queue.create(aakash, { text: "Plain request", source: "api" }).task.id;
  stop(r);
  const db = new Database(file);
  db.run("UPDATE tasks SET title_source=NULL");
  db.run("UPDATE tasks SET title=? WHERE id=?", [line.trim().slice(0, 79) + "…", oldRule]);
  db.run("UPDATE tasks SET title='Gateway 502s explained' WHERE id=?", [custom]);
  db.close();
  r = start(file);
  expect(r.queue.get(oldRule)).toMatchObject({ titleSource: "derived" });
  expect(r.queue.get(oldRule).title.length).toBe(120);
  expect(r.queue.get(custom)).toMatchObject({ title: "Gateway 502s explained", titleSource: "explicit" });
  expect(r.queue.get(current)).toMatchObject({ title: "Plain request", titleSource: "derived" });
});

test("#595 blocker: set from the note or result that came with blocked or paused, cleared on any other status, on every status path", async () => {
  const r = start();
  const q = r.queue;
  const t = q.create(aakash, { text: "Deploy the billing export", assignee: "backend-lead", source: "api" }).task.id;
  expect(q.get(t).blocker).toBeNull();
  q.update({ kind: "agent", id: "backend-lead" }, t, { status: "blocked", note: "Waiting on staging credentials from the owner. Then I will rerun the migration." });
  expect(q.get(t).blocker).toBe("Waiting on staging credentials from the owner.");
  // A later note without a status change keeps it; the list carries it from the row.
  q.update({ kind: "agent", id: "backend-lead" }, t, { note: "Still waiting." });
  expect(q.list({ scope: "all" }).find((x) => x.id === t)!.blocker).toBe("Waiting on staging credentials from the owner.");
  q.update({ kind: "agent", id: "backend-lead" }, t, { status: "in_progress" });
  expect(q.get(t).blocker).toBeNull();
  const long = "x".repeat(300);
  q.update({ kind: "agent", id: "backend-lead" }, t, { status: "paused", result: "\n" + long + "\nsecond line" });
  expect([q.get(t).blocker!.length, q.get(t).blocker!.endsWith("…")]).toEqual([200, true]);
  q.update(aakash, t, { status: "queued" });
  q.update(aakash, t, { status: "blocked" });
  expect(q.get(t).blocker).toBeNull();
  q.update(aakash, t, { status: "done", result: "Shipped." });
  expect(q.get(t).blocker).toBeNull();

  // Unattributed hold → adopt, and hold → release.
  const held = q.create({ kind: "agent", id: "orchestrator" }, { text: "Untraceable root", assignee: "backend-lead", source: "agent" }).task.id;
  expect(q.holdUnattributed(held, "Initiator unattributed: the host could not prove whose request started this work. The owner can adopt it.")).toBe(true);
  expect(q.get(held).blocker).toBe("Initiator unattributed: the host could not prove whose request started this work.");
  q.adopt(aakash, held);
  expect([q.get(held).status, q.get(held).blocker]).toEqual(["queued", null]);
  const released = q.create({ kind: "agent", id: "orchestrator" }, { text: "Recovered root", assignee: "backend-lead", source: "agent" }).task.id;
  q.holdUnattributed(released, "Initiator unattributed: kept.");
  q.stampInitiator(released, { kind: "user", id: aakash.id }, "software-factory");
  expect(q.releaseHold(released)).toBe(true);
  expect([q.get(released).status, q.get(released).blocker]).toEqual(["queued", null]);

  // The legacy report path (factory_update).
  const orchestrator = asAgent(r, "orchestrator");
  const frontend = asAgent(r, "frontend-lead");
  const sent = await orchestrator.call("send", { to: "frontend-lead", kind: "assign", text: "Polish the board header", request: "legacy-1" });
  const legacy = sent.task ?? sent.id;
  await frontend.call("update", { task: legacy, state: "blocked", text: "Needs the new tokens from design! I will continue after." });
  expect(q.get(legacy).blocker).toBe("Needs the new tokens from design!");
  await frontend.call("update", { task: legacy, state: "accepted", text: "Tokens arrived" });
  expect(q.get(legacy).blocker).toBeNull();
});

test("#595 blocker: an upgraded blocked or paused row is backfilled once from its latest note or result", () => {
  const file = dbFile();
  let r = start(file);
  const blocked = r.queue.create(aakash, { text: "Blocked before the upgrade", assignee: "backend-lead", source: "api" }).task.id;
  r.queue.update({ kind: "agent", id: "backend-lead" }, blocked, { status: "blocked", note: "Old reason. Details." });
  r.queue.update({ kind: "agent", id: "backend-lead" }, blocked, { note: "Latest word: the vendor answered? Not yet." });
  const quiet = r.queue.create(aakash, { text: "Paused with nothing said", assignee: "backend-lead", source: "api" }).task.id;
  r.queue.update(aakash, quiet, { status: "paused" });
  const open = r.queue.create(aakash, { text: "Open", source: "api" }).task.id;
  stop(r);
  const db = new Database(file);
  db.run("UPDATE tasks SET blocker=NULL");
  db.close();
  r = start(file);
  expect(r.queue.get(blocked).blocker).toBe("Latest word: the vendor answered?");
  expect(r.queue.get(quiet).blocker).toBeNull();
  expect(r.queue.get(open).blocker).toBeNull();
  stop(r);
  // Once: a row already backfilled ("" = nothing said) is not recomputed.
  const check = new Database(file);
  expect(check.query("SELECT id, blocker FROM tasks WHERE id IN (?,?,?) ORDER BY id").all(blocked, quiet, open))
    .toEqual([{ id: blocked, blocker: "Latest word: the vendor answered?" }, { id: quiet, blocker: "" }, { id: open, blocker: null }]);
  check.close();
});

test("#595 links: the owner and coordinators set parent and related; self, cycle, cross-Factory, overlap and over 20 are refused; linked wakes no one", async () => {
  const r = start();
  const q = r.queue;
  const make = (text: string) => q.create(aakash, { text, assignee: "backend-lead", source: "api" }).task.id;
  const [a, b, c, d] = ["Root outcome", "Child outcome", "Grandchild outcome", "Neighbour outcome"].map(make) as [number, number, number, number];
  const linked = q.update(aakash, b, { parent: a });
  expect([linked.wakes, q.get(b).parent, q.get(a).children]).toEqual([[], a, [b]]);
  q.update(aakash, c, { parent: b, related: [d] });
  expect([q.get(c).parent, q.get(c).related, q.get(d).related]).toEqual([b, [d], [c]]);
  expect(q.detail(c).activity.filter((x) => x.kind === "linked").map((x) => [x.actor.id, x.parent, x.related]))
    .toEqual([[aakash.id, b, [d]]]);
  const revision = q.get(a).revision;
  expect(() => q.update(aakash, a, { parent: c })).toThrow("cycle");
  expect(() => q.update(aakash, a, { parent: a })).toThrow("itself");
  expect(() => q.update(aakash, a, { related: [a] })).toThrow("itself");
  expect(() => q.update(aakash, c, { related: [b] })).toThrow("either");
  expect(() => q.update(aakash, a, { related: Array.from({ length: 21 }, () => d) })).toThrow("up to 20");
  // Another Factory's task id does not exist in this Factory's database.
  const other = start();
  let foreign = 0;
  for (let i = 0; i < 40; i++) foreign = other.queue.create(aakash, { text: "elsewhere " + i, source: "api" }).task.id;
  expect(() => q.get(foreign)).toThrow();
  expect(() => q.update(aakash, a, { parent: foreign })).toThrow("this Factory");
  expect(() => q.update(aakash, a, { related: [d, foreign] })).toThrow("this Factory");
  expect(q.get(a).revision).toBe(revision);
  // Coordinators through the worker tool; any other agent is refused.
  const orchestrator = asAgent(r, "orchestrator");
  expect((await orchestrator.call("task_update", { task: d, parent: a })).notify).toEqual([]);
  expect(q.get(a).children).toEqual([b, d]);
  await expect(asAgent(r, "backend-lead").call("task_update", { task: d, parent: 0 })).rejects.toThrow("coordinator");
  await orchestrator.call("task_update", { task: d, parent: 0, related: [] });
  expect([q.get(d).parent, q.get(d).related, q.get(c).related]).toEqual([null, [], []]);
  // Unchanged links record nothing.
  const before = q.get(b).revision;
  q.update(aakash, b, { parent: a, related: [] });
  expect(q.get(b).revision).toBe(before);
});

test("the same worker can close a task through either tool without posting the result twice", async () => {
  const r = start();
  const orch = asAgent(r, "orchestrator");
  const worker = asAgent(r, "backend-lead");
  for (const legacy of [true, false]) {
    const { task } = await orch.call("send", { to: "backend-lead", kind: "assign", text: "Verify the fix", request: "finish-" + legacy });
    await worker.call("update", { task, state: "accepted", text: "Verifying" });
    const result = "Checks passed";
    await worker.call("task_update", { task, result });
    const first = r.queue.detail(task).result;
    if (legacy) {
      const done = await worker.call("update", { task, state: "completed", text: result });
      expect(done.recipient).toBe("orchestrator");
    } else {
      const done = await worker.call("task_update", { task, status: "done", result });
      expect(done.notify.map((n: { target: string }) => n.target)).toEqual(["orchestrator"]);
    }
    const detail = r.queue.detail(task);
    expect(detail.task.status).toBe("done");
    expect(detail.activity.filter(a => a.kind === "result")).toHaveLength(1);
    expect(detail.result).toEqual(first);
  }
});

test("an amended result, a different author or a new assignment keeps its own history", () => {
  const r = start();
  const { id } = r.queue.create(aakash, { text: "Verify", assignee: "backend-lead", source: "chat" }).task;
  const agent = { kind: "agent", id: "backend-lead" } as const;
  r.queue.update(agent, id, { result: "Initial" });
  r.queue.update(agent, id, { result: "Updated" });
  r.queue.update(aakash, id, { result: "Updated" });
  r.queue.update(agent, id, { status: "in_progress" });
  r.queue.update(aakash, id, { result: "Updated" });
  const results = r.queue.detail(id).activity.filter(a => a.kind === "result");
  expect(results.map(a => a.text)).toEqual(["Initial", "Updated", "Updated", "Updated"]);
});

test("a dispatch is still watched after a dependency wait or an earlier idle alert", async () => {
  const r = start();
  r.availableWorkers = () => ["backend-lead"];
  const { task } = await asAgent(r, "orchestrator").call("send", {
    to: "backend-lead", kind: "assign", text: "Check the build", request: "resume",
  });
  await r.deliverNext("backend-lead", async () => {});
  const check = () => r.reconcileDispatches(Date.now() + 65_000, () => true);
  const alerts = () => r.queue.detail(task).activity.filter(a => a.actor.kind === "system" && a.kind === "note");
  r.update("backend-lead", task, "blocked", "Waiting for the new build");
  check();
  expect(alerts()).toHaveLength(0);
  for (const n of [1, 2]) {
    r.update("backend-lead", task, "accepted", "Resuming");
    r.reconcileDispatches(Date.now() + 65_000, () => false);
    expect(r.queue.get(task).status).toBe("in_progress");
    check();
    check();
    expect(r.queue.get(task).status).toBe("blocked");
    expect(alerts()).toHaveLength(n);
  }
  r.update("backend-lead", task, "accepted", "Build ready");
  r.update("backend-lead", task, "completed", "Verified");
  check();
  expect(alerts()).toHaveLength(2);
});

test("a follow-up can read a compact delta without losing new evidence or replaying the request", async () => {
  const r = start();
  const parent = asAgent(r, "orchestrator");
  const back = asAgent(r, "backend-lead");
  const { id: task } = r.queue.create(aakash, {
    title: "Verify the final integration", text: "Original requirement and constraints ".repeat(100), assignee: "backend-lead", source: "chat",
  }).task;
  const initial = await back.call("task", { task });
  const since = initial.task.revision;
  await back.call("task_update", { task, status: "in_progress", note: "Baseline measured" });
  await back.call("task_update", { task, status: "done", result: "Integrated check passed" });
  const delta = await parent.call("task", { task, since, changesOnly: true });
  const full = await parent.call("task", { task });
  expect(delta.task).toEqual(full.task);
  expect(delta.activity).toEqual(full.activity.filter((a: { revision: number }) => a.revision > since));
  expect(delta.activity.map((a: { text?: string }) => a.text)).toContain("Integrated check passed");
  expect(JSON.stringify(delta)).not.toContain("Original requirement");
  expect(delta.request).toBeUndefined();
  expect(JSON.stringify(delta).length).toBeLessThan(JSON.stringify(full).length / 2);
  expect(delta.result).toBeUndefined();
  expect(delta.since).toBe(since);
  expect((await parent.call("task", { task, since: delta.task.revision, changesOnly: true })).activity).toEqual([]);
  expect(await parent.call("task", { task, since })).toEqual({ ...full, activity: delta.activity });
  expect(await back.call("task", { task })).toEqual(full);
  for (const value of [undefined, 0, -1, 1.5, delta.task.revision + 1]) {
    await expect(back.call("task", { task, since: value, changesOnly: true })).rejects.toThrow();
  }
});

/** A task the coordinator has flagged for the owner, with the text the card shows. */
const ASK = "Needs you: sign in to Apple so the build can be uploaded.", TOLD = "Sign in to Apple, so that the build can go up.";
async function flagged(r: FactoryRuntime) {
  const lead = asAgent(r, "orchestrator"), worker = asAgent(r, "backend-lead");
  const { task } = await lead.call("send", { to: "backend-lead", kind: "assign", text: "Upload the build", title: "Upload the build", request: crypto.randomUUID() });
  await worker.call("update", { task, state: "accepted", text: "Starting" });
  await lead.call("task_update", { task, needsOwner: true, note: ASK, ownerText: TOLD });
  /** The flag, and the note written with the latest flag. */
  const waits = () => {
    const { task: t, activity } = r.queue.detail(task);
    const at = activity.map((a) => a.kind).lastIndexOf("needs_owner");
    return [t.needsOwner, activity[at]!.to, activity[at - 1]!.text];
  };
  expect(waits()).toEqual([true, "true", ASK]);
  return { task: task as number, lead, worker, waits };
}

for (const status of ["blocked", "in_progress", "in_review"] as const)
  test("a worker's change to " + status + " leaves a task that waits for the owner as it is", async () => {
    const r = start(), { task, worker, waits } = await flagged(r);
    // Start from another status, so the change is a real one.
    r.queue.update({ kind: "agent", id: "backend-lead" }, task, { status: status === "in_progress" ? "blocked" : "in_progress" });
    r.queue.update({ kind: "agent", id: "orchestrator" }, task, { needsOwner: true, note: ASK });
    const { task: after } = await worker.call("task_update", { task, status, note: "My own later note." });
    expect(after).toMatchObject({ status, needsOwner: true });
    expect(waits()).toEqual([true, "true", ASK]);
  });

test("a worker's report through factory_update keeps the flag until the work is completed", async () => {
  const r = start(), { task, worker, waits } = await flagged(r);
  await worker.call("update", { task, state: "blocked", text: "Only the upload waits." });
  expect([r.queue.get(task).status, ...waits()]).toEqual(["blocked", true, "true", ASK]);
  await worker.call("update", { task, state: "accepted", text: "Going on with the rest." });
  expect([r.queue.get(task).status, ...waits()]).toEqual(["in_progress", true, "true", ASK]);
  await worker.call("update", { task, state: "completed", text: "Uploaded." });
  expect(r.queue.get(task)).toMatchObject({ status: "done", needsOwner: false });
});

test("the coordinator replaces the text by flagging the task again; its plain notes and the worker's do not", async () => {
  const r = start(), { task, lead, worker, waits } = await flagged(r);
  await worker.call("task_update", { task, status: "blocked", note: "Waiting." });
  await lead.call("task_update", { task, note: "Checked the build." });
  await lead.call("task_update", { task, needsOwner: true, ownerText: TOLD });
  expect(waits()).toEqual([true, "true", ASK]);
  await lead.call("task_update", { task, needsOwner: true, note: "Needs you: approve the new Apple terms.", ownerText: TOLD });
  expect(waits()).toEqual([true, "true", "Needs you: approve the new Apple terms."]);
});

for (const status of ["done", "cancelled"] as const)
  test("a task that is " + status + " no longer waits for the owner", async () => {
    const r = start(), { task, worker } = await flagged(r);
    const { task: after } = await worker.call("task_update", { task, status, ...(status === "done" ? { result: "Uploaded." } : {}) });
    expect(after).toMatchObject({ status, needsOwner: false });
  });

test("only the coordinator or the owner takes a task out of Needs you; a worker neither sets nor clears the flag", async () => {
  const r = start(), { task, lead, worker, waits } = await flagged(r);
  await expect(worker.call("task_update", { task, needsOwner: false })).rejects.toThrow("Only the coordinator");
  await expect(worker.call("task_update", { task, status: "blocked", needsOwner: false, note: "No." })).rejects.toThrow("Only the coordinator");
  expect([r.queue.get(task).status, ...waits()]).toEqual(["in_progress", true, "true", ASK]);
  // The coordinator's own status change does not say that the owner has answered. needsOwner: false does.
  await lead.call("task_update", { task, status: "blocked" });
  expect(waits()).toEqual([true, "true", ASK]);
  await lead.call("task_update", { task, status: "in_progress", needsOwner: false });
  expect(r.queue.get(task)).toMatchObject({ status: "in_progress", needsOwner: false });
  await expect(worker.call("task_update", { task, needsOwner: true })).rejects.toThrow("Only the coordinator");
  // On a task without the flag, a worker that sends false changes nothing and is not refused.
  expect((await worker.call("task_update", { task, status: "in_review", needsOwner: false })).task).toMatchObject({ status: "in_review", needsOwner: false });
  // Closing the task clears it, whatever else the worker sends.
  await lead.call("task_update", { task, needsOwner: true, note: ASK, ownerText: TOLD });
  expect((await worker.call("task_update", { task, status: "done", result: "Uploaded.", needsOwner: false })).task).toMatchObject({ status: "done", needsOwner: false });
  // The owner who moves the task on by hand has dealt with it. A teammate's change says nothing about the owner.
  for (const [owner, kept] of [[true, false], [false, true]] as const) {
    const t = r.queue.create(aakash, { text: "Sign the contract", assignee: "backend-lead", source: "api" }).task.id;
    r.queue.update({ kind: "agent", id: "orchestrator" }, t, { status: "blocked", needsOwner: true, note: ASK });
    expect(r.queue.update(owner ? aakash : kabir, t, { status: "queued" }, { retry: true, owner }).task).toMatchObject({ status: "queued", needsOwner: kept });
  }
});

test("self-started: the host marks an agent's own idea and everything that comes from it, and nobody can set or remove the mark (task 668)", () => {
  const r = start();
  const starts: Record<string, TurnStart> = {};
  r.turnStartOf = (agent) => starts[agent];
  const agent = (id: string): Principal => ({ kind: "agent", id });
  const make = (by: Principal, title: string, more: object = {}) => r.queue.create(by, { text: title, title, source: "agent", ...more }).task;
  const marked = (t: { id: number }) => r.queue.isSelfStarted(t.id);
  const ordered = make(aakash, "Ordered", { assignee: "backend-lead" });

  // Given work: a job for somebody else is delegation, one for itself is the agent's own idea.
  starts["backend-lead"] = "work";
  expect(marked(make(agent("backend-lead"), "Delegated", { assignee: "frontend-lead" }))).toBe(false);
  expect(marked(make(agent("backend-lead"), "For itself", { assignee: "backend-lead" }))).toBe(true);
  expect(marked(make(agent("backend-lead"), "Part of its work", { assignee: "backend-lead", parent: ordered.id }))).toBe(false);
  expect(marked(make(agent("backend-lead"), "A problem", { assignee: "backend-lead", tags: ["finding"] }))).toBe(false);
  // A person asked for it in this turn.
  starts["backend-lead"] = "person";
  expect(marked(make(agent("backend-lead"), "Asked for", { assignee: "backend-lead" }))).toBe(false);
  // Its own turn: whoever it is for. Part of its open given work is still that work. Of another's work, or of closed work, it is not.
  starts["backend-lead"] = "own";
  const idea = make(agent("backend-lead"), "Idea", { assignee: "frontend-lead", tags: ["ui"] });
  expect(idea.tags).toEqual(["ui", "self-started"]);
  expect(marked(make(agent("backend-lead"), "Part again", { assignee: "frontend-lead", parent: ordered.id }))).toBe(false);
  const other = make(aakash, "Other", { assignee: "frontend-lead" });
  expect(marked(make(agent("backend-lead"), "Of another's", { parent: other.id }))).toBe(true);
  r.queue.update(agent("backend-lead"), ordered.id, { status: "done", result: "Done." });
  expect(marked(make(agent("backend-lead"), "Follow-up", { parent: ordered.id }))).toBe(true);
  // A part of an idea is one too.
  starts["frontend-lead"] = "work";
  expect(marked(make(agent("frontend-lead"), "Part of an idea", { assignee: "backend-lead", parent: idea.id }))).toBe(true);
  // Not known, for example on a tool call outside a turn: no mark.
  expect(marked(make(agent("orchestrator"), "Unknown", { assignee: "orchestrator" }))).toBe(false);

  // The tag itself is the host's.
  expect(make(aakash, "Claims it", { tags: ["self-started", "ui"] }).tags).toEqual(["ui"]);
  expect(r.queue.update(agent("backend-lead"), idea.id, { tags: ["api"] }).task.tags).toEqual(["api", "self-started"]);
  expect(r.queue.update(aakash, other.id, { tags: ["self-started"] }).task.tags).toEqual([]);
  expect(r.queue.list({ scope: "all", tag: "self-started" })).toHaveLength(5);
  // A retry with the same key finds the task, marked or not.
  const again = { text: "Once", source: "agent" as const, request: "k" };
  const first = r.queue.create(agent("backend-lead"), again).task.id;
  starts["backend-lead"] = "person";
  expect(r.queue.create(agent("backend-lead"), again)).toMatchObject({ replay: true, task: { id: first } });
});
