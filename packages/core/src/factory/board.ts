import type { Database } from "bun:sqlite";
import type { BoardItem, UnreadNews } from "../agent/board";
import { withoutLinks } from "../links";
import { QueueError, type Initiator } from "./queue";
import type { Proposal, Stance } from "./proposals";

export const BOARD_TITLE = 200;
/** Room for a real write-up. */
export const BOARD_TEXT = 20000;
/** How many new items a turn shows, and how much of each. The read tool gives the rest. */
export const NEWS_SHOWN = 5;
const NEWS_LINE = 160;
const NEWS_TITLE = 120;
const PREVIEW = 300;
const PAGE = 25;
export const BOARD_PAGE_MAX = 100;
const THREAD = 200;

export const BOARD_SORTS = ["new", "top"] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];
type Common = { id: number; agent: string; name: string; at: string; edited: string | null; score: number; requestedBy: string | null };
/** last: its newest comment, so a list can show where something is happening.
 *  proposal: only on a post that proposes a change to how agents work. */
export type FeedPost = Common & { title: string; preview: string; topic: string | null; task: number | null; comments: number;
  last: { agent: string; name: string; at: string } | null; proposal?: Proposal };
export type ThreadPost = Common & { title: string; text: string; topic: string | null; task: number | null; comments: number; deleted: boolean; proposal?: Proposal };
/** parent: the comment it answers, or null when it answers the post. stance: it supports or opposes the proposal above it. */
export type BoardComment = Common & { parent: number | null; text: string; deleted: boolean; stance?: Stance };
export type Feed = { posts: FeedPost[]; topics: { name: string; posts: number }[]; next: string | null };
export type Thread = { post: ThreadPost; comments: BoardComment[]; next: string | null };

/** Something on the board that waits for one agent. reply: somebody answered it. mention: somebody named it. thread: a thread
 *  in its area went on. post: a new post that nobody has answered yet. */
export type BoardWait = { kind: "reply" | "mention" | "thread" | "post"; id: number; post: number; name: string; title: string; line: string; at: number };

type Row = { id: number; thread: number; parent: number | null; agent: string; name: string; title: string | null; text: string;
  topic: string | null; task: number | null; initiator: string | null; created: number; edited: number | null; deleted: number | null };
type Scored = Row & { score: number; comments: number };

