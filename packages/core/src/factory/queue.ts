import type { Database } from "bun:sqlite";
import type { Principal } from "../types";
import type { FileRef } from "../agent/files";
import type { OpenWork } from "../agent/turnNote";
import { makeIdGen } from "../ids";
import { hiddenCharacter } from "../policy/visible";
import { ownerText } from "./ownerMessage";
import { APPROVE, chose, DENY, questionAnswers, sameAnswer, WITHDRAW_REFUSED, WITHDRAW_WHY, withdrawnNote, type AskDecision, type AskKind, type AskState, type OwnerAsk, type OwnerReply, type WithdrawWhy } from "./asks";
import { withoutLinks } from "../links";
import { APPROVAL_TASK, approvalAsk, JobApprovals, type JobApproval } from "./jobApprovals";
import { STOPPED_AGAIN, StoppedCalls, stoppedNote, stoppedNoteIn, stoppedWhich } from "./stoppedCalls";
import { alike } from "./openPoints";
import { inPrompt } from "./people";
import type { TeamJob } from "./teamWork";

// One shared task queue per Factory, stored in the same factory.db as the
// legacy task and event records. Every authorized worker and Factory human
// has the same queue permissions. Routing preferences live in prompts only.
//
// Task ids share the event id space: a queue-created task reserves an
// undeliverable events row (recipient '') so a later legacy assignment, whose
// task id is its event id, can never collide.

export const STATUSES = ["queued", "in_progress", "blocked", "in_review", "done", "paused", "cancelled"] as const;
export const URGENCIES = ["urgent", "high", "normal", "low"] as const;
export type TaskStatus = (typeof STATUSES)[number];
export type Urgency = (typeof URGENCIES)[number];
export type TaskSource = "chat" | "member" | "api" | "agent";
type LegacyState = "queued" | "accepted" | "blocked" | "completed" | "cancelled";

const legacyOf: Record<TaskStatus, LegacyState> = {
  queued: "queued", in_progress: "accepted", blocked: "blocked", in_review: "accepted",
  done: "completed", paused: "blocked", cancelled: "cancelled",
};
const statusOf: Record<LegacyState, TaskStatus> = {
  queued: "queued", accepted: "in_progress", blocked: "blocked", completed: "done", cancelled: "cancelled",
};
const OPEN = "('queued','in_progress','blocked','in_review','paused')";
const CLOSED = ["done", "cancelled"] as const;
/** The task t carries SELF_STARTED. */
const MARKED = "EXISTS (SELECT 1 FROM json_each(coalesce(t.tags,'[]')) WHERE value='self-started')";
/** Filters shared by the open list and the closed history. */
type TaskFilter = { assignee?: string | null; tag?: string; involving?: string };
const urgencyRank = "CASE urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";

export type TaskSummary = {
  id: number;
  revision: number;
  title: string;
  /** explicit: given at creation or by a retitle. derived: the request's first line. */
  titleSource: "explicit" | "derived";
  assignee: string | null;
  requester: Principal;
  participants: string[];
  status: TaskStatus;
  legacyState: LegacyState;
  needsOwner: boolean;
  /** The teammate whose answer or approval it waits for, by their id. */
  needsPerson?: string;
  urgency: Urgency;
  tags: string[];
  parent: number | null;
  children: number[];
  related: number[];
  source: TaskSource;
  visibility: "private" | "team";
  createdAt: string;
  updatedAt: string;
  /** While blocked or paused: the first sentence (≤200 characters) of the note
   *  or result that came with that status change. Otherwise null. */
  blocker: string | null;
  /** While blocked or paused: the tasks it waits for, when the worker named them. */
  waitingFor?: number[];
  /** The question this task has open for the owner. Only the owner's view carries it. */
  ownerAsk?: OwnerAsk;
  /** The owner's last reply here, until an agent acts on the task. Only the owner's view carries it. */
  ownerReply?: OwnerReply;
};
/** Who is reading. Everyone in the project reads the whole Queue. What belongs to one person stays with them (historyFor). */
export type TaskViewer = { owner: true } | { owner: false; id: string; admin: boolean; ownerId: string };
export type TaskActivity = {
  id: number;
  revision: number;
  at: string;
  actor: Principal;
  kind: string;
  text?: string;
  from?: string | null;
  to?: string | string[] | null;
  task?: number;
  /** "linked": the new parent (null = none) and/or the new related set. */
  parent?: number | null;
  related?: number[];
  /** "waiting_for": the tasks a blocked task now waits for. */
  waitingFor?: number[];
  /** "owner_ask": the ask and what became of it. Filed: what it changes and the choices. Answered or withdrawn: the answer. */
  ask?: string;
  state?: AskState;
  changes?: string;
  canUndo?: boolean;
  answers?: string[];
  answer?: string;
  /** What the host says about an ask that was taken back, when its step can't be undone. */
  note?: string;
};
export type TaskDetail = {
  version: 1;
  task: TaskSummary;
  request: { text: string; author: Principal; at: string; source: TaskSource };
  activity: TaskActivity[];
  result: { text: string; at: string; author: Principal } | null;
  /** Every ask on this task, newest first. Only the owner's view carries it. */
  ownerAsks?: OwnerAsk[];
};
/** Who should get a wake for a change. The host decides how to deliver it. */
export type Wake = { target: string; task: number; revision: number; reason: string };
export type Change = { task: TaskSummary; revision: number; wakes: Wake[]; replay: boolean; activity?: number };
/** #1411: an owner send the host records before its job exists: a text
 *  steer ("steer:T:A", owed until pushed; send is absent when unkeyed) or an image send, as its own task
 *  ("image:T") or as a steer on an open task ("image:T:A"), waiting for its
 *  attachment. activity is null only for an image send's own task. */
/** #1631: what a waiting image send listed for its author may show: image
 *  count, type and size only, never bytes or hashes beyond the digest. */
export type SendMeta = { images: { mediaType: string; size: number }[] };
export type SendRecord = {
  delivery: string; kind: "steer" | "image"; task: number; activity: number | null; target: string; author: Principal;
  /** removed: its author withdrew it from the listing (DELETE); a same-key retry then answers 409, like a removed job. */
  send?: { requestKey: string; digest: string }; digest: string; state: "owed" | "waiting" | "dropped" | "removed"; since: number; text: string;
  /** #1631: the send's stored file attachments (references, never bytes). */
  files?: FileRef[];
  /** #1631: image metadata for the listing; null on a record written before the column existed. */
  meta?: SendMeta | null;
};
export type OwedSend = { kind: "task"; task: number; digest: string } | SendRecord;
type SendRow = {
  delivery: string; kind: "steer" | "image"; task: number; activity: number | null; target: string; author: string;
  request_key: string | null; digest: string | null; state: "owed" | "waiting" | "dropped" | "removed"; since: number; files: string | null;
  meta?: string | null;
  chat?: string | null;
};
const filesJson = (files?: readonly FileRef[]) => files?.length ? JSON.stringify(files) : null;

/** The verified human whose request started a chain of work. Host-derived
 *  only: never from tool input, a message body or HTTP JSON. */
export type Initiator = {
  kind: "user"; id: string;
  /** Set when the turn works on what someone else started (task 551), such as the owner's word on a teammate's task:
   *  that person's id, or null if the host can't name them. `id` is still who the turn runs and pays for. */
  work?: string | null;
  /** The request from outside LM that started it (task 884): "<connection>:<request>". What the request leads to keeps
   *  it, so its answers and results find their way back. It gives no rights: `id` says whose request it is. */
  via?: string;
};
/** An initiator as the host stores it, on tasks, events and jobs alike. */
export const storedInitiator = (i: Initiator) =>
  JSON.stringify({ kind: "user", id: i.id, ...(i.work !== undefined ? { work: i.work } : {}), ...(i.via !== undefined ? { via: i.via } : {}) });
/** The person a piece of work belongs to: who started it, not who its turn runs for. Null when the host can't name them. */
export const workOwner = (i: Initiator | null | undefined): string | null => i ? i.work === undefined ? i.id : i.work : null;

type Row = {
  id: number; issuer: string; worker: string; state: string; brief: string;
  status: string | null; title: string | null; urgency: string | null; tags: string | null;
  requester: string | null; author: string | null; participants: string | null; result: string | null;
  result_by: string | null; result_at: number | null; needs_owner: number | null; revision: number | null;
  source: string | null; created: number | null; updated: number | null; text: string | null;
  visibility: string | null; watchers: string | null;
  initiator?: string | null; initiator_factory?: string | null;
  title_source?: string | null; blocker?: string | null; waiting_for?: string | null; owner_reply?: string | null;
  about?: string | null; owner_text?: string | null;
};
/** What the owner last wrote on a task, by the revision that holds the words. acted: an agent has worked on the task since it had them. */
type ReplyRecord = { at: number; revision: number; to?: string; ask?: true; receivedAt?: number; receivedRevision?: number; acted?: true };
type WrittenRecord = { text: string; by: Principal; at: number; revision: number };
/** A change of any of these makes an earlier text for the owner outdated. */
const STATE_KINDS = "('created','status','assigned','waiting_for','needs_owner','owner_ask')";
/** What the message on a ticket is made of, from the records alone. The runtime adds names and what runs now. */
export type OwnerRecords = {
  task: TaskSummary;
  about?: string;
  written?: { text: string; by: Principal; at: string };
  changedAt: string;
  changedBy: Principal | null;
  /** The host stopped the job, with this note. */
  stopped?: string;
  awaited: { id: number; title: string; status: TaskStatus; needsOwner: boolean; needsPerson?: string; assignee: string | null }[];
  needs?: { kind: "question" | "approval"; by: string } | { kind: "flag"; by: Principal | null; note: string; at: string } | { kind: "adopt" };
  /** What waits for a teammate here, and for whom: a question about their job, or a call to their own MCP server. Oldest first. */
  asks: { kind: "question" | "approval"; by: string; of: string }[];
  /** The teammate who answered such a question, while nothing else has happened since. */
  answeredBy?: string;
  /** The owner's last words are newer than what they answer: the flag, else the last change of state. */
  replied: boolean;
  reply?: { text: string; at: string; to: string | null; state: "sent" | "read" | "answered"; answer?: { text: string; by: string; at: string } };
};
/** Where an owner's answer is on its way to the worker. Until "done" the host still owes it. */
export type AnswerStage = "owed" | "queued" | "taken" | "done";
const STAGES: AnswerStage[] = ["owed", "queued", "taken", "done"];
/** An answer whose worker has not finished with it: the agent it was sent to, and how often. */
export type OwedAnswer = { ask: OwnerAsk; stage: AnswerStage; to: string | null; tries: number };
type AskRow = {
  id: string; task: number; kind: AskKind; action: string; changes: string | null; can_undo: number | null; answers: string; again: string | null; sent_to: string | null; tries: number; filed_by: string; filed: number; state: AskState;
  decision: AskDecision | null; answer: string | null; words: string | null; via: "queue" | "chat" | null; closed_by: string | null; closed: number | null;
  delivered: number; announced: AskState | null; asked_of: string | null;
};
const LOXOMI: Principal = { kind: "system", id: "loxomi" };
const askIds = makeIdGen();
type ActivityRow = {
  id: number; task: number; revision: number; actor: string; kind: string; text: string | null; data: string | null; created: number;
};

/** The wake reason of a task that an agent noticed and nobody has. */
export const NOTICED = "noticed";
/** The host's mark on work that an agent started by itself. Nobody can set or remove it. */
export const SELF_STARTED = "self-started";
/** What started the turn an agent is in: a person's message, an agent's own idea (its own wake-up, a self-started task or
 *  a mention on the message board), or other work. */
export type TurnStart = "person" | "own" | "work";
/** Typed note code on a task held because its initiator cannot be proven. */
export const UNATTRIBUTED = "initiator_unattributed";
/** Note code: a Queue wake was not read by its worker after one retry. */
export const WAKE_UNREAD = "wake_unread";
/** LM's note on a blocked task that everything it waited for is closed. It names those tasks in `closed`. */
const WAIT_OVER_NOTE = "wait_over";
/** The wake reason of an agent that gets the owner's words on a task. */
export const OWNER_REPLY = "owner_reply";

export class QueueError extends Error {
  constructor(readonly code: "invalid" | "task_not_found" | "conflict" | "forbidden" | "ask_closed", message: string) {
    super(message);
  }
}
const fail = (code: QueueError["code"], message: string): never => { throw new QueueError(code, message); };

/** #2091: a delivery's own chat text, may be "". NULL when absent. */
function chatText(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.includes("\0") || value.length > 32000) fail("invalid", "Invalid chat text");
  return value as string;
}
function text(value: unknown, field: string, max = 32000) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) fail("invalid", "Missing or invalid " + field);
  const v = value as string;
  if (v.length > max) fail("invalid", field + " too long");
  return v;
}
function choice<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (!options.includes(value as T)) fail("invalid", "Invalid " + field);
  return value as T;
}
function tagList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 20) return fail("invalid", "Expected up to 20 tags");
  const out = new Set<string>();
  for (const t of value) {
    if (typeof t !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,39}$/.test(t)) fail("invalid", "Invalid tag");
    out.add(t);
  }
  return [...out];
}
export function principalKey(p: Principal) {
  return p.kind + ":" + p.id;
}
function clean(p: Principal): Principal {
  if (p.kind === "user") return { kind: "user", id: p.id, ...(p.name ? { name: p.name } : {}) };
  return { kind: p.kind, id: p.id } as Principal;
}
const iso = (ms: number | null) => new Date(ms ?? 0).toISOString();
/** Decode a closed-history cursor. Anything but base64url JSON [updated, id] is invalid. */
function cursorOf(cursor: string): [number, number] {
  let value: unknown;
  try {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw new Error();
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return fail("invalid", "Invalid cursor");
  }
  if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0]) || value[0] < 0 ||
    !Number.isSafeInteger(value[1]) || value[1] < 1) return fail("invalid", "Invalid cursor");
  return [value[0], value[1]];
}
/** At most `max` UTF-16 units, ending in "…" when cut, never inside a surrogate pair. */
function cap(line: string, max: number) {
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut) + "…";
}
/** The derived title: the request's first non-empty line, whitespace collapsed, at most 120 characters. */
function titleOf(body: string) {
  return cap(body.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l) ?? "", 120);
}
/** The derived title before #595 (first line, 80 characters), to recognise legacy rows. */
function legacyTitleOf(body: string) {
  const line = body.trim().split("\n", 1)[0]!.trim();
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
}
/** A legacy row's title is explicit only if neither derivation produces it. */
function derivedTitle(title: string | null, body: string) {
  return title === null || title === titleOf(body) || title === legacyTitleOf(body);
}
/** What blocks a task: the first sentence of the note or result that came
 *  with the change to blocked or paused, at most 200 characters. "" when none
 *  came with it (stored, so an upgrade backfills each row once). */
function blockerOf(body: string | null | undefined) {
  const line = body && withoutLinks(body).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l);
  if (!line) return "";
  const end = /[.!?](?=\s|$)/.exec(line);
  return cap(end ? line.slice(0, end.index + 1) : line, 200);
}
const HOLDING = (status: string) => status === "blocked" || status === "paused";
/** A retitle: whitespace collapsed, 5–120 characters. */
function retitle(value: unknown) {
  if (typeof value !== "string") return fail("invalid", "Missing or invalid title");
  const title = value.replace(/\s+/g, " ").trim();
  if (title.length < 5 || title.length > 120) fail("invalid", "title must be 5–120 characters");
  return title;
}

