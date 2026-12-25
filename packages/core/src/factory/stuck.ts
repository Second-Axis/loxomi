import { inPrompt } from "./people";
import type { TaskSummary } from "./queue.ts";

/** What the host sees of a worker. `quiet` is how long, in ms, it has shown no
 *  sign of life: 0 while it works, is about to start or waits for a person. */
export type Look = { quiet: number; doing: string; idle?: boolean; on?: On };

/** What a worker's turn sits on right now, and for how many `ms` since it began:
 *  a command or tool that runs, or an approval or answer that the owner has to
 *  give. `name` goes into notes, so it never holds a command line. */
export type On = { id: string; kind: "run" | "owner"; name: string; ms: number };

/** A blocked job may look held up only after its dependencies had time to move.
 *  A long command is normal, so nobody hears about one before QUIET_MS. */
const BLOCKED_MS = 3 * 60_000;
const QUIET_MS = 10 * 60_000;
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000)) + " min";

/** One batch: the open jobs one coordinator handed out for one person. */
export type Batch = { key: string; coordinator: string; jobs: TaskSummary[] };

/** What the host knows when it judges which jobs move. */
type Facts = {
  /** Nothing counts as quiet from before this time. */
  since: number;
  /** A person can answer. Otherwise a job held for the owner does not move either. */
  attended: boolean;
  look(worker: string): Look;
  /** The task a worker is on right now. */
  current(worker: string): number | undefined;
  /** Who may take a job that waits in line. Null when it is not in line. */
  line(task: number): string[] | null;
  /** The worker has a turn for this task that has not started. It waits for room or for the worker's other work. */
  held(task: number): boolean;
};

/** Which open jobs move, given how long a worker may be quiet.
 *  A job moves if its worker does, or if a job it waits for moves. A worker
 *  with a command or tool running moves, however long that takes. Two jobs
 *  waiting for each other never do. A blocked job that names nothing is taken
 *  to wait for the rest of its batch. One with nothing open left to wait for,
 *  whose worker has a turn for it that has not started, is like a queued job.
 *  `strict`: everything a job waits for has to move, and a paused job or one with
 *  an idle worker moves only through that or through a job handed out for it. */
function movement(batches: Batch[], open: TaskSummary[], now: number, o: Facts) {
  const looks = new Map<string, Look>();
  const look = (worker: string) => {
    if (!looks.has(worker)) {
      const seen = o.look(worker);
      looks.set(worker, { ...seen, quiet: Math.min(seen.quiet, now - o.since) });
    }
    return looks.get(worker)!;
  };
  const batchOf = new Map<number, Batch>();
  for (const batch of batches) for (const job of batch.jobs) batchOf.set(job.id, batch);
  const coordinating = new Set(batches.map(b => b.coordinator));
  const ids = new Set(open.map(t => t.id));
  const starts = (t: TaskSummary) => o.held(t.id) && !t.waitingFor?.some(id => ids.has(id));
  return (limit: number, strict = false) => {
    const moving = new Set<number>();
    const moves = (worker: string) => look(worker).on?.kind === "run" || look(worker).quiet < limit;
    for (const t of open) {
      const worker = t.assignee;
      const alive = worker !== null && moves(worker);
      if (((t.needsOwner || t.needsPerson) && o.attended) || (t.status === "paused" && !strict)) moving.add(t.id); // A person has it.
      else if (t.status === "blocked" || t.status === "paused") {
        if (worker !== null && (alive && o.current(worker) === t.id || starts(t) && look(worker).quiet < QUIET_MS)) moving.add(t.id);
      }
      else if (worker === null) {
        if (o.line(t.id)?.some(name => look(name).idle || moves(name))) moving.add(t.id);
      }
      // A coordinator that waits for its own jobs hears about those itself.
      else if (alive || coordinating.has(worker)) moving.add(t.id);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const t of open) {
        if (moving.has(t.id) || (t.status !== "blocked" && !strict)) continue;
        const gets = strict ? waitsForMoving(t, ids, moving) || t.children.some(id => moving.has(id))
          : (t.waitingFor ?? batchOf.get(t.id)?.jobs.map(j => j.id) ?? []).some(id => moving.has(id));
        if (gets) { moving.add(t.id); grew = true; }
      }
    }
    return moving;
  };
}

