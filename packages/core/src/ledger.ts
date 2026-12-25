// The session ledger: append-only event tree in SQLite (DESIGN.md §4).
// Events are immutable; every event carries an author; branching is a new
// child of an older node; the "active leaf" is a per-session pointer.

import type { Database } from "bun:sqlite";
import type { LedgerEvent, NewEvent, Principal } from "./types";
import { makeIdGen, type IdGen } from "./ids";
import { openShared } from "./sqlite";

export interface LedgerOpts {
  now?: () => number;
  random?: () => number;
  /** Fired after every committed append — the live fan-out hook (server WS). */
  onAppend?: (evt: LedgerEvent) => void;
}

interface EventRow {
  id: string;
  parent_id: string | null;
  session_id: string;
  author: string;
  ts: string;
  kind: string;
  payload: string;
  stream_id: string | null;
  internal?: number | null;
  request_key?: string | null;
  audience?: string | null;
  files?: string | null;
  images?: string | null;
}

function rowToEvent(r: EventRow): LedgerEvent {
  return {
    id: r.id,
    parentId: r.parent_id,
    sessionId: r.session_id,
    author: JSON.parse(r.author) as Principal,
    ts: r.ts,
    kind: r.kind as LedgerEvent["kind"],
    payload: JSON.parse(r.payload),
    ...(r.stream_id !== null ? { streamId: r.stream_id } : {}),
    ...(r.internal === 1 ? { internal: true as const } : {}),
    ...(r.request_key ? { requestKey: r.request_key } : {}),
    ...(r.audience ? { audience: r.audience } : {}),
    ...(r.files ? { files: JSON.parse(r.files) as NonNullable<LedgerEvent["files"]> } : {}),
    ...(r.images ? { images: JSON.parse(r.images) as NonNullable<LedgerEvent["images"]> } : {}),
  };
}

/** The two calls the agent loop actually needs — satisfied by Ledger itself
 *  and by LedgerCursor, so a loop can run on the main line or on a pinned
 *  parallel stream without knowing the difference. */
export interface LedgerLike {
  append(sessionId: string, evt: NewEvent): LedgerEvent;
  branch(sessionId: string, leafId?: string): LedgerEvent[];
}

/** Kinds a person must see even inside a machine turn. */
const HUMAN_ACTIONABLE: ReadonlySet<string> = new Set([
  "approval.requested", "approval.resolved", "question.asked", "question.answered", "question.cancelled",
  "message.dropped", "ext.owner.ask", "ext.owner.ask.closed",
]);

export class Ledger {
  private db: Database;
  private ids: IdGen;
  private now: () => number;
  private onAppend: ((evt: LedgerEvent) => void) | undefined;
  /** Listeners added after construction — how a running chat session hands
   *  its stream to a server that starts up later (`/serve`). */
  private listeners = new Set<(evt: LedgerEvent) => void>();
  /** Streams running a machine turn: every event they append is internal. shown: the turn told its person something. */
  private internalTurns = new Map<string, { shown: boolean }>();

