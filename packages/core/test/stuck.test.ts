import { expect, test } from "bun:test";
import { repeatAfter, stuckJobs, stuckNote, type Batch, type Look } from "../src/factory/stuck";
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
const silent = (m: number): Look => ({ quiet: m * min, doing: "waiting for a command" });
/** Workers are idle unless given. Returns the ids reported for each coordinator. */
function check(jobs: TaskSummary[], looks: Record<string, Look> = {}, o: { batches?: Batch[]; current?: Record<string, number>; line?: Record<number, string[]>; since?: number; unattended?: boolean } = {}) {
  const batches = o.batches ?? [{ key: "lead/me", coordinator: "lead", jobs }];
  return stuckJobs(batches, jobs, now, {
    since: now - (o.since ?? 60) * min, attended: !o.unattended, look: w => looks[w] ?? idle, current: w => o.current?.[w], line: t => o.line?.[t] ?? null,
  }).map(b => [b.coordinator, b.jobs.map(t => t.id)]);
}
const blocked = (id: number, waitingFor?: number[], age?: number) =>
  job(id, { status: "blocked", ...(waitingFor ? { waitingFor } : {}), ...(age === undefined ? {} : { age }) });

test("a pair waiting for each other is found among many busy jobs", () => {
  const busy = Array.from({ length: 98 }, (_, i) => job(i + 10));
  const looks = Object.fromEntries(busy.map(t => [t.assignee!, working]));
  expect(check([blocked(1, [2]), blocked(2, [1]), ...busy], looks)).toEqual([["lead", [1, 2]]]);
  // The same with one side stuck in a silent command instead of marked blocked.
  expect(check([blocked(1, [2]), job(2), ...busy], { ...looks, w2: silent(4) })).toEqual([["lead", [1, 2]]]);
});

test("a job that waits for moving work is left alone, however long the chain", () => {
  expect(check([blocked(1, [2]), blocked(2, [3]), job(3)], { w3: working })).toEqual([]);
  expect(check([blocked(1, [2]), blocked(2, [3]), blocked(3, [1])])).toEqual([["lead", [1, 2, 3]]]);
  // A blocked worker that is acting on a message right now is moving too.
  expect(check([blocked(1, [2]), blocked(2, [1])], { w2: working }, { current: { w2: 2 } })).toEqual([]);
});

test("a blocked job that names nothing is judged by the rest of its batch", () => {
  expect(check([blocked(1), job(2)], { w2: working })).toEqual([]);
  expect(check([blocked(1), job(2)], { w2: silent(4) })).toEqual([["lead", [1, 2]]]);
  expect(check([blocked(1)])).toEqual([["lead", [1]]]);
});

test("a job still waiting for a task that has closed is reported", () => {
  expect(check([blocked(1, [9]), job(2)], { w2: working })).toEqual([["lead", [1]]]);
});

test("short waits, people and long commands alone do not raise a report", () => {
  expect(check([blocked(1, [2], 1), blocked(2, [1], 1)])).toEqual([]);
  expect(check([blocked(1, [2]), job(2, { needsOwner: true, status: "blocked" })])).toEqual([]);
  expect(check([job(1, { age: 9 })], { w1: silent(9) })).toEqual([]);
  expect(check([job(1, { age: 11 })], { w1: silent(11) })).toEqual([["lead", [1]]]);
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
  expect(check(alone, { w1: silent(50) }, { since: 9 })).toEqual([]);
  expect(check(alone, { w1: silent(50) }, { since: 10 })).toEqual([["lead", [1]]]);
});

test("work in line counts as moving while someone may still take it", () => {
  const line = { 1: ["w2"] };
  const waiting = job(1, { assignee: null, status: "queued" });
  expect(check([waiting, job(2)], { w2: working }, { line })).toEqual([]);
  expect(check([waiting, blocked(3, [1])], { w2: idle }, { line })).toEqual([]);
  expect(check([waiting, blocked(3, [1]), job(2)], { w2: silent(5) }, { line })).toEqual([["lead", [1, 3, 2]]]);
});

test("each coordinator hears about its own jobs, and its lead does not", () => {
  const sub = job(1, { assignee: "sub" });
  const a = blocked(2, [3]), b = blocked(3, [2]);
  expect(check([sub, a, b], {}, { batches: [
    { key: "lead/me", coordinator: "lead", jobs: [sub] }, { key: "sub/me", coordinator: "sub", jobs: [a, b] },
  ] })).toEqual([["sub", [2, 3]]]);
});

test("the note says who waits on what, and repeats back off to an hour", () => {
  const note = stuckNote([{ ...blocked(1, [2]), blocker: "Needs the test slot." }, job(2)], now, () => silent(4));
  expect(note).toContain("These 2 jobs are not moving.");
  expect(note).toContain("#1 Job 1 · w1 · blocked for 5 min: Needs the test slot. · waits for #2");
  expect(note).toContain("#2 Job 2 · w2 · in progress, waiting for a command");
  expect([1, 2, 3, 9].map(n => repeatAfter(n) / min)).toEqual([6, 12, 24, 60]);
});
