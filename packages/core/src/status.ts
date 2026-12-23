// Session status, derived — never stored. The ledger already records every
// action with a timestamp; "is this session stuck, and on what?" is a fold
// over those events. Deriving keeps the monitor honest: it can never disagree
// with the ledger, because it has no state of its own.

import type { LedgerEvent, Principal } from "./types";

export type SessionState =
  | "empty" // no events yet
  | "idle" // last turn completed; nothing running
  | "thinking" // turn in flight, no tool call outstanding — the model is working
  | "running-tool" // a tool call is outstanding and young
  | "stuck-tool" // a tool call has been outstanding past the threshold
  | "waiting-approval" // parked on a human approval
  | "waiting-question"; // parked on a human answer

/** Ordered worst-first: a session's headline is its most urgent stream. */
const SEVERITY: SessionState[] = [
  "stuck-tool",
  "waiting-approval",
  "waiting-question",
  "running-tool",
  "thinking",
  "idle",
  "empty",
];

export interface StreamStatus {
  streamId: string;
  state: SessionState;
  /** Human line: what it is doing, or what it is waiting on, and for whom. */
  detail: string;
  /** How long it has been in this state. */
  sinceMs: number;
  lastEventTs: string | null;
  lastEventKind: string | null;
  /** Who asked for the turn in flight, when one is. */
  requestedBy?: string;
}

export interface SessionStatusReport {
  sessionId: string;
  state: SessionState;
  detail: string;
  sinceMs: number;
  streams: StreamStatus[];
  totals: {
    events: number;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    lastEventTs: string | null;
  };
}

export interface StatusOpts {
  /** An outstanding tool call older than this is "stuck". Default 2 minutes. */
  stuckToolMs?: number;
  now?: number;
}

const pname = (p: Principal | undefined) => (p ? p.id : "?");

/** Last element matching, without ES2023's findLast (tsconfig lib is older). */
function lastWhere<T>(list: T[], match: (t: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    if (match(list[i]!)) return list[i];
  }
  return undefined;
}