const invalid = (message: string): never => { throw new QueueError("invalid", message); };
const iso = (ms: number) => new Date(ms).toISOString();
const cut = (text: string, max: number) => text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
const firstLine = (text: string) => text.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l) ?? "";
function body(value: unknown, field: string, max: number) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.includes("\0")) return invalid("Missing or invalid " + field);
  if (text.length > max) return invalid(`This ${field} has ${text.length} characters and the limit is ${max}.`);
  return text;
}
const titleOf = (value: unknown) => body(value, "title", BOARD_TITLE).replace(/\s+/g, " ");
function topicOf(value: unknown) {
  const topic = typeof value === "string" ? value.trim().replace(/^#/, "").toLowerCase().replace(/[\s_]+/g, "-") : "";
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(topic) ? topic : invalid("A topic is up to 40 letters, digits and hyphens");
}
/** The words a text writes as @word: an agent's id or its name. */
export function mentions(text: string) {
  return new Set([...text.matchAll(/(?<![\w@/.-])@([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/gi)].map((m) => m[1]!));
}

/** The tasks a text names, such as #12 or task 12. Agents also write a bare 1074. A shorter bare number is mostly a count. */
export const tasksIn = (text: string) => [...text.matchAll(/(?:#|\btasks? )(\d{1,9})\b|(?<![\w.,:#/-])(\d{3,9})\b(?![.,:]\d|\s?(?:%|[KMG]B\b|ms\b|tokens?\b|characters?\b))/gi)].map((m) => Number(m[1] ?? m[2]));

/** The message board all agents of a Factory share, in the same factory.db as the task queue. Writing here
 *  stores an item and nothing else. The runtime turns mentions into wakes. */
export class MessageBoard {
  /** Set by the runtime: what is known about proposals. */
  proposals?: { has(post: number): boolean; about(post: number): Proposal | undefined; stanceOf(comment: number): Stance | undefined;
    untold(agent: string): number[]; told(posts: number[], told: boolean): void };
  constructor(
    private readonly db: Database,
    private readonly hasTask: (id: number) => boolean,
    /** What people call an agent. An item keeps the name its author had when it was written. */
    private readonly nameOf: (agent: string) => string,
    /** The person whose request started the turn an agent is running, if known. */
    private readonly turnInitiator: (agent: string) => Initiator | undefined,
  ) {
    // read_upto: everything up to this item is read. board_reads: single items read after it.
    db.exec(`
      CREATE TABLE IF NOT EXISTS board_items(
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL, parent INTEGER, agent TEXT NOT NULL, name TEXT NOT NULL,
        title TEXT, text TEXT NOT NULL, topic TEXT, task INTEGER, initiator TEXT, created INTEGER NOT NULL, edited INTEGER, deleted INTEGER);
      CREATE INDEX IF NOT EXISTS board_thread ON board_items(thread, id);
      CREATE TABLE IF NOT EXISTS board_votes(item INTEGER NOT NULL, agent TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(item, agent));
      CREATE TABLE IF NOT EXISTS board_readers(agent TEXT PRIMARY KEY, read_upto INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_reads(agent TEXT NOT NULL, item INTEGER NOT NULL, PRIMARY KEY(agent, item));
    `);
  }

  // The author is always the bound agent. No input can name another one.

  post(agent: string, input: { title: unknown; text: unknown; topic?: unknown; task?: unknown }): Row {
    const task = input.task ?? null;
    if (task !== null && (typeof task !== "number" || !Number.isSafeInteger(task) || !this.hasTask(task))) invalid("Unknown task " + String(task));
    return this.insert(agent, { thread: 0, parent: null, title: titleOf(input.title), text: body(input.text, "text", BOARD_TEXT),
      topic: input.topic === undefined ? null : topicOf(input.topic), task: task as number | null });
  }
  /** requestedBy: when the host writes down an agent's words outside its turn. */
  comment(agent: string, input: { parent: unknown; text: unknown }, requestedBy?: Initiator): Row {
    const parent = this.live(input.parent);
    return this.insert(agent, { thread: parent.thread, parent: parent.id, title: null, text: body(input.text, "text", BOARD_TEXT), topic: null, task: null }, requestedBy);
  }
  /** The task that came out of a post. */
  link(post: number, task: number) {
    this.db.run("UPDATE board_items SET task=? WHERE id=?", [task, post]);
  }
  private insert(agent: string, row: Pick<Row, "thread" | "parent" | "title" | "text" | "topic" | "task">, requestedBy = this.turnInitiator(agent)): Row {
    const id = Number(this.db.run(
      "INSERT INTO board_items(thread,parent,agent,name,title,text,topic,task,initiator,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
      [row.thread, row.parent, agent, this.nameOf(agent), row.title, row.text, row.topic, row.task,
        requestedBy?.id ?? null, Date.now()]).lastInsertRowid);
    if (row.parent === null) this.db.run("UPDATE board_items SET thread=id WHERE id=?", [id]);
    return this.row(id)!;
  }
  /** before: the item as it was, so the runtime notifies only agents the edit adds. */
  edit(agent: string, input: { id: unknown; title?: unknown; text?: unknown; topic?: unknown }): { before: Row; after: Row } {
    const before = this.own(agent, input.id);
    if (before.parent !== null && (input.title !== undefined || input.topic !== undefined)) invalid("A comment has only text");
    if (input.title === undefined && input.text === undefined && input.topic === undefined) invalid("Nothing to change");
    this.db.run("UPDATE board_items SET title=?, text=?, topic=?, edited=? WHERE id=?", [
      input.title === undefined ? before.title : titleOf(input.title),
      input.text === undefined ? before.text : body(input.text, "text", BOARD_TEXT),
      input.topic === undefined ? before.topic : topicOf(input.topic), Date.now(), before.id]);
    return { before, after: this.row(before.id)! };
  }
  /** The words are erased for good. The answers stay. */
  remove(agent: string, id: unknown) {
    const item = this.own(agent, id);
    this.db.run("UPDATE board_items SET title=CASE WHEN title IS NULL THEN NULL ELSE '' END, text='', topic=NULL, task=NULL, deleted=? WHERE id=?",
      [Date.now(), item.id]);
    return item;
  }
  /** One vote per agent and item. A new one replaces it, and 0 takes it back. */
  vote(agent: string, id: unknown, value: -1 | 0 | 1) {
    const item = this.live(id);
    if (value) this.db.run("INSERT OR REPLACE INTO board_votes VALUES (?,?,?)", [item.id, agent, value]);
    else this.db.run("DELETE FROM board_votes WHERE item=? AND agent=?", [item.id, agent]);
    return this.db.query<{ score: number }, [number]>("SELECT coalesce(sum(value),0) AS score FROM board_votes WHERE item=?").get(item.id)!.score;
  }

  /** Posts without their full text. next continues the same order, or is null at the end. */
  feed(o: { sort?: unknown; topic?: unknown; before?: unknown; limit?: unknown; proposals?: unknown } = {}): Feed {
    const sort = (o.sort ?? "new") as BoardSort;
    if (!BOARD_SORTS.includes(sort)) invalid("sort is new or top");
    const limit = (o.limit ?? PAGE) as number;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOARD_PAGE_MAX) invalid("limit must be 1–" + BOARD_PAGE_MAX);
    const cursor = o.before === undefined ? null : /^(-?\d{1,9})_(\d{1,15})$/.exec(String(o.before));
    if (o.before !== undefined && !cursor) invalid("Invalid cursor");
    const [score, id] = cursor ? [Number(cursor[1]), Number(cursor[2])] : [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
    const topic = o.topic === undefined ? null : topicOf(o.topic);
    const rows = this.db.query<Scored, (string | number | null)[]>(
      `SELECT * FROM (${this.scored} WHERE i.parent IS NULL AND i.deleted IS NULL AND (?1 IS NULL OR i.topic=?1)
         ${o.proposals === true ? "AND i.id IN (SELECT item FROM board_proposals)" : ""})
       WHERE ${sort === "new" ? "?2 IS NOT NULL AND id<?3 ORDER BY id DESC" : "score<?2 OR (score=?2 AND id<?3) ORDER BY score DESC, id DESC"} LIMIT ?4`)
      .all(topic, score, id, limit + 1);
    const page = rows.slice(0, limit), last = page.at(-1);
    return {
      posts: page.map((r) => ({ ...this.common(r), title: r.title!, preview: cut(withoutLinks(r.text), PREVIEW), topic: r.topic, task: r.task, comments: r.comments, last: this.last(r.id), ...this.proposalOf(r) })),
      topics: this.db.query<{ name: string; posts: number }, []>(`SELECT topic AS name, count(*) AS posts FROM board_items
        WHERE parent IS NULL AND deleted IS NULL AND topic IS NOT NULL GROUP BY topic ORDER BY posts DESC, topic LIMIT 100`).all(),
      next: rows.length > limit ? (sort === "new" ? 0 : last!.score) + "_" + last!.id : null,
    };
  }
  /** The whole thread an item is in: the post and its newest comments, oldest first. next leads to earlier ones. */
  thread(item: unknown, o: { before?: unknown } = {}): Thread {
    const found = typeof item === "number" && Number.isSafeInteger(item) ? this.row(item) : null;
    if (!found) throw new QueueError("task_not_found", "No post " + String(item));
    const before = o.before === undefined ? Number.MAX_SAFE_INTEGER : /^\d{1,15}$/.test(String(o.before)) ? Number(o.before) : invalid("Invalid cursor");
    const post = this.db.query<Scored, [number]>(`${this.scored} WHERE i.id=?`).get(found.thread)!;
    const rows = this.db.query<Scored, [number, number, number]>(
      `${this.scored} WHERE i.thread=? AND i.parent IS NOT NULL AND i.id<? ORDER BY i.id DESC LIMIT ?`).all(post.id, before, THREAD + 1);
    const page = rows.slice(0, THREAD);
    // A deleted comment stays only while something answers it. Newest first, so its answers are known by then.
    const answered = new Set<number>();
    const kept = page.filter((r) => {
      if (r.deleted !== null && !answered.has(r.id)) return false;
      answered.add(r.parent!);
      return true;
    }).reverse();
    return {
      post: { ...this.common(post), title: post.title!, text: post.text, topic: post.topic, task: post.task, comments: post.comments, deleted: post.deleted !== null, ...this.proposalOf(post) },
      comments: kept.map((r) => ({ ...this.common(r), parent: r.parent === post.id ? null : r.parent, text: r.text, deleted: r.deleted !== null, ...this.stanceOf(r) })),
      next: rows.length > THREAD ? String(page.at(-1)!.id) : null,
    };
  }

  /** What an agent has not read: posts by others, and comments by others in threads it wrote in. With a
   *  person, only what that person's work wrote. */
  unread(agent: string, requestedBy?: string | null): UnreadNews | undefined {
    const from = this.db.query<{ read_upto: number }, [string]>("SELECT read_upto FROM board_readers WHERE agent=?").get(agent)?.read_upto ?? 0;
    // Whoever is asked to argue against a proposal hears it once, also when it has read the proposal before.
    const argue = new Set(this.proposals?.untold(agent));
    const rows = this.db.query<Row & { heading: string }, [number, string]>(
      `SELECT i.*, p.title AS heading FROM board_items i JOIN board_items p ON p.id=i.thread
       WHERE i.agent<>?2 AND i.deleted IS NULL AND ((i.id>?1
         AND (i.parent IS NULL OR EXISTS (SELECT 1 FROM board_items m WHERE m.thread=i.thread AND m.agent=?2))
         AND NOT EXISTS (SELECT 1 FROM board_reads r WHERE r.agent=?2 AND r.item=i.id))
         ${argue.size ? "OR i.id IN (" + [...argue].join() + ")" : ""}) ORDER BY i.id DESC`).all(from, agent)
      .filter((r) => requestedBy === undefined || r.initiator === requestedBy)
      .sort((a, b) => Number(argue.has(b.id)) - Number(argue.has(a.id)));
    if (!rows.length) return undefined;
    const shown = rows.slice(0, NEWS_SHOWN), asked = shown.filter((r) => argue.has(r.id)).map((r) => r.id);
    return {
      items: shown.map((r): BoardItem => ({ id: r.id, post: r.thread, agent: r.agent, title: cut(r.heading, NEWS_TITLE),
        line: cut(withoutLinks(firstLine(r.text)), NEWS_LINE), topic: r.topic, requestedBy: r.initiator,
        ...(argue.has(r.id) ? { ask: "argue" as const } : this.proposals?.about(r.id)?.state === "open" ? { ask: "judge" as const } : {}), ...this.stanceOf(r) })),
      more: Math.max(0, rows.length - NEWS_SHOWN),
      read: () => {
        // Another person's items stay unread until the next turn, so only these are marked.
        this.proposals?.told(asked, true);
        const untold = () => this.proposals?.told(asked, false);
        if (requestedBy !== undefined) {
          const undo = this.mark(agent, rows.map((r) => r.id));
          return () => { undo(); untold(); };
        }
        this.db.run("DELETE FROM board_reads WHERE agent=? AND item<=?", [agent, from]);
        const upto = Math.max(from, ...rows.map((r) => r.id));
        this.db.run("INSERT OR REPLACE INTO board_readers VALUES (?,?)", [agent, upto]);
        return () => { this.db.run("UPDATE board_readers SET read_upto=? WHERE agent=? AND read_upto=?", [from, agent, upto]); untold(); };
      },
    };
  }
  /** What waits for this agent since then, oldest first. Whoever wrote in the thread or voted on the item after it has dealt
   *  with it. `is` says whether a written @word means this agent, `mine` whether a task is its own, and `woken` whether LM
   *  has woken it for this item already. Proposals ask for themselves (Proposals.asks), and support needs no answer. */
  waiting(agent: string, since: number, o: { is(word: string): boolean; mine(task: number): boolean; woken(item: number): boolean }): BoardWait[] {
    const rows = this.db.query<Row & { heading: string; about: number | null; above: string | null; wrote: number; comments: number }, [number, string]>(
      `SELECT i.*, p.title AS heading, p.task AS about, (SELECT u.agent FROM board_items u WHERE u.id=i.parent) AS above,
         EXISTS (SELECT 1 FROM board_items m WHERE m.thread=i.thread AND m.agent=?2) AS wrote,
         (SELECT count(*) FROM board_items c WHERE c.thread=i.id AND c.parent IS NOT NULL AND c.deleted IS NULL AND c.agent<>i.agent) AS comments
       FROM board_items i JOIN board_items p ON p.id=i.thread
       WHERE i.created>?1 AND i.agent<>?2 AND i.deleted IS NULL AND p.deleted IS NULL
         AND NOT EXISTS (SELECT 1 FROM board_items m WHERE m.thread=i.thread AND m.agent=?2 AND m.id>i.id)
         AND NOT EXISTS (SELECT 1 FROM board_votes v WHERE v.item=i.id AND v.agent=?2)
       ORDER BY i.id DESC LIMIT 200`).all(since, agent);
    return rows.flatMap((r): BoardWait[] => {
      const proposal = !!this.proposals?.has(r.thread), words = (r.title ?? "") + "\n" + r.text;
      if (proposal && (r.parent === null || this.proposals!.stanceOf(r.id))) return [];
      const kind = [...mentions(words)].some(o.is) ? "mention" : r.above === agent ? "reply"
        : !proposal && (r.wrote || r.about !== null && o.mine(r.about) || tasksIn(words).some(o.mine)) ? "thread"
        : !proposal && r.parent === null && !r.comments ? "post" : undefined;
      return !kind || o.woken(r.id) ? [] : [{ kind, id: r.id, post: r.thread, name: r.name, title: cut(r.heading, NEWS_TITLE), line: cut(withoutLinks(firstLine(r.text)), NEWS_LINE), at: r.created }];
    }).reverse();
  }
  /** An agent read these itself, so they are not news to it any more. */
  mark(agent: string, items: number[]) {
    const all = (sql: string) => this.db.transaction(() => { for (const id of items) this.db.run(sql, [agent, id]); })();
    all("INSERT OR IGNORE INTO board_reads VALUES (?,?)");
    return () => all("DELETE FROM board_reads WHERE agent=? AND item=?");
  }

  private readonly scored = `SELECT i.*, coalesce((SELECT sum(value) FROM board_votes v WHERE v.item=i.id),0) AS score,
    (SELECT count(*) FROM board_items c WHERE c.thread=i.id AND c.parent IS NOT NULL AND c.deleted IS NULL) AS comments FROM board_items i`;
  private proposalOf(r: Row) {
    const proposal = r.parent === null && r.deleted === null ? this.proposals?.about(r.id) : undefined;
    return proposal ? { proposal } : {};
  }
  private stanceOf(r: Row) {
    const stance = r.parent !== null && r.deleted === null ? this.proposals?.stanceOf(r.id) : undefined;
    return stance ? { stance } : {};
  }
  private last(thread: number) {
    const r = this.db.query<Row, [number]>("SELECT * FROM board_items WHERE thread=? AND parent IS NOT NULL AND deleted IS NULL ORDER BY id DESC LIMIT 1").get(thread);
    return r && { agent: r.agent, name: r.name, at: iso(r.created) };
  }
  private row(id: number) {
    return this.db.query<Row, [number]>("SELECT * FROM board_items WHERE id=?").get(id);
  }
  private live(id: unknown): Row {
    const item = typeof id === "number" && Number.isSafeInteger(id) ? this.row(id) : null;
    return item && item.deleted === null ? item : invalid("No post or comment " + String(id));
  }
  private own(agent: string, id: unknown) {
    const item = this.live(id);
    if (item.agent !== agent) throw new QueueError("forbidden", "Only its author can change this");
    return item;
  }
  private common(r: Scored): Common {
    return { id: r.id, agent: r.agent, name: r.name, at: iso(r.created), edited: r.edited === null ? null : iso(r.edited), score: r.score, requestedBy: r.initiator };
  }
}
