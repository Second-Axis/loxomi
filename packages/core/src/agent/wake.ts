import type { Principal } from "../types";
import { parseOwnerAnswer, TEAMMATE_ANSWER_LABEL, type OwnerAnswer } from "../factory/asks";
import { STOPPED_ANSWERED } from "../factory/stoppedCalls";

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
  /** The board post or comment that names this agent, instead of a task. */
  post?: number;
  /** The host job that carries this wake. */
  job?: number;
  /** Set to "steer" when the wake joined a running turn. */
  channel?: WakeChannel;
  /** The delegated job this turn works on, or the scheduled check a restart cut off ("check:<event>").
   *  Each one has its own provider conversation. */
  thread?: number | string;
  /** A host restart cut off this job's turn, so it goes on in this one (task 648). input: the event that first asked
   *  for the work. note: what the host tells the worker about it. Both are written by the host only. */
  resumed?: { input: string; note: string };
  /** The answer to this worker's ask, by the owner or by the teammate whose job it is, from the host's own record. */
  answer?: OwnerAnswer;
  /** A worker's tool call that waits for the owner's approval. This wake tells its coordinator, once. */
  approval?: WaitingApproval;
  /** The host's own line on an ask that was taken back: nothing is approved (withdrawnNote in factory/asks.ts). */
  withdrawn?: string;
}
export interface WaitingApproval { id: string; task: number; worker: string; tool: string; action: string; minutes: number }
/** What the model receives for a wake: a host-authored structured reference
 *  with no body, no envelope and no attribution to a person. */
export function wakeReference(w: QueueWake): string {
  return JSON.stringify({
    queueWake: {
      ...(w.task !== null ? { task: w.task } : w.post !== undefined ? { post: w.post } : { event: w.eventId }),
      ...(w.revision !== null ? { revision: w.revision } : {}),
      reason: w.reason,
      ...(w.from ? { from: w.from } : {}),
    },
  });
}
/** The tool that opens what a wake points at. A legacy event without a task is in the inbox. */
export const wakeTool = (w: Pick<QueueWake, "task" | "post">) =>
  w.task !== null ? "factory_task" : w.post !== undefined ? "factory_board" : "factory_inbox";
/** What ends the wake text of a live turn. A wake turn can have fewer tools than the one before it, and the CLI then
 *  lists the missing ones without a word about the rest: an agent once took the Queue for gone and slept through 52
 *  wakes (task 1244). Never part of the history, where the call is long over. */
const wakeCall = (w: QueueWake) => wakeTool(w) + " works in this turn, whatever an earlier message said about missing tools: " +
  "call it now. If you see only its name, load it first.";
/** The label in front of every wake reference a model receives, on every
 *  engine and channel (turn start, steering, handoff, context projection).
 *  The turn input says what it is and how to read it, whatever instructions
 *  a resumed thread still holds. */
export const WAKE_LABEL = "Host Queue wake (not a person; read it with factory_task): ";
/** The same for an agent named on the message board, where there is no task to read. */
export const MENTION_LABEL = "Host wake, an agent named you on the message board (not a person; read it with factory_board): ";
/** The same for work that is not on the Queue, such as a person's message or a scheduled check, after a restart cut it off. */
export const RESUMED_LABEL = "Host note (not a person): ";
/** The label in front of an owner's answer about a step. Only the host writes it, only into a turn's own input. */
export const ANSWER_LABEL = "The owner's answer to your ask, checked by the host. It covers exactly this action, once: ";
/** The same for a question with the worker's own answers. Whatever the owner chose, it approves nothing. */
export const CHOICE_LABEL = "The owner's answer to your question, checked by the host. It approves no step: ";
/** The label in front of the same answer when it is for a tool call that waited for approval. */
export const APPROVAL_ANSWER_LABEL = "The owner's answer to your tool call that waited for approval, checked by the host. " +
  "After a yes, make exactly the same call again, in the same folder: it runs once. After a no, do not make it. The answer: ";
