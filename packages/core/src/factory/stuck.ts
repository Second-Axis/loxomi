import type { TaskSummary } from "./queue.ts";

/** What the host sees of a worker. `quiet` is how long, in ms, it has shown no
 *  sign of life: 0 while it works, is about to start or waits for a person. */
export type Look = { quiet: number; doing: string; idle?: boolean };

/** A blocked job may look held up only after its dependencies had time to move.
 *  One long silent command is normal, so quiet work alone gets longer. */
const BLOCKED_MS = 3 * 60_000;
const QUIET_MS = 10 * 60_000;
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000)) + " min";

/** One batch: the open jobs one coordinator handed out for one person. */
export type Batch = { key: string; coordinator: string; jobs: TaskSummary[] };

/** The jobs in each batch that will not move until someone decides something.
 *  A job moves if its worker does, or if a job it waits for moves. Two jobs
 *  waiting for each other never do. A blocked job that names nothing is taken
 *  to wait for the rest of its batch. */
export function stuckJobs(batches: Batch[], open: TaskSummary[], now: number, o: {
  /** Nothing counts as quiet from before this time. */
  since: number;
  /** A person can answer. Otherwise a job held for the owner does not move either. */
  attended: boolean;
  look(worker: string): Look;
  /** The task a worker is on right now. */
  current(worker: string): number | undefined;
  /** Who may take a job that waits in line. Null when it is not in line. */
  line(task: number): string[] | null;
}): Batch[] {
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
  const movingWithin = (limit: number) => {
    const moving = new Set<number>();
    for (const t of open) {
      const worker = t.assignee;
      const alive = worker !== null && look(worker).quiet < limit;
      if ((t.needsOwner && o.attended) || t.status === "paused") moving.add(t.id); // A person has it.
      else if (t.status === "blocked") { if (alive && o.current(worker) === t.id) moving.add(t.id); }
      else if (worker === null) {
        if (o.line(t.id)?.some(name => look(name).idle || look(name).quiet < limit)) moving.add(t.id);
      }
      // A coordinator that waits for its own jobs hears about those itself.
      else if (alive || coordinating.has(worker)) moving.add(t.id);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const t of open) {
        if (t.status !== "blocked" || moving.has(t.id)) continue;
        const waits = t.waitingFor ?? batchOf.get(t.id)?.jobs.map(j => j.id) ?? [];
        if (waits.some(id => moving.has(id))) { moving.add(t.id); grew = true; }
      }
    }
    return moving;
  };
  const soon = movingWithin(BLOCKED_MS), late = movingWithin(QUIET_MS);
  const age = (t: TaskSummary) => now - Math.max(Date.parse(t.updatedAt), o.since);
  return batches.flatMap(({ key, coordinator, jobs }) => {
    const held = jobs.filter(t => !soon.has(t.id));
    const blocked = held.some(t => t.status === "blocked" && age(t) >= BLOCKED_MS);
    const silent = jobs.length > 0 && jobs.every(t => !late.has(t.id) && age(t) >= QUIET_MS);
    return blocked || silent ? [{ key, coordinator, jobs: held }] : [];
  });
}

/** The note that shows a coordinator who is waiting on what. */
export function stuckNote(jobs: TaskSummary[], now: number, look: (worker: string) => Look) {
  const lines = jobs.slice(0, 20).map(t => {
    const waits = t.waitingFor?.length ? " · waits for " + t.waitingFor.map(id => "#" + id).join(", ") : "";
    const state = t.status === "blocked"
      ? "blocked for " + minutes(now - Date.parse(t.updatedAt)) + (t.blocker ? ": " + t.blocker : "")
      : t.assignee === null ? "waiting in line" : t.status.replaceAll("_", " ") + ", " + look(t.assignee).doing;
    return "#" + t.id + " " + t.title + " · " + (t.assignee ?? "no free worker") + " · " + state + waits;
  });
  return [
    (jobs.length === 1 ? "This job is" : "These " + jobs.length + " jobs are") + " not moving. " +
      "They may be waiting on each other. Work out what each one needs, then get one of them going: say who goes first, " +
      "have a worker release what it holds, or change the plan. A blocked worker acts on your message. Do not repeat finished work.",
    ...lines,
    ...(jobs.length > 20 ? ["And " + (jobs.length - 20) + " more."] : []),
  ].join("\n");
}

/** How long to wait before repeating a report that changed nothing. */
export const repeatAfter = (times: number) => Math.min(BLOCKED_MS * 2 ** times, 60 * 60_000);
