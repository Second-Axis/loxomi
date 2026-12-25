import type { Database } from "bun:sqlite";
import type { Principal } from "../types";
import { APPROVE, DENY, type AskState, type OwnerAsk } from "./asks";

// The owner approvals that a job's tool calls wait for (task 618). Each one is
// the broker's own request, filed under the task it holds up, so the task says
// so and its card shows the exact action. It reads as an ask with the answers
// Approve and Deny, so every place that shows an ask shows it too. The broker
// decides who may answer and keeps the decision. This table only says which
// task waits, for what, and whether the call still waits for the answer itself.
//
// A call to a teammate's own MCP server is theirs to approve, and nobody else's
// (task 1366, docs/factory-team.md). Its row names them, and only they read the
// action: the task's history, which the owner and every agent read, says that
// the job waits and for which tool.

/** The reason on the coordinator's one wake about a waiting approval. */
export const APPROVAL_WAITING = "approval_waiting";
/** The tag of a task that the host made only to hold requests of a turn that had no task (task 1257). */
export const APPROVAL_TASK = "approval";
/** How much of an action a card shows. A native preview has the same limit. */
export const ACTION_LIMIT = 4000;
export type JobApprovalState = "open" | "approved" | "denied" | "closed";
export type JobApproval = {
  /** The broker's approval id. */
  id: string;
  task: number;
  worker: string;
  session: string;
  tool: string;
  /** The redacted action, as the owner sees it. */
  action: string;
  /** The worker's own words for why. */
  reason?: string;
  /** The teammate who decides, by their id. Undefined: the owner. */
  askedOf?: string;
  /** The exact action, as a hash. Undefined: the host cannot tell a repeated call from another one, so the request ends with its call. */
  digest?: string;
  filed: number;
  state: JobApprovalState;
  /** The call went on without the answer, so the answer comes as a wake. */
  parked: boolean;
  /** A repeated call has used the late answer. It counts once. */
  used: boolean;
  /** A turn of the worker has had the late answer. */
  taken: boolean;
  /** The Factory event that told the coordinator, once. */
  told?: number;
  by?: Principal;
  closed?: number;
};
type Row = {
  id: string; task: number; worker: string; session: string; tool: string; action: string; reason: string | null; digest: string | null;
  filed: number; state: JobApprovalState; parked: number; used: number; delivered: number; told: number | null; closed_by: string | null; closed: number | null; asked_of: string | null;
};

export class JobApprovals {
  constructor(private db: Database, private log: (task: number, actor: Principal, text: string | null, data: Record<string, unknown>) => { revision: number }) {}

