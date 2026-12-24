// Every general worker has one short name for life (task 681).
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRuntime, loadFactory, type ToolCtx } from "../src";
import { freeName, WORKER_NAMES } from "../src/factory/names";

const home = mkdtempSync(join(tmpdir(), "worker-names-"));
const open = new Set<FactoryRuntime>();
let made = 0;
afterEach(() => { for (const r of open) { r.close(); open.delete(r); } });
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

function factory() {
  const dir = join(home, "f" + ++made);
  cpSync(join(import.meta.dir, "fixtures/lead-team"), dir, { recursive: true });
  return dir;
}
function boot(dir: string, people: string[] = []) {
  const r = new FactoryRuntime(loadFactory(dir), join(dir, "factory.db"), undefined, () => people);
  open.add(r);
  r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
  r.availableWorkers = () => r.directory().map((a) => a.id).filter((id) => r.isBatchWorker(id));
  return r;
}
const stop = (r: FactoryRuntime) => { r.close(); open.delete(r); };
const job = (title: string, candidates: string[] = [], wait = false) =>
  ({ title, outcome: "Do it", history: "None", coordination: "None", verify: "Look", candidates, ...(wait ? { wait } : {}) });
/** New workers, by id. */
function hire(r: FactoryRuntime, request: string, count: number) {
  return r.dispatch("orchestrator", request, Array.from({ length: count }, (_, i) => job(request + " " + i)), count).assignments.map((a) => a.worker!);
}
const names = (r: FactoryRuntime, ids: string[]) => ids.map((id) => r.nameOf(id));
const tool = (r: FactoryRuntime, id: string, name: string, args: object) =>
  r.bind(id, id + "-session").tools.find((t) => t.spec.name === "factory_" + name)!.run(args, { sessionId: id + "-session" } as ToolCtx).then((x) => JSON.parse(x));

test("the words are plain, different and nobody's first name", () => {
  expect(new Set(WORKER_NAMES.map((w) => w.toLowerCase())).size).toBe(WORKER_NAMES.length);
  expect(WORKER_NAMES.length).toBeGreaterThan(150);
  for (const word of WORKER_NAMES) expect(word).toMatch(/^[A-Z][a-z]{2,10}$/);
  const people = ("Robin Jay Martin Merlin Raven Wren Lark Dove Drake Phoenix Paloma Leo Wolf Fox Bear Tiger Bunny Kitty Colt Fawn Buck " +
    "Ash Aspen Hazel Holly Ivy Iris Lily Rose Daisy Violet Poppy Heather Laurel Linden Rowan Willow Juniper Olive Sage Basil Rosemary " +
    "Ginger Pepper Clover Fern Flora Jasmine Marigold Magnolia Primrose Saffron Senna Reed Moss Cherry Clementine Apple Myrtle Dahlia " +
    "Alder Acacia Marlin Finch Teal Coral Pearl Bee").split(" ");
  expect(WORKER_NAMES.filter((w) => people.includes(w))).toEqual([]);
});

test("a name that is taken is skipped, and the words come round again when all are", () => {
  const taken = new Set(WORKER_NAMES.map((w) => w.toLowerCase()));
  expect(freeName(3, taken)).toBe(WORKER_NAMES[3] + " 2");
  taken.delete("otter");
  expect(freeName(3, taken)).toBe("Otter");
});

