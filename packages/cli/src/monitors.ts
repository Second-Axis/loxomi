// Monitors: an agent's own scheduled wakeups (docs/monitors.md).
// Each agent manages only its own monitors through one tool. The host's
// existing tick finds due monitors and queues one private job per wake on the
// agent's durable job queue, keyed so a retry or restart never delivers twice.
// A busy or paused worker is skipped, never stacked up, a wake never overlaps
// the same monitor's previous check, and a host that was down for many
// intervals wakes the agent at most once when it comes back. Monitors are
// rows read by every tick, so a change applies on the running host at once.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Principal, ToolCtx, ToolDef } from "@secondaxis/core";

export type MonitorSchedule = { kind: "every"; everyMs: number } | { kind: "once"; at: number };
export type MonitorState = "active" | "paused" | "completed";
/** The verified person whose work created the monitor. Its wakes run for them. */
export type MonitorInitiator = { kind: "user"; id: string };
export type MonitorOutcome = {
  at: number;
  status: "ok" | "skipped_busy" | "skipped_paused" | "failed";
  reason?: string;
};
/** lastOutcome.reason when a tick is skipped because this monitor's previous check is still queued or running. */
export const SKIPPED_OVERLAP = "previous check still running";
/** lastOutcome.reason when a tick is skipped because the agent is doing other work. */
export const SKIPPED_BUSY = "agent busy with other work";
/** How many wake decisions a monitor keeps, newest last. */
export const MAX_RECENT = 10;
export interface Monitor {
  id: string;
  worker: string;
  reason: string;
  schedule: MonitorSchedule;
  scheduleText: string;
  state: MonitorState;
  nextWakeAt: number | null;
  lastWakeAt: number | null;
  lastOutcome: MonitorOutcome | null;
  /** The last wake decisions, newest last, so a skipped tick stays visible after later wakes. */
  recentOutcomes: MonitorOutcome[];
  createdBy: { kind: string; id: string };
  /** Null on monitors from an older host: their wakes are not run (docs/monitors.md). */
  initiator: MonitorInitiator | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

/** lastOutcome.reason on a monitor paused because its initiator cannot be proven. */
export const UNATTRIBUTED_MONITOR = "initiator_unattributed: kept and paused because the host could not prove whose work created it. The owner resumes it to adopt it.";
export const MIN_EVERY_MS = 60_000;
export const MAX_EVERY_MS = 30 * 86_400_000;
export const MAX_ONCE_AHEAD_MS = 365 * 86_400_000;
export const MAX_PER_WORKER = 10;
export const MAX_REASON = 500;

export class MonitorError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** "1m", "5h", "90m", "1d", "2h30m", or a number of minutes. */
export function parseEvery(value: unknown): number {
  let ms: number;
  if (typeof value === "number" && Number.isFinite(value)) ms = value * 60_000;
  else if (typeof value === "string" && /^\s*(\d+\s*[dhm]\s*)+$/i.test(value)) {
    ms = 0;
    for (const [, n, unit] of value.toLowerCase().matchAll(/(\d+)\s*([dhm])/g))
      ms += Number(n) * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000);
  } else throw new MonitorError(400, "invalid_schedule", 'Use every like "1m", "5h", "90m" or "1d".');
  if (ms < MIN_EVERY_MS || ms > MAX_EVERY_MS)
    throw new MonitorError(400, "invalid_schedule", "Monitors run between every minute and every 30 days.");
  return Math.round(ms);
}

/** Refuses what a monitor could not be created with, before anything else is done. */
export function checkMonitor(input: unknown, now: number) {
  const { reason, every, at } = (input ?? {}) as { reason?: unknown; every?: unknown; at?: unknown };
  cleanReason(reason);
  parseSchedule({ every, at }, now);
  return { reason, every, at };
}