/** The jobs in each batch that will not move until someone decides something. */
export function stuckJobs(batches: Batch[], open: TaskSummary[], now: number, o: Facts): Batch[] {
  const movingWithin = movement(batches, open, now, o);
  const soon = movingWithin(BLOCKED_MS), late = movingWithin(QUIET_MS);
  const age = (t: TaskSummary) => now - Math.max(Date.parse(t.updatedAt), o.since);
  return batches.flatMap(({ key, coordinator, jobs }) => {
    const held = jobs.filter(t => !soon.has(t.id));
    const blocked = held.some(t => t.status === "blocked" && age(t) >= BLOCKED_MS);
    const silent = jobs.length > 0 && jobs.every(t => !late.has(t.id) && age(t) >= QUIET_MS);
    return blocked || silent ? [{ key, coordinator, jobs: held }] : [];
  });
}

/** The tasks that move, for a reminder about a finding or proposal. No batch would bring a forgotten one up again, so this is strict. */
export const movingTasks = (open: TaskSummary[], now: number, o: Facts) => movement([], open, now, o)(BLOCKED_MS, true);

/** Whether a task only waits its turn: it names tasks that are still `open`, and all of those move. */
export function waitsForMoving(t: TaskSummary, open: Set<number>, moving: Set<number>) {
  const left = t.waitingFor?.filter(id => open.has(id)) ?? [];
  return left.length > 0 && left.every(id => moving.has(id));
}

/** A job that is not stuck, but whose turn has sat on one thing for long. */
export type Wait = { batch: Batch; job: TaskSummary; on: On; long: boolean };

/** What the turns behind the handed-out jobs sit on. `long` once it is worth a note. */
export function waits(batches: Batch[], now: number, o: {
  since: number;
  attended: boolean;
  look(worker: string): Look;
  current(worker: string): number | undefined;
}): Wait[] {
  const jobs = batches.flatMap(batch => batch.jobs.map(job => ({ batch, job })));
  return [...new Set(jobs.map(j => j.job.assignee))].flatMap(worker => {
    const on = worker === null ? undefined : o.look(worker).on;
    if (!worker || !on) return [];
    const own = jobs.filter(j => j.job.assignee === worker);
    const found = own.find(j => j.job.id === o.current(worker)) ?? own.find(j => j.job.status === "in_progress");
    // Whoever flagged a job for the owner knows that it waits for them.
    if (!found || (on.kind === "owner" && (found.job.needsOwner || found.job.needsPerson) && o.attended)) return [];
    const awake = (ms: number) => Math.min(ms, now - o.since);
    // A command does not run while the computer sleeps. A question stays open. A call whose worker still does
    // other things, such as a subagent at work, is no news.
    return [on.kind === "run" ? { ...found, on: { ...on, ms: awake(on.ms) }, long: awake(o.look(worker).quiet) >= QUIET_MS }
      : { ...found, on, long: awake(on.ms) >= BLOCKED_MS }];
  });
}

/** The note for one such job. It says what the job sits on, never that it is stuck. The host sees when a
 *  command starts and ends, not what it prints, so the note says only how long it has been running. */
export function waitNote({ batch, job, on }: Wait) {
  const behind = batch.jobs.filter(t => t.status === "blocked" && t.waitingFor?.includes(job.id)).map(t => "#" + t.id);
  const list = behind.length ? " " + behind.join(", ") + (behind.length === 1 ? " waits" : " wait") + " for this job." : "";
  return on.kind === "run"
    ? "Running " + on.name + " for " + minutes(on.ms) + "." + list + " A long run alone is no reason to stop it. Step in only if the command cannot finish by itself, for example because it needs something from another job."
    : "Waiting for " + on.name + " for " + minutes(on.ms) + ". The job goes on after the answer." + list + " Plan other work around it.";
}