test("workers from before the update get a name on the first start and keep it through restarts and new jobs", () => {
  const dir = factory();
  let r = boot(dir);
  const ids = hire(r, "first", 6);
  stop(r);
  // As the database was before this version: no names, and a worker's row holds the title of its first job.
  const db = new Database(join(dir, "factory.db"));
  db.exec("DROP TABLE worker_names");
  expect(db.query("SELECT name FROM children WHERE id=?").get(ids[0]!)).toEqual({ name: "first 0" });
  db.close();

  r = boot(dir);
  const given = names(r, ids);
  expect(new Set(given).size).toBe(6);
  for (const name of given) expect(WORKER_NAMES).toContain(name);
  for (let i = 0; i < 2; i++) {
    stop(r);
    r = boot(dir);
    expect(names(r, ids)).toEqual(given);
  }
  // A new job changes what the worker is on, never its name.
  for (const { task } of r.queue.list({}).filter((t) => t.assignee === ids[0]).map((t) => ({ task: t.id })))
    r.queue.update({ kind: "agent", id: ids[0]! }, task, { status: "done", result: "Done" });
  expect(r.lastJob(ids[0]!)).toEqual({ title: "first 0", open: false });
  const { assignments: [next] } = r.dispatch("orchestrator", "again", [job("A completely different job", [ids[0]!], true)]);
  expect(next).toMatchObject({ worker: ids[0], name: given[0], spawned: false });
  expect(r.lastJob(ids[0]!)).toEqual({ title: "A completely different job", open: true });
  expect(names(r, ids)).toEqual(given);
  expect(r.directory().find((a) => a.id === ids[0])!.name).toBe(given[0]!);
  expect(r.instructions(ids[0]!)).toContain("Your persistent LM identity is " + given[0] + " (" + ids[0] + ")");
});

test("a name is never one that a standing, retired or defined agent or a teammate has", () => {
  const dir = factory();
  // Only two words stay free.
  const [keep, other, ...rest] = WORKER_NAMES;
  const agent = join(dir, "agents/backend-lead/agent.json");
  writeFileSync(agent, JSON.stringify({ ...JSON.parse(readFileSync(agent, "utf8")), name: rest[0] }));
  const r = boot(dir, rest.slice(3).map((w) => w.toLowerCase()));
  r.spawn("orchestrator", "watch-one", rest[1]!, "Watch it.");
  r.spawn("orchestrator", rest[2]!.toLowerCase(), "Something else", "Watch it.");
  r.retire("orchestrator", "watch-one", "Not needed");
  r.retire("orchestrator", rest[2]!.toLowerCase(), "Not needed");
  const ids = hire(r, "two", 2);
  expect(names(r, ids).sort()).toEqual([keep!, other!].sort());
  // And the other way round: a standing agent can't take a worker's name or be addressed by it.
  expect(() => r.spawn("orchestrator", "new-one", keep!.toUpperCase(), "Watch it.")).toThrow("A worker is called");
  expect(() => r.spawn("orchestrator", keep!.toLowerCase(), "New one", "Watch it.")).toThrow("A worker is called");
  // With every word taken, a number tells them apart.
  expect(names(r, hire(r, "third", 1))[0]).toMatch(/^[A-Z][a-z]+ 2$/);
});

