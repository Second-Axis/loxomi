// Task 1386: a blocked task names what it waits for, and LM wakes its agent when the last of that closes.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { loadFactory } from "../src/factory/definition";
import { FactoryRuntime } from "../src/factory/runtime";
import type { Look } from "../src/factory/stuck";
import type { Principal } from "../src/types";

const agent = (id: string): Principal => ({ kind: "agent", id }), person = (id: string): Principal => ({ kind: "user", id });
const open: FactoryRuntime[] = [];
afterEach(() => { setSystemTime(); for (const r of open.splice(0)) r.close(); });

function factory() {
  const r = new FactoryRuntime(loadFactory(join(import.meta.dir, "fixtures/lead-team")), ":memory:");
  open.push(r);
  r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
  const task = (assignee: string, by = "orchestrator") => r.queue.create(agent(by), { title: "A job", text: "A job", source: "agent", assignee }).task.id;
  const set = (id: number, status: string, waitingFor?: number[]) =>
    r.queue.update(agent(r.queue.get(id).assignee!), id, { status, ...(status === "blocked" ? { note: "Waiting." } : {}), ...(waitingFor ? { waitingFor } : {}) });
  return { r, task, set, close: (id: number) => set(id, "done"),
    /** Who is woken now, for which task and why, as the turn is told. */
    wakes: () => r.resumeWaiting().map(({ target, event }) => { const w = r.wakeOf(event)!; return [target, w.task, w.reason]; }),
    note: (id: number) => r.queue.detail(id).activity.filter((a) => a.kind === "note" && a.actor.kind === "system").at(-1)?.text };
}

test("the agent is woken once, when the last of the tasks it waited for is done", () => {
  const { r, task, set, close, wakes, note } = factory(), first = task("backend-lead"), second = task("ci-management"), mine = task("frontend-lead");
  set(mine, "blocked", [first, second]);
  expect(wakes()).toEqual([]);
  close(first);
  expect(wakes()).toEqual([]);
  close(second);
  expect(wakes()).toEqual([["frontend-lead", mine, "wait_over"]]);
  expect(note(mine)).toBe(`#${first} and #${second} are done. This task names nothing else that it waits for, so it can go on.`);
  expect(wakes()).toEqual([]);
  // It starts work, so it gets a turn of its own.
  expect(r.steerable(r.inbox("frontend-lead", 0).events.at(-1)!.id)).toBe(false);
  // Its status stays the agent's to change.
  expect(r.queue.get(mine)).toMatchObject({ status: "blocked", waitingFor: [first, second] });
});

test("the wake says when something it waited for was cancelled", () => {
  const { r, task, set, close, wakes, note } = factory(), first = task("backend-lead"), second = task("ci-management"), mine = task("frontend-lead");
  set(mine, "blocked", [first, second]);
  r.queue.update(agent("orchestrator"), second, { status: "cancelled" });
  close(first);
  expect(wakes()).toEqual([["frontend-lead", mine, "wait_cancelled"]]);
  expect(note(mine)).toBe(`#${first} is done, and #${second} was cancelled. This task names nothing else that it waits for, so it can go on. Check first whether it still makes sense without #${second}.`);
});

test("no wake for a paused task, nor while the owner has to answer, but one after the answer", () => {
  const { r, task, set, close, wakes } = factory(), first = task("backend-lead"), paused = task("ci-management"), asks = task("frontend-lead");
  set(paused, "paused", [first]);
  set(asks, "blocked", [first]);
  r.queue.update(agent("orchestrator"), asks, { needsOwner: true, note: "Which color?" });
  close(first);
  expect(wakes()).toEqual([]);
  r.queue.update(agent("orchestrator"), asks, { needsOwner: false });
  expect(wakes()).toEqual([["frontend-lead", asks, "wait_over"]]);
});

