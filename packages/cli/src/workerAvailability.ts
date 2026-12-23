/** One worker row as far as ranking cares. Callers may pass wider rows; every
 *  property is copied through to the result. */
export interface WorkerRow {
  readonly name: string;
  readonly paused: boolean;
  readonly running: boolean;
  readonly waitingApproval: number;
  readonly runtimeJobs?: { readonly queued: number } | undefined;
  readonly tasks?: {
    readonly available: boolean;
    readonly counts?: { readonly queued: number; readonly inProgress: number } | undefined;
  } | undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Free right now: unpaused, not running, nothing waiting on approval, and a runtime
 *  job queue known to be exactly empty. A missing or malformed field is not free. */
function isAvailableNow(row: WorkerRow): boolean {
  return row.paused === false
    && row.running === false
    && row.waitingApproval === 0
    && row.runtimeJobs?.queued === 0;
}

/** queued + inProgress task counts, or null when the workload is reported as
 *  unavailable, is missing, has a count that is not a nonnegative safe integer,
 *  or sums past the safe integer range. */
function workloadOf(row: WorkerRow): number | null {
  const tasks = row.tasks;
  if (tasks?.available !== true) return null;
  const counts = tasks.counts;
  if (!counts) return null;
  const { queued, inProgress } = counts;
  if (!isCount(queued) || !isCount(inProgress)) return null;
  const sum = queued + inProgress;
  return Number.isSafeInteger(sum) ? sum : null;
}

// 0: available with a known workload, 1: available with an unknown workload, 2: unavailable.
type Tier = 0 | 1 | 2;

/** Returns a new array with one shallow copy of every input row plus availableNow.
 *  Order: available workers by ascending known workload, then available workers whose
 *  workload is unknown, then unavailable workers. Ties keep the input order. */
export function rankWorkers<T extends WorkerRow>(rows: readonly T[]): (T & { availableNow: boolean })[] {
  const ranked = rows.map((row, index) => {
    const availableNow = isAvailableNow(row);
    const workload = availableNow ? workloadOf(row) : null;
    const tier: Tier = !availableNow ? 2 : workload === null ? 1 : 0;
    return { out: { ...row, availableNow }, tier, workload: workload ?? 0, index };
  });
  ranked.sort((a, b) => a.tier - b.tier || a.workload - b.workload || a.index - b.index);
  return ranked.map((entry) => entry.out);
}