test("two hosts that create workers at the same time never give one name twice", async () => {
  const dir = factory();
  stop(boot(dir));
  const script = `
    const { FactoryRuntime, loadFactory } = await import(${JSON.stringify(join(import.meta.dir, "../src/index.ts"))});
    const r = new FactoryRuntime(loadFactory(${JSON.stringify(dir)}), ${JSON.stringify(join(dir, "factory.db"))});
    r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
    r.availableWorkers = () => [];
    const ids = [];
    for (let i = 0; i < 25; i++) ids.push(r.dispatch("orchestrator", process.argv[1] + i, [{ title: "Job " + i, outcome: "o", history: "h", coordination: "c", verify: "v", candidates: [] }], 1).assignments[0].worker);
    console.log(JSON.stringify(ids.map((id) => r.nameOf(id))));
    r.close();`;
  const out = await Promise.all(["a", "b", "c"].map(async (who) => {
    const child = Bun.spawn(["bun", "-e", script, who], { stdout: "pipe", stderr: "pipe" });
    const [text, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (await child.exited) throw new Error(error);
    return JSON.parse(text) as string[];
  }));
  expect(out.flat()).toHaveLength(75);
  expect(new Set(out.flat().map((n) => n.toLowerCase())).size).toBe(75);
}, 30_000);

test("a failed batch leaves no worker and no name behind", () => {
  const dir = factory(), r = boot(dir);
  expect(() => r.dispatch("orchestrator", "bad", [job("One"), { ...job("Two"), parent: 9999 }], 2)).toThrow();
  const db = new Database(join(dir, "factory.db"));
  expect(db.query("SELECT count(*) AS n FROM worker_names").get()).toEqual({ n: 0 });
  db.close();
  expect(names(r, hire(r, "good", 1))[0]).not.toContain("worker-");
});

test("a worker made for a job that waited for room gets a name too, and a failed batch takes it back", () => {
  const r = boot(factory());
  let room = 0;
  r.room = () => room;
  const lined = r.dispatch("orchestrator", "line", [job("Waits")]).assignments[0]!;
  expect(lined.worker).toBeNull();
  const before = r.directory().map((a) => a.name);
  room = 5;
  // The batch moves the line on first and is then refused, so the new worker is gone with it.
  expect(() => r.dispatch("orchestrator", "refused", [job("Nobody can", ["orchestrator"], true)])).toThrow("No eligible worker");
  expect(r.directory().map((a) => a.name)).toEqual(before);
  const [started] = r.assignWaiting();
  expect(started).toMatchObject({ task: lined.task, spawned: true });
  expect(WORKER_NAMES).toContain(r.nameOf(started!.worker));
});

test("agents can be reached by name in any letter case, and the stored key stays the id", async () => {
  const dir = factory(), r = boot(dir);
  const [one, two] = hire(r, "team", 2) as [string, string];
  const [One, Two] = names(r, [one, two]) as [string, string];
  const at = (address: string) => r.resolve(address);
  expect([at(One), at(One.toLowerCase()), at("@" + One), at(" " + One + " "), at(one)]).toEqual([one, one, one, one, one]);
  expect(at("Nobody")).toBe("Nobody");
  for (const id of ["twin-a", "twin-b"]) r.spawn("orchestrator", id, "Twin", "Watch it.");
  expect(() => at("twin")).toThrow('"twin" fits 2 agents: twin-a, twin-b. Use the id of one.');

  const sent = await tool(r, "orchestrator", "send", { to: One, kind: "message", text: "Please stop.", request: "stop", direct: true });
  expect(r.queue.get(sent.task).assignee).toBe(one);
  // The same request by id is the same message.
  expect(await tool(r, "orchestrator", "send", { to: one, kind: "message", text: "Please stop.", request: "stop", direct: true }))
    .toMatchObject({ task: sent.task, replay: true });
  await expect(tool(r, "orchestrator", "send", { to: "Nobody", kind: "message", text: "Hi", request: "none" })).rejects.toThrow("Unknown agent Nobody");

  const made = await tool(r, "orchestrator", "task_create", { text: "Do it", title: "Do it", assignee: Two.toLowerCase(), request: "made" });
  expect(made.task.assignee).toBe(two);
  expect((await tool(r, "orchestrator", "tasks", { assignee: Two })).map((t: { id: number }) => t.id)).toContain(made.task.id);
  const moved = await tool(r, "orchestrator", "task_update", { task: made.task.id, assignee: One });
  expect(moved.task.assignee).toBe(one);
  const told = await tool(r, "orchestrator", "task_message", { task: made.task.id, text: "See this", to: [Two], request: "told" });
  expect(told.notify.map((n: { target: string }) => n.target)).toEqual([two]);

  // Only the named worker may take this job, so it waits for that one.
  const { assignments } = await tool(r, "orchestrator", "dispatch", { request: "named", jobs: [job("Only for one", [One], true)] });
  expect(assignments).toMatchObject([{ worker: null, waitingFor: [one] }]);
  await expect(tool(r, "orchestrator", "dispatch", { request: "wrong", jobs: [job("For nobody", ["No Body"])] })).rejects.toThrow("Invalid dispatch candidate");
});

test("a post is signed with the lasting name, and @Name in any letter case reaches the worker", async () => {
  const dir = factory(), r = boot(dir);
  const [one, two] = hire(r, "team", 2) as [string, string];
  const [One, Two] = names(r, [one, two]) as [string, string];
  const post = await tool(r, one, "board_write", { action: "post", title: "A question", text: "What do you think, @" + Two + " and @" + Two.toLowerCase() + " and @" + two + "?" });
  expect(post.notify.map((n: { target: string }) => n.target)).toEqual([two]);
  expect(r.board.thread(post.id).post).toMatchObject({ agent: one, name: One });
  // Writing the same agent another way in an edit wakes nobody again.
  expect((await tool(r, one, "board_write", { action: "edit", id: post.id, text: "Only you, @" + two })).notify).toBeUndefined();
});