test("it makes no difference who closed the other task or how", () => {
  const { r, task, set, wakes } = factory();
  const ways: Record<string, (id: number) => unknown> = {
    "a person on the page": (id) => r.queue.update(person("owner"), id, { status: "done" }, { owner: true }),
    "LM itself": (id) => r.queue.update({ kind: "system", id: "loxomi" }, id, { status: "done" }),
    "the older factory_update": (id) => { r.update("backend-lead", id, "accepted", "Mine"); r.update("backend-lead", id, "completed", "Done"); },
  };
  for (const [way, end] of Object.entries(ways)) {
    const other = task("backend-lead"), mine = task("frontend-lead");
    set(mine, "blocked", [other]);
    end(other);
    expect([way, wakes()]).toEqual([way, [["frontend-lead", mine, "wait_over"]]]);
    set(mine, "done");
  }
});

test("an agent whose own task was in the way is woken for the next one", () => {
  const { task, set, close, wakes } = factory(), first = task("frontend-lead"), second = task("frontend-lead");
  set(second, "blocked", [first]);
  close(first);
  expect(wakes()).toEqual([["frontend-lead", second, "wait_over"]]);
});

test("two agents that waited for the same task are both woken", () => {
  const { task, set, close, wakes } = factory(), first = task("backend-lead"), one = task("frontend-lead"), two = task("ci-management");
  set(one, "blocked", [first]);
  set(two, "blocked", [first]);
  close(first);
  expect(wakes()).toEqual([["frontend-lead", one, "wait_over"], ["ci-management", two, "wait_over"]]);
});

test("a task that closed before it was named counts, but blocking again on it wakes nobody twice", () => {
  const { r, task, set, close, wakes } = factory(), first = task("backend-lead"), mine = task("frontend-lead");
  close(first);
  set(mine, "blocked", [first]);
  expect(wakes()).toEqual([["frontend-lead", mine, "wait_over"]]);
  // The simulator is still shutting down: the agent looks, and waits on.
  set(mine, "in_progress");
  set(mine, "blocked", [first]);
  expect(wakes()).toEqual([]);
  // The other job is opened again and ends again. That is news.
  r.queue.update(agent("orchestrator"), first, { status: "queued" });
  expect(wakes()).toEqual([]);
  close(first);
  expect(wakes()).toEqual([["frontend-lead", mine, "wait_over"]]);
});

test("an agent that is on the task, or has a turn for it in line, is not woken beside it", () => {
  const { r, task, set, close, wakes } = factory(), first = task("backend-lead"), mine = task("frontend-lead");
  let turn = true;
  r.hasTurn = (who, id) => turn && who === "frontend-lead" && id === mine;
  set(mine, "blocked", [first]);
  close(first);
  expect(wakes()).toEqual([]);
  turn = false; // That turn ended without going on.
  expect(wakes()).toEqual([["frontend-lead", mine, "wait_over"]]);
});

test("the woken job runs for its own person, not for whoever closed the other one", () => {
  const { r, task, set, close } = factory(), owners = task("frontend-lead");
  r.turnInitiatorOf = () => ({ kind: "user", id: "riya" });
  const riyas = task("backend-lead"), next = task("ci-management");
  // Riya's job ends in a turn of Riya's. The owner's job must not run with Riya's account, nor Riya's with the owner's.
  set(owners, "blocked", [riyas]);
  close(riyas);
  const [first] = r.resumeWaiting();
  expect(r.eventInitiator(first!.event)).toMatchObject({ kind: "user", id: "owner" });
  r.turnInitiatorOf = () => ({ kind: "user", id: "owner" });
  set(next, "blocked", [owners]);
  close(owners);
  const [second] = r.resumeWaiting();
  expect(r.eventInitiator(second!.event)).toMatchObject({ kind: "user", id: "riya" });
});

