// The line of messages from outside agents, and what LM answered (task 884). Both survive a host restart.
//
// A message waits here until its agent has taken the one before it. So a client in a loop fills neither the chat nor the
// Queue, and what the person types always gets in between. Everything LM answers is kept, for a client that was away.
import { createHash } from "node:crypto";
import type { Connection, Connections } from "./connections";

/** in_line: LM has not started it. question: LM asks the outside agent. waiting_for_person: LM needs the person's own permission. */
export type RequestState = "in_line" | "working" | "question" | "waiting_for_person" | "done" | "not_done";
export type Work = { task: number; title: string; status: string; result?: string };
/** Where a request stands in LM, read from the Queue and the agents' inboxes each time. */
export type Progress = { running: boolean; work: Work[]; waiting?: { person: string; question: string } };
export type Outgoing = {
  connection: Connection;
  /** What every job, task and later turn of this request carries as Initiator.via. */
  via: string;
  /** The same for each attempt, so that the inbox takes the message once. */
  key: string;
  agent: string;
  text: string;
  /** Set when the message answers LM's question. */
  question?: string;
  /** The first message of the request, when this one adds to it. */
  adds?: string;
};
export type RequestsOptions = {
  /** Puts the message in the agent's inbox. later: it has no room now. A problem ends the message with that reason. */
  deliver(message: Outgoing): "sent" | "later" | { problem: string };
  /** Whether the agent still has this message in its inbox or works on it. */
  pending(agent: string, key: string): boolean;
  progress(via: string): Progress;
  /** Takes out what an answer to the outside may not hold. */
  clean?: (text: string) => string;
  now?: () => number;
};
export type SendInput = { text: string; request_id?: string; reply_to?: string; agent?: string };
export type Sent = { request: string; state: RequestState; repeated: boolean; ahead: number };
export type RequestView = {
  id: string; text: string; state: RequestState; agent: string; sent_at: string;
  ahead?: number; question?: string; waiting_for?: { person: string; question: string }; work?: Work[];
};
export type Message = { number: number; request: string; at: string; kind: "reply" | "question" | "problem"; text: string };
export type Reading = { requests: RequestView[]; messages: Message[]; next: number; more: boolean };

/** Something the outside agent did wrong or has to wait for. It reads this text. */
export class RequestError extends Error {}

/** How many messages of one connection may wait, and how many it may send in an hour. */
export const MOST_WAITING = 50;
export const MOST_AN_HOUR = 60;
/** A message without an id counts as a retry of the same text for this long. */
export const RETRY_MS = 10 * 60_000;
const PAGE = 50;
const HOUR = 60 * 60_000;

type RequestRow = { number: number; id: string; connection: string; agent: string; created: number };
type MessageRow = {
  number: number; request: number; connection: string; kind: "request" | "answer" | "addition" | "reply" | "question" | "problem";
  text: string; key: string | null; digest: string | null; at: number; state: "waiting" | "sent" | "ended" | null;
};
const INCOMING = "('request','answer','addition')";
const digestOf = (input: SendInput) => createHash("sha256").update(JSON.stringify([input.text, input.reply_to ?? null, input.agent ?? null])).digest("hex");
const iso = (at: number) => new Date(at).toISOString();

export const viaOf = (connection: string, request: number) => connection + ":" + request;
/** The connection and request number in an Initiator.via. */
export const parseVia = (via: string | undefined): { connection: string; request: number } | undefined => {
  const m = /^([0-9a-f]{16}):(\d{1,15})$/.exec(via ?? "");
  return m ? { connection: m[1]!, request: Number(m[2]) } : undefined;
};