  constructor(path: string = ":memory:", opts: LedgerOpts = {}) {
    // Different workspace hosts open this file and append to it concurrently. Wait for
    // short write transactions instead of failing a newly accepted turn.
    this.db = openShared(path, (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          active_leaf TEXT
        );
        CREATE TABLE IF NOT EXISTS archived_sessions (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id)
        );
        CREATE TABLE IF NOT EXISTS owner_sessions (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id)
        );
        CREATE TABLE IF NOT EXISTS events (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES events(id),
          session_id TEXT NOT NULL REFERENCES sessions(id),
          author TEXT NOT NULL,
          ts TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          stream_id TEXT
        );
        CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
        CREATE INDEX IF NOT EXISTS events_parent ON events(parent_id);
      `);
      // Immutability at the storage layer, not just discipline:
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS events_no_update
        BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'ledger events are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS events_no_delete
        BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'ledger events are immutable'); END;
      `);
      // Databases created before parallel streams existed lack the column.
      const cols = db.query<{ name: string }, []>("PRAGMA table_info(events)").all();
      if (!cols.some((c) => c.name === "stream_id")) {
        db.exec("ALTER TABLE events ADD COLUMN stream_id TEXT");
      }
      // Machine inputs are marked structurally. Older rows read as absent.
      if (!cols.some((c) => c.name === "internal")) {
        db.exec("ALTER TABLE events ADD COLUMN internal INTEGER");
      }
      // Send identity and per-member addressing (host-only). Older rows read as absent.
      if (!cols.some((c) => c.name === "request_key")) {
        db.exec("ALTER TABLE events ADD COLUMN request_key TEXT");
      }
      if (!cols.some((c) => c.name === "audience")) {
        db.exec("ALTER TABLE events ADD COLUMN audience TEXT");
      }
      // Attached files' metadata on message.user (#1607). Older rows read as absent.
      if (!cols.some((c) => c.name === "files")) {
        db.exec("ALTER TABLE events ADD COLUMN files TEXT");
      }
      // Sent images' metadata on message.user (task 532). Older rows read as absent.
      if (!cols.some((c) => c.name === "images")) {
        db.exec("ALTER TABLE events ADD COLUMN images TEXT");
      }
    });
    this.db.exec("PRAGMA foreign_keys = ON");
    this.now = opts.now ?? Date.now;
    this.ids = makeIdGen({ now: this.now, ...(opts.random ? { random: opts.random } : {}) });
    this.onAppend = opts.onAppend;
  }

  createSession(id?: string): string {
    const sessionId = id ?? this.ids.next();
    this.db
      .query("INSERT INTO sessions (id, created_at, active_leaf) VALUES (?, ?, NULL)")
      .run(sessionId, new Date(this.now()).toISOString());
    return sessionId;
  }

  /**
   * Host-only. While a stream runs a turn whose input was internal, every
   * event appended to that stream is internal too, except approvals and
   * questions, which a person must act on, and what the host appends as
   * `shown`. A human input joining the turn ends the scope: what follows is
   * visible again.
   */
  internalTurn(sessionId: string, streamId: string | undefined, on: boolean): void {
    const key = sessionId + "\0" + (streamId ?? "");
    if (on) this.internalTurns.set(key, { shown: false });
    else this.internalTurns.delete(key);
  }
  /** Whether what this stream appends now stays out of its chat. */
  isInternalTurn(sessionId: string, streamId?: string): boolean {
    return this.internalTurns.has(sessionId + "\0" + (streamId ?? ""));
  }

  append(
    sessionId: string,
    evt: NewEvent,
    /** shown: host-only. The person whose chat this is sees the event, also in a machine turn. */
    opts: { advanceLeaf?: boolean; streamId?: string; shown?: boolean } = {},
  ): LedgerEvent {
    if (!evt.author || !evt.author.kind || !evt.author.id) {
      throw new Error("ledger: every event requires an author principal");
    }
    const session = this.db
      .query<{ active_leaf: string | null }, [string]>(
        "SELECT active_leaf FROM sessions WHERE id = ? AND id NOT IN (SELECT session_id FROM archived_sessions)",
      )
      .get(sessionId);
    if (!session) throw new Error(`ledger: unknown session ${sessionId}`);

    const parentId = evt.parentId !== undefined ? evt.parentId : session.active_leaf;
    if (parentId !== null) {
      const parent = this.db
        .query<{ session_id: string }, [string]>("SELECT session_id FROM events WHERE id = ?")
        .get(parentId);
      if (!parent) throw new Error(`ledger: unknown parent event ${parentId}`);
      if (parent.session_id !== sessionId) {
        throw new Error("ledger: parent event belongs to a different session");
      }
    }

    let internal = evt.internal === true;
    const scope = sessionId + "\0" + (opts.streamId ?? "");
    const machine = this.internalTurns.get(scope);
    if (machine && !internal) {
      if (evt.kind === "message.user") this.internalTurns.delete(scope);
      else if (opts.shown) machine.shown = true;
      // An app that shows a message of a turn waits for the end of that turn.
      else if (!HUMAN_ACTIONABLE.has(evt.kind) && !(machine.shown && evt.kind === "turn.completed")) internal = true;
    }
    const event: LedgerEvent = {
      id: this.ids.next(),
      parentId,
      sessionId,
      author: evt.author,
      ts: new Date(this.now()).toISOString(),
      kind: evt.kind,
      payload: evt.payload,
      ...(opts.streamId !== undefined ? { streamId: opts.streamId } : {}),
      ...(internal ? { internal: true as const } : {}),
      ...(evt.requestKey ? { requestKey: evt.requestKey } : {}),
      ...(evt.audience ? { audience: evt.audience } : {}),
      ...(evt.files?.length ? { files: evt.files.map(f => ({ id: f.id, name: f.name, mediaType: f.mediaType, size: f.size })) } : {}),
      ...(evt.images?.length ? { images: evt.images.map(i => ({ ...(i.id ? { id: i.id } : {}), mediaType: i.mediaType, size: i.size })) } : {}),
    };

    const insert = this.db.query(
      "INSERT INTO events (id, parent_id, session_id, author, ts, kind, payload, stream_id, internal, request_key, audience, files, images) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const setLeaf = this.db.query("UPDATE sessions SET active_leaf = ? WHERE id = ?");
    this.db.transaction(() => {
      insert.run(
        event.id,
        event.parentId,
        event.sessionId,
        JSON.stringify(event.author),
        event.ts,
        event.kind,
        JSON.stringify(event.payload ?? null),
        event.streamId ?? null,
        event.internal ? 1 : null,
        event.requestKey ?? null,
        event.audience ?? null,
        event.files ? JSON.stringify(event.files) : null,
        event.images ? JSON.stringify(event.images) : null,
      );
      // A parallel stream pins its own cursor; it must never move the main
      // conversation's leaf.
      if (opts.advanceLeaf !== false) setLeaf.run(event.id, sessionId);
    })();
    this.onAppend?.(event);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  /** Add an append listener; returns an unsubscribe. Additive to the
   *  constructor's `onAppend`, so an existing renderer keeps working. */
  subscribe(listener: (evt: LedgerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A pinned-leaf view for a parallel stream: appends chain onto the
   *  stream's own cursor (never touching the session's active leaf), and
   *  branch() reads the stream's path. Satisfies LedgerLike, so an AgentLoop
   *  runs on it unchanged. */
  cursor(sessionId: string, fromLeafId: string | null, streamId: string): LedgerCursor {
    return new LedgerCursor(this, sessionId, fromLeafId, streamId);
  }

  activeLeaf(sessionId: string): string | null {
    const row = this.db
      .query<{ active_leaf: string | null }, [string]>("SELECT active_leaf FROM sessions WHERE id = ?")
      .get(sessionId);
    if (!row) throw new Error(`ledger: unknown session ${sessionId}`);
    return row.active_leaf;
  }

  /** Move the active leaf to any existing event — the /tree navigation primitive. */
  checkout(sessionId: string, eventId: string): void {
    const evt = this.db
      .query<{ session_id: string }, [string]>("SELECT session_id FROM events WHERE id = ?")
      .get(eventId);
    if (!evt || evt.session_id !== sessionId) {
      throw new Error(`ledger: event ${eventId} not in session ${sessionId}`);
    }
    this.db.query("UPDATE sessions SET active_leaf = ? WHERE id = ?").run(eventId, sessionId);
  }

  get(eventId: string): LedgerEvent | null {
    const row = this.db.query<EventRow, [string]>("SELECT * FROM events WHERE id = ?").get(eventId);
    return row ? rowToEvent(row) : null;
  }

  /** All events of a session in insertion (id) order — the timeline projection's source. */
  events(sessionId: string, afterId?: string): LedgerEvent[] {
    const rows = afterId
      ? this.db
          .query<EventRow, [string, string]>(
            "SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id",
          )
          .all(sessionId, afterId)
      : this.db
          .query<EventRow, [string]>("SELECT * FROM events WHERE session_id = ? ORDER BY id")
          .all(sessionId);
    return rows.map(rowToEvent);
  }

  /** The newest event of one kind in a session. */
  last(sessionId: string, kind: LedgerEvent["kind"]): LedgerEvent | null {
    const row = this.db.query<EventRow, [string, string]>("SELECT * FROM events WHERE session_id = ? AND kind = ? ORDER BY id DESC LIMIT 1").get(sessionId, kind);
    return row ? rowToEvent(row) : null;
  }

  /** Root→leaf path for a leaf (default: active leaf) — the context projection's source. */
  branch(sessionId: string, leafId?: string): LedgerEvent[] {
    const leaf = leafId ?? this.activeLeaf(sessionId);
    if (leaf === null) return [];
    const out: LedgerEvent[] = [];
    let cursor: string | null = leaf;
    const q = this.db.query<EventRow, [string]>("SELECT * FROM events WHERE id = ?");
    while (cursor !== null) {
      const row = q.get(cursor);
      if (!row) throw new Error(`ledger: broken parent chain at ${cursor}`);
      const evt = rowToEvent(row);
      if (evt.sessionId !== sessionId) throw new Error("ledger: branch crossed sessions");
      out.push(evt);
      cursor = evt.parentId;
    }
    return out.reverse();
  }

  /** Retire only the given sessions from discovery and resume. Their immutable
   * event trees remain available by ID for backup and audit. */
  archiveSessions(ids: Iterable<string>): void {
    const retire = this.db.query(
      "INSERT OR IGNORE INTO archived_sessions(session_id) SELECT id FROM sessions WHERE id = ?",
    );
    this.db.transaction(() => {
      for (const id of ids) retire.run(id);
    })();
  }

  /** Whether this session was retired by archiveSessions (#1607 cleanup). */
  isArchived(sessionId: string): boolean {
    return !!this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM archived_sessions WHERE session_id = ?").get(sessionId);
  }

  /** Mark a chat as the host owner's alone. There is no way back: what was said there stays theirs, whichever agent
   *  has the chat later. The mark is with the events, so it survives a reset of the agents too. */
  keepForOwner(sessionId: string): void {
    this.db.query("INSERT OR IGNORE INTO owner_sessions(session_id) SELECT id FROM sessions WHERE id = ?").run(sessionId);
  }
  isOwners(sessionId: string): boolean {
    return !!this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM owner_sessions WHERE session_id = ?").get(sessionId);
  }
  /** Every session in which this agent has spoken, archived ones too. It reads the whole ledger. */
  sessionsOfAgent(id: string): string[] {
    return this.db.query<{ session_id: string }, [string]>(
      "SELECT DISTINCT session_id FROM events WHERE kind = 'message.agent' AND json_extract(author, '$.kind') = 'agent' AND json_extract(author, '$.id') = ?")
      .all(id).map((r) => r.session_id);
  }

  /** Active sessions, newest first — the resume picker's source. */
  sessions(): Array<{ id: string; createdAt: string; activeLeaf: string | null; events: number }> {
    return this.db
      .query<{ id: string; created_at: string; active_leaf: string | null; n: number }, []>(
        `SELECT s.id, s.created_at, s.active_leaf, COUNT(e.id) AS n
         FROM sessions s LEFT JOIN events e ON e.session_id = s.id
         WHERE NOT EXISTS (SELECT 1 FROM archived_sessions a WHERE a.session_id = s.id)
         GROUP BY s.id ORDER BY s.created_at DESC`,
      )
      .all()
      .map((r) => ({ id: r.id, createdAt: r.created_at, activeLeaf: r.active_leaf, events: r.n }));
  }

  /** Export a session as JSONL (one event per line, insertion order). */
  exportJsonl(sessionId: string): string {
    return this.events(sessionId)
      .map((e) => JSON.stringify(e))
      .join("\n");
  }

  importJsonl(jsonl: string): string {
    const lines = jsonl.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length === 0) throw new Error("ledger: empty import");
    const events = lines.map((l) => JSON.parse(l) as LedgerEvent);
    const sessionId = events[0]!.sessionId;
    this.db
      .query("INSERT OR IGNORE INTO sessions (id, created_at, active_leaf) VALUES (?, ?, NULL)")
      .run(sessionId, events[0]!.ts);
    const insert = this.db.query(
      "INSERT INTO events (id, parent_id, session_id, author, ts, kind, payload, internal, request_key, audience, files, images) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const e of events) {
        insert.run(
          e.id,
          e.parentId,
          e.sessionId,
          JSON.stringify(e.author),
          e.ts,
          e.kind,
          JSON.stringify(e.payload ?? null),
          e.internal === true ? 1 : null,
          e.requestKey ?? null,
          e.audience ?? null,
          Array.isArray(e.files) && e.files.length ? JSON.stringify(e.files) : null,
          Array.isArray(e.images) && e.images.length ? JSON.stringify(e.images) : null,
        );
      }
      this.db
        .query("UPDATE sessions SET active_leaf = ? WHERE id = ?")
        .run(events[events.length - 1]!.id, sessionId);
    })();
    return sessionId;
  }

  close(): void {
    this.db.close();
  }
}