  static schema(db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS job_approvals(id TEXT PRIMARY KEY, task INTEGER NOT NULL, worker TEXT NOT NULL, session TEXT NOT NULL,
        tool TEXT NOT NULL, action TEXT NOT NULL, reason TEXT, digest TEXT, filed INTEGER NOT NULL, state TEXT NOT NULL,
        parked INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0, told INTEGER,
        closed_by TEXT, closed INTEGER);
      CREATE INDEX IF NOT EXISTS job_approvals_open ON job_approvals(task, filed) WHERE state='open';
      CREATE INDEX IF NOT EXISTS job_approvals_session ON job_approvals(session, digest);
    `);
    if (!db.query("SELECT 1 FROM pragma_table_info('job_approvals') WHERE name='asked_of'").get()) db.exec("ALTER TABLE job_approvals ADD COLUMN asked_of TEXT");
  }

  private read(r: Row): JobApproval {
    return { id: r.id, task: r.task, worker: r.worker, session: r.session, tool: r.tool, action: r.action,
      ...(r.reason ? { reason: r.reason } : {}), ...(r.asked_of ? { askedOf: r.asked_of } : {}), ...(r.digest ? { digest: r.digest } : {}), filed: r.filed, state: r.state,
      parked: !!r.parked, used: !!r.used, taken: r.delivered === 2, ...(r.told !== null ? { told: r.told } : {}),
      ...(r.closed_by ? { by: JSON.parse(r.closed_by) as Principal } : {}), ...(r.closed !== null ? { closed: r.closed } : {}) };
  }
  private all(sql: string, ...args: (string | number)[]) {
    return this.db.query<Row, (string | number)[]>("SELECT * FROM job_approvals " + sql).all(...args).map((r) => this.read(r));
  }

  get(id: string): JobApproval | undefined {
    return this.all("WHERE id=?", id)[0];
  }
  /** The open ones, oldest first: of one task, or of all. */
  open(task?: number): JobApproval[] {
    return task === undefined ? this.all("WHERE state='open' ORDER BY filed, id") : this.all("WHERE task=? AND state='open' ORDER BY filed, id", task);
  }
  /** The open ones of a task that this teammate decides, or without one those that the owner does, oldest first. */
  openFor(task: number, person?: string): JobApproval[] {
    return this.open(task).filter((a) => a.askedOf === person);
  }
  /** Every one of a task, whatever its state, the latest first. */
  of(task: number): JobApproval[] {
    return this.all("WHERE task=? ORDER BY filed DESC, id DESC", task);
  }
  /** Whether a task waits for the owner. */
  waits(task: number): boolean {
    return !!this.db.query("SELECT 1 FROM job_approvals WHERE task=? AND state='open' AND asked_of IS NULL LIMIT 1").get(task);
  }

  file(a: { id: string; task: number; worker: string; session: string; tool: string; action: string; reason?: string; askedOf?: string; digest?: string;
    /** When the call asked. Default: now. */
    filed?: number }) {
    this.db.transaction(() => {
      this.db.run("INSERT INTO job_approvals(id,task,worker,session,tool,action,reason,digest,filed,asked_of,state) VALUES(?,?,?,?,?,?,?,?,?,?,'open')",
        [a.id, a.task, a.worker, a.session, a.tool, a.action.slice(0, ACTION_LIMIT), a.reason ?? null, a.digest ?? null, a.filed ?? Date.now(), a.askedOf ?? null]);
      this.log(a.task, { kind: "agent", id: a.worker }, a.askedOf ? null : a.action.slice(0, ACTION_LIMIT), { ask: a.id, state: "open", approval: a.tool });
    }).immediate();
  }

  /** What this session already asked for on this task with exactly this action, and still counts:
   *  a late answer that no call has used, or else a request that no call waits for. */
  earlier(session: string, task: number, digest: string): JobApproval | undefined {
    return this.all("WHERE session=? AND task=? AND digest=? AND parked=1 AND used=0 AND state IN ('open','approved','denied') ORDER BY state='open', filed DESC LIMIT 1", session, task, digest)[0];
  }
  /** Use a late answer. False when another call already did. */
  use(id: string): boolean {
    return this.db.run("UPDATE job_approvals SET used=1 WHERE id=? AND used=0 AND parked=1 AND state IN ('approved','denied')", [id]).changes === 1;
  }
  /** Whether a call waits for the answer itself. */
  park(id: string, parked: boolean) {
    this.db.run("UPDATE job_approvals SET parked=? WHERE id=? AND state='open'", [parked ? 1 : 0, id]);
  }

  /** The owner's decision, as the broker recorded it. Undefined when this one is not open. */
  answered(id: string, by: Principal, state: "approved" | "denied"): JobApproval | undefined {
    return this.end(id, by, state, state === "approved" ? APPROVE : DENY, { answer: state === "approved" ? APPROVE : DENY, state: "answered" });
  }
  /** Close one that can no longer have any effect. */
  close(id: string, by: Principal, why: string): JobApproval | undefined {
    return this.end(id, by, "closed", why, { state: "closed" });
  }
  private end(id: string, by: Principal, state: JobApprovalState, text: string, data: Record<string, unknown>) {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (row?.state !== "open") return;
      this.db.run("UPDATE job_approvals SET state=?, closed_by=?, closed=? WHERE id=?", [state, JSON.stringify(by), Date.now(), id]);
      this.log(row.task, by, text, { ask: id, approval: row.tool, ...data });
      return this.get(id)!;
    }).immediate();
  }

  /** Late answers whose worker has no wake for them yet, oldest first. */
  owed(): JobApproval[] {
    return this.all("WHERE state IN ('approved','denied') AND parked=1 AND used=0 AND delivered=0 ORDER BY closed, id LIMIT 100");
  }
  /** Closed on the task's side, while the broker still has them open. */
  unsettled(): JobApproval[] {
    return this.all("WHERE state='closed' AND delivered=0 ORDER BY closed, id LIMIT 100");
  }
  delivered(id: string) {
    this.db.run("UPDATE job_approvals SET delivered=max(delivered,1) WHERE id=?", [id]);
  }
  /** A turn of the worker has the late answer. If that turn is cut off, the answer comes back and says so. */
  taken(id: string) {
    this.db.run("UPDATE job_approvals SET delivered=2 WHERE id=?", [id]);
  }
  /** The worker is off this task. An answer belongs to its call alone, so nobody else can use it: an open request
   *  closes, and a late yes that no call has used ends here. The task says so. */
  leave(task: number, worker: string, actor: Principal) {
    for (const a of this.open(task)) if (a.worker === worker) this.close(a.id, actor, "The task went to another worker.");
    for (const a of this.all("WHERE task=? AND worker=? AND parked=1 AND used=0 AND state IN ('approved','denied')", task, worker)) {
      this.db.run("UPDATE job_approvals SET used=1, delivered=max(delivered,1) WHERE id=?", [a.id]);
      if (a.state === "approved") this.log(task, { kind: "system", id: "loxomi" }, "The owner approved this call, but the task went to another worker before it was made. It has not run.\n" + a.action, { ask: a.id, approval: a.tool, state: "closed" });
    }
  }

  /** They left the project. Their calls are nobody else's to approve, so these end. */
  left(person: string, actor: Principal) {
    for (const a of this.all("WHERE state='open' AND asked_of=? ORDER BY filed, id", person)) this.close(a.id, actor, "The person who decides about this call left the project.");
  }

  /** Waiting for the owner since before this time, and the coordinator does not know. */
  untold(before: number): JobApproval[] {
    return this.all("WHERE state='open' AND asked_of IS NULL AND told IS NULL AND filed<=? ORDER BY filed, id LIMIT 100", before);
  }
  /** event 0: nobody to tell. */
  tell(id: string, event: number) {
    this.db.run("UPDATE job_approvals SET told=? WHERE id=?", [event, id]);
  }
  toldBy(event: number): JobApproval | undefined {
    return event > 0 ? this.all("WHERE told=?", event)[0] : undefined;
  }
}

/** The same record as an ask, for every place that shows one. */
export function approvalAsk(a: JobApproval): OwnerAsk {
  const at = new Date(a.filed).toISOString(), state: AskState = a.state === "approved" || a.state === "denied" ? "answered" : a.state;
  const answer = a.state === "approved" ? APPROVE : DENY;
  return {
    id: a.id, task: a.task, kind: "step", action: a.action, approval: { tool: a.tool },
    changes: a.reason ? "The worker says: " + a.reason : "It runs once, exactly as shown.",
    canUndo: false, answers: [APPROVE, DENY], ...(a.askedOf ? { askedOf: a.askedOf } : {}), by: { kind: "agent", id: a.worker }, worker: a.worker, at, state,
    ...(state === "answered" ? { answer: { decision: a.state as "approved" | "denied", answer, words: answer, by: a.by!,
      at: new Date(a.closed!).toISOString(), via: "queue" as const } } : {}),
  };
}
