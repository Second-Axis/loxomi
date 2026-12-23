import type { Database } from "bun:sqlite";
import type { Principal } from "../types";
import type { FileRef } from "../agent/files";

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
/** Filters shared by the open list and the closed history. */
type TaskFilter = { assignee?: string | null; tag?: string; involving?: string; viewer?: TaskViewer };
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
};
/** Who is reading. Members see only what the host computes for them. */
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
};
export type TaskDetail = {
  version: 1;
  task: TaskSummary;
  request: { text: string; author: Principal; at: string; source: TaskSource };
  activity: TaskActivity[];
  result: { text: string; at: string; author: Principal } | null;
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
export type Initiator = { kind: "user"; id: string };

type Row = {
  id: number; issuer: string; worker: string; state: string; brief: string;
  status: string | null; title: string | null; urgency: string | null; tags: string | null;
  requester: string | null; author: string | null; participants: string | null; result: string | null;
  result_by: string | null; result_at: number | null; needs_owner: number | null; revision: number | null;
  source: string | null; created: number | null; updated: number | null; text: string | null;
  visibility: string | null; watchers: string | null;
  initiator?: string | null; initiator_factory?: string | null;
  title_source?: string | null; blocker?: string | null; waiting_for?: string | null;
};
type ActivityRow = {
  id: number; task: number; revision: number; actor: string; kind: string; text: string | null; data: string | null; created: number;
};

/** Typed note code on a task held because its initiator cannot be proven. */
export const UNATTRIBUTED = "initiator_unattributed";
/** Note code: a Queue wake was not read by its worker after one retry. */
export const WAKE_UNREAD = "wake_unread";

export class QueueError extends Error {
  constructor(readonly code: "invalid" | "task_not_found" | "conflict" | "forbidden", message: string) {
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
  const line = body?.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l);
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
  constructor(
    private readonly db: Database,
    private readonly isAgent: (id: string) => boolean,
    /** This host's Factory id, stored next to every initiator. */
    private readonly factory: string | null = null,
    /** The initiator of the turn an agent is delivering right now, if any. */
    private readonly turnInitiator: (agent: string) => Initiator | undefined = () => undefined,
    /** A coordinator agent of this Factory (no manager: reportsTo null). */
    private readonly isCoordinator: (agent: string) => boolean = () => false,
  ) {
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all().map((c) => c.name));
    const add: [string, string][] = [
      ["status", "TEXT"], ["title", "TEXT"], ["urgency", "TEXT"], ["tags", "TEXT"], ["requester", "TEXT"],
      ["author", "TEXT"], ["participants", "TEXT"], ["result", "TEXT"], ["result_by", "TEXT"], ["result_at", "INTEGER"],
      ["needs_owner", "INTEGER"], ["revision", "INTEGER"], ["source", "TEXT"], ["created", "INTEGER"],
      ["updated", "INTEGER"], ["text", "TEXT"], ["visibility", "TEXT"], ["watchers", "TEXT"],
      ["initiator", "TEXT"], ["initiator_factory", "TEXT"], ["title_source", "TEXT"], ["blocker", "TEXT"], ["waiting_for", "TEXT"],
    ];
    db.transaction(() => {
      for (const [name, type] of add) if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_activity(
          id INTEGER PRIMARY KEY, task INTEGER NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL,
          kind TEXT NOT NULL, text TEXT, data TEXT, created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS task_activity_task ON task_activity(task,id);
        CREATE TABLE IF NOT EXISTS task_links(task INTEGER NOT NULL, other INTEGER NOT NULL, kind TEXT NOT NULL,
          PRIMARY KEY(task, other));
        CREATE TABLE IF NOT EXISTS task_requests(actor TEXT NOT NULL, request TEXT NOT NULL, task INTEGER NOT NULL,
          activity INTEGER, digest TEXT NOT NULL, PRIMARY KEY(actor, request));
        CREATE TABLE IF NOT EXISTS task_deliveries(task INTEGER PRIMARY KEY, target TEXT NOT NULL,
          author TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, updated);
        CREATE TABLE IF NOT EXISTS task_wakes(target TEXT NOT NULL, task INTEGER NOT NULL, revision INTEGER NOT NULL,
          reasons TEXT NOT NULL, author TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(target, task));
      `);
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
      needsOwner: !!row.needs_owner,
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
  get(id: number) {
    return this.summary(this.row(id));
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
  // Member visibility: requester/author, a watcher through their own create or
  // comment, shared with the team, or (admins) requested by a non-owner human.
  private visibleSql(viewer: TaskViewer): [string, string[]] {
    if (viewer.owner) return ["1", []];
    const key = "user:" + viewer.id;
    const own = `((json_extract(requester,'$.kind')='user' AND json_extract(requester,'$.id')=?)
      OR (json_extract(author,'$.kind')='user' AND json_extract(author,'$.id')=?)
      OR EXISTS (SELECT 1 FROM json_each(coalesce(tasks.watchers,'[]')) WHERE value=?) OR visibility='team'`;
    if (!viewer.admin) return [own + ")", [viewer.id, viewer.id, key]];
    return [own + ` OR (json_extract(requester,'$.kind')='user' AND json_extract(requester,'$.id')<>?))`,
      [viewer.id, viewer.id, key, viewer.ownerId]];
  }
  /** Every open task, oldest first. */
  openTasks(): TaskSummary[] {
    return this.db.query<{ id: number }, []>(`SELECT id FROM tasks WHERE status IN ${OPEN} ORDER BY id`).all().map((r) => this.get(r.id));
  }
  canSee(id: number, viewer: TaskViewer) {
    if (viewer.owner) return !!this.db.query("SELECT 1 FROM tasks WHERE id=?").get(id);
    const [sql, args] = this.visibleSql(viewer);
    return !!this.db.query<{ x: number }, (string | number)[]>(`SELECT 1 AS x FROM tasks WHERE id=? AND ${sql}`).get(id, ...args);
  }
  /**
   * Exact open-task workload for one assignee, read from the task records.
   * Each task ID counts once, under its Queue status. Done and cancelled
   * tasks, conversation threads, messages, notices, retries and wakes are
   * never counted. `inProgress` means accepted or in progress, not
   * executing right now. Agent callers see the whole Queue by contract, so
   * this is complete; human viewers use list() with their own scope.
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

  /** Shared filters. Member visibility is part of the WHERE clause, so it
   *  applies before any LIMIT and a member page is never short. */
  private filterSql(filter: TaskFilter, where: string[], args: (string | number)[]) {
    if (filter.viewer && !filter.viewer.owner) {
      const [sql, a] = this.visibleSql(filter.viewer);
      where.push(sql);
      args.push(...a);
    }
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
  /** Compact privileged view for instructions: ids and enums only, no peer text. */
  /** Turn snapshot. Conversation tasks stay in the Queue under their tag but
   *  are not work, so they are left out of prompts. */
  snapshot(agent: string, limit = 30) {
    return this.list({ involving: agent, limit: limit * 4 }).filter((t) => !t.tags.includes("conversation")).slice(0, limit).map((t) => [t.id, t.revision, t.status, t.urgency, t.assignee, principalKey(t.requester), t.needsOwner ? 1 : 0]);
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
  }): Change {
    const body = text(input.text, "request");
    // An explicit title is one line, capped at 120 characters.
    const explicit = input.title !== undefined && input.title !== null;
    const title = explicit ? cap(text(input.title, "title", 200).replace(/\s+/g, " ").trim(), 120) : titleOf(body);
    const assignee = this.checkAgent(input.assignee as string | null | undefined, "assignee");
    const urgency = input.urgency === undefined ? "normal" : choice(input.urgency, URGENCIES, "urgency");
    const tags = input.tags === undefined ? [] : tagList(input.tags);
    const parent = input.parent === undefined || input.parent === null ? null : this.row(Number(input.parent)).id;
    const related = input.related === undefined ? [] : Array.isArray(input.related)
      ? input.related.map((r) => this.row(Number(r)).id) : fail("invalid", "Expected related task ids");
    const digest = JSON.stringify([body, title, assignee, urgency, tags, parent, related]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return prior;
      const now = Date.now();
      const requester = clean(actor);
      const issuer = actor.kind === "agent" ? actor.id : principalKey(actor);
      const id = input.legacyId ?? Number(this.db.run(
        "INSERT INTO events(sender,recipient,kind,text) VALUES(?, '', 'task.created', ?)", [issuer, "task reserved"]).lastInsertRowid);
      const participants = this.join([], actor.kind === "agent" ? actor.id : null, assignee);
      // Set once at creation, never changed: a human creator is the
      // initiator; an agent inherits the turn it is delivering, else the
      // parent task's initiator.
      const initiator: Initiator | null = actor.kind === "user" ? { kind: "user", id: actor.id }
        : this.turnInitiator(actor.id) ?? (parent !== null ? this.initiatorOf(parent)?.initiator : undefined) ?? null;
      if (input.legacyId === undefined)
        this.db.run("INSERT INTO tasks(id,issuer,worker,state,brief) VALUES(?,?,?,'queued',?)", [id, issuer, assignee ?? "", body]);
      this.db.run(
        `UPDATE tasks SET status='queued', title=?, title_source=?, urgency=?, tags=?, requester=?, author=?, participants=?, needs_owner=0,
         revision=1, source=?, created=?, updated=?, text=?, visibility='private', watchers=?,
         initiator=?, initiator_factory=? WHERE id=?`,
        [title, explicit ? "explicit" : "derived", urgency, JSON.stringify(tags), JSON.stringify(requester), JSON.stringify(requester),
          JSON.stringify(participants), input.source, now, now, body,
          JSON.stringify(actor.kind === "user" ? [principalKey(actor)] : []),
          initiator ? JSON.stringify(initiator) : null, initiator ? this.factory : null, id],
      );
      if (parent !== null) this.db.run("INSERT OR IGNORE INTO task_links VALUES(?,?,'parent')", [id, parent]);
      for (const r of related) if (r !== id) this.db.run("INSERT OR IGNORE INTO task_links VALUES(?,?,'related')", [id, r]);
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
      const wakes = assignee && !input.deliver && !(actor.kind === "agent" && actor.id === assignee)
        ? [{ target: assignee, task: id, revision: 1, reason: "assigned" }] : [];
      return { task: this.get(id), revision: 1, wakes, replay: false, activity };
    }).immediate();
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
      [JSON.stringify({ kind: "user", id: initiator.id }), factory, id]).changes === 1;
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
  /** A Queue wake whose read or turn failed again after its one retry: a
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
        this.db.run("UPDATE tasks SET status='queued', state=?, needs_owner=0, blocker=NULL, waiting_for=NULL WHERE id=?", [legacyOf.queued, id]);
        r = this.bump(id, clean(actor), "status", null, { from: "blocked", to: "queued" });
      } else if (row.needs_owner) {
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
      this.db.run("UPDATE tasks SET status='queued', state=?, needs_owner=0, blocker=NULL, waiting_for=NULL WHERE id=?", [legacyOf.queued, id]);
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
    return { revision, activity: this.log(id, revision, actor, kind, body, data) };
  }

  /** Durable update. Any authorized worker or Factory human may call it. */
  update(actor: Principal, id: number, input: {
    revision?: unknown; status?: unknown; assignee?: unknown; urgency?: unknown; tags?: unknown;
    needsOwner?: unknown; result?: unknown; note?: unknown; request?: string | undefined; visibility?: unknown;
    title?: unknown; parent?: unknown; related?: unknown; waitingFor?: unknown;
  }, options: { retry?: boolean } = {}): Change {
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
    const tags = input.tags === undefined ? undefined : tagList(input.tags);
    if (input.needsOwner !== undefined && typeof input.needsOwner !== "boolean") fail("invalid", "Invalid needsOwner");
    const result = input.result === undefined ? undefined : text(input.result, "result");
    const note = input.note === undefined ? undefined : text(input.note, "note");
    const visibility = input.visibility === undefined ? undefined : choice(input.visibility, ["private", "team"] as const, "visibility");
    if (input.revision !== undefined && (typeof input.revision !== "number" || !Number.isSafeInteger(input.revision)))
      fail("invalid", "Invalid revision");
    const digest = JSON.stringify([id, status, assignee, urgency, tags, input.needsOwner, result, note, visibility,
      ...(title !== undefined ? [title] : []), ...(parent !== undefined || related !== undefined ? [{ parent, related }] : []),
      ...(waitingFor !== undefined ? [{ waitingFor }] : [])]);
    return this.db.transaction(() => {
      const prior = this.replay(actor, input.request, digest);
      if (prior) return prior;
      const row = this.row(id);
      const current = this.summary(row);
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
      let revision = current.revision;
      let first: number | null = null;
      const step = (kind: string, body: string | null, data: Record<string, unknown> = {}) => {
        const r = this.bump(id, actor, kind, body, data);
        revision = r.revision;
        first ??= r.activity;
      };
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
        step("assigned", null, { from: current.assignee, to: assignee });
        wake(assignee, "assigned");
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
        wake(assignee === undefined ? current.assignee : assignee, "assigned");
      }
      if (note !== undefined) step("note", note);
      if (result !== undefined && !this.repeatsResult(id, actor, result)) {
        this.db.run("UPDATE tasks SET result=?, result_by=?, result_at=? WHERE id=?", [result, JSON.stringify(clean(actor)), Date.now(), id]);
        step("result", result);
        wake(requesterAgent, "result");
      }
      if (status !== undefined && status !== current.status) {
        this.db.run("UPDATE tasks SET status=?, state=?, needs_owner=0, blocker=?, waiting_for=NULL WHERE id=?",
          [status, legacyOf[status], HOLDING(status) ? blockerOf(note ?? result) : null, id]);
        step("status", null, { from: current.status, to: status });
        if (["blocked", "in_review", "done", "cancelled"].includes(status)) wake(requesterAgent, status);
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
      if (input.needsOwner !== undefined && input.needsOwner !== current.needsOwner) {
        this.db.run("UPDATE tasks SET needs_owner=? WHERE id=?", [input.needsOwner ? 1 : 0, id]);
        step("needs_owner", null, { to: input.needsOwner ? "true" : "false" });
      }
      participants = this.join(participants, actorAgent);
      this.db.run("UPDATE tasks SET participants=? WHERE id=?", [JSON.stringify(participants), id]);
      this.remember(actor, input.request, digest, id, first);
      return {
        task: this.get(id), revision, replay: false, ...(first !== null ? { activity: first } : {}),
        wakes: [...wakes].map(([target, reason]) => ({ target, task: id, revision, reason })),
      };
    }).immediate();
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
    if (actor.kind === "user") return true;
    if (actor.kind !== "agent") return false;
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
        .map((target) => ({ target, task: id, revision, reason: kind }));
      return { task: this.get(id), revision, wakes, replay: false, activity };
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

  legacyAssigned(id: number, issuer: string, worker: string, brief: string, title?: string) {
    this.create({ kind: "agent", id: issuer }, { text: brief, title, assignee: worker, source: "agent", legacyId: id });
  }
  legacyUpdated(id: number, actor: string, state: "accepted" | "blocked" | "completed" | "cancelled", body: string) {
    const status = statusOf[state];
    const a: Principal = { kind: "agent", id: actor };
    this.db.run("UPDATE tasks SET status=?, needs_owner=0, blocker=?, waiting_for=NULL WHERE id=?", [status, HOLDING(status) ? blockerOf(body) : null, id]);
    const repeated = state === "completed" && this.repeatsResult(id, a, body);
    this.bump(id, a, "status", null, { from: null, to: status });
    if (repeated) return this.get(id).revision;
    if (state === "completed") {
      this.db.run("UPDATE tasks SET result=?, result_by=?, result_at=? WHERE id=?", [body, JSON.stringify(a), Date.now(), id]);
      this.bump(id, a, "result", body);
    } else this.bump(id, a, "note", body);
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
  activityText(activity: number) {
    const row = this.db.query<{ text: string | null; kind: string; request: string | null }, [number]>(
      "SELECT a.text, a.kind, t.text AS request FROM task_activity a JOIN tasks t ON t.id=a.task WHERE a.id=?").get(activity);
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
