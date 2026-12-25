// A request for the owner's approval in a turn without a task (task 1257): the task that the host makes to hold it.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVAL_TASK, FactoryRuntime, loadFactory, SELF_STARTED, type Initiator } from "../src";

let runtime: FactoryRuntime | undefined;
afterEach(() => { runtime?.close(); runtime = undefined; });
const rig = () => (runtime = new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), ":memory:")).queue;
const owner: Initiator = { kind: "user", id: "owner" }, mate: Initiator = { kind: "user", id: "owner", work: "kabir" };
const request = (id: string, what = "publish") => ({ id, worker: "backend-lead", session: "s", tool: "claude.Bash", action: "$ " + what, digest: "d:" + what });
const by = { kind: "user", id: "owner" } as const;

test("it asks the owner, is no order of theirs, and is no work once the owner has answered", () => {
  const q = rig(), at = Date.now() - 120_000;
  q.fileRequest({ ...request("A"), filed: at }, "Heron", owner);
  const [{ id } = { id: 0 }, ...more] = q.requestTasks();
  expect(more).toEqual([]);
  expect(q.get(id)).toMatchObject({ title: "Heron asks for an approval", assignee: "backend-lead", status: "blocked", needsOwner: true, requester: { kind: "system" } });
  expect(q.get(id).tags.sort()).toEqual([APPROVAL_TASK, "conversation", SELF_STARTED].sort());
  expect(q.approvals.open(id)[0]).toMatchObject({ id: "A", filed: at });
  // The action is between the agent and the owner. Teammates read titles, texts, notes and results.
  const { task, request: asked, activity } = q.detail(id);
  expect(JSON.stringify([task, asked, activity.filter((a) => a.kind !== "owner_ask")])).not.toContain("publish");
  q.approvals.answered("A", by, "approved");
  expect(q.get(id).needsOwner).toBe(false);
});

test("one person's request never lands on the task of another person's work", () => {
  const q = rig();
  q.fileRequest(request("A"), "Heron", owner);
  expect(q.requestTasks({ worker: "backend-lead", starter: mate })).toEqual([]);
  q.fileRequest(request("B"), "Heron", mate);
  const mine = q.requestTasks({ worker: "backend-lead", starter: owner }), theirs = q.requestTasks({ worker: "backend-lead", starter: mate });
  expect([mine.length, theirs.length]).toEqual([1, 1]);
  expect(mine[0]!.id).not.toBe(theirs[0]!.id);
  expect(q.initiatorOf(theirs[0]!.id)?.initiator).toEqual(mate);
  // The owner's late yes to the first is not there for the same call in the teammate's work.
  q.approvals.park("A", true);
  q.approvals.answered("A", by, "approved");
  expect(q.approvals.earlier("s", mine[0]!.id, "d:publish")?.id).toBe("A");
  expect(q.approvals.earlier("s", theirs[0]!.id, "d:publish")).toBeUndefined();
});

test("the task and its request are one step: when the request can't be kept, no empty task stays", () => {
  const q = rig();
  q.fileRequest(request("A"), "Heron", owner);
  const before = q.list({ scope: "all" }).length;
  expect(() => q.fileRequest(request("A"), "Heron", mate)).toThrow();
  expect(q.list({ scope: "all" })).toHaveLength(before);
});

test("an agent can't make its own task count as one of these", () => {
  const q = rig();
  q.create({ kind: "agent", id: "backend-lead" }, { text: "Mine", assignee: "backend-lead", tags: [APPROVAL_TASK], source: "agent" });
  expect(q.requestTasks()).toEqual([]);
});

test("it is no idea of the agent's own: it takes no place of one, nobody starts it, and Settings doesn't count it", () => {
  const q = rig(), agent = { kind: "agent", id: "backend-lead" } as const, since = Date.now() - 1000;
  q.fileRequest(request("A"), "Heron", owner);
  const [{ id } = { id: 0 }] = q.requestTasks();
  // The agent may set it in progress while it uses the answer.
  q.update(agent, id, { status: "in_progress" });
  expect([q.ownOpen("backend-lead"), q.ownWaiting(), q.unclaimed()]).toEqual([undefined, [], []]);
  q.approvals.answered("A", by, "approved");
  q.closeRequestTask(id, "Heron");
  expect(q.ownCounts(since)).toEqual({ started: 0, finished: 0 });
  expect(q.finished("backend-lead", since)).toEqual([]);
});