// ---- What the coordinator hears. A look every 30 seconds, as the host's tick does it: first the wake, then the check. ----
function clock(kind: "job" | "finding", assignee = "frontend-lead") {
  const f = factory(), { r } = f, from = Date.now(), looks = new Map<string, Look>();
  let half = 0;
  setSystemTime(from);
  r.availableWorkers = () => ["frontend-lead", "backend-lead"];
  const other = f.task("backend-lead");
  const mine = r.queue.create(agent("orchestrator"), { title: "Mine", text: "Mine", source: "agent", assignee, ...(kind === "finding" ? { tags: ["finding"] } : {}) }).task.id;
  const woken: [number, string][] = [];
  const tick = () => {
    for (const { target } of r.resumeWaiting()) woken.push([half / 2, target]);
    r.reportStuck(from + half * 30_000, (who) => looks.get(who) ?? { quiet: Infinity, doing: "worker idle", idle: true });
  };
  tick();
  f.set(other, "in_progress");
  f.set(mine, "blocked", [other]);
  looks.set("backend-lead", { quiet: 0, doing: "working" });
  return { ...f, other, mine, looks, woken,
    until(minute: number) { while (half / 2 < minute) { half++; setSystemTime(from + half * 30_000); tick(); } },
    /** The host's notes on the waiting task, with their minute. The first one is the wake. */
    notes: () => r.queue.detail(mine).activity.filter((a) => a.kind === "note" && a.actor.kind === "system").map((a) => [(Date.parse(a.at) - from) / 60_000, a.text!] as const),
    told: () => r.inbox("orchestrator", 0).events.some((e) => r.wakeOf(e.id)?.task === mine && r.wakeOf(e.id)!.reason.includes("stuck")) };
}

for (const kind of ["job", "finding"] as const) {
  test(kind + ": the coordinator hears nothing when the agent goes on, and gets a notice three minutes later when it doesn't", () => {
    for (const goesOn of [true, false]) {
      const c = clock(kind);
      c.until(60);
      c.close(c.other);
      c.looks.delete("backend-lead");
      c.until(60.5);
      expect(c.woken).toEqual([[60.5, "frontend-lead"]]);
      if (goesOn) { c.set(c.mine, "in_progress"); c.looks.set("frontend-lead", { quiet: 0, doing: "working" }); }
      c.until(63);
      expect(c.told()).toBe(false);
      c.until(63.5);
      expect(c.told()).toBe(!goesOn);
      expect(c.notes().map(([minute]) => minute)).toEqual(goesOn ? [60.5] : [60.5, 63.5]);
    }
  });

  test(kind + ": no notice while the agent has the wake in line behind other work", () => {
    const c = clock(kind);
    c.looks.set("frontend-lead", { quiet: 0, doing: "working" });
    c.close(c.other);
    c.until(1);
    c.r.hasTurn = (who, id) => who === "frontend-lead" && id === c.mine;
    c.until(45);
    expect(c.told()).toBe(false);
  });
}

test("the notice for a finding says what is true for one that waited", () => {
  const ends = " Otherwise close it with the reason.", dispatch = "Dispatch a job for it with this task as the parent, or close it with the reason.";
  const has = clock("finding");
  has.close(has.other);
  has.until(4);
  expect(has.notes().at(-1)![1]).toBe(`#${has.other} is closed, so this can go on. frontend-lead has it and is not working on it. ` +
    "Ask frontend-lead here what is missing, give it to someone else, or close it with the reason.");
  // The coordinator has it itself.
  const own = clock("finding", "orchestrator");
  own.close(own.other);
  own.until(4);
  expect(own.woken).toEqual([[0.5, "orchestrator"]]);
  expect(own.notes().at(-1)![1]).toBe(`#${own.other} is closed, so this can go on. ` + dispatch);
  // What it waits for is open, and its agent stopped.
  const stands = clock("finding");
  stands.looks.delete("backend-lead");
  stands.until(4);
  expect(stands.notes().at(-1)![1]).toBe(`This waits for #${stands.other}, and nothing moves there. Get that going, or change what this waits for.` + ends);
});
