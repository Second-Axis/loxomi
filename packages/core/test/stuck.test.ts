import { expect, test } from "bun:test";
import { repeatAfter, stuckJobs, stuckNote, waitNote, waits, type Batch, type Look } from "../src/factory/stuck";
import type { TaskSummary } from "../src/factory/queue";

const now = Date.parse("2026-12-21T12:00:00Z");
const min = 60_000;
/** Jobs last changed 5 minutes ago, unless said otherwise. */
function job(id: number, o: Partial<TaskSummary> & { age?: number } = {}): TaskSummary {
  const { age = 5, ...rest } = o;
  return { id, title: "Job " + id, assignee: "w" + id, status: "in_progress", needsOwner: false, blocker: null,
    requester: { kind: "agent", id: "lead" }, updatedAt: new Date(now - age * min).toISOString(), ...rest } as TaskSummary;
}
const working: Look = { quiet: 0, doing: "working" };
const idle: Look = { quiet: Infinity, doing: "worker idle", idle: true };
const paused: Look = { quiet: Infinity, doing: "worker paused" };
/** A turn that has only waited for its command for m minutes. The command may have started earlier. */
const silent = (m: number, started = m): Look => ({ quiet: m * min, doing: "working", on: { id: "call", kind: "run", name: "bun test", ms: started * min } });
/** A turn that has waited m minutes for the owner. */
const asking = (m: number, name = "the owner's approval"): Look => ({ quiet: 0, doing: "waiting for " + name, on: { id: "ask", kind: "owner", name, ms: m * min } });
/** Workers are idle unless given. Returns the ids reported for each coordinator. */
function check(jobs: TaskSummary[], looks: Record<string, Look> = {}, o: { batches?: Batch[]; current?: Record<string, number>; line?: Record<number, string[]>; since?: number; unattended?: boolean; held?: number[] } = {}) {
  const batches = o.batches ?? [{ key: "lead/me", coordinator: "lead", jobs }];
  return stuckJobs(batches, jobs, now, {
    since: now - (o.since ?? 60) * min, attended: !o.unattended, look: w => looks[w] ?? idle, current: w => o.current?.[w], line: t => o.line?.[t] ?? null, held: t => !!o.held?.includes(t),
  }).map(b => [b.coordinator, b.jobs.map(t => t.id)]);
}
const blocked = (id: number, waitingFor?: number[], age?: number) =>
  job(id, { status: "blocked", ...(waitingFor ? { waitingFor } : {}), ...(age === undefined ? {} : { age }) });

test("a pair waiting for each other is found among many busy jobs", () => {
  const busy = Array.from({ length: 98 }, (_, i) => job(i + 10));
  const looks = Object.fromEntries(busy.map(t => [t.assignee!, working]));
  expect(check([blocked(1, [2]), blocked(2, [1]), ...busy], looks)).toEqual([["lead", [1, 2]]]);
  // The same with one side idle instead of marked blocked.
  expect(check([blocked(1, [2]), job(2), ...busy], looks)).toEqual([["lead", [1, 2]]]);
});

test("a job that waits for moving work is left alone, however long the chain", () => {
  expect(check([blocked(1, [2]), blocked(2, [3]), job(3)], { w3: working })).toEqual([]);
  expect(check([blocked(1, [2]), blocked(2, [3]), blocked(3, [1])])).toEqual([["lead", [1, 2, 3]]]);
  // A blocked worker that is acting on a message right now is moving too.
  expect(check([blocked(1, [2]), blocked(2, [1])], { w2: working }, { current: { w2: 2 } })).toEqual([]);
});

test("a blocked job that names nothing is judged by the rest of its batch", () => {
  expect(check([blocked(1), job(2)], { w2: working })).toEqual([]);
  expect(check([blocked(1), job(2)], { w2: paused })).toEqual([["lead", [1, 2]]]);
  expect(check([blocked(1)])).toEqual([["lead", [1]]]);
});

test("a job still waiting for a task that has closed is reported", () => {
  expect(check([blocked(1, [9]), job(2)], { w2: working })).toEqual([["lead", [1]]]);
});

