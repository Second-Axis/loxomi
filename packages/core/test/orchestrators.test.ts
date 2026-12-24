// Task 865: the Orchestrators of one Factory, one for the owner and one for each teammate.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRuntime, loadFactory } from "../src/factory";
import { orchestratorId, personName } from "../src/factory/people";

const TEAM = new URL("fixtures/lead-team", import.meta.url).pathname;
const dirs: string[] = [], open: FactoryRuntime[] = [];
afterEach(() => { for (const r of open.splice(0)) r.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function runtime(dir = mkdtempSync(join(tmpdir(), "lm-orchestrators-"))) {
  if (!dirs.includes(dir)) dirs.push(dir);
  const r = new FactoryRuntime(loadFactory(TEAM), join(dir, "factory.db"));
  open.push(r);
  return r;
}

test("a person's name comes from their id, without the address", () => {
  expect(["kabir.singh@x.ai", "riya", "jo+work@x.ai", "Anna_Maria", "..", "mcDonald@x.ai"].map(personName))
    .toEqual(["Kabir Singh", "Riya", "Jo", "Anna Maria", "Teammate", "mcDonald"]);
});
test("ids are short, readable and never used twice", () => {
  const used = new Set<string>(), id = (name: string) => { const next = orchestratorId("orchestrator", name, (x) => used.has(x)); used.add(next); return next; };
  expect([id("Kabir Singh"), id("Kabir Singh"), id("李"), id("A".repeat(80))]).toEqual(["orchestrator-kabir-singh", "orchestrator-kabir-singh-2", "orchestrator-teammate", "orchestrator-" + "a".repeat(20)]);
  expect(orchestratorId("a-very-long-name-for-a-coordinator", "b".repeat(80), () => false).length).toBeLessThanOrEqual(40);
});
test("two teammates with the same name get two chats that people can tell apart", () => {
  const r = runtime();
  for (const person of ["sam@a.example", "sam@b.example"]) r.join(person);
  expect(r.join("sam@a.example")).toBeUndefined();
  expect(r.orchestrators()).toEqual([{ id: "orchestrator", name: "Orchestrator", person: null },
    { id: "orchestrator-sam", name: "Orchestrator · Sam", person: "sam@a.example" }, { id: "orchestrator-sam-2", name: "Orchestrator · Sam 2", person: "sam@b.example" }]);
  expect([r.orchestratorOf("sam@b.example"), r.orchestratorOf("owner"), r.orchestratorOf()]).toEqual(["orchestrator-sam-2", "orchestrator", "orchestrator"]);
  expect([r.personOf("orchestrator-sam"), r.personOf("orchestrator"), r.personOf("backend-lead")]).toEqual(["sam@a.example", undefined, undefined]);
});
test("the chats are the same after the file is opened again, and whoever comes back gets a new one", () => {
  const first = runtime(), dir = dirs.at(-1)!;
  first.join("riya"); first.join("kabir");
  expect(first.leave("riya", { kind: "user", id: "owner" })).toEqual({ id: "orchestrator-riya", notify: [] });
  expect(first.leave("riya", { kind: "user", id: "owner" })).toBeUndefined();
  first.close(); open.pop();
  const r = runtime(dir);
  expect(r.orchestrators().map((o) => o.id)).toEqual(["orchestrator", "orchestrator-kabir"]);
  expect(r.endedOrchestrators()).toEqual([{ id: "orchestrator-riya", name: "Orchestrator · Riya", person: "riya" }]);
  expect(r.join("riya")).toBe("orchestrator-riya-2");
  expect(r.nameOf("orchestrator-riya")).toBe("Orchestrator · Riya");
});
test("a worker's message about a job reaches the Orchestrator that ordered it, and no other", () => {
  const r = runtime();
  r.join("riya");
  const { task } = r.queue.create({ kind: "agent", id: "orchestrator-riya" }, { text: "Fix it", assignee: "backend-lead", source: "agent" });
  const part = r.queue.create({ kind: "agent", id: "backend-lead" }, { text: "Fix a part", assignee: "frontend-lead", parent: task.id, source: "agent" }).task;
  for (const id of [task.id, part.id])
    expect(() => r.send("backend-lead", "orchestrator", "message", "Which colour?", "q" + id, id)).toThrow("was ordered by Orchestrator · Riya, so its coordinator is orchestrator-riya");
  expect(r.send("backend-lead", "orchestrator-riya", "message", "Which colour?", "ok", task.id).task).toBe(task.id);
  // Orchestrators write to each other as peers.
  expect(r.send("orchestrator-riya", "orchestrator", "message", "I start on the page.", "peer").task).toBeGreaterThan(0);
});
test("every Orchestrator adds and retires agents of the one team, and none reports a problem to another", () => {
  const r = runtime();
  r.join("riya");
  expect(r.spawn("orchestrator-riya", "docs", "Docs", "Write the docs.").reportsTo).toBe("orchestrator");
  expect(() => r.retire("backend-lead", "docs", "Not needed")).toThrow("Only the coordinator");
  expect(r.retire("orchestrator-riya", "docs", "Not needed")).toMatchObject({ retired: true });
  expect(() => r.report("orchestrator-riya", { key: "k", title: "A problem to look at", text: "It is slow." })).toThrow("You coordinate the work");
});
