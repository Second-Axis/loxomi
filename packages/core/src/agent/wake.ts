import type { Principal } from "../types";

/** A host Queue wake: the typed, internal input that starts a worker turn for
 *  a Queue event. The host appends it as ledger kind QUEUE_WAKE with a system
 *  author and internal: true. It is never message.user and never authored by
 *  or attributed to a person. The worker reads the content itself with
 *  factory_task. */
export const QUEUE_WAKE = "ext.queue.wake";
/** How a wake reached the model: "steer" on the wake event itself when it
 *  joined a running turn; otherwise the adapter's report,
 *  logged as QUEUE_WAKE_CHANNEL {wakes, provider, channel, reason}: the wake
 *  event ids that prompt carried. */
export const QUEUE_WAKE_CHANNEL = "ext.queue.wake.channel";
export type WakeChannel = "steer" | "synthetic" | "text";
export interface QueueWake {
  /** Stable identity: the delivery key of the job carrying this wake. */
  eventId: string;
  task: number | null;
  revision: number | null;
  reason: string;
  /** The Factory event kind and the sending agent, when an agent wrote it. */
  kind?: string;
  from?: string;
  /** The host job that carries this wake. */
  job?: number;
  /** Set to "steer" when the wake joined a running turn. */
  channel?: WakeChannel;
  /** The delegated job this turn works on. Each one has its own provider conversation. */
  thread?: number;
}
/** What the model receives for a wake: a host-authored structured reference
 *  with no body, no envelope and no attribution to a person. */
export function wakeReference(w: QueueWake): string {
  return JSON.stringify({
    queueWake: {
      ...(w.task !== null ? { task: w.task } : { event: w.eventId }),
      ...(w.revision !== null ? { revision: w.revision } : {}),
      reason: w.reason,
      ...(w.from ? { from: w.from } : {}),
    },
  });
}
/** The label in front of every wake reference a model receives, on every
 *  engine and channel (turn start, steering, handoff, context projection).
 *  The turn input says what it is and how to read it, whatever instructions
 *  a resumed thread still holds. */
export const WAKE_LABEL = "Host Queue wake (not a person; read it with factory_task): ";
/** The model-facing text of a wake: the label, then the unchanged reference. */
export function wakeInput(w: QueueWake): string {
  return WAKE_LABEL + wakeReference(w);
}
/** A wake payload read back from the ledger, or undefined if malformed. */
export function queueWakeOf(event: { kind: string; payload: unknown }): QueueWake | undefined {
  if (event.kind !== QUEUE_WAKE) return undefined;
  const p = event.payload as Partial<QueueWake> | null;
  if (!p || typeof p !== "object" || typeof p.eventId !== "string" || typeof p.reason !== "string") return undefined;
  return {
    eventId: p.eventId,
    task: typeof p.task === "number" ? p.task : null,
    revision: typeof p.revision === "number" ? p.revision : null,
    reason: p.reason,
    ...(typeof p.kind === "string" ? { kind: p.kind } : {}),
    ...(typeof p.from === "string" ? { from: p.from } : {}),
    ...(typeof p.job === "number" ? { job: p.job } : {}),
    ...(p.channel === "steer" || p.channel === "synthetic" || p.channel === "text" ? { channel: p.channel } : {}),
    ...(typeof p.thread === "number" ? { thread: p.thread } : {}),
  };
}
/** Which of a worker's conversations an input belongs to: a delegated job's, a scheduled check's own,
 *  or null for the main one. Undefined: the event does not start a turn. */
export function threadOf(e: { id?: string; kind: string; payload: unknown; author?: Principal }): number | string | null | undefined {
  const wake = queueWakeOf(e);
  if (wake) return wake.channel === "steer" ? undefined : wake.thread ?? null;
  if (e.kind !== "message.user") return undefined;
  return e.author?.kind === "agent" && e.author.id.startsWith("monitor:") ? "check:" + e.id : null;
}
/** A worker's turns in order, each with its conversation. A turn runs until it
 *  completes. If the host stopped before that, it ends where the next wake or the current input starts a turn. */
export function turnsByThread<E extends { id?: string; kind: string; payload: unknown; author?: Principal }>(events: E[], current?: string) {
  const turns: { thread: number | string | null; events: E[] }[] = [];
  let turn: E[] = [], thread: number | string | null | undefined;
  const close = () => {
    if (turn.length) turns.push({ thread: thread ?? null, events: turn });
    turn = [];
    thread = undefined;
  };
  for (const e of events) {
    const started = threadOf(e);
    // A person's message may join a running turn. A wake or a check always opens its own.
    if (started !== undefined && (thread === undefined || e.kind === QUEUE_WAKE || started !== null || e.id === current)) {
      if (thread !== undefined) close();
      thread = started;
    }
    turn.push(e);
    if (e.kind === "turn.completed") close();
  }
  close();
  return turns;
}