export class Requests {
  private readonly now: () => number;
  private readonly watching = new Set<() => void>();
  private readonly turn = new Map<string, number>();
  constructor(private readonly connections: Connections, private readonly o: RequestsOptions) {
    this.now = o.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS requests(
        number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, connection TEXT NOT NULL, agent TEXT NOT NULL, created INTEGER NOT NULL,
        UNIQUE(connection, id));
      CREATE TABLE IF NOT EXISTS messages(
        number INTEGER PRIMARY KEY AUTOINCREMENT, request INTEGER NOT NULL, connection TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        key TEXT, digest TEXT, at INTEGER NOT NULL, state TEXT, UNIQUE(connection, key));
      CREATE INDEX IF NOT EXISTS messages_request ON messages(request, number);
      CREATE INDEX IF NOT EXISTS messages_waiting ON messages(state) WHERE state IN ('waiting','sent');`);
    connections.onRemoved((c) => this.drop(c.id));
  }
  private get db() { return this.connections.db; }
  private closed = false;
  /** The host stops. Whoever waits is told so, before the store closes. */
  close() { this.closed = true; this.changed(); }

  /** Takes a message once, puts it in line and starts it when its agent is free. */
  send(connection: Connection, input: SendInput, agent: string): Sent {
    const digest = digestOf(input);
    const taken = this.db.transaction((): { request: RequestRow; repeated: boolean } => {
      const before = this.earlier(connection.id, input, digest);
      if (before) return { request: this.byNumber(before.request)!, repeated: true };
      const earlier = input.reply_to === undefined ? undefined : this.byId(connection.id, input.reply_to);
      if (input.reply_to !== undefined && !earlier) throw new RequestError("There is no request " + input.reply_to + " on this connection. read_replies lists your requests.");
      this.room(connection.id);
      const at = this.now();
      let request = earlier;
      if (!request) {
        const id = input.request_id ?? this.freshId(connection.id);
        if (this.byId(connection.id, id)) throw new RequestError("The id " + id + " is already in use for another message. Send this one with another id.");
        const { lastInsertRowid } = this.db.query("INSERT INTO requests(id,connection,agent,created) VALUES(?,?,?,?)").run(id, connection.id, agent, at);
        request = this.byNumber(Number(lastInsertRowid))!;
      }
      this.db.query("INSERT INTO messages(request,connection,kind,text,key,digest,at,state) VALUES(?,?,?,?,?,?,?,'waiting')")
        .run(request.number, connection.id, !earlier ? "request" : this.openQuestion(request.number) ? "answer" : "addition", input.text, input.request_id ?? null, digest, at);
      return { request, repeated: false };
    }).immediate();
    this.pump();
    const view = this.view(taken.request);
    this.changed();
    return { request: taken.request.id, state: view.state, repeated: taken.repeated, ahead: view.ahead ?? 0 };
  }

  /** What there is to read, without waiting. */
  read(connection: string, input: { request?: string; after?: number } = {}): Reading { return this.given(connection, input, this.look(connection, input)); }
  private look(connection: string, input: { request?: string; after?: number }): Reading {
    const one = input.request === undefined ? undefined : this.byId(connection, input.request);
    if (input.request !== undefined && !one) throw new RequestError("There is no request " + input.request + " on this connection. Call read_replies without request to list yours.");
    const after = input.after ?? 0;
    const rows = this.db.query<MessageRow, (string | number)[]>(
      `SELECT * FROM messages WHERE connection=? AND kind NOT IN ${INCOMING} AND number>?${one ? " AND request=?" : ""} ORDER BY number LIMIT ${PAGE + 1}`)
      .all(connection, after, ...(one ? [one.number] : []));
    const messages = rows.slice(0, PAGE).map((m): Message => ({
      number: m.number, request: this.byNumber(m.request)!.id, at: iso(m.at), kind: m.kind as Message["kind"], text: m.text,
    }));
    const news = new Set(messages.map((m) => m.request));
    const requests = one ? [this.view(one)] : this.db.query<RequestRow, [string]>(
      "SELECT * FROM requests WHERE connection=? ORDER BY number DESC LIMIT 200").all(connection)
      .map((r) => this.view(r)).filter((r) => news.has(r.id) || !final(r.state)).slice(0, PAGE).reverse();
    return { requests, messages, next: messages.at(-1)?.number ?? after, more: rows.length > PAGE };
  }

  /** The same, but it waits while there is nothing that this connection hasn't been given yet, and something still runs. */
  async wait(connection: string, input: { request?: string; after?: number }, ms: number, signal?: AbortSignal): Promise<Reading> {
    const until = Date.now() + ms, before = this.last.get(connection + " " + (input.request ?? ""));
    let reading = this.look(connection, input);
    const states = before?.states ?? statesOf(reading), number = input.after ?? before?.next ?? 0;
    while (!reading.messages.some((m) => m.number > number) && statesOf(reading) === states && !reading.requests.every((r) => final(r.state))
      && Date.now() < until && !signal?.aborted && this.connections.active(connection)) {
      await this.news(Math.min(500, until - Date.now()), signal);
      if (this.closed) throw new RequestError("LM is starting again. Read again in a moment. Nothing is lost.");
      reading = this.look(connection, input);
    }
    return this.given(connection, input, reading);
  }
  /** What each connection was given last, for one request or for all. A client that leaves out `after` waits too. */
  private readonly last = new Map<string, { next: number; states: string }>();
  private given(connection: string, input: { request?: string }, reading: Reading) {
    const key = connection + " " + (input.request ?? "");
    this.last.delete(key);
    this.last.set(key, { next: reading.next, states: statesOf(reading) });
    if (this.last.size > 1000) this.last.delete(this.last.keys().next().value!);
    return reading;
  }

  // ------------------------------------------------- what the host reports

  /** The agent answered in a turn of this request, now or in a later turn about its work. */
  replied(via: string, text: string) { this.add(via, "reply", text); }
  /** A turn of this request ended without an answer, with the reason in plain words. */
  failed(via: string, reason: string) { this.add(via, "problem", reason); }
  /** The agent asks the outside agent. False: there is no such request any more. */
  ask(via: string, question: string) { return this.add(via, "question", question); }
  /** The agent that this request went to. Only its answers go out: others work for it. */
  agentOf(via: string | undefined) {
    const at = parseVia(via);
    const request = at && this.byNumber(at.request);
    return request?.connection === at?.connection ? request?.agent : undefined;
  }

  /** Hands each agent its next message once it is done with the last one. Called after each send, turn and tick. */
  pump() {
    if (this.closed) return;
    const waiting = this.db.query<MessageRow & { agent: string }, []>(
      "SELECT m.*, r.agent FROM messages m JOIN requests r ON r.number=m.request WHERE m.state='waiting' ORDER BY m.number").all();
    const sent = this.db.query<MessageRow & { agent: string }, []>(
      "SELECT m.*, r.agent FROM messages m JOIN requests r ON r.number=m.request WHERE m.state='sent'").all();
    const busy = new Set<string>();
    for (const m of sent)
      if (this.o.pending(m.agent, keyOf(m))) busy.add(m.agent);
      else this.db.query("UPDATE messages SET state='ended' WHERE number=?").run(m.number);
    // An answer goes before new requests, and connections take turns.
    waiting.sort((a, b) => Number(a.kind === "request") - Number(b.kind === "request")
      || (this.turn.get(a.connection) ?? 0) - (this.turn.get(b.connection) ?? 0) || a.number - b.number);
    for (const m of waiting) {
      if (busy.has(m.agent)) continue;
      const connection = this.connections.active(m.connection);
      if (!connection) continue;
      const question = m.kind === "answer" ? this.db.query<{ text: string }, [number, number]>(
        "SELECT text FROM messages WHERE request=? AND kind='question' AND number<? ORDER BY number DESC LIMIT 1").get(m.request, m.number)?.text : undefined;
      const adds = m.kind === "addition" ? this.db.query<{ text: string }, [number]>(
        "SELECT text FROM messages WHERE request=? ORDER BY number LIMIT 1").get(m.request)?.text : undefined;
      const via = viaOf(m.connection, m.request);
      const taken = this.o.deliver({ connection, via, key: keyOf(m), agent: m.agent, text: m.text, ...(question ? { question } : {}), ...(adds ? { adds: short(adds) } : {}) });
      if (taken === "later") continue;
      this.db.query("UPDATE messages SET state=? WHERE number=?").run(taken === "sent" ? "sent" : "ended", m.number);
      if (taken !== "sent") { this.failed(via, taken.problem); continue; }
      busy.add(m.agent);
      this.turn.set(m.connection, m.number);
    }
  }

  // ----------------------------------------------------------------- inside

  private add(via: string, kind: "reply" | "question" | "problem", text: string): boolean {
    const at = parseVia(via);
    const request = at && this.byNumber(at.request);
    if (!at || !request || request.connection !== at.connection || !text.trim()) return false;
    this.db.query("INSERT INTO messages(request,connection,kind,text,at) VALUES(?,?,?,?,?)")
      .run(request.number, request.connection, kind, (this.o.clean?.(text) ?? text).trim(), this.now());
    this.changed();
    return true;
  }
  /** The message this one repeats. */
  private earlier(connection: string, input: SendInput, digest: string): MessageRow | undefined {
    if (input.request_id !== undefined) {
      const same = this.db.query<MessageRow, [string, string]>("SELECT * FROM messages WHERE connection=? AND key=?").get(connection, input.request_id);
      if (same && same.digest !== digest) throw new RequestError("The id " + input.request_id + " was already used for another message. A new message needs a new id.");
      return same ?? undefined;
    }
    const same = this.db.query<MessageRow, [string, string, number]>(
      `SELECT * FROM messages WHERE connection=? AND digest=? AND at>? AND kind IN ${INCOMING} ORDER BY number DESC LIMIT 1`)
      .get(connection, digest, this.now() - RETRY_MS);
    // The same words after LM has said something are a new message, such as a second "yes".
    return same && !(input.reply_to !== undefined && this.saidSince(same)) ? same : undefined;
  }
  private saidSince(m: MessageRow) {
    return !!this.db.query(`SELECT 1 FROM messages WHERE request=? AND number>? AND kind NOT IN ${INCOMING}`).get(m.request, m.number);
  }
  private room(connection: string) {
    const count = (where: string, ...args: number[]) => this.db.query<{ n: number }, (string | number)[]>(
      `SELECT count(*) AS n FROM messages WHERE connection=? AND kind IN ${INCOMING} AND ${where}`).get(connection, ...args)!.n;
    if (count("state='waiting'") >= MOST_WAITING)
      throw new RequestError("LM did not take this message. " + MOST_WAITING + " messages of this connection are waiting in line, which is the most. Send it again when LM has started some of them.");
    if (count("at>?", this.now() - HOUR) >= MOST_AN_HOUR)
      throw new RequestError("LM did not take this message. This connection has sent " + MOST_AN_HOUR + " messages in the last hour, which is the most. Send it again later, or put several requests in one message.");
  }
  private drop(connection: string) {
    this.db.query("UPDATE messages SET state='ended' WHERE connection=? AND state='waiting'").run(connection);
    this.changed();
  }
  private freshId(connection: string) {
    const next = this.db.query<{ n: number | null }, []>("SELECT max(number) AS n FROM requests").get()?.n ?? 0;
    for (let n = next + 1; ; n++) if (!this.byId(connection, "lm-" + n)) return "lm-" + n;
  }
  private byNumber(n: number) { return this.db.query<RequestRow, [number]>("SELECT * FROM requests WHERE number=?").get(n) ?? undefined; }
  private byId(connection: string, id: string) {
    return this.db.query<RequestRow, [string, string]>("SELECT * FROM requests WHERE connection=? AND id=?").get(connection, id) ?? undefined;
  }
  /** LM's last question, until a message of the outside agent follows it. */
  private openQuestion(request: number): MessageRow | undefined {
    const last = this.db.query<MessageRow, [number]>(
      `SELECT * FROM messages WHERE request=? AND kind IN ('question','request','answer','addition') ORDER BY number DESC LIMIT 1`).get(request);
    return last?.kind === "question" ? last : undefined;
  }
  private view(r: RequestRow): RequestView {
    const messages = this.db.query<MessageRow, [number]>("SELECT * FROM messages WHERE request=? ORDER BY number").all(r.number);
    const progress = this.o.progress(viaOf(r.connection, r.number));
    const work = progress.work.map((w) => ({ ...w, title: this.o.clean?.(w.title) ?? w.title, ...(w.result ? { result: this.o.clean?.(w.result) ?? w.result } : {}) }));
    const waits = messages.find((m) => m.state === "waiting");
    const taken = messages.some((m) => m.state === "sent" || m.state === "ended");
    const question = this.openQuestion(r.number);
    const busy = progress.running || messages.some((m) => m.state === "sent" && this.o.pending(r.agent, keyOf(m)));
    const last = messages.filter((m) => m.kind === "reply" || m.kind === "problem").at(-1);
    const state: RequestState = waits && !taken ? "in_line"
      : question ? "question"
      : progress.waiting ? "waiting_for_person"
      : waits || busy || work.some((w) => !CLOSED.has(w.status)) ? "working"
      : last?.kind === "problem" || (work.length > 0 && work.every((w) => w.status === "cancelled")) || !last && !work.length ? "not_done"
      : "done";
    return {
      id: r.id, text: short(messages[0]?.text ?? ""), state, agent: r.agent, sent_at: iso(r.created),
      ...(state === "in_line" ? { ahead: this.ahead(r.agent, waits!.number) } : {}),
      ...(question ? { question: question.text } : {}),
      ...(progress.waiting ? { waiting_for: { person: progress.waiting.person, question: this.o.clean?.(progress.waiting.question) ?? progress.waiting.question } } : {}),
      ...(work.length ? { work } : {}),
    };
  }
  /** How many messages for this agent are before this one, with the one it works on. */
  private ahead(agent: string, number: number) {
    return this.db.query<{ n: number }, [string, number]>(
      "SELECT count(*) AS n FROM messages m JOIN requests r ON r.number=m.request WHERE r.agent=? AND m.state IN ('waiting','sent') AND m.number<?").get(agent, number)!.n;
  }
  private changed() { for (const wake of [...this.watching]) wake(); }
  private news(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.watching.delete(done); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.max(ms, 0));
      this.watching.add(done);
      signal?.addEventListener("abort", done);
    });
  }
}

const CLOSED = new Set(["done", "cancelled"]);
const statesOf = (r: Reading) => JSON.stringify(r.requests.map((x) => [x.id, x.state, x.work?.map((w) => w.status)]));
export const final = (state: RequestState) => state === "done" || state === "not_done" || state === "question";
/** Unique for each message, also after the store was made anew. */
export const keyOf = (m: { connection: string; number: number }) => "mcp:" + m.connection + ":" + m.number;
const short = (text: string) => text.length > 200 ? text.slice(0, 199).trimEnd() + "…" : text;
