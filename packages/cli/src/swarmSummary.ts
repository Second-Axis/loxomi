// Owner task 1: one swarm-wide summary of the owner's /agents rows.
// Pure: reads the rows, never mutates them, and touches no host state.

/** One /agents row as far as the summary cares. Every field may be absent. */
export interface SwarmRow {
  readonly activity?: { readonly state?: string | undefined } | null | undefined;
  readonly queuedMessages?: number | null | undefined;
  readonly queuedNotices?: number | null | undefined;
}

/** Each row lands in exactly one state bucket, so the six buckets add up to agents.
 *  A queue total is null when any row's value is missing or is not a nonnegative
 *  safe integer, or when the sum leaves the safe integer range. */
export interface SwarmSummary {
  agents: number;
  working: number;
  waitingApproval: number;
  waitingAnswer: number;
  idle: number;
  offline: number;
  unknown: number;
  queuedMessages: number | null;
  queuedNotices: number | null;
}

type Bucket = "working" | "waitingApproval" | "waitingAnswer" | "idle" | "offline" | "unknown";

// A switch rather than an object lookup, so "constructor" or "__proto__" cannot match.
function bucketOf(state: unknown): Bucket {
  switch (state) {
    case "working": return "working";
    case "waiting_approval": return "waitingApproval";
    case "waiting_answer": return "waitingAnswer";
    case "idle": return "idle";
    case "offline": return "offline";
    default: return "unknown";
  }
}

function addQueue(total: number | null, value: unknown): number | null {
  if (total === null || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  const sum = total + value;
  return Number.isSafeInteger(sum) ? sum : null;
}

export function summarizeSwarm(rows: readonly SwarmRow[]): SwarmSummary {
  const out: SwarmSummary = {
    agents: 0, working: 0, waitingApproval: 0, waitingAnswer: 0, idle: 0, offline: 0, unknown: 0,
    queuedMessages: 0, queuedNotices: 0,
  };
  for (const row of rows) {
    // A malformed (null) row still counts once, as unknown with missing queue values.
    out.agents++;
    out[bucketOf(row?.activity?.state)]++;
    out.queuedMessages = addQueue(out.queuedMessages, row?.queuedMessages);
    out.queuedNotices = addQueue(out.queuedNotices, row?.queuedNotices);
  }
  return out;
}