test("a blocked job with nothing open left to wait for is not stuck while its next turn waits for room", () => {
  /** What the host sees of an agent that waits for room: as quiet as the least quiet agent that works. */
  const room = (m: number): Look => ({ quiet: m * min, doing: "waiting for room" });
  const jobs = [blocked(1, [9]), blocked(2, [1]), job(3)];
  for (const m of [0, 4, 9]) expect(check(jobs, { w1: room(m), w3: working }, { held: [1] })).toEqual([]);
  // Every agent that works has stood still for ten minutes, or this one is paused: nothing will start it.
  expect(check(jobs, { w1: room(10), w3: working }, { held: [1] })).toEqual([["lead", [1, 2]]]);
  expect(check(jobs, { w1: paused, w3: working }, { held: [1] })).toEqual([["lead", [1, 2]]]);
  // Its agent waits for room, but not with a turn for this job.
  expect(check(jobs, { w1: room(0), w3: working })).toEqual([["lead", [1, 2]]]);
  // Its own agent is on it with a long command, and somebody else's turn about it waits for room.
  expect(check(jobs, { w1: silent(30), w3: working }, { held: [1], current: { w1: 1 } })).toEqual([]);
  // Room alone does not help two jobs that wait for each other.
  expect(check([blocked(1, [2]), blocked(2, [1])], { w1: room(0), w2: room(0) }, { held: [1, 2] })).toEqual([["lead", [1, 2]]]);
});

test("short waits, people and long commands alone do not raise a report", () => {
  expect(check([blocked(1, [2], 1), blocked(2, [1], 1)])).toEqual([]);
  expect(check([blocked(1, [2]), job(2, { needsOwner: true, status: "blocked" })])).toEqual([]);
  expect(check([job(1, { age: 9 })])).toEqual([]);
  expect(check([job(1, { age: 10 })])).toEqual([["lead", [1]]]);
  expect(check([job(1, { age: 300 })], { w1: silent(300) }, { since: 600 })).toEqual([]);
});

test("a running command counts as moving, and so do the jobs that wait for it", () => {
  // Board post 3: two quiet commands were fine alone, but a third job that waited for one had all three reported.
  const jobs = [job(1), job(2), blocked(3, [1]), blocked(4, [3]), blocked(5)];
  for (const m of [2, 4, 11, 90]) expect(check(jobs, { w1: silent(m), w2: silent(m) }, { since: 600 })).toEqual([]);
  // The command ends and its agent goes idle: only what really stands still is named.
  expect(check(jobs, { w2: silent(90) }, { since: 600 })).toEqual([["lead", [1, 3, 4]]]);
  // A blocked job does not move because its worker runs something for another job.
  expect(check([blocked(1, [2]), blocked(2, [1]), job(3, { assignee: "w1" })], { w1: silent(1) }, { current: { w1: 3 } })).toEqual([["lead", [1, 2]]]);
});

test("a long command and a wait for the owner are named for what they are", () => {
  const jobs = [job(1), blocked(2, [1]), job(3)];
  const batches = [{ key: "lead/me", coordinator: "lead", jobs }];
  const named = (looks: Record<string, Look>, o: { since?: number; attended?: boolean; list?: Batch[]; current?: Record<string, number> } = {}) =>
    waits(o.list ?? batches, now, { since: now - (o.since ?? 600) * min, attended: o.attended ?? true, look: w => looks[w] ?? idle, current: w => o.current?.[w] })
      .filter(w => w.long).map(waitNote);
  expect(named({ w1: silent(9.9), w3: asking(2.9) })).toEqual([]);
  const [run, ask] = named({ w1: silent(12), w3: asking(65) });
  expect(run).toStartWith("Running bun test for 12 min. #2 waits for this job.");
  // The time counts from the start of the command. A call beside which the worker still works is no news.
  expect(named({ w1: silent(11, 25) })[0]).toStartWith("Running bun test for 25 min.");
  expect(named({ w1: silent(1, 25) })).toEqual([]);
  expect(ask).toStartWith("Waiting for the owner's approval for 65 min.");
  expect(named({ w3: asking(4, "the owner's answer") })[0]).toStartWith("Waiting for the owner's answer for 4 min.");
  for (const note of [run, ask]) expect(note).not.toMatch(/stuck|not moving/);
  // A computer that slept did not run the command.
  expect(named({ w1: silent(500) }, { since: 9 })).toEqual([]);
  // Whoever flagged the job for the owner knows already. The flag does not hide a long command.
  const flagged = [{ ...batches[0]!, jobs: [job(1, { needsOwner: true })] }];
  expect(named({ w1: asking(65) }, { list: flagged })).toEqual([]);
  expect(named({ w1: asking(65) }, { list: flagged, attended: false })).toHaveLength(1);
  expect(named({ w1: silent(12) }, { list: flagged })).toHaveLength(1);
  // The note goes on the job that the turn works on.
  const two = [{ ...batches[0]!, jobs: [job(1), job(4, { assignee: "w1" })] }];
  expect(waits(two, now, { since: 0, attended: true, look: () => silent(12), current: () => 4 }).map(w => w.job.id)).toEqual([4]);
});