test("closing says what came of it, in words for the owner", () => {
  const end = (state: "approved" | "denied" | "closed", used: boolean, parked: boolean) => {
    const q = rig();
    q.fileRequest(request("A"), "Heron", owner);
    if (parked) q.approvals.park("A", true);
    if (state === "closed") q.approvals.close("A", { kind: "system", id: "loxomi" }, "The turn was stopped.");
    else q.approvals.answered("A", by, state);
    if (used) q.approvals.use("A");
    const { task } = q.closeRequestTask(q.requestTasks()[0]!.id, "Heron");
    const said = q.detail(task.id).result!.text;
    runtime!.close(); runtime = undefined;
    return [task.status, said];
  };
  expect(end("approved", false, false)).toEqual(["done", "The owner approved this call, and it went ahead."]);
  expect(end("approved", true, true)).toEqual(["done", "The owner approved this call, and it went ahead."]);
  expect(end("approved", false, true)).toEqual(["done", "The owner approved this call, but Heron did not make it. It did not run."]);
  expect(end("denied", false, true)).toEqual(["done", "The owner said no to this call. It did not run."]);
  expect(end("closed", false, true)).toEqual(["cancelled", "This request ended before the owner answered. The call did not run."]);
});

// Task 1366: a call to a teammate's own MCP server is that teammate's to approve.
test("a teammate's approval is theirs alone: no flag for the owner, no wake for the coordinator, and no word of the call in the task's history", () => {
  const q = rig();
  const { id } = q.create({ kind: "user", id: "kabir" }, { text: "Read my issues", assignee: "backend-lead", source: "member" }).task;
  q.approvals.file({ ...request("A", "secret"), task: id, askedOf: "kabir", filed: 1000 });
  expect(q.get(id)).toMatchObject({ needsOwner: false, needsPerson: "kabir" });
  expect([q.putTo(id)?.id, q.putTo(id, "riya")?.id, q.putTo(id, "kabir")?.id]).toEqual([undefined, undefined, "A"]);
  expect(q.putTo(id, "kabir")).toMatchObject({ action: "$ secret", askedOf: "kabir", approval: { tool: "claude.Bash" } });
  expect(q.approvals.untold(Date.now())).toEqual([]);
  expect(JSON.stringify(q.detail(id))).not.toContain("secret");
  expect([q.historyFor(q.detail(id).activity, "kabir"), q.historyFor(q.detail(id).activity, "riya")].map((h) => h.filter((a) => a.kind === "owner_ask").length)).toEqual([1, 0]);
  // Beside one of the owner's, each has their own.
  q.approvals.file({ ...request("B"), task: id });
  expect([q.putTo(id)?.id, q.putTo(id, "kabir")?.id, q.get(id).needsOwner]).toEqual(["B", "A", true]);
  // They leave: theirs ends, and the owner's stays.
  q.asksToOwner("kabir");
  expect([q.approvals.get("A")!.state, q.approvals.get("B")!.state, q.putTo(id)?.id]).toEqual(["closed", "open", "B"]);
  expect(q.approvals.unsettled().map((a) => a.id)).toEqual(["A"]);
});

test("two teammates on one job: each reads what is theirs, and the owner whom it waits for longest", () => {
  const q = rig(), says = (id: string) => { const m = runtime!.ownerMessage(task, "owner", { owner: false, id, admin: false, ownerId: "owner" }); return [m.state, m.label]; };
  const task = q.create({ kind: "user", id: "kabir" }, { text: "Read our issues", assignee: "backend-lead", source: "member" }).task.id;
  q.approvals.file({ ...request("A"), task, askedOf: "kabir", filed: 1000 });
  q.approvals.file({ ...request("B"), task, askedOf: "riya", filed: 2000 });
  expect([says("kabir"), says("riya"), says("ana")]).toEqual([["you", "Waiting for you"], ["you", "Waiting for you"], ["waiting", "Waiting for Kabir"]]);
  expect(runtime!.ownerMessage(task, "owner").label).toBe("Waiting for Kabir");
  q.approvals.answered("A", { kind: "user", id: "kabir" }, "approved");
  expect([says("kabir"), says("riya")]).toEqual([["waiting", "Waiting for Riya"], ["you", "Waiting for you"]]);
});

test("a database from before a teammate could be asked keeps its requests, and they are the owner's", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-approvals-")), file = join(dir, "factory.db"), team = () => new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), file);
  try {
    runtime = team();
    runtime.queue.fileRequest(request("A"), "Heron", owner);
    runtime.close();
    const db = new Database(file);
    db.exec("ALTER TABLE job_approvals DROP COLUMN asked_of");
    db.close();
    runtime = team();
    const [a] = runtime.queue.approvals.open();
    expect(a).toMatchObject({ id: "A", digest: "d:publish" });
    expect([a!.askedOf, runtime.queue.get(a!.task).needsOwner]).toEqual([undefined, true]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
