// The Queue tools on a teammate's turn (docs/factory-team.md): they read the whole Queue, like every turn, and change
// only work that person started. What the owner and the agents say to each other stays with the owner.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { FactoryRuntime, loadFactory, type Principal, type ToolCtx } from "../src";

const owner: Principal = { kind: "user", id: "aakash", name: "Aakash" };
const kabir: Principal = { kind: "user", id: "kabir@example.com" };
let runtime: FactoryRuntime | undefined;
afterEach(() => { runtime?.close(); runtime = undefined; });

function rig() {
  const r = (runtime = new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), ":memory:"));
  let person: string | undefined;
  r.teammateOf = () => person;
  const { tools } = r.bind("orchestrator", "s");
  const call = async (name: string, args: object) => JSON.parse(await tools.find(t => t.spec.name === "factory_" + name)!.run(args, { sessionId: "s" } as ToolCtx));
  const add = (who: Principal, text: string) => r.queue.create(who, { text, assignee: "backend-lead", source: "chat" }).task.id;
  return { r, call, add, as: (id: string | undefined) => { person = id; } };
}
const failed = async (p: Promise<any>) => { try { const v = await p; return String(v?.error?.message ?? v?.error ?? ""); } catch (e) { return String((e as Error).message); } };

test("a teammate's turn lists and reads the whole Queue, without what is between the owner and the agents", async () => {
  const h = rig(), keys = h.add(owner, "Rotate the billing keys"), theirs = h.add(kabir, "Fix the login page");
  h.r.queue.message(owner, keys, { text: "Use the old vault first", kind: "steer" });
  h.r.queue.ask({ kind: "agent", id: "backend-lead" }, keys, { action: "Delete the old key 4711", changes: "Old clients stop", canUndo: false, request: "a1" });
  h.r.queue.update({ kind: "agent", id: "backend-lead" }, keys, { note: "Two of five are done", ownerText: "The new keys are in place." });
  const ids = async () => (await h.call("tasks", {})).map((t: { id: number }) => t.id).sort();
  for (const who of [undefined, kabir.id]) {
    h.as(who);
    expect(await ids()).toEqual([keys, theirs]);
    expect((await h.call("task", { task: keys })).request.text).toBe("Rotate the billing keys");
    const all = [await h.call("task", { task: keys }), await h.call("task", { task: keys, since: 1 }), await h.call("task", { task: keys, since: 1, changesOnly: true })];
    for (const read of all) {
      const said = JSON.stringify(read);
      expect(said).toContain("Two of five are done");
      for (const own of ["old vault", "4711", "new keys are in place"]) expect(said.includes(own)).toBe(who === undefined);
    }
  }
  expect(await failed(h.call("task", { task: 99 }))).toContain("not found");
});

test("a teammate's turn changes only work they started, and may write to the agent on any other", async () => {
  const h = rig(), keys = h.add(owner, "Rotate the billing keys"), theirs = h.add(kabir, "Fix the login page");
  h.as(kabir.id);
  for (const change of [{ status: "cancelled" }, { note: "Mine now" }, { assignee: "orchestrator" }, { title: "Something else" }])
    expect(await failed(h.call("task_update", { task: keys, ...change }))).toContain("did not start this task");
  expect(h.r.queue.detail(keys).task).toMatchObject({ status: "queued", revision: 1 });
  // Two agents on the same files settle it between them.
  expect(await failed(h.call("task_message", { task: keys, text: "I edit auth.ts too. Who goes first?", request: "m1" }))).toBe("");
  const child = (parent: number, request: string) => h.call("task_create", { text: "Child", title: "One part of the bigger work", ownerText: "One part.", assignee: "backend-lead", parent, request });
  expect(await failed(child(keys, "c1"))).toContain("has no part in this task");
  expect(await failed(child(theirs, "c2"))).toBe("");
  expect(await failed(h.call("task_update", { task: theirs, status: "cancelled" }))).toBe("");
  expect(h.r.queue.detail(theirs).task.status).toBe("cancelled");
});

test("a member writes on a task they have a part in: their own, one agents opened for them, or a shared one", () => {
  const h = rig(), agent: Principal = { kind: "agent", id: "orchestrator" };
  h.r.turnInitiatorOf = () => ({ kind: "user", id: kabir.id });
  const made = h.r.queue.create(agent, { text: "Build the login fix", assignee: "backend-lead", source: "agent" }).task.id;
  const view = (id: string) => ({ owner: false as const, id, admin: false, ownerId: "aakash" });
  expect(h.r.queue.takesPart(made, view(kabir.id))).toBe(true);
  expect(h.r.queue.takesPart(made, view("riya"))).toBe(false);
  expect(h.r.queue.personOf(made)).toBe(kabir.id);
});

test("the message board on a teammate's turn: every post, with the task it is about", async () => {
  const h = rig(), keys = h.add(owner, "Rotate the billing keys"), theirs = h.add(kabir, "Fix the login page");
  for (const task of [keys, theirs]) h.r.board.post("backend-lead", { title: "Progress on " + task, text: "Half done.", task });
  h.as(kabir.id);
  expect((await h.call("board", {})).posts.map((p: { task: number | null }) => p.task).sort()).toEqual([keys, theirs]);
  const post = (task: number) => h.call("board_write", { action: "post", title: "A question", text: "Who owns this?", task });
  expect(await failed(post(keys))).toBe("");
  expect(await failed(post(99))).toContain("Unknown task 99");
});