test("with nobody there to answer, a job held for the owner is reported with the job that waits for it", () => {
  const held = [blocked(1, [2]), job(2, { needsOwner: true, status: "blocked" })];
  expect(check(held, {}, { unattended: true })).toEqual([["lead", [1, 2]]]);
  expect(check(held)).toEqual([]);
});

test("after a restart or sleep every job gets its full time again", () => {
  const pair = [blocked(1, [2], 50), blocked(2, [1], 50)], alone = [job(1, { age: 50 })];
  expect(check(pair, {}, { since: 2 })).toEqual([]);
  expect(check(pair, {}, { since: 3 })).toEqual([["lead", [1, 2]]]);
  expect(check(alone, {}, { since: 9 })).toEqual([]);
  expect(check(alone, {}, { since: 10 })).toEqual([["lead", [1]]]);
});

test("work in line counts as moving while someone may still take it", () => {
  const line = { 1: ["w2"] };
  const waiting = job(1, { assignee: null, status: "queued" });
  expect(check([waiting, job(2)], { w2: working }, { line })).toEqual([]);
  expect(check([waiting, blocked(3, [1])], { w2: idle }, { line })).toEqual([]);
  expect(check([waiting, blocked(3, [1]), job(2)], { w2: silent(5) }, { line })).toEqual([]);
  expect(check([waiting, blocked(3, [1]), job(2)], { w2: paused }, { line })).toEqual([["lead", [1, 3, 2]]]);
});

test("each coordinator hears about its own jobs, and its lead does not", () => {
  const sub = job(1, { assignee: "sub" });
  const a = blocked(2, [3]), b = blocked(3, [2]);
  expect(check([sub, a, b], {}, { batches: [
    { key: "lead/me", coordinator: "lead", jobs: [sub] }, { key: "sub/me", coordinator: "sub", jobs: [a, b] },
  ] })).toEqual([["sub", [2, 3]]]);
});

test("the note says who waits on what, and repeats back off to an hour", () => {
  const note = stuckNote([{ ...blocked(1, [2]), blocker: "Needs the test slot." }, job(2), job(3, { needsOwner: true, status: "blocked", blocker: "Pay the invoice?" })], now, () => idle, new Set([1, 2, 3]));
  expect(note).toContain("These 3 jobs are not moving.");
  expect(note).toContain("#1 Job 1 · w1 · blocked for 5 min: Needs the test slot. · waits for #2");
  expect(note).toContain("#2 Job 2 · w2 · in progress, worker idle");
  expect(note).toContain("#3 Job 3 · w3 · waits for the owner: Pay the invoice?");
  // A closed task is no longer something it waits for.
  const over = (waitingFor: number[]) => stuckNote([blocked(1, waitingFor)], now, () => idle, new Set([1, 2])).split(" · ").at(-1);
  expect([over([2, 9]), over([9]), over([8, 9])]).toEqual(["waits for #2", "#9 is closed, so it can go on", "#8, #9 are closed, so it can go on"]);
  expect([1, 2, 3, 9].map(n => repeatAfter(n) / min)).toEqual([6, 12, 24, 60]);
});