/** The note that shows a coordinator who is waiting on what.
 *  People read it too, so `called` gives a worker's name. `open`: the tasks that are not closed. */
export function stuckNote(jobs: TaskSummary[], now: number, look: (worker: string) => Look, open: Set<number>, called = (worker: string) => worker) {
  const named = (ids: number[]) => ids.map(id => "#" + id).join(", ");
  const lines = jobs.slice(0, 20).map(t => {
    const on = t.waitingFor ?? [], left = on.filter(id => open.has(id));
    const waits = left.length ? " · waits for " + named(left)
      : on.length ? " · " + named(on) + (on.length === 1 ? " is" : " are") + " closed, so it can go on" : "";
    const state = t.needsOwner ? "waits for the owner" + (t.blocker ? ": " + t.blocker : "")
      : t.needsPerson ? "waits for an answer from " + inPrompt(t.needsPerson)
      : t.status === "blocked"
      ? "blocked for " + minutes(now - Date.parse(t.updatedAt)) + (t.blocker ? ": " + t.blocker : "")
      : t.assignee === null ? "waiting in line" : t.status.replaceAll("_", " ") + ", " + look(t.assignee).doing;
    return "#" + t.id + " " + t.title + " · " + (t.assignee === null ? "no free worker" : called(t.assignee)) + " · " + state + waits;
  });
  return [
    (jobs.length === 1 ? "This job is" : "These " + jobs.length + " jobs are") + " not moving. " +
      "They may be waiting on each other. Work out what each one needs, then get one of them going: say who goes first, " +
      "have a worker release what it holds, or change the plan. A blocked worker acts on your message. Do not repeat finished work.",
    ...lines,
    ...(jobs.length > 20 ? ["And " + (jobs.length - 20) + " more."] : []),
  ].join("\n");
}

const all = (ids: number[], one: string, more: string) => {
  const names = ids.map(id => "#" + id);
  return (names.length > 1 ? names.slice(0, -1).join(", ") + " and " : "") + names.at(-1) + (ids.length === 1 ? one : more);
};
/** The note for an agent whose task waited for these tasks. They are all closed. */
export function waitOverNote(closed: TaskSummary[]) {
  const ids = (status: string) => closed.filter(t => t.status === status).map(t => t.id);
  const done = ids("done"), cancelled = ids("cancelled");
  return [done.length ? all(done, " is done", " are done") : "", cancelled.length ? all(cancelled, " was cancelled", " were cancelled") : ""].filter(Boolean).join(", and ") +
    ". This task names nothing else that it waits for, so it can go on." +
    (cancelled.length ? " Check first whether it still makes sense without " + all(cancelled, "", "") + "." : "");
}
/** The note for a finding or proposal that nobody works on. `has`: the agent that has it, if that isn't the reader. */
export function findingNote(t: TaskSummary, open: Set<number>, has?: string) {
  const on = t.waitingFor ?? [], left = on.filter(id => open.has(id));
  const next = has ? has + " has it and is not working on it. Ask " + has + " here what is missing, give it to someone else, or close it with the reason."
    : "Dispatch a job for it with this task as the parent, or close it with the reason.";
  return !on.length ? "Nobody is working on this. Dispatch a job for it with this task as the parent, or close it with the reason."
    : left.length ? "This waits for " + all(left, "", "") + ", and nothing moves there. Get that going, or change what this waits for. Otherwise close it with the reason."
    : all(on, " is", " are") + " closed, so this can go on. " + next;
}

/** How long to wait before repeating a report that changed nothing. */
export const repeatAfter = (times: number) => Math.min(BLOCKED_MS * 2 ** times, 60 * 60_000);
