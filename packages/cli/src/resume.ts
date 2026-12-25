// A job whose turn a stop, an update, a crash or a kill of the host cut off goes on by itself, once, in the same session
// (task 648). So does one whose CLI ended before the turn was complete (task 1164). These are the pure parts: where the turn began, how far it got and what its agent is told. Roles does the rest.
import { inPrompt, queueWakeOf, type LedgerEvent, type Principal } from "@secondaxis/core";
import type { Cut, Job } from "./agentStore";

/** A host that goes down this many times in a row soon after the same job began may go down because of it. So may a CLI
 *  that ends this many times during one job. */
export const CUT_LIMIT = 3;
const SOON_MS = 10 * 60_000;

/** The index of the event that gave this job to its agent, or -1 if the host ended before that. */
export function inputOf(job: Job, events: LedgerEvent[]): number {
  const sender = JSON.parse(job.sender) as Principal;
  // An older host kept no note of the event. A wake names its job and a keyed send its key. Anything else has only its words.
  const gave = job.input != null ? (e: LedgerEvent) => e.id === job.input
    : (e: LedgerEvent) => !e.streamId && (queueWakeOf(e)?.job === job.id ||
      (e.kind === "message.user" && e.author.kind === sender.kind && e.author.id === sender.id &&
        (job.requestKey ? e.requestKey === job.requestKey : e.payload === job.text)));
  let at = events.length - 1;
  while (at >= 0 && !gave(events[at]!)) at--;
  return at;
}
/** A turn's events, from its input to its end or to where the host was killed. */
export function turnFrom(events: LedgerEvent[], at: number): LedgerEvent[] {
  const rest = events.slice(at).filter((e) => !e.streamId);
  const end = rest.findIndex((e) => e.kind === "turn.completed");
  return end < 0 ? rest : rest.slice(0, end + 1);
}
export const endedWell = (turn: LedgerEvent[]) => {
  const last = turn.at(-1)!;
  return last.kind === "turn.completed" && (last.payload as { stopReason?: string }).stopReason === "end";
};
/** What a person wrote to this turn while it ran. */
export const joinedBy = (turn: LedgerEvent[]) => turn.slice(1).filter((e) => e.kind === "message.user" && e.author.kind === "user");
export const cutSoon = (turn: LedgerEvent[]) => Date.parse(turn.at(-1)!.ts) - Date.parse(turn[0]!.ts) < SOON_MS;

/** Why a cut-off job does not go on. It names what cut it off, so nobody takes the worker for idle. */
export const gaveUpNote = (why: string, by?: Cut["by"]) =>
  (by === "cli" ? "The agent's program ended in the middle of this job"
    : by === "length" ? "The agent's answers reached the maximum length in the middle of this job"
    : by === "account" ? "No account could go on with this job for a while"
    : "LM stopped or restarted and cut off this job") +
  ", and it could not go on by itself: " + why +
  " Check what is already done before it starts again.";

/** What a job's task or chat says while a CLI of the last host may still be at work on it. */
export const besideNote = (process: string) => "LM restarted, and this job waits for " + process +
  ". LM left that process alone and starts nothing beside it. The job goes on by itself when the process has ended.";

/** What an agent is told when its cut-off turn goes on. asked: the words that started it, unless they are on the Queue.
 *  said: what a person wrote to it meanwhile. */
export function resumeNote(tasks: number[], asked?: { by: Principal; text: string }, said: LedgerEvent[] = [], by?: Cut["by"]): string {
  const name = (p: Principal) => p.kind === "user" ? inPrompt(p.name || p.id) : p.id;
  const what = !asked ? "" : asked.by.kind === "user" ? "You were answering this message from " + name(asked.by) + ":"
    : /^(monitor|timer):/.test(asked.by.id) ? "You were doing this scheduled check:"
    : "You were working on this input from " + asked.by.id + ":";
  return [(by === "cli" ? "The program you run in ended and cut off your last turn."
    : by === "length" ? "Your last answers reached the maximum length, so your program ended the turn. Break the remaining work into smaller pieces."
    : by === "account" ? "Your last turn stopped in the middle because the plan it ran on was used up. There is room again."
    : "LM stopped or restarted and cut off your last turn.") + " Go on with it now. First check what it already did: files, commits, " +
    "pushes, messages and tasks. Never repeat a step that is done. A command that it was running has ended, or still runs if it was " +
    "started apart from the turn. Check before you start it again.",
    ...(tasks.length ? ["Your tasks in progress: " + tasks.map((id) => "#" + id).join(", ") + "."] : []),
    ...(asked ? [what + "\n" + asked.text] : []),
    ...said.map((e) => "During that turn, " + name(e.author) + " also wrote:\n" + String(e.payload))].join("\n");
}