export class TaskQueue {
  /** Tool calls of these tasks that wait for approval. */
  readonly approvals: JobApprovals;
  /** Calls that Claude Code's own check stopped, for the cards of these tasks. */
  readonly stopped: StoppedCalls;
  constructor(
    private readonly db: Database,
    private readonly isAgent: (id: string) => boolean,
    /** This host's Factory id, stored next to every initiator. */
    private readonly factory: string | null = null,
    /** The initiator of the turn an agent is delivering right now, if any. */
    private readonly turnInitiator: (agent: string, parent?: number) => Initiator | undefined = () => undefined,
    /** A coordinator agent of this Factory (no manager: reportsTo null). */
    private readonly isCoordinator: (agent: string) => boolean = () => false,
    /** What started the turn an agent is in right now. */
    private readonly turnStart: (agent: string) => TurnStart | undefined = () => undefined,
    /** Why no work may start under a task yet, or null. */
    private readonly held: (task: number) => string | null = () => null,
  ) {
    this.stopped = new StoppedCalls(db);
    this.approvals = new JobApprovals(db, (task, actor, text, data) => this.bump(task, actor, "owner_ask", text, data));
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all().map((c) => c.name));
    const add: [string, string][] = [
      ["status", "TEXT"], ["title", "TEXT"], ["urgency", "TEXT"], ["tags", "TEXT"], ["requester", "TEXT"],
      ["author", "TEXT"], ["participants", "TEXT"], ["result", "TEXT"], ["result_by", "TEXT"], ["result_at", "INTEGER"],
      ["needs_owner", "INTEGER"], ["revision", "INTEGER"], ["source", "TEXT"], ["created", "INTEGER"],
      ["updated", "INTEGER"], ["text", "TEXT"], ["visibility", "TEXT"], ["watchers", "TEXT"],
      ["initiator", "TEXT"], ["initiator_factory", "TEXT"], ["title_source", "TEXT"], ["blocker", "TEXT"], ["waiting_for", "TEXT"],
      ["owner_reply", "TEXT"], ["about", "TEXT"], ["owner_text", "TEXT"],
    ];
    db.transaction(() => {
      for (const [name, type] of add) if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_activity(
          id INTEGER PRIMARY KEY, task INTEGER NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL,
          kind TEXT NOT NULL, text TEXT, data TEXT, created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS task_activity_task ON task_activity(task,id);
        CREATE TABLE IF NOT EXISTS chat_orders(task INTEGER PRIMARY KEY, agent TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS own_starts(task INTEGER PRIMARY KEY, agent TEXT NOT NULL, begun INTEGER);
        CREATE TABLE IF NOT EXISTS task_links(task INTEGER NOT NULL, other INTEGER NOT NULL, kind TEXT NOT NULL,
          PRIMARY KEY(task, other));
        CREATE TABLE IF NOT EXISTS task_requests(actor TEXT NOT NULL, request TEXT NOT NULL, task INTEGER NOT NULL,
          activity INTEGER, digest TEXT NOT NULL, PRIMARY KEY(actor, request));
        CREATE TABLE IF NOT EXISTS task_deliveries(task INTEGER PRIMARY KEY, target TEXT NOT NULL,
          author TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, updated);
        CREATE INDEX IF NOT EXISTS tasks_via ON tasks(json_extract(initiator,'$.via')) WHERE json_extract(initiator,'$.via') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS task_wakes(target TEXT NOT NULL, task INTEGER NOT NULL, revision INTEGER NOT NULL,
          reasons TEXT NOT NULL, author TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(target, task));
        CREATE TABLE IF NOT EXISTS task_reads(agent TEXT NOT NULL, task INTEGER NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(agent, task)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS owner_asks(id TEXT PRIMARY KEY, task INTEGER NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL, changes TEXT,
          can_undo INTEGER, answers TEXT NOT NULL, again TEXT, filed_by TEXT NOT NULL, filed INTEGER NOT NULL, state TEXT NOT NULL,
          decision TEXT, answer TEXT, words TEXT, via TEXT, closed_by TEXT, closed INTEGER,
          delivered INTEGER NOT NULL DEFAULT 0, sent_to TEXT, tries INTEGER NOT NULL DEFAULT 0, announced TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS owner_asks_open ON owner_asks(task) WHERE state='open';
        CREATE INDEX IF NOT EXISTS owner_asks_task ON owner_asks(task, filed);
      `);
      JobApprovals.schema(db);
      StoppedCalls.schema(db);
      // A question to a teammate about their own job (task 874). Null: it is the owner's.
      if (!db.query("SELECT 1 FROM pragma_table_info('owner_asks') WHERE name='asked_of'").get()) db.exec("ALTER TABLE owner_asks ADD COLUMN asked_of TEXT");
      // #986: a keyed owner send's identity travels with its owed delivery.
      const delivery = new Set(db.query<{ name: string }, []>("PRAGMA table_info(task_deliveries)").all().map((c) => c.name));
      // #1631: files is the send's FileRefs (JSON), never bytes. Older hosts ignore it.
      // #2091: chat is the text the chat delivery carries when it differs from the task's
      // (a file-only send: "" while the task names its files). NULL: the task text.
      for (const name of ["request_key", "digest", "files", "chat"])
        if (!delivery.has(name)) db.exec(`ALTER TABLE task_deliveries ADD COLUMN ${name} TEXT`);
      // #1411: an owner steer ("steer:T:A") or image send ("image:T") whose
      // job may not exist yet. A table of its own, so an older host never
      // delivers an image task without its attachment.
      db.exec(`
        CREATE TABLE IF NOT EXISTS send_deliveries(delivery TEXT PRIMARY KEY, kind TEXT NOT NULL, task INTEGER NOT NULL,
          activity INTEGER, target TEXT NOT NULL, author TEXT NOT NULL, request_key TEXT, digest TEXT,
          state TEXT NOT NULL, since INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS send_deliveries_key ON send_deliveries(target, request_key);
        CREATE INDEX IF NOT EXISTS send_deliveries_state ON send_deliveries(state);
      `);
      const sendColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(send_deliveries)").all().map((c) => c.name));
      if (!sendColumns.has("files")) db.exec("ALTER TABLE send_deliveries ADD COLUMN files TEXT");
      // #1631: nullable, so an older host ignores it and its own rows stay NULL.
      if (!sendColumns.has("meta")) db.exec("ALTER TABLE send_deliveries ADD COLUMN meta TEXT");
      // #2091: as task_deliveries.chat. An older host delivers the activity text instead.
      if (!sendColumns.has("chat")) db.exec("ALTER TABLE send_deliveries ADD COLUMN chat TEXT");
      // Older rows: derive the queue view from the legacy record once.
      const now = Date.now();
      for (const row of db.query<Row, []>("SELECT * FROM tasks WHERE status IS NULL").all()) {
        const created = (db.query<{ created: number }, [number]>("SELECT created FROM events WHERE id=?").get(row.id)?.created ?? Math.floor(now / 1000)) * 1000;
        db.run(
          `UPDATE tasks SET status=?, title=?, urgency='normal', tags='[]', requester=?, author=?, participants=?,
           needs_owner=0, revision=1, source='agent', created=?, updated=?, text=brief WHERE id=?`,
          [statusOf[row.state as LegacyState] ?? "queued", titleOf(row.brief),
            JSON.stringify({ kind: "agent", id: row.issuer }), JSON.stringify({ kind: "agent", id: row.issuer }),
            JSON.stringify([...new Set([row.issuer, row.worker])]), created, created, row.id],
        );
      }
      // #595, once per row: a title neither derivation produces was given
      // explicitly. A derived one is re-derived under the 120-character rule.
      for (const row of db.query<{ id: number; title: string | null; body: string }, []>(
        "SELECT id, title, coalesce(text, brief) AS body FROM tasks WHERE title_source IS NULL").all()) {
        const derived = derivedTitle(row.title, row.body);
        db.run("UPDATE tasks SET title_source=?, title=? WHERE id=?",
          [derived ? "derived" : "explicit", derived ? titleOf(row.body) : row.title, row.id]);
      }
      // #595, once per row: a blocked or paused task's blocker from its latest note or result.
      for (const row of db.query<{ id: number; text: string | null }, []>(
        `SELECT id, (SELECT text FROM task_activity a WHERE a.task=tasks.id AND a.kind IN ('note','result') AND a.text IS NOT NULL
           ORDER BY a.id DESC LIMIT 1) AS text FROM tasks WHERE status IN ('blocked','paused') AND blocker IS NULL`).all())
        db.run("UPDATE tasks SET blocker=? WHERE id=?", [blockerOf(row.text), row.id]);
    }).immediate();
  }

  // ------------------------------------------------------------------ reads

  private row(id: number) {
    if (!Number.isSafeInteger(id) || id < 1) fail("invalid", "Invalid task");
    return this.db.query<Row, [number]>("SELECT * FROM tasks WHERE id=?").get(id) ?? fail("task_not_found", "Task not found");
  }
  private summary(row: Row): TaskSummary {
    const links = this.db.query<{ task: number; other: number; kind: string }, [number, number]>(
      "SELECT task, other, kind FROM task_links WHERE task=? OR other=?").all(row.id, row.id);
    const parent = links.find((l) => l.kind === "parent" && l.task === row.id)?.other ?? null;
    const children = links.filter((l) => l.kind === "parent" && l.other === row.id).map((l) => l.task).sort((a, b) => a - b);
    const related = links.filter((l) => l.kind === "related").map((l) => (l.task === row.id ? l.other : l.task)).sort((a, b) => a - b);
    const status = (row.status ?? statusOf[row.state as LegacyState] ?? row.state) as TaskStatus;
    return {
      id: row.id,
      revision: row.revision ?? 1,
      title: row.title ?? titleOf(row.brief),
      titleSource: row.title_source === "explicit" || row.title_source === "derived" ? row.title_source
        : derivedTitle(row.title, row.text ?? row.brief) ? "derived" : "explicit",
      assignee: row.worker || null,
      requester: row.requester ? JSON.parse(row.requester) : { kind: "agent", id: row.issuer },
      participants: row.participants ? JSON.parse(row.participants) : [],
      status,
      legacyState: row.state as LegacyState,
      // A call that waits for the owner's approval flags the task by itself, and only while it waits.
      needsOwner: !!row.needs_owner || this.approvals.waits(row.id),
      ...((of) => of ? { needsPerson: of } : {})(this.askedPerson(row.id)),
      urgency: (row.urgency ?? "normal") as Urgency,
      tags: row.tags ? JSON.parse(row.tags) : [],
      parent,
      children,
      related,
      source: (row.source ?? "agent") as TaskSource,
      visibility: row.visibility === "team" ? "team" : "private",
      createdAt: iso(row.created),
      updatedAt: iso(row.updated),
      blocker: HOLDING(status) && row.blocker ? row.blocker : null,
      ...(HOLDING(status) && row.waiting_for ? { waitingFor: JSON.parse(row.waiting_for) as number[] } : {}),
    };
  }
  /** The open tasks that the host made to hold requests of turns without a task: of one agent and one person's work, or all. */
  requestTasks(of?: { worker: string; starter: Initiator }): { id: number; worker: string }[] {
    return this.db.query<{ id: number; worker: string; requester: string; initiator: string | null }, [string]>(
      `SELECT id, worker, requester, initiator FROM tasks WHERE status IN ${OPEN} AND EXISTS (SELECT 1 FROM json_each(coalesce(tags,'[]')) WHERE value=?) ORDER BY id`)
      .all(APPROVAL_TASK).filter((r) => (JSON.parse(r.requester) as Principal).kind === "system" &&
        (!of || (r.worker === of.worker && r.initiator === storedInitiator(of.starter)))).map(({ id, worker }) => ({ id, worker }));
  }
  /** File a request of a turn without a task, on a task made to hold it. That task is nobody's order: it counts as the
   *  agent's own idea, so it gives none of the rights of a job that the owner ordered. The work stays the starter's.
   *  It is no work either, so the Queue shows it only while the owner is asked. */
  fileRequest(request: Omit<Parameters<JobApprovals["file"]>[0], "task">, name: string, starter: Initiator) {
    const host = { kind: "system", id: "loxomi" } as const, { worker } = request;
    // One step: a host that dies in between leaves neither an empty task nor a request without a card.
    this.db.transaction(() => {
      const { task } = this.create(host, {
        title: name + " asks for an approval", assignee: worker, tags: [APPROVAL_TASK, "conversation"], source: "agent", ownIdeaFor: starter, runsFor: starter,
        text: "You asked for the owner's approval in a turn that had no task. Loxomi made this task to hold that request, and its card shows the owner the exact action. It orders no other work.\n\n" +
          "Loxomi wakes you here with the answer. After a yes, make exactly the same call once, in the same folder, if it is still needed. After a no, leave it. Then close this task with one line on what happened. If you leave it open, Loxomi closes it.",
      });
      this.update(host, task.id, { status: "blocked", note: "Waits for the owner's approval." });
      this.approvals.file({ ...request, task: task.id });
    }).immediate();
  }
  /** Close such a task once nothing on it waits or can still have an effect, and say what came of it. Teammates can read
   *  that, so it never repeats the action. */
  closeRequestTask(id: number, name: string) {
    const all = this.approvals.of(id), said = (a: JobApproval) =>
      a.state === "denied" ? "The owner said no to this call. It did not run."
      : a.state !== "approved" ? "This request ended before the owner answered. The call did not run."
      : a.used || !a.parked ? "The owner approved this call, and it went ahead."
      : "The owner approved this call, but " + name + " did not make it. It did not run.";
    const result = [...new Set(all.map(said))].join(" ") || "Nothing waits here.";
    return this.update({ kind: "system", id: "loxomi" }, id, {
      status: all.some((a) => a.state === "approved" || a.state === "denied") ? "done" : "cancelled", result, ownerText: result });
  }
  /** The fields only the owner sees. The host adds them for the owner's own view, never for agents or members. */
  forOwner(id: number): Pick<TaskSummary, "ownerAsk" | "ownerReply"> {
    const ask = this.putTo(id), last = this.replyRecord(this.row(id)), reply = last?.acted ? undefined : last;
    return {
      ...(ask ? { ownerAsk: ask } : {}),
      ...(reply ? { ownerReply: { at: iso(reply.at), received: reply.receivedAt !== undefined,
        ...(reply.receivedAt !== undefined ? { receivedAt: iso(reply.receivedAt) } : {}) } } : {}),
    };
  }
  /** What this task has open for one teammate, or without one for the owner. One at a time, oldest first: the question,
   *  or a tool call that waits for approval. */
  putTo(id: number, person?: string): OwnerAsk | undefined {
    const [approval] = this.approvals.openFor(id, person), open = this.openAsk(id), question = open?.askedOf === person ? open : undefined;
    return approval && (!question || approval.filed < Date.parse(question.at)) ? approvalAsk(approval) : question;
  }
  /** The teammate that an entry's question or approval was put to. Undefined: the owner, or there is none with this id. */
  askedOf(ask: string | undefined): string | undefined {
    return ask ? (this.findAsk(ask) ?? this.approvals.get(ask))?.askedOf : undefined;
  }
  private replyRecord(row: Row) {
    return row.owner_reply ? JSON.parse(row.owner_reply) as ReplyRecord : undefined;
  }
  get(id: number) {
    return this.summary(this.row(id));
  }
  /** The facts behind the message on this task's ticket, as they are now. */
  ownerRecords(id: number): OwnerRecords {
    const row = this.row(id), task = this.summary(row);
    const last = (kinds: string) => this.db.query<ActivityRow, [number]>(
      `SELECT * FROM task_activity WHERE task=? AND kind IN ${kinds} ORDER BY id DESC LIMIT 1`).get(id);
    const changed = last(STATE_KINDS), status = last("('status')");
    const awaited = (task.waitingFor ?? []).map((n) => this.get(n)).map((t) => ({ id: t.id, title: t.title, status: t.status, needsOwner: t.needsOwner,
      ...(t.needsPerson ? { needsPerson: t.needsPerson } : {}), assignee: t.assignee }));
    const written = row.owner_text ? JSON.parse(row.owner_text) as WrittenRecord : undefined;
    // Something it waited for ended after the text was written: the reason it gives is settled.
    const settled = (at: number) => awaited.some((t) => (CLOSED as readonly string[]).includes(t.status) &&
      (this.db.query<{ at: number }, [number]>("SELECT max(created) AS at FROM task_activity WHERE task=? AND kind='status'").get(t.id)?.at ?? 0) > at);
    const fresh = written && written.revision > (changed?.revision ?? 0) && !settled(written.at) ? written : undefined;
    const system = (a: ActivityRow | null) => !!a && (JSON.parse(a.actor) as Principal).kind === "system";
    // The host's reason comes in the same change, right before the status.
    const stopped = HOLDING(task.status) && system(status) ? this.db.query<{ text: string | null }, [number, string, number, number]>(
      "SELECT text FROM task_activity WHERE task=? AND kind='note' AND actor=? AND revision BETWEEN ?-2 AND ?-1 ORDER BY id DESC LIMIT 1")
      .get(id, status!.actor, status!.revision, status!.revision)?.text : undefined;
    const needs = this.ownerNeeds(task), reply = this.exchange(row, fresh);
    const open = this.openAsk(id), asks: (OwnerRecords["asks"][number] & { at: number })[] = [];
    for (const a of this.approvals.open(id)) if (a.askedOf) asks.push({ kind: "approval", by: a.worker, of: a.askedOf, at: a.filed });
    if (open?.askedOf) asks.push({ kind: "question", by: open.worker, of: open.askedOf, at: Date.parse(open.at) });
    const ended = changed?.kind === "owner_ask" ? this.activity(changed) as TaskActivity & { ask?: string; state?: string } : undefined;
    const answered = ended?.state === "answered" ? this.findAsk(ended.ask ?? "")?.askedOf : undefined;
    const asked = needs?.kind === "flag" ? this.flag(id) : changed;
    // What the owner has to do stays true until the flag goes, whatever else changes. Only an answer to the owner replaces it.
    const told = needs?.kind === "flag" && asked && !(reply?.state === "answered" && fresh) ? this.db.query<ActivityRow, [number, number, string]>(
      "SELECT * FROM task_activity WHERE task=? AND id>? AND kind='owner_text' AND actor=? ORDER BY id DESC LIMIT 1").get(id, asked.id, asked.actor) : undefined;
    const said = told === undefined ? fresh : told ? { text: told.text!, by: JSON.parse(told.actor) as Principal, at: told.created } : undefined;
    return {
      task, awaited, replied: !!reply && this.replyRecord(row)!.revision > (asked?.revision ?? 0), changedAt: iso(changed?.created ?? row.updated), changedBy: status ? JSON.parse(status.actor) as Principal : null,
      ...(row.about ? { about: (JSON.parse(row.about) as WrittenRecord).text } : {}),
      ...(said ? { written: { text: said.text, by: said.by, at: iso(said.at) } } : {}),
      ...(stopped ? { stopped } : {}), ...(needs ? { needs } : {}), ...(reply ? { reply } : {}),
      asks: asks.sort((a, b) => a.at - b.at).map(({ at: _, ...ask }) => ask), ...(answered ? { answeredBy: answered } : {}),
    };
  }
  /** What this task waits for the owner with: its open question, or the flag set by hand with the note that came with it. */
  private ownerNeeds(task: TaskSummary): OwnerRecords["needs"] {
    const ask = this.forOwner(task.id).ownerAsk;
    if (ask) return { kind: ask.kind === "question" ? "question" : "approval", by: ask.worker };
    if (!task.needsOwner) return undefined;
    if (task.status === "blocked" && this.lastCode(task.id) === UNATTRIBUTED) return { kind: "adopt" };
    const flag = this.flag(task.id);
    if (!flag) return { kind: "flag", by: null, note: "", at: task.updatedAt };
    const mine = (a: ActivityRow) => a.actor === flag.actor, opens = /^needs you\s*[:.,\u2013\u2014-]\s*/i;
    const near = this.db.query<ActivityRow, [number, number]>(
      "SELECT * FROM task_activity WHERE task=? AND id<? ORDER BY id DESC LIMIT 20").all(task.id, flag.id);
    const later = this.db.query<ActivityRow, [number, number]>(
      "SELECT * FROM task_activity WHERE task=? AND id>? AND kind='note' ORDER BY id DESC").all(task.id, flag.id)
      .find((a) => mine(a) && opens.test(a.text?.trim() ?? ""));
    // The note that came with the flag, by the same agent in the same change.
    const other = near.findIndex((a) => !mine(a));
    const said = later ?? near.slice(0, other < 0 ? near.length : other).find((a) => a.kind === "note" && a.text?.trim());
    const note = (said?.text ?? "").trim().replace(opens, "");
    return { kind: "flag", by: JSON.parse(flag.actor) as Principal, note: note && note[0]!.toUpperCase() + note.slice(1), at: iso((said ?? flag).created) };
  }
  /** The latest entry that flagged this task for the owner by hand. */
  private flag(id: number) {
    return this.db.query<ActivityRow, [number]>(
      "SELECT * FROM task_activity WHERE task=? AND kind='needs_owner' AND json_extract(data,'$.to')='true' ORDER BY id DESC LIMIT 1").get(id);
  }
  /** The owner's last words here and what became of them. Gone once the answer to them is no longer the newest word. */
  private exchange(row: Row, fresh: WrittenRecord | undefined): OwnerRecords["reply"] {
    const reply = this.replyRecord(row);
    const words = reply && this.db.query<{ text: string | null }, [number, number]>("SELECT text FROM task_activity WHERE task=? AND revision=?").get(row.id, reply.revision)?.text;
    if (!reply || !words) return undefined;
    const said = { text: words, at: iso(reply.at), to: reply.to ?? (row.worker || null) };
    if (reply.receivedAt === undefined) return { ...said, state: "sent" };
    const since = reply.receivedRevision ?? reply.revision;
    if (row.owner_text && (JSON.parse(row.owner_text) as WrittenRecord).revision > since) return fresh ? { ...said, state: "answered" } : undefined;
    const answer = said.to === null ? undefined : this.db.query<ActivityRow, [number, number, string]>(
      `SELECT * FROM task_activity WHERE task=? AND revision>? AND kind IN ('note','message','result') AND text IS NOT NULL
         AND json_extract(actor,'$.kind')='agent' AND json_extract(actor,'$.id')=? ORDER BY id LIMIT 1`).get(row.id, since, said.to);
    return answer ? { ...said, state: "answered", answer: { text: answer.text!, by: said.to!, at: iso(answer.created) } } : { ...said, state: "read" };
  }
  /** Who needs the owner's reply on this task: the agent that asked, else the one that has the task.
   *  Null: neither is here any more, so the coordinator gets it. */
  replyTo(id: number): string | null {
    const task = this.get(id), ask = this.openAsk(id);
    const flag = !ask && this.row(id).needs_owner ? this.flag(id) : null;
    const asker = ask ? this.answerRecipient(ask) : flag ? (JSON.parse(flag.actor) as Principal).id : null;
    return [asker, task.assignee].find((name) => !!name && this.isAgent(name)) ?? null;
  }
  detail(id: number, limit = 200): TaskDetail {
    const row = this.row(id);
    const activity = this.db.query<ActivityRow, [number, number]>(
      "SELECT * FROM (SELECT * FROM task_activity WHERE task=? ORDER BY id DESC LIMIT ?) ORDER BY id").all(id, limit);
    const author: Principal = row.author ? JSON.parse(row.author) : { kind: "agent", id: row.issuer };
    return {
      version: 1,
      task: this.summary(row),
      request: { text: row.text ?? row.brief, author, at: iso(row.created), source: (row.source ?? "agent") as TaskSource },
      activity: activity.map((a) => this.activity(a)),
      result: row.result !== null && row.result !== undefined
        ? { text: row.result, at: iso(row.result_at), author: row.result_by ? JSON.parse(row.result_by) : author }
        : null,
    };
  }
  private activity(a: ActivityRow): TaskActivity {
    const data = a.data ? JSON.parse(a.data) : {};
    return { id: a.id, revision: a.revision, at: iso(a.created), actor: JSON.parse(a.actor), kind: a.kind,
      ...(a.text !== null ? { text: a.text } : {}), ...data };
  }
  /** What one person reads of a task's history. Everyone reads what the job is, who worked on it, their notes and
   *  messages, and what came of it. A question or approval is read by whoever it was put to and by the owner. Only the owner reads what was asked of the owner, the words written for the owner,
   *  and what the owner told an agent in the middle of its work. */
  historyFor(activity: TaskActivity[], reader: string): TaskActivity[] {
    return activity.filter((a) => a.kind !== "owner_text" && (a.kind !== "owner_ask" || this.askedOf((a as { ask?: string }).ask) === reader) &&
      !(a.kind === "steer" && !(a.actor.kind === "user" && a.actor.id === reader)));
  }
  /** Whether a member has a part in this task, so that they may write on it: they asked for it, agents opened it for
   *  them, they wrote on it before, it is shared with the team, or (admins) someone other than the owner asked for it. */
  takesPart(id: number, viewer: TaskViewer) {
    if (viewer.owner) return this.has(id);
    const key = "user:" + viewer.id;
    const own = `((json_extract(requester,'$.kind')='user' AND json_extract(requester,'$.id')=?)
      OR (json_extract(author,'$.kind')='user' AND json_extract(author,'$.id')=?)
      OR (json_extract(initiator,'$.kind')='user' AND json_extract(initiator,'$.id')=?)
      OR EXISTS (SELECT 1 FROM json_each(coalesce(tasks.watchers,'[]')) WHERE value=?) OR visibility='team'`;
    const [sql, args] = !viewer.admin ? [own + ")", []]
      : [own + ` OR (json_extract(requester,'$.kind')='user' AND json_extract(requester,'$.id')<>?))`, [viewer.ownerId]];
    return !!this.db.query<{ x: number }, (string | number)[]>(`SELECT 1 AS x FROM tasks WHERE id=? AND ${sql}`).get(id, viewer.id, viewer.id, viewer.id, key, ...args);
  }
  /** Every open task, oldest first. */
  openTasks(): TaskSummary[] {
    return this.db.query<{ id: number }, []>(`SELECT id FROM tasks WHERE status IN ${OPEN} ORDER BY id`).all().map((r) => this.get(r.id));
  }
  /** The tasks that a request from outside LM led to (Initiator.via), oldest first. */
  ofRequest(via: string): TaskSummary[] {
    return this.db.query<{ id: number }, [string]>(
      `SELECT id FROM tasks WHERE json_extract(initiator,'$.via')=? AND coalesce(tags,'') NOT LIKE '%"conversation"%' ORDER BY id LIMIT 100`)
      .all(via).map((r) => this.get(r.id));
  }
  /**
   * Exact open-task workload for one assignee, read from the task records.
   * Each task ID counts once, under its Queue status. Done and cancelled
   * tasks, conversation threads, messages, notices, retries and wakes are
   * never counted. `inProgress` means accepted or in progress, not
   * executing right now. Everyone sees the whole Queue, so this is complete.
   */
  workload(assignee: string, idLimit = 500) {
    const rows = this.db.query<{ id: number; status: string; conversation: number; parent: number }, [string]>(
      `SELECT id, status,
         EXISTS (SELECT 1 FROM json_each(coalesce(tags,'[]')) WHERE value='conversation') AS conversation,
         EXISTS (SELECT 1 FROM task_links l JOIN tasks c ON c.id=l.task
           WHERE l.other=tasks.id AND l.kind='parent' AND c.status IN ${OPEN}) AS parent
       FROM tasks WHERE worker=? AND status IN ${OPEN} ORDER BY id`).all(assignee);
    const key = { queued: "queued", in_progress: "inProgress", blocked: "blocked", in_review: "inReview", paused: "paused" } as const;
    type Bucket = (typeof key)[keyof typeof key];
    const counts: Record<Bucket | "open", number> = { queued: 0, inProgress: 0, blocked: 0, inReview: 0, paused: 0, open: 0 };
    const ids: Record<Bucket, number[]> = { queued: [], inProgress: [], blocked: [], inReview: [], paused: [] };
    let conversations = 0;
    let parents = 0;
    for (const r of rows) {
      if (r.conversation) { conversations++; continue; }
      const bucket = key[r.status as keyof typeof key];
      counts[bucket]++;
      counts.open++;
      if (ids[bucket].length < idLimit) ids[bucket].push(r.id);
      if (r.parent) parents++;
    }
    return {
      source: "factory-queue" as const,
      scope: "complete" as const,
      assignee,
      counts,
      ids,
      idsComplete: Object.values(ids).every((list, i) => list.length === Object.values(counts)[i]),
      parentsWithOpenSubtasks: parents,
      excluded: { conversations },
    };
  }

  /** Shared filters, applied before any LIMIT, so a page is never short. */
  private filterSql(filter: TaskFilter, where: string[], args: (string | number)[]) {
    if (filter.assignee !== undefined) { where.push("worker=?"); args.push(filter.assignee ?? ""); }
    if (filter.tag !== undefined) { where.push("EXISTS (SELECT 1 FROM json_each(tasks.tags) WHERE value=?)"); args.push(filter.tag); }
    if (filter.involving !== undefined) {
      where.push("(worker=? OR issuer=? OR EXISTS (SELECT 1 FROM json_each(tasks.participants) WHERE value=?))");
      args.push(filter.involving, filter.involving, filter.involving);
    }
  }
  list(filter: TaskFilter & { scope?: "open" | "all"; status?: string; limit?: number } = {}) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    this.filterSql(filter, where, args);
    if (filter.scope !== "all") where.push("status IN " + OPEN);
    if (filter.status !== undefined) { where.push("status=?"); args.push(choice(filter.status, STATUSES, "status")); }
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    const sql = "SELECT * FROM tasks" + (where.length ? " WHERE " + where.join(" AND ") : "") +
      ` ORDER BY ${urgencyRank}, updated DESC, id DESC LIMIT ${limit}`;
    return this.db.query<Row, (string | number)[]>(sql).all(...args).map((r) => this.summary(r));
  }
  /** Closed history (done or cancelled), newest first: updated DESC, id DESC.
   *  limit is 1–100 (default 50). `before` is the opaque cursor from the
   *  previous page: base64url of [updatedAt ms, id]. Keyset paging, so an
   *  update to a row already seen never shifts or repeats the next page.
   *  `next` is null on the last page. */
  closed(filter: TaskFilter & { status?: string; limit?: number; before?: string } = {}): { tasks: TaskSummary[]; next: string | null } {
    const limit = filter.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("invalid", "limit must be 1–100");
    const where: string[] = [];
    const args: (string | number)[] = [];
    this.filterSql(filter, where, args);
    if (filter.status !== undefined) { where.push("status=?"); args.push(choice(filter.status, CLOSED, "status")); }
    else where.push("status IN ('done','cancelled')");
    if (filter.before !== undefined) {
      const [updated, id] = cursorOf(filter.before);
      where.push("(updated < ? OR (updated = ? AND id < ?))");
      args.push(updated, updated, id);
    }
    const rows = this.db.query<Row, (string | number)[]>(
      `SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY updated DESC, id DESC LIMIT ${limit + 1}`).all(...args);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      tasks: page.map((r) => this.summary(r)),
      next: rows.length > limit && last ? Buffer.from(JSON.stringify([last.updated ?? 0, last.id])).toString("base64url") : null,
    };
  }
  /** An agent's open work for LM's line about a turn: ids and set words only, no peer text. Conversation tasks stay in the
   *  Queue under their tag but are not work, so they are left out of prompts. */
  openWork(agent: string, limit = 30): OpenWork {
    const where = ["status IN " + OPEN, "NOT EXISTS (SELECT 1 FROM json_each(coalesce(tasks.tags,'[]')) WHERE value='conversation')"], args: (string | number)[] = [];
    this.filterSql({ involving: agent }, where, args);
    return {
      rows: this.list({ involving: agent, limit: limit * 4 }).filter((t) => !t.tags.includes("conversation")).slice(0, limit)
        .map((t) => [t.id, t.revision, t.status, t.urgency, t.assignee, t.requester.kind === "user" ? "user:" + inPrompt(t.requester.id) : principalKey(t.requester), t.needsOwner ? 1 : 0] as const),
      open: this.db.query<{ id: number }, (string | number)[]>("SELECT id FROM tasks WHERE " + where.join(" AND ")).all(...args).map((r) => r.id),
    };
  }

  // ----------------------------------------------------------------- writes

  private replay(actor: Principal, request: string | undefined, digest: string) {
    if (request === undefined) return undefined;
    const prior = this.db.query<{ task: number; activity: number | null; digest: string }, [string, string]>(
      "SELECT task, activity, digest FROM task_requests WHERE actor=? AND request=?").get(principalKey(actor), request);
    if (!prior) return undefined;
    if (prior.digest !== digest) fail("conflict", "Conflicting request key");
    const task = this.get(prior.task);
    return { task, revision: task.revision, wakes: [], replay: true, ...(prior.activity !== null ? { activity: prior.activity } : {}) } as Change;
  }
  private remember(actor: Principal, request: string | undefined, digest: string, task: number, activity: number | null) {
    if (request !== undefined)
      this.db.run("INSERT INTO task_requests(actor,request,task,activity,digest) VALUES(?,?,?,?,?)",
        [principalKey(actor), request, task, activity, digest]);
  }
  private log(task: number, revision: number, actor: Principal, kind: string, body: string | null, data: Record<string, unknown> = {}) {
    return Number(this.db.run(
      "INSERT INTO task_activity(task,revision,actor,kind,text,data,created) VALUES(?,?,?,?,?,?,?)",
      [task, revision, JSON.stringify(clean(actor)), kind, body, Object.keys(data).length ? JSON.stringify(data) : null, Date.now()],
    ).lastInsertRowid);
  }
  private checkAgent(id: string | null | undefined, field: string) {
    if (id === null || id === undefined) return null;
    if (typeof id !== "string" || !this.isAgent(id)) fail("invalid", "Unknown " + field);
    return id;
  }
  private join(participants: string[], ...ids: (string | null | undefined)[]) {
    const set = new Set(participants);
    for (const id of ids) if (id && this.isAgent(id)) set.add(id);
    return [...set];
  }

  /** Persist a new outcome task. Human chat, member jobs, the API and agents all create through here. */
  create(actor: Principal, input: {
    text: unknown; title?: unknown; assignee?: unknown; urgency?: unknown; tags?: unknown;
    parent?: unknown; related?: unknown; source: TaskSource; request?: string; deliver?: boolean;
    legacyId?: number;
    /** What the job is, for the owner. */
    ownerText?: unknown;
    /** A keyed owner send (#986): stored on the owed delivery, so the job the
     *  tick pushes carries it and a retry finds this task. */
    send?: { requestKey: string; digest: string };
    /** #1411: a human image send. Its images live only in memory, so the task
     *  is recorded as waiting for its attachment (since this time, ms) until
     *  the host pushes the job; it is never delivered without them. */
    waiting?: number;
    /** #2091: the chat delivery's own text when it differs from the task text ("" for a file-only send). */
    chat?: string;
    /** #1631: the waiting send's image metadata, for its author's listing. */
    meta?: SendMeta;
    /** #1631: the send's stored file attachments, kept on its delivery record. */
    files?: readonly FileRef[];
    /** The host makes this task out of the agents' own ideas. It is marked as theirs and runs on this person's accounts. */
    ownIdeaFor?: Initiator;
    /** The host makes this task for the person who asked, and someone else pays: what a teammate brings to the team. */
    runsFor?: Initiator;
  }): Change {
    const body = text(input.text, "request");
    // An explicit title is one line, capped at 120 characters.
    const explicit = input.title !== undefined && input.title !== null;
    const title = explicit ? cap(text(input.title, "title", 200).replace(/\s+/g, " ").trim(), 120) : titleOf(body);
    const wanted = this.checkAgent(input.assignee as string | null | undefined, "assignee");
    const urgency = input.urgency === undefined ? "normal" : choice(input.urgency, URGENCIES, "urgency");
    const tags = input.tags === undefined ? [] : tagList(input.tags);
    const parent = input.parent === undefined || input.parent === null ? null : this.row(Number(input.parent)).id;
    const related = input.related === undefined ? [] : Array.isArray(input.related)
      ? input.related.map((r) => this.row(Number(r)).id) : fail("invalid", "Expected related task ids");
    const about = input.ownerText === undefined ? null : ownerText(input.ownerText);
    const digest = JSON.stringify([body, title, wanted, urgency, tags, parent, related, ...(about !== null ? [about] : [])]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return prior;
      if (parent !== null) this.mayStart(actor, parent);
      const marked = input.ownIdeaFor || this.selfStarted(actor, wanted, parent, tags) ? [...tags.filter((t) => t !== SELF_STARTED), SELF_STARTED]
        : tags.filter((t) => t !== SELF_STARTED);
      const idea = this.ownInTurn() && marked.includes(SELF_STARTED), gave = idea && actor.kind === "agent" && wanted === actor.id;
      // An agent has one task of its own open. What else it finds is saved without an assignee.
      const assignee = gave && parent === null && this.ownOpen(actor.id) ? null : wanted, own = gave && assignee !== null;
      const now = Date.now();
      const requester = clean(actor);
      const issuer = actor.kind === "agent" ? actor.id : principalKey(actor);
      const id = input.legacyId ?? Number(this.db.run(
        "INSERT INTO events(sender,recipient,kind,text) VALUES(?, '', 'task.created', ?)", [issuer, "task reserved"]).lastInsertRowid);
      const participants = this.join([], actor.kind === "agent" ? actor.id : null, assignee);
      // Set once at creation, never changed: a human creator is the
      // initiator; an agent inherits the turn it is delivering, else the
      // parent task's initiator.
      const initiator: Initiator | null = input.runsFor ?? (actor.kind === "user" ? { kind: "user", id: actor.id }
        : input.ownIdeaFor ? { kind: "user", id: input.ownIdeaFor.id }
        : this.turnInitiator(actor.id, parent ?? undefined) ?? (parent !== null ? this.initiatorOf(parent)?.initiator : undefined) ?? null);
      if (input.legacyId === undefined)
        this.db.run("INSERT INTO tasks(id,issuer,worker,state,brief) VALUES(?,?,?,'queued',?)", [id, issuer, assignee ?? "", body]);
      this.db.run(
        `UPDATE tasks SET status='queued', title=?, title_source=?, urgency=?, tags=?, requester=?, author=?, participants=?, needs_owner=0,
         revision=1, source=?, created=?, updated=?, text=?, visibility='private', watchers=?,
         initiator=?, initiator_factory=?, about=? WHERE id=?`,
        [title, explicit ? "explicit" : "derived", urgency, JSON.stringify(marked), JSON.stringify(requester), JSON.stringify(requester),
          JSON.stringify(participants), input.source, now, now, body,
          JSON.stringify(actor.kind === "user" ? [principalKey(actor)] : []),
          initiator ? storedInitiator(initiator) : null, initiator ? this.factory : null,
          about === null ? null : JSON.stringify({ text: about, by: requester, at: now, revision: 1 } satisfies WrittenRecord), id],
      );
      if (parent !== null) this.db.run("INSERT OR IGNORE INTO task_links VALUES(?,?,'parent')", [id, parent]);
      for (const r of related) if (r !== id) this.db.run("INSERT OR IGNORE INTO task_links VALUES(?,?,'related')", [id, r]);
      if (!marked.includes(SELF_STARTED) && !tags.includes("conversation")) this.orderedInChat(id, actor, parent);
      const activity = this.log(id, 1, actor, "created", null, { to: assignee, ...(parent !== null ? { task: parent } : {}) });
      if (parent !== null) this.bump(parent, actor, "delegated", null, { task: id, to: assignee });
      // A direct human request is delivered as the human's own job. The host
      // records the delivery before it pushes, so a restart can retry it.
      if (input.deliver && assignee && actor.kind === "user")
        this.db.run("INSERT INTO task_deliveries(task,target,author,request_key,digest,files,chat) VALUES(?,?,?,?,?,?,?)",
          [id, assignee, JSON.stringify(requester), input.send?.requestKey ?? null, input.send?.digest ?? null, filesJson(input.files), chatText(input.chat)]);
      else if (input.waiting !== undefined && assignee && actor.kind === "user")
        this.db.run(`INSERT INTO send_deliveries(delivery,kind,task,activity,target,author,request_key,digest,state,since,files,meta,chat)
          VALUES(?, 'image', ?, NULL, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
          ["image:" + id, id, assignee, JSON.stringify(requester), input.send?.requestKey ?? null, input.send?.digest ?? null, input.waiting,
            filesJson(input.files), input.meta ? JSON.stringify(input.meta) : null, chatText(input.chat)]);
      this.remember(actor, input.request, digest, id, activity);
      if (own) this.willStart(id, assignee!);
      // What a worker noticed and nobody has goes to its coordinator once, who assigns it or cancels it.
      const lead = idea && assignee === null && parent === null && actor.kind === "agent" ? this.leadOf(actor.id) : null;
      const wakes = assignee && !input.deliver && !(actor.kind === "agent" && actor.id === assignee)
        ? [{ target: assignee, task: id, revision: 1, reason: "assigned" }]
        : lead && actor.kind === "agent" && lead !== actor.id ? [{ target: lead, task: id, revision: 1, reason: NOTICED }] : [];
      return { task: this.get(id), revision: 1, wakes, replay: false, activity };
    }).immediate();
  }

  /** A coordinator writes down what a person asks for in its chat. They wait there to hear how it ended. For a part of a
   *  job that they already wait for, that job is enough. */
  private orderedInChat(id: number, actor: Principal, parent: number | null) {
    if (actor.kind !== "agent" || !this.isCoordinator(actor.id) || this.turnStart(actor.id) !== "person") return;
    if (parent !== null && this.awaitedIn(parent)) return;
    this.db.run("INSERT INTO chat_orders(task,agent,state) VALUES(?,?,'open') ON CONFLICT(task) DO UPDATE SET agent=excluded.agent, state='open'", [id, actor.id]);
  }
  /** The coordinator in whose chat a person ordered this task and has not heard how it ended. */
  awaitedIn(task: number): string | undefined {
    return this.db.query<{ agent: string }, [number]>("SELECT agent FROM chat_orders WHERE task=? AND state='open'").get(task)?.agent;
  }
  /** What people wait for in this coordinator's chat. closedBy: who closed it, if it is closed. */
  awaited(agent: string): { task: number; title: string; closed: boolean; closedBy: Principal | null }[] {
    return this.db.query<{ task: number }, [string]>("SELECT task FROM chat_orders WHERE agent=? AND state='open' ORDER BY task").all(agent).map(({ task }) => {
      const { title, status } = this.get(task), closed = (CLOSED as readonly string[]).includes(status);
      const by = closed ? this.db.query<{ actor: string }, [number]>("SELECT actor FROM task_activity WHERE task=? AND kind='status' ORDER BY id DESC LIMIT 1").get(task) : null;
      return { task, title, closed, closedBy: by ? JSON.parse(by.actor) as Principal : null };
    });
  }
  /** They heard of it, or LM asked its coordinator the one time. */
  settleAwaited(task: number, state: "told" | "asked") {
    this.db.run("UPDATE chat_orders SET state=? WHERE task=?", [state, task]);
  }

  /** Whether this new task is an agent's own idea. It is when it comes from the agent's own turn, or when the agent gives
   *  it to itself. It is not when a person's message started the turn, or when it is part of open work that the agent
   *  has or ordered. Part of an agent's own idea is always one too. */
  private selfStarted(actor: Principal, assignee: string | null, parent: number | null, tags: string[]) {
    const start = actor.kind === "agent" ? this.turnStart(actor.id) : "person";
    if (start === "person") return false;
    if (parent !== null) {
      const of = this.get(parent);
      if (of.tags.includes(SELF_STARTED)) return true;
      if (!(CLOSED as readonly string[]).includes(of.status) && (of.assignee === actor.id || of.requester.id === actor.id)) return false;
    }
    // Given work also brings up problems and conversations. Those are no work of their own. A worker's task without anybody
    // on it is something it noticed. A coordinator's may be part of what it was asked to do.
    return start === "own" || (start === "work" && (assignee === actor.id || assignee === null && !this.mayLink(actor)) &&
      !tags.includes("finding") && !tags.includes("conversation"));
  }
  /** Set by the runtime: whether agents start one thing of their own at a time and LM starts it for them. Not in a benchmark. */
  ownInTurn = () => true;
  /** Set by the runtime: this agent's coordinator. */
  leadOf: (agent: string) => string | null = () => null;
  /** The open task that this agent gave itself, if there is one. Part of a larger task doesn't count, nor what it can't go on
   *  with now. */
  ownOpen(agent: string): { id: number; title: string } | undefined {
    return this.db.query<{ id: number; title: string }, [string]>(`SELECT t.id, t.title FROM tasks t WHERE t.status IN ('queued','in_progress','in_review') AND t.worker=?1 AND ${MARKED}
      AND (t.issuer=?1 OR EXISTS (SELECT 1 FROM own_starts o WHERE o.task=t.id AND o.agent=?1))
      AND NOT EXISTS (SELECT 1 FROM task_links l WHERE l.task=t.id AND l.kind='parent') ORDER BY t.id LIMIT 1`).get(agent) ?? undefined;
  }
  /** An agent's own task that nobody has begun. Creating or taking it wakes nobody, so LM starts it later (ownWaiting). */
  private willStart(task: number, agent: string) {
    this.db.run("INSERT OR REPLACE INTO own_starts VALUES(?,?,NULL)", [task, agent]);
  }
  /** Tasks that agents gave themselves and have not begun, oldest first. */
  ownWaiting(): { task: number; agent: string }[] {
    return this.db.query<{ task: number; agent: string }, []>(`SELECT o.task, o.agent FROM own_starts o JOIN tasks t ON t.id=o.task
      WHERE o.begun IS NULL AND t.status='queued' AND t.worker=o.agent ORDER BY o.task`).all();
  }
  ownBegun(task: number) {
    this.db.run("UPDATE own_starts SET begun=? WHERE task=?", [Date.now(), task]);
  }
  /** Whether LM started this task for the agent that gave it to itself. */
  ownStarted(task: number) {
    return !!this.db.query("SELECT 1 FROM own_starts WHERE task=? AND begun IS NOT NULL").get(task);
  }
  /** Blocked tasks that name other tasks in waitingFor, when all of those are closed and the task's agent has not been told
   *  since the last of them closed. One that also waits for a person comes later, when that is over. */
  waitsOver(): { task: TaskSummary; closed: TaskSummary[] }[] {
    const one = (sql: string, ...args: (number | string)[]) => this.db.query<{ id: number | null }, (number | string)[]>(sql).get(...args)?.id ?? 0;
    return this.db.query<Row, []>("SELECT * FROM tasks WHERE status='blocked' AND waiting_for IS NOT NULL AND worker<>'' ORDER BY id").all().flatMap((row) => {
      const task = this.summary(row), closed = (task.waitingFor ?? []).map((id) => this.get(id));
      if (!closed.length || task.needsOwner || task.needsPerson || closed.some((t) => !(CLOSED as readonly string[]).includes(t.status))) return [];
      const news = closed.some((t) => one("SELECT max(id) AS id FROM task_activity WHERE task=? AND kind='status' AND json_extract(data,'$.to') IN ('done','cancelled')", t.id) >=
        one(`SELECT max(a.id) AS id FROM task_activity a, json_each(a.data,'$.closed') c WHERE a.task=? AND a.kind='note'
          AND json_extract(a.data,'$.code')=? AND c.value=?`, task.id, WAIT_OVER_NOTE, t.id));
      return news ? [{ task, closed }] : [];
    });
  }
  /** Put on record that a task's agent is told about these closed tasks. */
  tellWaitOver(id: number, note: string, closed: number[]): Change {
    return this.db.transaction(() => {
      const { revision, activity } = this.bump(id, { kind: "system", id: "loxomi" }, "note", note, { code: WAIT_OVER_NOTE, closed });
      return { task: this.get(id), revision, activity, replay: false, wakes: [] };
    }).immediate();
  }
  /** What agents noticed and nobody has taken, oldest first. */
  unclaimed(): { id: number; title: string; at: number }[] {
    return this.db.query<{ id: number; title: string; at: number }, []>(`SELECT t.id, t.title, t.created AS at FROM tasks t
      WHERE t.status='queued' AND t.worker='' AND coalesce(t.needs_owner,0)=0 AND ${MARKED} ORDER BY t.id`).all();
  }
  /** How many jobs agents started by themselves since then, and how many such jobs were finished. */
  ownCounts(since: number): { started: number; finished: number } {
    return this.db.query<{ started: number; finished: number }, [number]>(`SELECT count(CASE WHEN t.created>?1 THEN 1 END) AS started,
        count(CASE WHEN t.status='done' AND EXISTS (SELECT 1 FROM task_activity a WHERE a.task=t.id AND a.created>?1 AND a.kind='status'
          AND json_extract(a.data,'$.to')='done') THEN 1 END) AS finished
      FROM tasks t WHERE t.updated>?1 AND ${MARKED} AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(t.tags,'[]')) WHERE value IN ('proposal','conversation'))`).get(since)!;
  }
  /** Open tasks whose title seems to name the same outcome as this one's. */
  similar(id: number): { task: number; title: string; status: TaskStatus; assignee: string | null }[] {
    const { title, parent, related } = this.get(id);
    return this.openTasks().filter((t) => t.id !== id && t.id !== parent && !related.includes(t.id) && !t.tags.includes("conversation") && alike(t.title, title))
      .slice(-3).map((t) => ({ task: t.id, title: t.title, status: t.status, assignee: t.assignee }));
  }
  /** How often this task was closed as done. */
  timesDone(id: number) {
    return this.db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM task_activity WHERE task=? AND kind='status' AND json_extract(data,'$.to')='done'").get(id)!.n;
  }
  isSelfStarted(id: number) {
    return this.get(id).tags.includes(SELF_STARTED);
  }
  /** An agent can't hand out work that still needs the owner's yes. */
  private mayStart(actor: Principal, task: number) {
    const why = actor.kind === "agent" ? this.held(task) : null;
    if (why) fail("forbidden", why);
  }
  has(id: number) {
    return !!this.db.query("SELECT 1 FROM tasks WHERE id=?").get(id);
  }
  /** Agents that did something on the Queue since this time. */
  actedSince(since: number): string[] {
    return this.db.query<{ id: string }, [number]>(`SELECT DISTINCT json_extract(actor,'$.id') AS id FROM task_activity
      WHERE created>? AND json_extract(actor,'$.kind')='agent'`).all(since).map((r) => r.id);
  }
  /** Jobs that ended well since this time and that this agent did, or only ordered as a coordinator. Oldest first. */
  finished(agent: string, since: number): { task: number; title: string; ms: number; at: number; ordered: boolean; result: string }[] {
    return this.db.query<{ task: number; title: string; ms: number; at: number; ordered: number; result: string }, [number, string]>(
      `SELECT t.id AS task, t.title, max(a.created)-t.created AS ms, max(a.created) AS at, t.worker<>?2 AS ordered, coalesce(t.result,'') AS result FROM task_activity a JOIN tasks t ON t.id=a.task
       WHERE a.created>?1 AND a.kind='status' AND json_extract(a.data,'$.to')='done' AND t.status='done' AND (t.worker=?2 OR t.issuer=?2)
         AND NOT EXISTS (SELECT 1 FROM json_each(coalesce(t.tags,'[]')) WHERE value='conversation') GROUP BY t.id ORDER BY at`).all(since, agent)
      .map((r) => ({ ...r, ordered: !!r.ordered }));
  }
  /** Every open job, and every job that ended well since this time, with the person it belongs to. Conversations and
   *  reported problems are left out: they are nobody's order. */
  teamJobs(since: number): TeamJob[] {
    type R = Pick<Row, "id" | "title" | "brief" | "status" | "worker" | "needs_owner" | "tags" | "initiator" | "updated">;
    const cols = "id,title,brief,status,worker,needs_owner,tags,initiator,updated";
    const asked = new Map(this.db.query<{ task: number; asked_of: string }, []>("SELECT task,asked_of FROM owner_asks WHERE state='open' AND asked_of IS NOT NULL").all()
      .map((a) => [a.task, a.asked_of]));
    const approvals = new Set<number>();
    for (const a of this.approvals.open()) if (!a.askedOf) approvals.add(a.task); else if (!asked.has(a.task)) asked.set(a.task, a.askedOf);
    const rows = [
      ...this.db.query<R, []>(`SELECT ${cols} FROM tasks WHERE status IN ${OPEN}`).all(),
      // A later note moves `updated`, never the time the job was done.
      ...this.db.query<R, [number, number]>(`SELECT * FROM (SELECT ${cols.replace("updated", `coalesce((SELECT max(a.created) FROM task_activity a
          WHERE a.task=tasks.id AND a.kind='status' AND json_extract(a.data,'$.to')='done'), updated) AS updated`)}
        FROM tasks WHERE status='done' AND updated>?) WHERE updated>?`).all(since, since),
    ];
    return rows.flatMap((r) => {
      const tags = r.tags ? JSON.parse(r.tags) as string[] : [];
      if (tags.includes("conversation") || tags.includes("finding")) return [];
      const initiator = r.initiator ? JSON.parse(r.initiator) as Initiator : this.initiatorOf(r.id)?.initiator;
      return [{ task: r.id, title: r.title ?? titleOf(r.brief), status: r.status as TaskStatus, agent: r.worker || null, who: workOwner(initiator),
        at: r.updated ?? 0, own: tags.includes(SELF_STARTED), 
        ...(r.status === "done" ? {} : r.needs_owner || approvals.has(r.id) ? { waitsFor: "owner" } : asked.has(r.id) ? { waitsFor: asked.get(r.id)! } : {}) }];
    });
  }
  /** What was written when this task was last closed: its result or the note that came with it. */
  closing(id: number): string | null {
    return this.db.query<{ text: string }, [number]>(
      "SELECT text FROM task_activity WHERE task=? AND kind IN ('note','result') AND text IS NOT NULL ORDER BY id DESC LIMIT 1").get(id)?.text ?? null;
  }

  /** The stored initiator of a task, or, for a legacy row, the first human
   *  requester up its parent chain. Null when no human started it. */
  initiatorOf(id: number): { initiator: Initiator; factory: string | null } | null {
    const seen = new Set<number>();
    let current: number | null = id;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const row = this.db.query<{ initiator: string | null; initiator_factory: string | null; requester: string | null }, [number]>(
        "SELECT initiator, initiator_factory, requester FROM tasks WHERE id=?").get(current);
      if (!row) return null;
      if (row.initiator) return { initiator: JSON.parse(row.initiator) as Initiator, factory: row.initiator_factory };
      const requester = row.requester ? JSON.parse(row.requester) as Principal : null;
      if (requester?.kind === "user") return { initiator: { kind: "user", id: requester.id }, factory: null };
      current = this.db.query<{ other: number }, [number]>(
        "SELECT other FROM task_links WHERE task=? AND kind='parent'").get(current)?.other ?? null;
    }
    return null;
  }

  /** Whose job this is: the person who started it, or null when the records name nobody. */
  personOf(id: number): string | null {
    return workOwner(this.initiatorOf(id)?.initiator);
  }

  /** Who created the task, from the host's own records: the `created`
   *  activity actor, or the issuer of a row from before the queue existed. */
  creator(id: number): Principal | null {
    const created = this.db.query<{ actor: string }, [number]>(
      "SELECT actor FROM task_activity WHERE task=? AND kind='created' ORDER BY id LIMIT 1").get(id);
    if (created) return JSON.parse(created.actor) as Principal;
    const row = this.db.query<{ requester: string | null }, [number]>("SELECT requester FROM tasks WHERE id=?").get(id);
    return row?.requester ? JSON.parse(row.requester) as Principal : null;
  }
  /** Record a proven initiator once. A set initiator never changes. */
  stampInitiator(id: number, initiator: Initiator, factory: string | null): boolean {
    return this.db.run("UPDATE tasks SET initiator=?, initiator_factory=? WHERE id=? AND initiator IS NULL",
      [storedInitiator(initiator), factory, id]).changes === 1;
  }
  /** Hold a task whose initiator cannot be proven: blocked for the owner with
   *  the typed note code `initiator_unattributed`. Idempotent. */
  holdUnattributed(id: number, note: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<Row, [number]>("SELECT * FROM tasks WHERE id=?").get(id);
      if (!row || row.initiator || row.status === "done" || row.status === "cancelled") return false;
      if (row.status === "blocked" && row.needs_owner && this.lastCode(id) === UNATTRIBUTED) return false;
      const system: Principal = { kind: "system", id: "loxomi" };
      this.bump(id, system, "note", note, { code: UNATTRIBUTED });
      if (row.status !== "blocked") {
        this.db.run("UPDATE tasks SET status='blocked', state=?, blocker=?, waiting_for=NULL WHERE id=?", [legacyOf.blocked, blockerOf(note), id]);
        this.bump(id, system, "status", null, { from: row.status, to: "blocked" });
      }
      if (!row.needs_owner) {
        this.db.run("UPDATE tasks SET needs_owner=1 WHERE id=?", [id]);
        this.bump(id, system, "needs_owner", null, { to: "true" });
      }
      return true;
    }).immediate();
  }
  /** How often each agent has read any task since this host started. */
  private readonly reads = new Map<string, number>();
  readsBy(agent: string) { return this.reads.get(agent) ?? 0; }
  /** An agent has read this task up to this revision. */
  noteRead(agent: string, id: number, revision: number) {
    this.reads.set(agent, this.readsBy(agent) + 1);
    this.db.run(`INSERT INTO task_reads VALUES (?,?,?)
      ON CONFLICT(agent, task) DO UPDATE SET revision=max(revision, excluded.revision)`, [agent, id, revision]);
  }
  hasRead(agent: string, id: number, revision: number) {
    return !!this.db.query("SELECT 1 FROM task_reads WHERE agent=? AND task=? AND revision>=?").get(agent, id, revision);
  }
  /** A Queue wake that was not read, also not after its one retry: a
   *  typed system note the requester and board can see. It wakes no one and
   *  changes neither status nor needsOwner. False for a closed or missing task. */
  noteUnreadWake(id: number, note: string, revision: number | null): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<Row, [number]>("SELECT * FROM tasks WHERE id=?").get(id);
      if (!row || row.status === "done" || row.status === "cancelled") return false;
      this.bump(id, { kind: "system", id: "loxomi" }, "note", note, { code: WAKE_UNREAD, ...(revision !== null ? { wakeRevision: revision } : {}) });
      return true;
    }).immediate();
  }
  private lastCode(id: number) {
    const a = this.db.query<{ data: string | null }, [number]>(
      "SELECT data FROM task_activity WHERE task=? AND kind='note' ORDER BY id DESC LIMIT 1").get(id);
    return a?.data ? (JSON.parse(a.data) as { code?: string }).code : undefined;
  }
  /** A verified human takes on an unattributed task: it is billed to them
   *  from now on and requeued. Agents can never adopt. */
  adopt(actor: Principal, id: number): Change {
    if (actor.kind !== "user") fail("forbidden", "Only a person can adopt a task");
    return this.db.transaction(() => {
      const row = this.row(id);
      if (row.initiator || this.initiatorOf(id)) fail("conflict", "This task already has an initiator");
      if (row.status === "done" || row.status === "cancelled") fail("conflict", "Closed tasks cannot be adopted");
      this.stampInitiator(id, { kind: "user", id: actor.id }, this.factory);
      let r = this.bump(id, clean(actor), "note", "Adopted: this work now runs for " + actor.id + ".", { code: "initiator_adopted" });
      const first = r.activity;
      if (row.status === "blocked") {
        this.db.run("UPDATE tasks SET status='queued', state=?, needs_owner=?, blocker=NULL, waiting_for=NULL WHERE id=?", [legacyOf.queued, this.asking(id), id]);
        r = this.bump(id, clean(actor), "status", null, { from: "blocked", to: "queued" });
      } else if (row.needs_owner && !this.asking(id)) {
        this.db.run("UPDATE tasks SET needs_owner=0 WHERE id=?", [id]);
        r = this.bump(id, clean(actor), "needs_owner", null, { to: "false" });
      }
      return { task: this.get(id), revision: r.revision, replay: false, activity: first, wakes: [] };
    }).immediate();
  }
  /** Lift an `initiator_unattributed` hold once the task's initiator is known. */
  releaseHold(id: number): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<Row, [number]>("SELECT * FROM tasks WHERE id=?").get(id);
      if (!row || row.status !== "blocked" || this.lastCode(id) !== UNATTRIBUTED || !this.initiatorOf(id)) return false;
      const system: Principal = { kind: "system", id: "loxomi" };
      this.bump(id, system, "note", "Initiator recovered; the kept delivery runs now.", { code: "initiator_recovered" });
      this.db.run("UPDATE tasks SET status='queued', state=?, needs_owner=?, blocker=NULL, waiting_for=NULL WHERE id=?", [legacyOf.queued, this.asking(id), id]);
      this.bump(id, system, "status", null, { from: "blocked", to: "queued" });
      return true;
    }).immediate();
  }
  /** Open tasks with no initiator stored or reachable through a human requester. */
  unattributedOpen(): number[] {
    return this.db.query<{ id: number }, []>(
      "SELECT id FROM tasks WHERE initiator IS NULL AND status NOT IN ('done','cancelled') ORDER BY id").all()
      .map((r) => r.id).filter((id) => !this.initiatorOf(id));
  }

  private bump(id: number, actor: Principal, kind: string, body: string | null, data: Record<string, unknown> = {}) {
    const row = this.row(id);
    const revision = (row.revision ?? 1) + 1;
    this.db.run("UPDATE tasks SET revision=?, updated=? WHERE id=?", [revision, Date.now(), id]);
    // The worker had the owner's reply and has acted since: the task itself says the rest.
    const reply = actor.kind === "agent" ? this.replyRecord(row) : undefined;
    if (reply?.receivedAt !== undefined && !reply.acted)
      this.db.run("UPDATE tasks SET owner_reply=? WHERE id=?", [JSON.stringify({ ...reply, acted: true } satisfies ReplyRecord), id]);
    return { revision, activity: this.log(id, revision, actor, kind, body, data) };
  }

  /** Durable update. Any authorized worker or Factory human may call it. */
  update(actor: Principal, id: number, input: {
    revision?: unknown; status?: unknown; assignee?: unknown; urgency?: unknown; tags?: unknown;
    needsOwner?: unknown; result?: unknown; note?: unknown; request?: string | undefined; visibility?: unknown;
    title?: unknown; parent?: unknown; related?: unknown; waitingFor?: unknown;
    /** What is going on now, for the owner. */
    ownerText?: unknown;
  }, options: { retry?: boolean; owner?: boolean } = {}): Change {
    const title = input.title === undefined ? undefined : retitle(input.title);
    const parent = input.parent === undefined ? undefined : input.parent === null ? null : this.linkTarget(input.parent, "parent");
    const related = input.related === undefined ? undefined : !Array.isArray(input.related) || input.related.length > 20
      ? fail("invalid", "related must be up to 20 task ids") : [...new Set(input.related.map((r) => this.linkTarget(r, "related")))].sort((a, b) => a - b);
    const waitingFor = input.waitingFor === undefined ? undefined : !Array.isArray(input.waitingFor) || input.waitingFor.length > 20
      ? fail("invalid", "waitingFor must be up to 20 task ids") : [...new Set(input.waitingFor.map((r) => this.linkTarget(r, "waitingFor")))].sort((a, b) => a - b);
    if (waitingFor?.includes(id)) fail("invalid", "A task cannot wait for itself");
    const status = input.status === undefined ? undefined : choice(input.status, STATUSES, "status");
    const assignee = input.assignee === undefined ? undefined : this.checkAgent(input.assignee as string | null, "assignee");
    const urgency = input.urgency === undefined ? undefined : choice(input.urgency, URGENCIES, "urgency");
    const given = input.tags === undefined ? undefined : tagList(input.tags);
    if (input.needsOwner !== undefined && typeof input.needsOwner !== "boolean") fail("invalid", "Invalid needsOwner");
    const result = input.result === undefined ? undefined : text(input.result, "result");
    const note = input.note === undefined ? undefined : text(input.note, "note");
    const told = input.ownerText === undefined ? undefined : ownerText(input.ownerText);
    const visibility = input.visibility === undefined ? undefined : choice(input.visibility, ["private", "team"] as const, "visibility");
    if (input.revision !== undefined && (typeof input.revision !== "number" || !Number.isSafeInteger(input.revision)))
      fail("invalid", "Invalid revision");
    const digest = JSON.stringify([id, status, assignee, urgency, given, input.needsOwner, result, note, visibility,
      ...(title !== undefined ? [title] : []), ...(parent !== undefined || related !== undefined ? [{ parent, related }] : []),
      ...(waitingFor !== undefined ? [{ waitingFor }] : []), ...(told !== undefined ? [{ told }] : [])]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return prior;
      const row = this.row(id);
      const current = this.summary(row);
      const tags = given && [...given.filter((t) => t !== SELF_STARTED), ...current.tags.filter((t) => t === SELF_STARTED)];
      if (input.revision !== undefined && input.revision !== current.revision)
        throw Object.assign(new QueueError("conflict", "Stale task revision"), { task: current });
      // Cancelled is historical. Only an explicit human retry requeues it.
      const retry = status === "queued" && (current.status === "cancelled" || current.status === "blocked") && !!options.retry;
      if (current.status === "cancelled" && status !== undefined && status !== "cancelled" && !retry)
        fail("conflict", "Cancelled tasks are historical");
      const actorAgent = actor.kind === "agent" ? actor.id : null;
      const wakes = new Map<string, string>();
      const wake = (target: string | null | undefined, reason: string) => {
        if (target && target !== actorAgent && this.isAgent(target) && !wakes.has(target)) wakes.set(target, reason);
      };
      const requesterAgent = current.requester.kind === "agent" ? current.requester.id : null;
      /** Whoever created the task hears how it stands, and so does the coordinator in whose chat a person opened it again. */
      const report = (reason: string) => { wake(requesterAgent, reason); wake(this.awaitedIn(id), reason); };
      let revision = current.revision;
      let first: number | null = null;
      const step = (kind: string, body: string | null, data: Record<string, unknown> = {}) => {
        const r = this.bump(id, actor, kind, body, data);
        revision = r.revision;
        first ??= r.activity;
      };
      if (parent !== undefined && parent !== null && parent !== current.parent) this.mayStart(actor, parent);
      if (assignee !== undefined && assignee !== current.assignee) this.mayStart(actor, id);
      // An agent takes what nobody has. If that was somebody's idea, it is now its own one.
      const takes = actorAgent !== null && assignee === actorAgent && current.assignee === null && current.status === "queued";
      const has = takes && current.tags.includes(SELF_STARTED) && this.turnStart(actorAgent) !== "person" && this.ownInTurn() && this.ownOpen(actorAgent);
      if (has) fail("conflict", "You already have an open task of your own, #" + has.id + " “" + has.title + "”. Finish it before you take another.");
      let participants = current.participants;
      // A retitle changes only the title, never the request text, and wakes no one.
      if (title !== undefined && title !== current.title) {
        if (!this.mayRetitle(actor, current)) fail("forbidden", "Only the requester, the assignee, the owner or a coordinator can retitle this task");
        this.db.run("UPDATE tasks SET title=?, title_source='explicit' WHERE id=?", [title, id]);
        step("retitled", null, { from: current.title, to: title });
      }
      // Explicit links: the owner or a coordinator. Same Factory, no self-link,
      // no cycle in the parent chain. Records "linked" and wakes no one.
      const relink = parent !== undefined && parent !== current.parent;
      const rerelate = related !== undefined && JSON.stringify(related) !== JSON.stringify(current.related);
      if (relink || rerelate) {
        if (!this.mayLink(actor)) fail("forbidden", "Only the owner or a coordinator can link tasks");
        const nextParent = parent !== undefined ? parent : current.parent;
        const nextRelated = related ?? current.related;
        if (nextParent === id || nextRelated.includes(id)) fail("invalid", "A task cannot link to itself");
        if (nextParent !== null && nextRelated.includes(nextParent)) fail("invalid", "A task is either the parent or related, not both");
        if (relink && nextParent !== null)
          for (let p: number | null = nextParent, hops = 0; p !== null; p = this.parentOf(p), hops++)
            if (p === id || hops > 10_000) fail("invalid", "That parent would make a cycle");
        const linked: { parent?: number | null; related?: number[] } = {};
        if (relink) {
          this.db.run("DELETE FROM task_links WHERE task=? AND kind='parent'", [id]);
          if (nextParent !== null) this.db.run("INSERT INTO task_links VALUES(?,?,'parent')", [id, nextParent]);
          linked.parent = nextParent;
        }
        if (rerelate) {
          this.db.run("DELETE FROM task_links WHERE kind='related' AND (task=? OR other=?)", [id, id]);
          for (const r of nextRelated) this.db.run("INSERT OR IGNORE INTO task_links VALUES(?,?,'related')", [id, r]);
          linked.related = nextRelated;
        }
        step("linked", null, linked);
      }
      if (assignee !== undefined && assignee !== current.assignee) {
        this.db.run("UPDATE tasks SET worker=? WHERE id=?", [assignee ?? "", id]);
        participants = this.join(participants, assignee);
        // Its former worker is off this job, so an answer to its call would reach nobody who may use it.
        if (current.assignee) this.approvals.leave(id, current.assignee, clean(actor));
        step("assigned", null, { from: current.assignee, to: assignee });
        wake(assignee, "assigned");
        if (takes && this.ownInTurn()) this.willStart(id, assignee!);
      }
      if (urgency !== undefined && urgency !== current.urgency) {
        this.db.run("UPDATE tasks SET urgency=? WHERE id=?", [urgency, id]);
        step("urgency", null, { from: current.urgency, to: urgency });
      }
      if (tags !== undefined && JSON.stringify(tags) !== JSON.stringify(current.tags)) {
        this.db.run("UPDATE tasks SET tags=? WHERE id=?", [JSON.stringify(tags), id]);
        step("tags", null, { from: current.tags.join(","), to: tags.join(",") });
      }
      if (current.status === "done" && (status === "queued" || status === "in_progress")) {
        // The previous result remains in task_activity. A new work cycle has
        // no current result and needs a delivery even with the same assignee.
        this.db.run("UPDATE tasks SET result=NULL, result_by=NULL, result_at=NULL WHERE id=?", [id]);
        this.orderedInChat(id, actor, current.parent);
        wake(assignee === undefined ? current.assignee : assignee, "assigned");
      }
      if (note !== undefined) step("note", note);
      if (result !== undefined && !this.repeatsResult(id, actor, result)) {
        this.db.run("UPDATE tasks SET result=?, result_by=?, result_at=? WHERE id=?", [result, JSON.stringify(clean(actor)), Date.now(), id]);
        step("result", result);
        report("result");
      }
      if (status !== undefined && status !== current.status) {
        this.closeAsk(id, status, actor);
        this.db.run("UPDATE tasks SET status=?, state=?, needs_owner=?, blocker=?, waiting_for=NULL WHERE id=?",
          [status, legacyOf[status], this.flagAfter(id, status, !!options.owner), HOLDING(status) ? blockerOf(note ?? result) : null, id]);
        step("status", null, { from: current.status, to: status });
        if (["blocked", "in_review", "done", "cancelled"].includes(status)) report(status);
        if (status === "cancelled") wake(this.summary(this.row(id)).assignee, status);
        if (status === "done" && current.parent !== null) wake(this.summary(this.row(current.parent)).assignee, "dependency_done");
        if (retry) wake(this.summary(this.row(id)).assignee, "retry");
      }
      if (waitingFor !== undefined) {
        const now = this.get(id);
        // Clearing the list while closing or resuming the task is fine: the status change already did.
        if (waitingFor.length && !HOLDING(now.status)) fail("invalid", "waitingFor needs status blocked");
        if (JSON.stringify(waitingFor) !== JSON.stringify(now.waitingFor ?? [])) {
          this.db.run("UPDATE tasks SET waiting_for=? WHERE id=?", [waitingFor.length ? JSON.stringify(waitingFor) : null, id]);
          step("waiting_for", null, { waitingFor });
        }
      }
      if (visibility !== undefined && visibility !== current.visibility) {
        this.db.run("UPDATE tasks SET visibility=? WHERE id=?", [visibility, id]);
        step("visibility", null, { from: current.visibility, to: visibility });
      }
      if (input.needsOwner === false && this.asking(id))
        fail("invalid", "This task has a question open for the owner. Withdraw the question, or let the owner answer it");
      // The stored flag is the one people set. An approval that waits shows as flagged without it.
      const flagged = !!this.row(id).needs_owner;
      if (input.needsOwner === false && !flagged && this.approvals.waits(id))
        fail("invalid", "A tool call of this task waits for the owner's approval. The flag goes when the owner answers");
      // Flagging it again with a note is a new ask: the card shows the note written with the latest flag.
      if (input.needsOwner !== undefined && (input.needsOwner !== flagged || (input.needsOwner && note !== undefined))) {
        this.db.run("UPDATE tasks SET needs_owner=? WHERE id=?", [input.needsOwner ? 1 : 0, id]);
        step("needs_owner", null, { to: input.needsOwner ? "true" : "false" });
      }
      // Last, so that it is newer than every change it came with.
      if (told !== undefined) this.tell(id, actor, told, step);
      participants = this.join(participants, actorAgent);
      this.db.run("UPDATE tasks SET participants=? WHERE id=?", [JSON.stringify(participants), id]);
      this.remember(actor, input.request, digest, id, first);
      return {
        task: this.get(id), revision, replay: false, ...(first !== null ? { activity: first } : {}),
        wakes: [...wakes].map(([target, reason]) => ({ target, task: id, revision, reason })),
      };
    }).immediate();
  }

  private tell(id: number, actor: Principal, said: string, step: (kind: string, body: string) => void) {
    step("owner_text", said);
    this.db.run("UPDATE tasks SET owner_text=? WHERE id=?",
      [JSON.stringify({ text: said, by: clean(actor), at: Date.now(), revision: this.row(id).revision ?? 1 } satisfies WrittenRecord), id]);
  }
  /** needs_owner after a status change. Closing the task clears it, and so does the owner, who has then dealt with it.
   *  Nobody else's status change says that the owner has answered. An open ask keeps it, whoever changes the status. */
  private flagAfter(id: number, status: TaskStatus, owner: boolean) {
    if (this.asking(id)) return 1;
    if (status === "done" || status === "cancelled" || owner) return 0;
    return this.row(id).needs_owner ? 1 : 0;
  }

  /** A task id of this Factory (its own factory.db) to link to. */
  private linkTarget(value: unknown, field: string) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1 || !this.db.query("SELECT 1 FROM tasks WHERE id=? AND status IS NOT NULL").get(id))
      fail("invalid", field + " must be a task in this Factory");
    return id;
  }
  private parentOf(id: number) {
    return this.db.query<{ other: number }, [number]>("SELECT other FROM task_links WHERE task=? AND kind='parent'").get(id)?.other ?? null;
  }
  /** Links: the owner (checked by the HTTP layer) or a coordinator agent. */
  private mayLink(actor: Principal) {
    return actor.kind === "user" || (actor.kind === "agent" && this.isCoordinator(actor.id));
  }
  /** Agents: the requesting agent, the assignee or a coordinator. Humans are
   *  checked by the HTTP layer (the owner; a member on tasks they requested). */
  private mayRetitle(actor: Principal, t: TaskSummary) {
    if (actor.kind !== "agent") return true;
    return (t.requester.kind === "agent" && t.requester.id === actor.id) || t.assignee === actor.id || this.isCoordinator(actor.id);
  }

  /** Attach a clarification, steering or peer message to an existing task. */
  message(actor: Principal, id: number, input: {
    text: unknown; to?: unknown; kind?: unknown; request?: string;
    /** #1411: a human steer's own delivery record, written with the activity:
     *  "steer:T:A" (a text steer, keyed or not, owed until its job exists) or
     *  "image:T:A" (an image steer, waiting for its attachment since `since`). */
    record?: { kind: "steer" | "image"; target: string; send?: { requestKey: string; digest: string }; since: number; files?: readonly FileRef[]; meta?: SendMeta;
      /** #2091: the chat delivery's own text when it differs from the activity text. */
      chat?: string };
    /** The host verified that the owner wrote this: the card shows when the worker has it. */
    fromOwner?: boolean;
    /** Who the host found for the owner's reply (replyTo). A retry may find somebody else, so it is no part of the request. */
    recipient?: string;
  }): Change {
    const body = text(input.text, "text");
    const kind = input.kind === undefined ? "message" : choice(input.kind, ["message", "note", "steer"] as const, "kind");
    const to = input.to === undefined ? [] : Array.isArray(input.to)
      ? input.to.map((t) => this.checkAgent(t as string, "recipient")!) : [this.checkAgent(input.to as string, "recipient")!];
    const digest = JSON.stringify([id, body, kind, to]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return prior;
      const current = this.get(id);
      const actorAgent = actor.kind === "agent" ? actor.id : null;
      const replies = !!input.fromOwner && actor.kind === "user" && kind === "message";
      if (replies && !to.length && input.recipient !== undefined) to.push(this.checkAgent(input.recipient, "recipient")!);
      const { revision, activity } = this.bump(id, actor, kind, body,
        to.length ? { to, ...(to.length === 1 ? { recipient: { kind: "agent", id: to[0] } } : {}) } : {});
      this.db.run("UPDATE tasks SET participants=? WHERE id=?",
        [JSON.stringify(this.join(current.participants, actorAgent, ...to)), id]);
      if (actor.kind === "user") {
        const row = this.row(id);
        const watchers = new Set<string>(row.watchers ? JSON.parse(row.watchers) : []);
        watchers.add(principalKey(actor));
        this.db.run("UPDATE tasks SET watchers=? WHERE id=?", [JSON.stringify([...watchers]), id]);
        const record = kind === "steer" ? input.record : undefined;
        if (record)
          this.db.run(`INSERT INTO send_deliveries(delivery,kind,task,activity,target,author,request_key,digest,state,since,files,meta,chat)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [record.kind + ":" + id + ":" + activity, record.kind, id, activity, record.target, JSON.stringify(clean(actor)),
              record.send?.requestKey ?? null, record.send?.digest ?? null, record.kind === "image" ? "waiting" : "owed", record.since,
              filesJson(record.files), record.meta ? JSON.stringify(record.meta) : null, chatText(record.chat)]);
      }
      this.remember(actor, input.request, digest, id, activity);
      // Notes stay on the task. Messages wake who they address: by default the
      // assignee, or the requesting agent when the assignee is speaking.
      const requesterAgent = current.requester.kind === "agent" ? current.requester.id : null;
      const targets = kind === "note" ? [] : to.length ? to
        : [current.assignee && current.assignee !== actorAgent ? current.assignee : requesterAgent];
      const wakes = [...new Set(targets)].filter((t): t is string => !!t && t !== actorAgent && this.isAgent(t))
        .map((target) => ({ target, task: id, revision, reason: replies ? OWNER_REPLY : kind }));
      if (input.fromOwner && actor.kind === "user" && wakes.length) this.ownerReplied(id, revision, wakes[0]!.target);
      return { task: this.get(id), revision, wakes, replay: false, activity };
    }).immediate();
  }

  // ------------------------------------------------------ asks to the owner

  /** File the one ask a task has for the owner: a step to allow, or a question
   *  with answers of its own. It flags the task and wakes the coordinator, who
   *  can still settle it without the owner. */
  ask(actor: Principal, id: number, input: { action?: unknown; changes?: unknown; canUndo?: unknown; question?: unknown; answers?: unknown; request?: string; coordinator?: string; askedOf?: string;
    /** Which of the calls that Claude Code's own check stopped in this task it is about, by its number. 0: none. */
    stoppedCall?: unknown; called?: (agent: string) => string }): Change & { ask: OwnerAsk } {
    const kind: AskKind = input.question === undefined ? "step" : "question", step = kind === "step";
    if (step && input.answers !== undefined) fail("invalid", "The host supplies the buttons " + APPROVE + " and " + DENY + " for a step, and their meaning. Leave answers out, or send question and answers without a step");
    if (!step && (input.action !== undefined || input.changes !== undefined || input.canUndo !== undefined))
      fail("invalid", "Send either a step (action, changes, canUndo) or a question (question, answers), not both");
    // What the owner reads has to be exactly what the worker gets back.
    const shown = (value: unknown, field: string, max = 2000) => {
      const words = text(value, field, max).replace(/\r\n/g, "\n").trim(), hidden = hiddenCharacter(words);
      if (hidden) fail("invalid", field + " contains " + hidden + ", which the owner can't see or which changes the order of the words on the screen. Write it without that character");
      return words;
    };
    const action = step ? shown(input.action, "action") : shown(input.question, "question");
    const changes = step ? shown(input.changes, "changes") : null;
    if (step && typeof input.canUndo !== "boolean") fail("invalid", "Say whether the step can be undone: canUndo true or false");
    const canUndo = step ? input.canUndo as boolean : null;
    if (!step && Array.isArray(input.answers)) for (const label of input.answers) shown(label, "answers");
    const answers = step ? [APPROVE, DENY] : questionAnswers(input.answers) ?? fail("invalid", "answers must be 2–4 different choices of up to 40 characters. " +
      APPROVE + " and " + DENY + " belong to the host: for a step that needs the owner's approval send action, changes and canUndo instead");
    const digest = JSON.stringify(["ask", id, kind, action, changes, canUndo, answers]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return { ...prior, ask: this.askOfActivity(prior.activity!) };
      const task = this.get(id);
      if (actor.kind !== "agent" || (task.assignee !== actor.id && !this.isCoordinator(actor.id)))
        fail("forbidden", "Only the worker on this task or the coordinator can ask the owner about it");
      if (task.status === "done" || task.status === "cancelled") fail("conflict", "Closed tasks cannot ask the owner");
      const open = this.openAsk(id);
      if (open) fail("conflict", "This task already has a question open for " + (open.askedOf ? inPrompt(open.askedOf) : "the owner") + " (" + open.id + "). Withdraw it first to ask about something else");
      // Such a call only ever comes from the owner's own work, so a teammate's question has none.
      const calls = !step && input.askedOf ? [] : this.stopped.of(id, actor.id).map((c) => ({ ...c, answered: !!c.ask && this.findAsk(c.ask)?.state === "answered" }));
      const which = input.stoppedCall ?? (calls.length ? undefined : 0), stopped = calls[Number(which) - 1];
      if (typeof which !== "number" || (which !== 0 && !stopped)) fail("invalid", calls.length ? stoppedWhich(calls) : "No call is stopped in this task. Leave stoppedCall out");
      if (stopped?.answered) fail("conflict", STOPPED_AGAIN);
      const ask = this.openRow({ task: id, kind, action, changes, can_undo: canUndo === null ? null : canUndo ? 1 : 0, answers: JSON.stringify(answers), filed_by: JSON.stringify(clean(actor)),
        again: stopped ? stoppedNote(input.called?.(stopped.worker) ?? stopped.worker, stopped.action, kind) : null,
        asked_of: step ? null : input.askedOf ?? null });
      if (stopped) this.stopped.told(stopped, ask);
      this.db.run("UPDATE tasks SET participants=? WHERE id=?", [JSON.stringify(this.join(task.participants, actor.id)), id]);
      const { revision, activity } = this.bump(id, actor, "owner_ask", action, { ask, state: "open", ...(step ? { changes, canUndo } : {}), answers });
      this.remember(actor, input.request, digest, id, activity);
      return { task: this.get(id), ask: this.getAsk(ask), revision, replay: false, activity,
        wakes: input.coordinator && input.coordinator !== actor.id && this.isAgent(input.coordinator)
          ? [{ target: input.coordinator, task: id, revision, reason: "owner_ask" }] : [] };
    }).immediate();
  }
  private openRow(r: Pick<AskRow, "task" | "kind" | "action" | "changes" | "can_undo" | "answers" | "filed_by" | "again" | "asked_of">) {
    const ask = askIds.next();
    this.db.run(`INSERT INTO owner_asks(id,task,kind,action,changes,can_undo,answers,filed_by,again,asked_of,filed,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,'open')`,
      [ask, r.task, r.kind, r.action, r.changes, r.can_undo, r.answers, r.filed_by, r.again, r.asked_of, Date.now()]);
    if (!r.asked_of) this.db.run("UPDATE tasks SET needs_owner=1 WHERE id=?", [r.task]);
    return ask;
  }
  /** Take an open question back. The owner no longer sees it, and nothing is approved. For a step that can't be undone it
   *  takes one of three reasons, and the host says itself that the step stays undone. */
  withdrawAsk(actor: Principal, id: number, ask: string, input: { reason: unknown; answer?: unknown; why?: unknown; ownerWords?: unknown }): Change & { ask: OwnerAsk; note?: string } {
    const reason = text(input.reason, "reason", 2000).trim();
    const answer = input.answer === undefined ? undefined : text(input.answer, "answer", 2000).trim();
    return this.db.transaction(() => {
      const row = this.askRow(ask, id), task = this.get(id);
      if (actor.kind !== "agent" || (task.assignee !== actor.id && (JSON.parse(row.filed_by) as Principal).id !== actor.id && !this.isCoordinator(actor.id)))
        fail("forbidden", "Only the worker on this task or the coordinator can withdraw this question");
      if (row.state !== "open") fail("ask_closed", "This question is already " + row.state);
      // A row without the field counts as a step that can't be undone.
      let note: string | undefined, words: string | undefined;
      if (row.kind === "step" && !row.can_undo) {
        const why = input.why as WithdrawWhy;
        if (why === "owner_said_yes" && typeof input.ownerWords === "string" && input.ownerWords.trim()) words = text(input.ownerWords, "ownerWords", 2000).trim();
        if (!WITHDRAW_WHY.includes(why) || (why === "owner_said_yes" && !words)) fail("invalid", WITHDRAW_REFUSED);
        note = withdrawnNote(row.action, why, words);
      }
      this.db.run("UPDATE owner_asks SET state='withdrawn', words=?, answer=?, closed_by=?, closed=? WHERE id=?",
        [reason, answer ?? null, JSON.stringify(clean(actor)), Date.now(), ask]);
      if (!row.asked_of) this.db.run("UPDATE tasks SET needs_owner=0 WHERE id=?", [id]);
      const { revision, activity } = this.bump(id, actor, "owner_ask", reason + (words ? "\nThe owner's words that were taken for a yes: \"" + words + "\"" : ""),
        { ask, state: "withdrawn", ...(answer ? { answer } : {}), ...(note ? { note } : {}) });
      const worker = this.getAsk(ask).worker;
      return { task: this.get(id), ask: this.getAsk(ask), revision, replay: false, activity, ...(note ? { note } : {}),
        wakes: worker !== actor.id && this.isAgent(worker) ? [{ target: worker, task: id, revision, reason: "ask_withdrawn" }] : [] };
    }).immediate();
  }
  /** Record the answer once. The caller has verified that actor is the person it
   *  was put to: the owner, or the teammate whose job it is about. The host then owes the worker this answer until its job exists. */
  answerAsk(actor: Principal, id: number, ask: string, input: { answer?: unknown; text?: unknown; via: "queue" | "chat" }): Change & { ask: OwnerAsk } {
    if (actor.kind !== "user") fail("forbidden", "Only the owner can answer this");
    if ((input.answer === undefined) === (input.text === undefined)) fail("invalid", "Send either answer or text");
    const words = text(input.answer ?? input.text, input.answer === undefined ? "text" : "answer").trim();
    return this.db.transaction(() => {
      const row = this.askRow(ask, id), answers = JSON.parse(row.answers) as string[];
      const known = sameAnswer(answers, words);
      if (input.answer !== undefined && !known) fail("invalid", "Choose one of the answers: " + answers.join(", "));
      if (known === undefined) return this.recordAnswer(actor, row, words, "reply", words, input.via);
      // Only the host's own buttons on a step decide anything.
      return row.kind === "step" ? this.recordAnswer(actor, row, known, known === APPROVE ? "approved" : "denied", words, input.via)
        : this.recordAnswer(actor, row, chose(known), "chose", words, input.via);
    }).immediate();
  }
  /** Record the decision the owner gave on a step in a chat. The host found the message and read it. */
  answerAskFromChat(actor: Principal, ask: OwnerAsk, decision: "approved" | "denied", words: string) {
    if (actor.kind !== "user" || ask.kind !== "step") fail("forbidden", "Only the owner can decide this, and only on a step");
    return this.db.transaction(() =>
      this.recordAnswer(actor, this.askRow(ask.id, ask.task), decision === "approved" ? APPROVE : DENY, decision, words, "chat")).immediate();
  }
  private recordAnswer(actor: Principal, row: AskRow, answer: string, decision: AskDecision, words: string, via: "queue" | "chat"): Change & { ask: OwnerAsk } {
    const id = row.task;
    if (row.state === "answered" && row.answer === answer && row.decision === decision)
      return { task: this.get(id), ask: this.getAsk(row.id), revision: this.get(id).revision, wakes: [], replay: true };
    if (row.state !== "open") fail("ask_closed", "This question is already " + row.state);
    this.db.run("UPDATE owner_asks SET state='answered', decision=?, answer=?, words=?, via=?, closed_by=?, closed=? WHERE id=?",
      [decision, answer, words, via, JSON.stringify(clean(actor)), Date.now(), row.id]);
    if (!row.asked_of) this.db.run("UPDATE tasks SET needs_owner=0 WHERE id=?", [id]);
    const { revision, activity } = this.bump(id, actor, "owner_ask", words, { ask: row.id, state: "answered", answer });
    if (!row.asked_of) this.ownerReplied(id, revision, this.getAsk(row.id).worker, true);
    return { task: this.get(id), ask: this.getAsk(row.id), revision, wakes: [], replay: false, activity };
  }
  /** A closed task has nothing left to ask. */
  private closeAsk(id: number, status: TaskStatus, actor: Principal) {
    if (status !== "done" && status !== "cancelled") return;
    for (const waiting of this.approvals.open(id)) this.approvals.close(waiting.id, clean(actor), "The task was closed.");
    const open = this.openAsk(id);
    if (!open) return;
    this.db.run("UPDATE owner_asks SET state='closed', closed_by=?, closed=? WHERE id=?", [JSON.stringify(clean(actor)), Date.now(), open.id]);
    this.bump(id, actor, "owner_ask", null, { ask: open.id, state: "closed" });
  }
  /** 1 while a question to the owner is open, so no other change drops the flag. */
  private asking(id: number) {
    const open = this.openAsk(id);
    return open && !open.askedOf ? 1 : 0;
  }
  private askedPerson(id: number) {
    return this.db.query<{ asked_of: string }, [number]>("SELECT asked_of FROM owner_asks WHERE task=? AND state='open' AND asked_of IS NOT NULL").get(id)?.asked_of ??
      this.db.query<{ asked_of: string }, [number]>("SELECT asked_of FROM job_approvals WHERE task=? AND state='open' AND asked_of IS NOT NULL ORDER BY filed, id LIMIT 1").get(id)?.asked_of;
  }
  /** Someone is no longer in the project. What they were asked and have not answered is the owner's to answer. A call to
   *  their own MCP server is not: it ends. */
  asksToOwner(person: string) {
    this.db.transaction(() => {
      this.approvals.left(person, LOXOMI);
      for (const { id, task } of this.db.query<{ id: string; task: number }, [string]>("SELECT id,task FROM owner_asks WHERE state='open' AND asked_of=?").all(person)) {
        this.db.run("UPDATE owner_asks SET asked_of=NULL, announced=NULL WHERE id=?", [id]);
        this.db.run("UPDATE tasks SET needs_owner=1 WHERE id=?", [task]);
        this.bump(task, LOXOMI, "needs_owner", null, { to: "true", ask: id });
      }
    }).immediate();
  }
  private askRow(ask: string, task?: number): AskRow {
    const row = typeof ask === "string" ? this.db.query<AskRow, [string]>("SELECT * FROM owner_asks WHERE id=?").get(ask) : null;
    if (!row || (task !== undefined && row.task !== task)) return fail("task_not_found", "No such question on this task");
    return row;
  }
  /** The host's own note on the ask that this entry of a task's history took back. */
  withdrawnNoteOf(activity: number): string | undefined {
    const row = this.db.query<{ data: string | null }, [number]>("SELECT data FROM task_activity WHERE id=? AND kind='owner_ask'").get(activity);
    const data = row?.data ? JSON.parse(row.data) as { state?: string; note?: string } : {};
    return data.state === "withdrawn" ? data.note : undefined;
  }
  private askOfActivity(activity: number) {
    const data = this.db.query<{ data: string }, [number]>("SELECT data FROM task_activity WHERE id=?").get(activity)!.data;
    return this.getAsk((JSON.parse(data) as { ask: string }).ask);
  }
  getAsk(id: string): OwnerAsk {
    return this.askRecord(this.askRow(id));
  }
  /** The ask with this id, or undefined when the id names something else. */
  findAsk(id: string): OwnerAsk | undefined {
    const row = this.db.query<AskRow, [string]>("SELECT * FROM owner_asks WHERE id=?").get(id);
    return row ? this.askRecord(row) : undefined;
  }
  openAsk(task: number): OwnerAsk | undefined {
    const row = this.db.query<AskRow, [number]>("SELECT * FROM owner_asks WHERE task=? AND state='open'").get(task);
    return row ? this.askRecord(row) : undefined;
  }
  /** The open questions to a teammate, or without one those to the owner, oldest first. */
  openAsks(person?: string): OwnerAsk[] {
    return this.db.query<AskRow, [string | null]>("SELECT * FROM owner_asks WHERE state='open' AND asked_of IS ? ORDER BY filed, id").all(person ?? null).map((r) => this.askRecord(r));
  }
  /** Every question a task has had, newest first. */
  asks(task: number): OwnerAsk[] {
    return this.db.query<AskRow, [number]>("SELECT * FROM owner_asks WHERE task=? ORDER BY filed DESC, id DESC").all(task).map((r) => this.askRecord(r));
  }
  /** Whether the owner allowed the step this task put to them. Their newest decision counts. */
  ownerApproved(task: number): boolean {
    return this.asks(task).find((a) => a.kind === "step" && a.answer)?.answer!.decision === "approved";
  }
  private askRecord(r: AskRow): OwnerAsk {
    const by = JSON.parse(r.filed_by) as Principal, closedBy = r.closed_by ? JSON.parse(r.closed_by) as Principal : by, at = iso(r.closed);
    const assignee = this.row(r.task).worker;
    return {
      id: r.id, task: r.task, kind: r.kind, action: r.action, ...(r.kind === "step" ? { changes: r.changes!, canUndo: !!r.can_undo } : {}),
      answers: JSON.parse(r.answers) as string[], ...(r.again ? { again: r.again } : {}), ...(r.asked_of ? { askedOf: r.asked_of } : {}),
      by, worker: assignee && this.isAgent(assignee) ? assignee : by.id, at: iso(r.filed), state: r.state, ...(this.stopped.toldBy(r.id) ? { stopped: true as const } : {}),
      ...(r.state === "answered" ? { answer: { decision: r.decision!, answer: r.answer!, words: r.words!, by: closedBy, at, via: r.via! } } : {}),
      ...(r.state === "withdrawn" ? { withdrawn: { by: closedBy, at, reason: r.words!, ...(r.answer ? { answer: r.answer } : {}) } } : {}),
    };
  }
  /** Answers whose worker has not finished with them, oldest first. */
  unfinishedAnswers(): OwedAnswer[] {
    return this.db.query<AskRow, [number]>("SELECT * FROM owner_asks WHERE state='answered' AND delivered<? ORDER BY closed, id LIMIT 100").all(STAGES.indexOf("done"))
      .map((r) => this.answerOf(r));
  }
  answerState(ask: string): OwedAnswer {
    return this.answerOf(this.askRow(ask));
  }
  private answerOf(r: AskRow): OwedAnswer {
    return { ask: this.askRecord(r), stage: STAGES[r.delivered]!, to: r.sent_to, tries: r.tries };
  }
  /** Who gets this task's answers: the agent on it now, or the coordinator that asked about a task nobody has. */
  answerRecipient(ask: OwnerAsk): string | null {
    const assignee = this.get(ask.task).assignee;
    return assignee ? this.isAgent(assignee) ? assignee : null : ask.by.kind === "agent" && this.isCoordinator(ask.by.id) ? ask.by.id : null;
  }
  /** Move an answer on. "queued" names the agent whose job carries it, and counts the try. */
  answerStage(ask: string, stage: AnswerStage, to?: string) {
    this.db.run("UPDATE owner_asks SET delivered=?, sent_to=coalesce(?, sent_to), tries=tries+? WHERE id=?", [STAGES.indexOf(stage), to ?? null, stage === "queued" ? 1 : 0, ask]);
  }
  /** Nobody is on the task to take the answer. Said once on the task. The answer stays owed. */
  answerWaits(ask: OwnerAsk): number | undefined {
    return this.db.transaction(() => {
      if (this.askRow(ask.id).sent_to === "") return undefined;
      this.answerStage(ask.id, "owed", "");
      return this.bump(ask.task, LOXOMI, "note", (ask.askedOf ? "The answer" : "The owner's answer") + " is here, but no agent has this task. The next agent that gets it receives the answer.", { code: "answer_waits" }).revision;
    }).immediate();
  }
  /** An answer that can't reach a worker any more puts its question again, to this teammate or else the owner, as a new ask with the same
   *  words. The old answer is finished and never used. Undefined: the task is closed or asks something else now. */
  askAgain(ask: OwnerAsk, why: string, askedOf = ask.askedOf ?? null): number | undefined {
    return this.db.transaction(() => {
      const row = this.askRow(ask.id), status = this.get(ask.task).status;
      if (row.state !== "answered" || STAGES[row.delivered] === "done") return undefined;
      this.answerStage(ask.id, "done");
      if (status === "done" || status === "cancelled") return undefined;
      if (this.openAsk(ask.task)) return this.bump(ask.task, LOXOMI, "note", why, { code: "answer_lost" }).revision;
      const stopped = this.stopped.toldBy(ask.id);
      const next = this.openRow({ ...row, again: why + (stopped ? "\n" + stoppedNoteIn(row.again ?? "") : ""), asked_of: askedOf });
      if (stopped) this.stopped.toldAgain(ask.id, next);
      return this.bump(ask.task, LOXOMI, "owner_ask", row.action, { ask: next, state: "open", again: why, answers: JSON.parse(row.answers),
        ...(row.kind === "step" ? { changes: row.changes, canUndo: !!row.can_undo } : {}) }).revision;
    }).immediate();
  }
  /** Asks whose current state the chats have not shown yet. */
  unannouncedAsks(): OwnerAsk[] {
    return this.db.query<AskRow, []>("SELECT * FROM owner_asks WHERE announced IS NOT state ORDER BY filed, id LIMIT 200").all().map((r) => this.askRecord(r));
  }
  askAnnounced(ask: OwnerAsk) {
    this.db.run("UPDATE owner_asks SET announced=? WHERE id=?", [ask.state, ask.id]);
  }
  private ownerReplied(id: number, revision: number, to: string, ask = false) {
    this.db.run("UPDATE tasks SET owner_reply=? WHERE id=?",
      [JSON.stringify({ at: Date.now(), revision, to, ...(ask ? { ask } : {}) } satisfies ReplyRecord), id]);
  }
  /** A turn of the agent that gets the owner's reply took a wake for this revision, so it has the reply up to there. */
  ownerReplyReceived(id: number, agent: string, wake: number) {
    const row = this.db.query<Row, [number]>("SELECT * FROM tasks WHERE id=?").get(id), reply = row && this.replyRecord(row);
    const to = reply?.to ?? row?.worker;
    if (!row || !reply || (to && to !== agent) || reply.receivedAt !== undefined || reply.revision > wake) return;
    this.db.run("UPDATE tasks SET owner_reply=? WHERE id=?",
      [JSON.stringify({ ...reply, receivedAt: Date.now(), receivedRevision: row.revision ?? 1 } satisfies ReplyRecord), id]);
  }
  /** The owner's replies that no agent has had yet. An answer to an ask is not among them: settleAnswers sees to those.
   *  waked: a wake was made for it, so it is on its way. If not, it had joined a turn that the host lost. */
  unreadReplies() {
    return this.db.query<{ id: number; owner_reply: string }, []>(
      "SELECT id, owner_reply FROM tasks WHERE owner_reply IS NOT NULL").all().flatMap(({ id, owner_reply }) => {
      const reply = JSON.parse(owner_reply) as ReplyRecord;
      if (reply.receivedAt !== undefined || reply.ask || reply.to === undefined) return [];
      const waked = !!this.db.query("SELECT 1 FROM task_wakes WHERE target=? AND task=? AND revision>=?").get(reply.to, id, reply.revision);
      return [{ task: id, to: reply.to, waked }];
    });
  }
  /** Owe the owner's last reply to this agent: again, or in place of one that is gone or failed twice. */
  oweReply(task: number, to: string) {
    return this.db.transaction(() => {
      const reply = this.replyRecord(this.row(task));
      if (!reply || reply.ask || reply.acted || !this.isAgent(to)) return false;
      const actor = this.db.query<{ actor: string }, [number, number]>("SELECT actor FROM task_activity WHERE task=? AND revision=?").get(task, reply.revision)!.actor;
      this.db.run("UPDATE tasks SET owner_reply=? WHERE id=?", [JSON.stringify({ at: reply.at, revision: reply.revision, to } satisfies ReplyRecord), task]);
      if (reply.to !== undefined && reply.to !== to) this.wakeDelivered(reply.to, task, this.owedWakes().find((w) => w.target === reply.to && w.task === task)?.revision ?? 0);
      this.oweWake(JSON.parse(actor) as Principal, { target: to, task, revision: reply.revision, reason: OWNER_REPLY });
      return true;
    }).immediate();
  }

  // Both update tools can finish the same assignment. Only coalesce an
  // immediate repeat by the same author. Any intervening activity, including
  // a new assignment, starts a new history entry even with identical text.
  private repeatsResult(id: number, actor: Principal, body: string) {
    const last = this.db.query<Pick<ActivityRow, "actor" | "text" | "kind">, [number]>(
      "SELECT actor,text,kind FROM task_activity WHERE task=? ORDER BY id DESC LIMIT 1",
    ).get(id);
    return last?.kind === "result" && last.text === body && principalKey(JSON.parse(last.actor)) === principalKey(actor);
  }

  // ------------------------------------------------- legacy tool integration

  legacyAssigned(id: number, issuer: string, worker: string, brief: string, title?: string, about?: string) {
    this.create({ kind: "agent", id: issuer }, { text: brief, title, assignee: worker, source: "agent", legacyId: id, ownerText: about });
  }
  legacyUpdated(id: number, actor: string, state: "accepted" | "blocked" | "completed" | "cancelled", body: string, told?: string) {
    const status = statusOf[state];
    const a: Principal = { kind: "agent", id: actor };
    this.closeAsk(id, status, a);
    this.db.run("UPDATE tasks SET status=?, needs_owner=?, blocker=?, waiting_for=NULL WHERE id=?",
      [status, this.flagAfter(id, status, false), HOLDING(status) ? blockerOf(body) : null, id]);
    const repeated = state === "completed" && this.repeatsResult(id, a, body);
    this.bump(id, a, "status", null, { from: null, to: status });
    if (state === "completed") {
      if (!repeated) {
        this.db.run("UPDATE tasks SET result=?, result_by=?, result_at=? WHERE id=?", [body, JSON.stringify(a), Date.now(), id]);
        this.bump(id, a, "result", body);
      }
    } else this.bump(id, a, "note", body);
    if (told !== undefined) this.tell(id, a, told, (kind, text) => { this.bump(id, a, kind, text); });
    return this.get(id).revision;
  }

  // -------------------------------------------------------- host deliveries

  /** Direct human requests whose job has not been confirmed as queued. */
  pendingDeliveries() {
    return this.db.query<{ task: number }, []>("SELECT task FROM task_deliveries WHERE delivered=0 ORDER BY task LIMIT 100")
      .all().map((d) => d.task);
  }
  /** Read a pending delivery and settle it in one transaction. Returns null
   *  when no job is owed any more: the task left queued/in_progress or the
   *  delivery was already confirmed. */
  owed(task: number) {
    return this.db.transaction(() => {
      const d = this.db.query<{ target: string; author: string; delivered: number; request_key: string | null; digest: string | null; files: string | null; chat: string | null }, [number]>(
        "SELECT target, author, delivered, request_key, digest, files, chat FROM task_deliveries WHERE task=?").get(task);
      if (!d || d.delivered) return null;
      const row = this.row(task);
      if (row.status !== "queued" && row.status !== "in_progress") {
        this.db.run("UPDATE task_deliveries SET delivered=1 WHERE task=?", [task]);
        return null;
      }
      return { task, target: d.target, author: JSON.parse(d.author) as Principal, text: d.chat ?? row.text ?? row.brief, assignee: row.worker,
        ...(d.request_key && d.digest ? { send: { requestKey: d.request_key, digest: d.digest } } : {}),
        ...(d.files ? { files: JSON.parse(d.files) as FileRef[] } : {}) };
    }).immediate();
  }
  delivered(task: number) {
    this.db.run("UPDATE task_deliveries SET delivered=1 WHERE task=?", [task]);
  }
  /** #986: the still-owed delivery of a keyed send by this user to this agent:
   *  a task still open for delivery (a settled or cancelled one is never
   *  returned), or (#1411) a steer or image send still owed, waiting for its
   *  attachment, or dropped. Another user's key never matches. */
  owedSend(target: string, user: string, requestKey: string): OwedSend | undefined {
    const rows = this.db.query<{ task: number; author: string; digest: string }, [string, string]>(
      `SELECT d.task, d.author, d.digest FROM task_deliveries d JOIN tasks t ON t.id = d.task
       WHERE d.target=? AND d.request_key=? AND d.delivered=0 AND t.status IN ('queued','in_progress') ORDER BY d.task`).all(target, requestKey);
    const found = rows.find((r) => { const a = JSON.parse(r.author) as Principal; return a.kind === "user" && a.id === user; });
    const sent = this.db.query<SendRow, [string, string]>(
      `SELECT * FROM send_deliveries WHERE target=? AND request_key=? AND state IN ('owed','waiting','dropped','removed')
       ORDER BY task DESC, coalesce(activity, 0) DESC`).all(target, requestKey)
      .map((r) => this.sendRecord(r)).find((r) => r.author.kind === "user" && r.author.id === user);
    if (sent && (!found || sent.task >= found.task)) return sent;
    return found ? { kind: "task", task: found.task, digest: found.digest } : undefined;
  }
  /** #1411: steer and image sends the host still owes: steers to deliver,
   *  image tasks waiting for their attachment. Oldest first. */
  /** #1631: keyed image sends still waiting for their attachment at this
   *  target, oldest first; the caller filters by author. */
  waitingSends(target: string): SendRecord[] {
    return this.db.query<SendRow, [string]>(
      "SELECT * FROM send_deliveries WHERE target=? AND state='waiting' AND request_key IS NOT NULL ORDER BY since, delivery LIMIT 100")
      .all(target).map((r) => this.sendRecord(r));
  }
  owedSends(): SendRecord[] {
    return this.db.query<SendRow, []>("SELECT * FROM send_deliveries WHERE state IN ('owed','waiting') ORDER BY since, delivery LIMIT 100")
      .all().map((r) => this.sendRecord(r));
  }
  /** Settle an owed or waiting send once. False when it was already settled,
   *  so only the caller that settles it reports it. */
  settleSend(delivery: string, state: "delivered" | "withdrawn" | "dropped" | "removed") {
    return this.db.run("UPDATE send_deliveries SET state=? WHERE delivery=? AND state IN ('owed','waiting')", [state, delivery]).changes > 0;
  }
  /** Run several Queue writes as one: all land, or none. */
  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
  private sendRecord(r: SendRow): SendRecord {
    return { delivery: r.delivery, kind: r.kind, task: r.task, activity: r.activity, target: r.target,
      author: JSON.parse(r.author) as Principal, digest: r.digest ?? "", state: r.state, since: r.since,
      ...(r.request_key && r.digest ? { send: { requestKey: r.request_key, digest: r.digest } } : {}),
      ...(r.files ? { files: JSON.parse(r.files) as FileRef[] } : {}),
      ...(r.kind === "image" ? { meta: r.meta ? JSON.parse(r.meta) as SendMeta : null } : {}),
      text: r.chat ?? (r.activity !== null ? this.activityText(r.activity) ?? "" : this.taskText(r.task)) };
  }
  private taskText(task: number) {
    const row = this.row(task);
    return row.text ?? row.brief;
  }
  /** Record a human-originated wake until delivered. One per (target, task):
   *  a later wake keeps the newest revision and merges the reasons. */
  oweWake(author: Principal, wake: Wake) {
    return this.db.transaction(() => {
      const prior = this.db.query<{ revision: number; reasons: string; delivered: number }, [string, number]>(
        "SELECT revision, reasons, delivered FROM task_wakes WHERE target=? AND task=?").get(wake.target, wake.task);
      const reasons = prior && !prior.delivered ? [...new Set([...prior.reasons.split(","), wake.reason])].join(",") : wake.reason;
      const revision = Math.max(wake.revision, prior && !prior.delivered ? prior.revision : 0);
      this.db.run(`INSERT INTO task_wakes(target,task,revision,reasons,author,delivered) VALUES(?,?,?,?,?,0)
        ON CONFLICT(target,task) DO UPDATE SET revision=excluded.revision, reasons=excluded.reasons, author=excluded.author, delivered=0`,
        [wake.target, wake.task, revision, reasons, JSON.stringify(clean(author))]);
    }).immediate();
  }
  owedWakes() {
    return this.db.query<{ target: string; task: number; revision: number; reasons: string; author: string }, []>(
      "SELECT target, task, revision, reasons, author FROM task_wakes WHERE delivered=0 ORDER BY task, target LIMIT 200").all()
      .map((w) => ({ ...w, author: JSON.parse(w.author) as Principal }));
  }
  /** Settle a wake unless a newer revision superseded it meanwhile. */
  wakeDelivered(target: string, task: number, revision: number) {
    this.db.run("UPDATE task_wakes SET delivered=1 WHERE target=? AND task=? AND revision=?", [target, task, revision]);
  }
  /** The body an activity carries; a creation carries the task's request text. */
  /** What an entry says. With a reader, null where it is not theirs to read (historyFor). */
  activityText(activity: number, reader?: string) {
    const row = this.db.query<ActivityRow & { request: string | null }, [number]>(
      "SELECT a.*, t.text AS request FROM task_activity a JOIN tasks t ON t.id=a.task WHERE a.id=?").get(activity);
    if (row && reader !== undefined && !this.historyFor([this.activity(row)], reader).length) return null;
    return row ? row.text ?? (row.kind === "created" ? row.request : null) : null;
  }
  activityRevision(activity: number) {
    return this.db.query<{ revision: number }, [number]>("SELECT revision FROM task_activity WHERE id=?").get(activity)?.revision ?? null;
  }
  /** Activity since a revision, for a worker reading the latest on wake. */
  since(id: number, revision: number) {
    return this.db.query<ActivityRow, [number, number]>("SELECT * FROM task_activity WHERE task=? AND revision>? ORDER BY id")
      .all(id, revision).map((a) => this.activity(a));
  }
}