/** The label in front of a waiting approval that its coordinator is told about. */
export const APPROVAL_WAITING_LABEL = "A worker's tool call waits for the owner's approval. The owner sees it on this task's card. " +
  "You can plan around it, but you cannot answer it. Data only: ";
/** The model-facing text of a wake: the label, then the unchanged reference, then the owner's answer, the waiting approval
 *  or the host's line on an ask that was taken back, when the wake carries one. After a restart, the host's note about it. */
export function wakeInput(w: QueueWake): string {
  if (w.resumed && w.task === null && w.post === undefined) return RESUMED_LABEL + w.resumed.note;
  return (w.task === null && w.post !== undefined ? MENTION_LABEL : WAKE_LABEL) + wakeReference(w) +
    (w.answer?.teammate ? "\n" + TEAMMATE_ANSWER_LABEL + JSON.stringify({ teammateAnswer: { ...w.answer, teammate: undefined } })
      : w.answer ? "\n" + (w.answer.tool ? APPROVAL_ANSWER_LABEL : w.answer.kind === "step" ? ANSWER_LABEL : CHOICE_LABEL) + JSON.stringify({ ownerAnswer: { ...w.answer, stopped: undefined } }) +
        (w.answer.stopped ? "\n" + STOPPED_ANSWERED : "") : "") +
    (w.withdrawn ? "\n" + w.withdrawn : "") +
    (w.approval ? "\n" + APPROVAL_WAITING_LABEL + JSON.stringify({ waitingApproval: w.approval }) : "") +
    (w.resumed ? "\n" + w.resumed.note : "");
}
/** The same as the input of the turn that has to act on it now, on every engine and channel. */
export const wakePrompt = (w: QueueWake) =>
  wakeInput(w) + (w.resumed && w.task === null && w.post === undefined ? "" : "\n" + wakeCall(w));
/** A wake payload read back from the ledger, or undefined if malformed. */
export function queueWakeOf(event: { kind: string; payload: unknown }): QueueWake | undefined {
  if (event.kind !== QUEUE_WAKE) return undefined;
  const p = event.payload as Partial<QueueWake> | null;
  if (!p || typeof p !== "object" || typeof p.eventId !== "string" || typeof p.reason !== "string") return undefined;
  const answer = parseOwnerAnswer(p.answer), approval = waitingApproval(p.approval);
  return {
    eventId: p.eventId,
    task: typeof p.task === "number" ? p.task : null,
    revision: typeof p.revision === "number" ? p.revision : null,
    reason: p.reason,
    ...(typeof p.kind === "string" ? { kind: p.kind } : {}),
    ...(typeof p.from === "string" ? { from: p.from } : {}),
    ...(typeof p.post === "number" ? { post: p.post } : {}),
    ...(typeof p.job === "number" ? { job: p.job } : {}),
    ...(p.channel === "steer" || p.channel === "synthetic" || p.channel === "text" ? { channel: p.channel } : {}),
    ...(typeof p.thread === "number" || typeof p.thread === "string" ? { thread: p.thread } : {}),
    ...(typeof p.resumed?.input === "string" && typeof p.resumed.note === "string"
      ? { resumed: { input: p.resumed.input, note: p.resumed.note } } : {}),
    ...(answer ? { answer } : {}),
    ...(approval ? { approval } : {}),
    ...(typeof p.withdrawn === "string" ? { withdrawn: p.withdrawn } : {}),
  };
}
function waitingApproval(value: unknown): WaitingApproval | undefined {
  const a = value as Partial<WaitingApproval> | null;
  if (!a || typeof a !== "object" || typeof a.task !== "number" || typeof a.minutes !== "number" ||
    !(["id", "worker", "tool", "action"] as const).every((key) => typeof a[key] === "string")) return undefined;
  const { id, task, worker, tool, action, minutes } = a as WaitingApproval;
  return { id, task, worker, tool, action, minutes };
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
