import type { ApprovalRequest, Principal } from "../types";

/** Why a call stops waiting for the owner: it waited its full time, only the
 *  call ended (its CLI gave up, or the turn is over), or a person stopped the turn. */
export type ReleaseReason = "held" | "dropped" | "stopped";

/**
 * The host's side of an owner approval that a job waits for (task 618). A call
 * cannot wait for a person without end: Claude Code gives up on a silent tool,
 * and a waiting worker does nothing else. So the request goes on the job's
 * card, the call waits for a while and then returns, and the answer still
 * counts later, once, for exactly the same action.
 *
 * It decides nothing: who may answer and what an answer means stay with the
 * broker. A loop without a desk waits as long as its turn runs.
 */
export interface ApprovalDesk {
  /** What this session already asked for with exactly this action: answered
   *  after its call had gone on, or open with no call waiting. */
  earlier(digest: string): ApprovalRequest | undefined;
  /** Use a late answer. False when another call already did. */
  use(id: string): boolean;
  /** A call starts to wait. Puts the request on the job's card and says how
   *  long the call may wait. Undefined: no limit. */
  file(approval: ApprovalRequest, digest?: string): { holdMs: number } | undefined;
  /** The call stops waiting. True: the request stays open. False: it is closed. */
  release(id: string, why: ReleaseReason): boolean;
}

/** The host itself, where a request ends without the owner's answer. */
export const INTERRUPTED = { kind: "system", id: "interrupted" } as const satisfies Principal;

/** What a worker reads when its call goes on without the owner's answer. */
export const waitingForOwner = (tool: string) =>
  "waiting for the owner's approval: " + tool + " has not run. This is not a denial. The owner sees the exact action in the Queue. " +
  "Go on with other work that does not need it. If there is none, set your task, if this turn has one, to blocked with that reason and end your turn. " +
  "Do not repeat the call now and do not get around it. Loxomi wakes you with the answer. After a yes, make exactly the same call again, in the same folder, and it runs once.";
/** What it reads when the owner said yes, but the folder it was for is another one by now. */
export const folderReplaced = (tool: string) =>
  "error: the owner approved " + tool + ", but its folder was replaced while the call waited, so nothing ran. This is not a denial. If you still need it, look at the folder and make the call again: the owner is asked anew.";
/** What it reads when the request is closed without an answer, the owner's or that of the teammate whose tool it is. */
export const nobodyAnswered = (tool: string) =>
  "error: nobody answered, so the request for " + tool + " is closed and nothing ran. This is not a denial. Ask again only if you still need it.";