export function scheduleText(s: MonitorSchedule): string {
  if (s.kind === "once") return "Once at " + new Date(s.at).toISOString();
  const units: [number, string][] = [[86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"]];
  for (const [size, name] of units)
    if (s.everyMs % size === 0) {
      const n = s.everyMs / size;
      return "Every " + (n === 1 ? name : n + " " + name + "s");
    }
  return "Every " + Math.round(s.everyMs / 60_000) + " minutes";
}

/** The first wake strictly after now on the monitor's original phase. Missed
 *  wakes are skipped, never replayed. */
export function nextAfter(due: number, everyMs: number, now: number) {
  return due + everyMs * (Math.floor((now - due) / everyMs) + 1);
}

type Row = {
  id: string; worker: string; reason: string; schedule: string; state: MonitorState;
  next_at: number | null; last_at: number | null; last_outcome: string | null;
  created_by: string; created_at: number; updated_at: number; revision: number; initiator: string | null;
  recent: string | null;
};

export class MonitorStore {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS monitors(
        id TEXT PRIMARY KEY, worker TEXT NOT NULL, reason TEXT NOT NULL, schedule TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active','paused','completed')),
        next_at INTEGER, last_at INTEGER, last_outcome TEXT,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS monitors_due ON monitors(state, next_at);
      CREATE INDEX IF NOT EXISTS monitors_worker ON monitors(worker, created_at);`);
    // Nullable and set once at creation; older rows stay null.
    const cols = (this.db.query("PRAGMA table_info(monitors)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("initiator")) this.db.exec("ALTER TABLE monitors ADD COLUMN initiator TEXT");
    // How the last checks ended. Each check starts in a clean conversation and is shown these.
    if (!cols.includes("notes")) this.db.exec("ALTER TABLE monitors ADD COLUMN notes TEXT");
    // The last wake decisions, so a skipped tick is still visible after the next wake. Older hosts ignore it.
    if (!cols.includes("recent")) this.db.exec("ALTER TABLE monitors ADD COLUMN recent TEXT");
  }
  close() {
    this.db.close();
  }
  private view(r: Row): Monitor {
    const schedule = JSON.parse(r.schedule) as MonitorSchedule;
    return {
      id: r.id, worker: r.worker, reason: r.reason, schedule, scheduleText: scheduleText(schedule), state: r.state,
      nextWakeAt: r.state === "active" ? r.next_at : null, lastWakeAt: r.last_at,
      lastOutcome: r.last_outcome ? JSON.parse(r.last_outcome) : null,
      recentOutcomes: r.recent ? JSON.parse(r.recent) : [],
      createdBy: JSON.parse(r.created_by), initiator: r.initiator ? JSON.parse(r.initiator) : null, createdAt: r.created_at, updatedAt: r.updated_at, revision: r.revision,
    };
  }
  list(worker: string): Monitor[] {
    return (this.db.query("SELECT * FROM monitors WHERE worker = ? AND state != 'completed' ORDER BY created_at, rowid").all(worker) as Row[])
      .map((r) => this.view(r));
  }
  /** Only the named worker's monitor. Another worker's ID is "not found". */
  get(worker: string, id: string): Monitor {
    const r = this.db.query("SELECT * FROM monitors WHERE id = ? AND worker = ?").get(id, worker) as Row | null;
    if (!r || r.state === "completed") throw new MonitorError(404, "not_found", "Monitor not found");
    return this.view(r);
  }
  /** Keep the closing line of a check for the next one. */
  note(id: string, text: string, at: number) {
    const line = text.trim().split("\n").filter((l) => l.trim()).at(-1)?.trim().slice(0, 300);
    if (line) this.db.query("UPDATE monitors SET notes = ? WHERE id = ?")
      .run(JSON.stringify([...this.notes(id), { at, text: line }].slice(-5)), id);
  }
  notes(id: string): { at: number; text: string }[] {
    const row = this.db.query("SELECT notes FROM monitors WHERE id = ?").get(id) as { notes: string | null } | null;
    return row?.notes ? JSON.parse(row.notes) : [];
  }
  /** The worker is gone for good. */
  removeAll(worker: string) {
    this.db.query("DELETE FROM monitors WHERE worker = ?").run(worker);
  }
  due(now: number): Monitor[] {
    return (this.db.query("SELECT * FROM monitors WHERE state = 'active' AND next_at <= ? ORDER BY next_at, rowid").all(now) as Row[])
      .map((r) => this.view(r));
  }
  /** first: when it wakes for the first time, if not one interval from now. */
  create(worker: string, by: Principal, input: { reason?: unknown; every?: unknown; at?: unknown }, now: number,
    initiator: MonitorInitiator | null = null, first?: number): Monitor {
    const reason = cleanReason(input.reason);
    const schedule = parseSchedule(input, now);
    const count = (this.db.query("SELECT count(*) AS n FROM monitors WHERE worker = ? AND state != 'completed'").get(worker) as { n: number }).n;
    if (count >= MAX_PER_WORKER) throw new MonitorError(409, "limit", "An agent can keep at most " + MAX_PER_WORKER + " monitors. Remove one first.");
    const id = "mon_" + randomBytes(6).toString("hex");
    this.db.query(`INSERT INTO monitors (id, worker, reason, schedule, state, next_at, created_by, created_at, updated_at, revision, initiator)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, ?)`)
      .run(id, worker, reason, JSON.stringify(schedule), schedule.kind === "every" && first !== undefined ? first : firstWake(schedule, now), JSON.stringify({ kind: by.kind, id: by.id }), now, now,
        initiator ? JSON.stringify({ kind: "user", id: initiator.id }) : null);
    return this.get(worker, id);
  }
  private write(worker: string, id: string, revision: unknown, now: number, apply: (m: Monitor) => Partial<Row>) {
    const m = this.get(worker, id);
    if (revision !== undefined && revision !== m.revision)
      throw new MonitorError(409, "stale", "The monitor changed. Read it again and retry.");
    const set = apply(m);
    const cols = Object.keys(set);
    this.db.query(`UPDATE monitors SET ${cols.map((c) => c + " = ?").join(", ")}, updated_at = ?, revision = revision + 1
      WHERE id = ? AND worker = ? AND revision = ?`)
      .run(...(cols.map((c) => (set as Record<string, string | number | null>)[c]!) as (string | number | null)[]), now, id, worker, m.revision);
    return this.get(worker, id);
  }
  update(worker: string, id: string, input: { reason?: unknown; every?: unknown; at?: unknown; revision?: unknown }, now: number) {
    return this.write(worker, id, input.revision, now, (m) => {
      const set: Partial<Row> = {};
      if (input.reason !== undefined) set.reason = cleanReason(input.reason);
      if (input.every !== undefined || input.at !== undefined) {
        const schedule = parseSchedule(input, now);
        set.schedule = JSON.stringify(schedule);
        if (m.state === "active") set.next_at = firstWake(schedule, now);
      }
      if (!Object.keys(set).length) throw new MonitorError(400, "invalid", "Nothing to change. Pass reason, every or at.");
      return set;
    });
  }
  setPaused(worker: string, id: string, paused: boolean, now: number, revision?: unknown) {
    return this.write(worker, id, revision, now, (m) => {
      if (paused) return m.state === "paused" ? {} as Partial<Row> : { state: "paused", next_at: null };
      if (m.state === "active") return {};
      // Resuming starts a fresh interval. A one-shot whose time has passed wakes on the next tick.
      return { state: "active", next_at: m.schedule.kind === "every" ? now + m.schedule.everyMs : Math.max(m.schedule.at, now) };
    });
  }
  remove(worker: string, id: string) {
    const m = this.get(worker, id);
    this.db.query("DELETE FROM monitors WHERE id = ? AND worker = ?").run(id, worker);
    return m;
  }
  /** Record a proven or adopted initiator on a monitor that has none. Set once. */
  stampInitiator(id: string, initiator: MonitorInitiator) {
    return this.db.query("UPDATE monitors SET initiator = ? WHERE id = ? AND initiator IS NULL")
      .run(JSON.stringify({ kind: "user", id: initiator.id }), id).changes === 1;
  }
  /** Monitors that can still wake and carry no initiator. */
  unattributed(): Monitor[] {
    return (this.db.query("SELECT * FROM monitors WHERE initiator IS NULL AND state != 'completed' ORDER BY created_at, rowid").all() as Row[])
      .map((r) => this.view(r));
  }
  /** Pause and keep an unattributed monitor with the reason stated. The owner resumes it to adopt it. */
  holdUnattributed(m: Monitor, now: number) {
    if (m.state === "paused" && m.lastOutcome?.reason === UNATTRIBUTED_MONITOR) return;
    const outcome: MonitorOutcome = { at: now, status: "skipped_paused", reason: UNATTRIBUTED_MONITOR };
    this.db.query(`UPDATE monitors SET state = 'paused', next_at = NULL, last_outcome = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND initiator IS NULL AND state != 'completed'`).run(JSON.stringify(outcome), now, m.id);
  }
  /** Records a wake decision and moves the monitor to its next wake. Guarded
   *  by the due time, so a concurrent edit is never overwritten. */
  settle(m: Monitor, outcome: MonitorOutcome, next: number | null, state: MonitorState = m.state) {
    const row = this.db.query("SELECT recent FROM monitors WHERE id = ?").get(m.id) as { recent: string | null } | null;
    const recent = JSON.stringify([...(row?.recent ? JSON.parse(row.recent) as MonitorOutcome[] : []), outcome].slice(-MAX_RECENT));
    this.db.query(`UPDATE monitors SET next_at = ?, state = ?, last_outcome = ?, recent = ?, last_at = CASE WHEN ? = 'ok' THEN ? ELSE last_at END
      WHERE id = ? AND revision = ? AND state = 'active' AND next_at = ?`)
      .run(next, state, JSON.stringify(outcome), recent, outcome.status, outcome.at, m.id, m.revision, m.nextWakeAt);
  }
}

function cleanReason(v: unknown) {
  if (typeof v !== "string" || !v.trim()) throw new MonitorError(400, "invalid", "Give the monitor a reason: what to check and why.");
  const reason = v.trim().replace(/\s+/g, " ");
  if (reason.length > MAX_REASON) throw new MonitorError(400, "invalid", "Keep the reason under " + MAX_REASON + " characters.");
  return reason;
}
function parseSchedule(input: { every?: unknown; at?: unknown }, now: number): MonitorSchedule {
  if ((input.every === undefined) === (input.at === undefined))
    throw new MonitorError(400, "invalid_schedule", "Pass exactly one of every (recurring) or at (once).");
  if (input.every !== undefined) return { kind: "every", everyMs: parseEvery(input.every) };
  const at = typeof input.at === "string" ? Date.parse(input.at) : typeof input.at === "number" ? input.at : NaN;
  if (!Number.isFinite(at) || at <= now || at > now + MAX_ONCE_AHEAD_MS)
    throw new MonitorError(400, "invalid_schedule", "at must be an ISO time in the future, within a year.");
  return { kind: "once", at };
}
function firstWake(s: MonitorSchedule, now: number) {
  return s.kind === "every" ? now + s.everyMs : s.at;
}

export function wakeText(m: Monitor, notes: { at: number; text: string }[] = []) {
  return "Monitor " + m.id + " · " + m.scheduleText + ". Reason: " + m.reason + "\n" +
    "This is your own scheduled wake. Do the check. Report a problem with factory_report if you have that tool, otherwise on the Queue. " +
    "If nothing is wrong, say so in one line and stop. Use the monitors tool to change, pause or remove this monitor." +
    (notes.length ? "\nHow your last checks ended:\n" + notes.map((n) => "- " + new Date(n.at).toISOString().slice(0, 16) + "Z · " + n.text).join("\n") : "");
}

export interface MonitorHost {
  /** "missing" leaves the monitor untouched until the worker exists again. */
  status(worker: string): "idle" | "busy" | "paused" | "missing";
  /** True while a wake of this monitor is still queued or running. Such a tick is skipped, never overlapped. */
  open?(worker: string, monitor: string): boolean;
  /** Queues one private job for the monitor's initiator. Null means this delivery key was already queued. */
  push(worker: string, sender: Principal, text: string, delivery: string, initiator: MonitorInitiator | null): number | null;
}

/** One scheduler pass. Each worker's state is read once per pass: monitors
 *  due together for an idle worker each queue one job (they run one after
 *  another), and none are added to a busy or paused worker. A monitor whose
 *  previous check is still queued or running is skipped with SKIPPED_OVERLAP,
 *  so its checks never overlap. A long outage collapses into a single wake per
 *  monitor. At most `room` checks start; the rest stay due, longest waiting
 *  first, so many agents never all start at once. */
export function runDue(store: MonitorStore, host: MonitorHost, now: number, room = Infinity) {
  const states = new Map<string, ReturnType<MonitorHost["status"]>>();
  for (const m of store.due(now)) {
    if (!states.has(m.worker)) states.set(m.worker, host.status(m.worker));
    const status = states.get(m.worker)!;
    if (status === "missing") continue;
    const next = m.schedule.kind === "every" ? nextAfter(m.nextWakeAt!, m.schedule.everyMs, now) : null;
    const overlap = status !== "paused" && (host.open?.(m.worker, m.id) ?? false);
    if (status !== "idle" || overlap) {
      const outcome: MonitorOutcome = status === "paused" ? { at: now, status: "skipped_paused" }
        : { at: now, status: "skipped_busy", reason: overlap ? SKIPPED_OVERLAP : SKIPPED_BUSY };
      // A one-shot waits for the worker instead of being lost.
      if (m.schedule.kind === "once") {
        if (m.lastOutcome?.status !== outcome.status || m.lastOutcome?.reason !== outcome.reason) store.settle(m, outcome, m.nextWakeAt);
      } else store.settle(m, outcome, next);
      continue;
    }
    if (room <= 0) continue;
    try {
      room--;
      host.push(m.worker, { kind: "agent", id: "monitor:" + m.worker }, wakeText(m, store.notes(m.id)), "monitor:" + m.id + ":" + m.nextWakeAt, m.initiator);
      store.settle(m, { at: now, status: "ok" }, next, m.schedule.kind === "once" ? "completed" : "active");
    } catch (error) {
      // A full inbox is not retried in a loop: the next interval tries again.
      store.settle(m, { at: now, status: "failed", reason: error instanceof Error ? error.message.slice(0, 200) : "failed" },
        m.schedule.kind === "once" ? m.nextWakeAt : next);
    }
  }
}

/** The agent's own monitors tool. The worker comes from the verified session,
 *  never from input, so one agent cannot see or change another's monitors. */
export function monitorsTool(opts: {
  store: MonitorStore;
  worker: string;
  now: () => number;
  /** Null when the call may proceed; otherwise the denial text. */
  guard: (ctx: ToolCtx, write: boolean) => string | null;
  /** The host-derived initiator of the calling turn, stored on a new monitor. */
  initiator?: (ctx: ToolCtx) => MonitorInitiator | null;
}): ToolDef {
  const { store, worker } = opts;
  return {
    spec: {
      name: "monitors",
      description:
        "Schedule your own recurring or one-time wakeups. Each monitor wakes you privately with its reason, for example every 5 hours to check something. " +
        "action: list | create | update | pause | resume | remove. create needs reason plus every (\"1m\", \"5h\", \"90m\", \"1d\"; 1 minute to 30 days) or at (ISO time). " +
        "update, pause, resume and remove need id. Every change applies on the running host within seconds; LM never needs a restart for a monitor. " +
        "A wake never overlaps that monitor's previous check, and a busy turn skips that wake instead of stacking it; recentOutcomes records each skip. " +
        "You can only see and change your own monitors.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "update", "pause", "resume", "remove"] },
          id: { type: "string" },
          reason: { type: "string" },
          every: { type: "string" },
          at: { type: "string" },
          revision: { type: "number" },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    grounded: false,
    capability: () => null,
    intentExempt: true,
    run: async (raw, ctx) => {
      const input = (raw ?? {}) as { action?: string; id?: string; reason?: unknown; every?: unknown; at?: unknown; revision?: unknown };
      const write = input.action !== "list";
      const denied = opts.guard(ctx, write);
      if (denied) return denied;
      try {
        const now = opts.now();
        const id = String(input.id ?? "");
        switch (input.action) {
          case "list": return JSON.stringify({ monitors: store.list(worker) });
          case "create": return JSON.stringify({ monitor: store.create(worker, ctx.author, input, now, opts.initiator?.(ctx) ?? null) });
          case "update": return JSON.stringify({ monitor: store.update(worker, id, input, now) });
          case "pause": return JSON.stringify({ monitor: store.setPaused(worker, id, true, now, input.revision) });
          case "resume": return JSON.stringify({ monitor: store.setPaused(worker, id, false, now, input.revision) });
          case "remove": return JSON.stringify({ removed: store.remove(worker, id).id });
          default: return "error: unknown action";
        }
      } catch (error) {
        if (error instanceof MonitorError) return "error: " + error.code + ": " + error.message;
        throw error;
      }
    },
  };
}
