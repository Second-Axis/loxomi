import type { Database } from "bun:sqlite";
import type { AskKind } from "./asks";

// Calls that Claude Code's own safety check stopped (its auto mode, task 1400). That check decides alone: it asks LM nothing,
// and it doesn't take the owner's answer to an ask for the owner's word. So a yes on the card can't let such a call run. Only
// the owner's own message in that agent's chat can, or a rule in the owner's Claude Code settings, which LM never touches.
//
// LM keeps these calls for one purpose: the card says so before the owner answers, and nobody asks a second time.
// Nothing here allows, repeats or changes a call.

/** How much of the call a card shows. Every client keeps 1000 characters of the note. */
const SHOWN = 450;
export type StoppedCall = {
  /** 0: the turn worked on no task. It counts until that turn ends. */
  task: number;
  worker: string;
  /** The exact call, as a hash. */
  digest: string;
  /** The redacted call, as the owner sees it. */
  action: string;
  /** The ask whose card says so. */
  ask: string | null;
};

export class StoppedCalls {
  constructor(private db: Database) {}
  static schema(db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS stopped_calls(task INTEGER NOT NULL, worker TEXT NOT NULL, digest TEXT NOT NULL, action TEXT NOT NULL,
      at INTEGER NOT NULL, ask TEXT, PRIMARY KEY(task, worker, digest)) WITHOUT ROWID`);
  }
  add(c: Pick<StoppedCall, "task" | "worker" | "digest" | "action">) {
    this.db.run("INSERT INTO stopped_calls(task,worker,digest,action,at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
      [c.task, c.worker, c.digest, c.action, Date.now()]);
  }
  /** Whether this agent has any, so that the host need not look at each call that runs. */
  has(worker: string) {
    return !!this.db.query("SELECT 1 FROM stopped_calls WHERE worker=? LIMIT 1").get(worker);
  }
  /** The same call ran after all, so nothing stands in its way any more. */
  ran(worker: string, digest: string) {
    this.db.run("DELETE FROM stopped_calls WHERE worker=? AND digest=?", [worker, digest]);
  }
  /** The end of a turn without a task. */
  turnOver(worker: string) {
    this.db.run("DELETE FROM stopped_calls WHERE task=0 AND worker=?", [worker]);
  }
  /** The ones of a task in their order, which gives each its number. What the asking agent's turn had without a task belongs
   *  to the task it asks on. */
  of(task: number, asking: string): StoppedCall[] {
    this.db.run("UPDATE OR IGNORE stopped_calls SET task=? WHERE task=0 AND worker=?", [task, asking]);
    return this.db.query<StoppedCall, [number]>("SELECT task,worker,digest,action,ask FROM stopped_calls WHERE task=? ORDER BY at, digest").all(task);
  }
  /** This ask's card tells the owner about it. */
  told(c: StoppedCall, ask: string) {
    this.db.run("UPDATE stopped_calls SET ask=? WHERE task=? AND worker=? AND digest=?", [ask, c.task, c.worker, c.digest]);
  }
  /** The question comes back to the owner as a new one. */
  toldAgain(ask: string, next: string) {
    this.db.run("UPDATE stopped_calls SET ask=? WHERE ask=?", [next, ask]);
  }
  /** Whether a call that this ask's card told about is still stopped. */
  toldBy(ask: string) {
    return !!this.db.query("SELECT 1 FROM stopped_calls WHERE ask=? LIMIT 1").get(ask);
  }
}

const NOTE = "Claude Code's own safety check stopped ";
/** The same note on a card that is shown again, without what the host wrote before it. */
export const stoppedNoteIn = (again: string) => again.slice(Math.max(0, again.indexOf(NOTE)));
/** What the card says about it. The host writes it, never the agent. */
export const stoppedNote = (name: string, action: string, kind: AskKind) =>
  NOTE + name + " here:\n" + (action.length > SHOWN ? action.slice(0, SHOWN) + "…" : action) + "\n" +
  (kind === "step" ? "Approve" : "Your answer here") + " doesn't lift that check. To let it run, write to " + name + " in its chat: name exactly this and say that it may run once. " +
  "The check looks again then and can still say no. Or run it yourself.";
/** What the agent reads when it has filed that ask. */
export const STOPPED_ASKED = "Claude Code's own check stopped a call in this task. The card tells the owner that an answer in LM doesn't lift that check, and what does. " +
  "Don't make the call again and don't try another way to the same result. Finish what doesn't depend on it.";
/** What the agent reads with the owner's answer. */
export const STOPPED_ANSWERED = "Claude Code's own check stopped this step before, and this answer doesn't lift that check. Don't make the call again because of this answer, " +
  "and don't ask the owner again: they know what lets it run. Finish the rest. If the task can't be finished without it, set it to blocked and say in ownerText what was stopped.";
/** Why a second ask about the same call is refused. */
export const STOPPED_AGAIN = "The owner has already answered about this call. Another answer can't lift Claude Code's own check either, " +
  "so don't ask again: finish the rest and set the task to blocked with what was stopped.";
/** What an ask on a task with such calls has to say first, so that a card never names a call that it isn't about. */
export const stoppedWhich = (calls: { action: string; answered: boolean }[]) =>
  "Claude Code's own check stopped these calls in this task:\n" + calls.map((c, i) => i + 1 + ". " + (c.action.length > 200 ? c.action.slice(0, 200) + "…" : c.action) +
    (c.answered ? " (the owner has already answered about it, so don't ask again)" : "")).join("\n") +
  "\nSend the ask again with stoppedCall: the number of the call that it is about, or 0 if it is about none of them.";