function streamStatus(streamId: string, events: LedgerEvent[], now: number, stuckToolMs: number): StreamStatus {
  const last = events.at(-1);
  const base = {
    streamId,
    lastEventTs: last?.ts ?? null,
    lastEventKind: last?.kind ?? null,
  };
  if (!last) return { ...base, state: "empty", detail: "no events", sinceMs: 0 };

  const age = (evt: LedgerEvent) => Math.max(0, now - Date.parse(evt.ts));

  // The current turn is everything after the last turn.completed. A stream
  // whose last boundary closed cleanly is idle regardless of what happened
  // inside the turn.
  let boundary = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.kind === "turn.completed") {
      boundary = i;
      break;
    }
  }
  const turn = events.slice(boundary + 1);
  const turnOpen = turn.some((e) => e.kind === "message.user");
  if (!turnOpen) {
    return { ...base, state: "idle", detail: `last event ${last.kind}`, sinceMs: age(last) };
  }
  // Machine inputs never name the requester shown to people. A turn with no
  // human input is Queue work: running, with no requester and no peer detail.
  const human = turn.find((e) => e.kind === "message.user" && !e.internal);
  const requestedBy = human ? pname(human.author) : "queue";
  const by = { requestedBy };
  const queueWork = (state: SessionState, sinceMs: number) =>
    ({ ...base, state, detail: "working on a Queue task", sinceMs, requestedBy });

  // Waiting on a human beats everything below it: these are the states where
  // "the harness is stuck" is actually "a person hasn't answered".
  const resolvedApprovals = new Set(
    turn.filter((e) => e.kind === "approval.resolved").map((e) => (e.payload as { approvalId?: string }).approvalId),
  );
  const pendingApproval = lastWhere(
    turn,
    (e) => e.kind === "approval.requested" && !resolvedApprovals.has((e.payload as { approvalId?: string }).approvalId),
  );
  if (pendingApproval) {
    const p = pendingApproval.payload as { owner?: Principal; capability?: string; tool?: string };
    return {
      ...base,
      state: "waiting-approval",
      detail: `waiting on ${pname(p.owner)} to approve ${p.tool ?? p.capability ?? "a call"}`,
      sinceMs: age(pendingApproval),
      ...by,
    };
  }

  const answered = new Set(
    turn.filter((e) => e.kind === "question.answered").map((e) => (e.payload as { id?: string }).id),
  );
  const pendingQuestion = lastWhere(
    turn,
    (e) => e.kind === "question.asked" && !answered.has((e.payload as { id?: string }).id),
  );
  if (pendingQuestion) {
    const p = pendingQuestion.payload as { question?: string; of?: string };
    const q = String(p.question ?? "").slice(0, 60);
    return {
      ...base,
      state: "waiting-question",
      detail: `waiting on ${p.of ?? "anyone"} to answer "${q}"`,
      sinceMs: age(pendingQuestion),
      ...by,
    };
  }

  // An outstanding tool call: called, no result yet. Young is normal; old is
  // the "harness is just stuck and idk what is going on" case, named.
  const resultsFor = new Set(turn.filter((e) => e.kind === "tool.result").map((e) => (e.payload as { callId?: string }).callId));
  const dangling = lastWhere(
    turn,
    (e) => e.kind === "tool.call" && !resultsFor.has((e.payload as { callId?: string }).callId),
  );
  if (dangling && !human) {
    const ms = age(dangling);
    return queueWork(ms >= stuckToolMs ? "stuck-tool" : "running-tool", ms);
  }
  if (dangling) {
    const p = dangling.payload as { tool?: string; input?: unknown };
    const hint =
      p.tool === "bash" ? ` — ${String((p.input as { command?: string } | null)?.command ?? "").slice(0, 50)}` : "";
    const ms = age(dangling);
    return {
      ...base,
      state: ms >= stuckToolMs ? "stuck-tool" : "running-tool",
      detail: `${p.tool ?? "tool"}${hint} outstanding ${Math.round(ms / 1000)}s`,
      sinceMs: ms,
      ...by,
    };
  }

  // Turn open, nothing outstanding: the model call itself is in flight (or
  // the process died mid-turn — same signature, and worth the same look).
  if (!human) return queueWork("thinking", age(last));
  return {
    ...base,
    state: "thinking",
    detail: `turn in flight for ${requestedBy}; no output since ${last.kind}`,
    sinceMs: age(last),
    ...by,
  };
}

/** Derive the full status report for one session's events. */
export function sessionStatus(sessionId: string, events: LedgerEvent[], opts: StatusOpts = {}): SessionStatusReport {
  const now = opts.now ?? Date.now();
  const stuckToolMs = opts.stuckToolMs ?? 120_000;

  const byStream = new Map<string, LedgerEvent[]>();
  for (const e of events) {
    const key = e.streamId ?? "main";
    let list = byStream.get(key);
    if (!list) byStream.set(key, (list = []));
    list.push(e);
  }
  if (byStream.size === 0) byStream.set("main", []);

  const streams = [...byStream.entries()].map(([id, evts]) => streamStatus(id, evts, now, stuckToolMs));
  streams.sort((a, b) => SEVERITY.indexOf(a.state) - SEVERITY.indexOf(b.state));
  const head = streams[0]!;

  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const e of events) {
    if (e.kind !== "turn.completed") continue;
    turns++;
    const usage = (e.payload as { usage?: { inputTokens?: number; outputTokens?: number } }).usage;
    inputTokens += usage?.inputTokens ?? 0;
    outputTokens += usage?.outputTokens ?? 0;
  }

  return {
    sessionId,
    state: head.state,
    detail: head.streamId === "main" ? head.detail : `[${head.streamId}] ${head.detail}`,
    sinceMs: head.sinceMs,
    streams,
    totals: { events: events.length, turns, inputTokens, outputTokens, lastEventTs: events.at(-1)?.ts ?? null },
  };
}