export class LedgerCursor implements LedgerLike {
  private leaf: string | null;
  readonly streamId: string;
  readonly forkedFrom: string | null;

  constructor(
    private ledger: Ledger,
    private sessionId: string,
    fromLeafId: string | null,
    streamId: string,
  ) {
    this.leaf = fromLeafId;
    this.forkedFrom = fromLeafId;
    this.streamId = streamId;
  }

  append(sessionId: string, evt: NewEvent): LedgerEvent {
    if (sessionId !== this.sessionId) throw new Error("cursor: wrong session");
    const event = this.ledger.append(
      sessionId,
      { ...evt, parentId: this.leaf },
      { advanceLeaf: false, streamId: this.streamId },
    );
    this.leaf = event.id;
    return event;
  }

  branch(sessionId: string): LedgerEvent[] {
    if (sessionId !== this.sessionId) throw new Error("cursor: wrong session");
    return this.leaf === null ? [] : this.ledger.branch(sessionId, this.leaf);
  }

  get leafId(): string | null {
    return this.leaf;
  }

  /** The stream's own events: everything on its path after the fork point. */
  streamEvents(): LedgerEvent[] {
    const path = this.branch(this.sessionId);
    if (this.forkedFrom === null) return path;
    const idx = path.findIndex((e) => e.id === this.forkedFrom);
    return idx === -1 ? path : path.slice(idx + 1);
  }
}
