// Connections from agents outside LM, such as Claude Code, Codex or Second Axis (task 884). Each one belongs to one
// person and one project and lasts until it is removed. What comes through it is that person's request.
//
// A connection made for a key shows the key once, when it is made. Here only its hash is kept. One made on this computer
// for `lm mcp` has no key: that command proves itself with the host's own registration (stdio.ts).
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { openShared } from "@secondaxis/core";

/** key: a secret in the client's own settings. local: `lm mcp` on this computer. sign-in: the hosted entry's (task 886). */
export type ConnectionKind = "key" | "local" | "sign-in";
export type Connection = {
  id: string;
  name: string;
  /** Whose request everything through it is: the owner's id, or a teammate's. */
  person: string;
  /** The agent that gets its messages. */
  agent: string;
  via: ConnectionKind;
  createdAt: string;
  lastUsedAt: string | null;
};
export type AgentChoice = { id: string; name: string; preselected: boolean };
export type ConnectionsOptions = {
  /** The project's id (workspaceId). A key starts with its beginning, so the hosted entry can find the project. */
  workspace: string;
  /** Whether this person is in the project now. */
  isPerson(person: string): boolean;
  /** The agents this person can write to, their own Orchestrator preselected. */
  agentsFor(person: string): AgentChoice[];
  now?: () => number;
};
export class ConnectionError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

type Row = { id: string; name: string; person: string; agent: string; via: ConnectionKind; hash: string | null; created: number; used: number | null; removed: number | null };

/** More than anyone connects by hand, and few enough to read in Settings. */
const MOST = 50;
const NAME = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,60}$/u;
/** lmk_, the first 16 characters of the project's id, and 32 random bytes. */
const KEY = /^lmk_([0-9a-f]{16})_[A-Za-z0-9_-]{43}$/;
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
const iso = (at: number) => new Date(at).toISOString();

export class Connections {
  readonly db: Database;
  private readonly now: () => number;
  private readonly gone = new Set<(connection: Connection) => void>();
  /** The hosted entry's own secrets (lma_…): the connection id, or null when unknown or out of date. */
  resolver?: (secret: string) => string | null;

  constructor(path: string, private readonly o: ConnectionsOptions) {
    this.now = o.now ?? Date.now;
    this.db = openShared(path, (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS connections(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, person TEXT NOT NULL, agent TEXT NOT NULL, via TEXT NOT NULL,
        hash TEXT UNIQUE, created INTEGER NOT NULL, used INTEGER, removed INTEGER);`), { strict: true });
  }
  close() { this.db.close(); }

  agentsFor(person: string) { return this.o.agentsFor(person); }

  create(input: { person: string; agent?: string | undefined; name: string; via: ConnectionKind }): { connection: Connection; key?: string } {
    if (!this.o.isPerson(input.person)) throw new ConnectionError(404, "This person is not in the project.");
    const name = this.name(input.name, input.person);
    const agent = this.agent(input.person, input.agent);
    if (this.list(input.person).length >= MOST) throw new ConnectionError(409, "There are already " + MOST + " connections. Remove one that is no longer used.");
    const id = randomBytes(8).toString("hex");
    const key = input.via === "key" ? "lmk_" + this.o.workspace.slice(0, 16) + "_" + randomBytes(32).toString("base64url") : undefined;
    this.db.query("INSERT INTO connections(id,name,person,agent,via,hash,created) VALUES(?,?,?,?,?,?,?)")
      .run(id, name, input.person, agent, input.via, key ? hashOf(key) : null, this.now());
    return { connection: this.active(id)!, ...(key ? { key } : {}) };
  }

  /** The person's own connections, newest first. */
  list(person: string): Connection[] {
    return this.db.query<Row, [string]>("SELECT * FROM connections WHERE person=? AND removed IS NULL ORDER BY created DESC, id").all(person).map((r) => this.view(r));
  }

  /** The connection while it stands and its person is in the project. */
  active(id: string): Connection | undefined {
    const row = this.row(id);
    return row && row.removed === null && this.o.isPerson(row.person) ? this.view(row) : undefined;
  }

  /** Its name, also after it was removed: older messages and tasks still say where they came from. */
  nameOf(id: string) { return this.row(id)?.name; }

  /** Whose secret this is. Undefined: unknown, removed, or its person is out. */
  bySecret(secret: string): Connection | undefined {
    if (KEY.test(secret)) {
      const row = this.db.query<Row, [string]>("SELECT * FROM connections WHERE hash=? AND removed IS NULL").get(hashOf(secret));
      return row && row.via === "key" ? this.active(row.id) : undefined;
    }
    if (!secret.startsWith("lma_")) return;
    const id = this.resolver?.(secret);
    const found = id ? this.active(id) : undefined;
    return found?.via === "sign-in" ? found : undefined;
  }

  used(id: string) { this.db.query("UPDATE connections SET used=? WHERE id=?").run(this.now(), id); }

  change(id: string, person: string, input: { name?: string | undefined; agent?: string | undefined }): Connection {
    const row = this.own(id, person);
    const name = input.name === undefined ? row.name : this.name(input.name, person, id);
    const agent = input.agent === undefined ? row.agent : this.agent(person, input.agent);
    this.db.query("UPDATE connections SET name=?, agent=? WHERE id=?").run(name, agent, id);
    return this.active(id)!;
  }

  /** It ends at once: its secret, what waits in its line and its place in Settings. */
  remove(id: string, person: string): Connection {
    return this.end(this.own(id, person));
  }
  /** Everything of a person who left the project. */
  removePerson(person: string) {
    for (const row of this.db.query<Row, [string]>("SELECT * FROM connections WHERE person=? AND removed IS NULL").all(person)) this.end(row);
  }
  onRemoved(listener: (connection: Connection) => void) { this.gone.add(listener); return () => void this.gone.delete(listener); }

  private end(row: Row): Connection {
    this.db.query("UPDATE connections SET removed=?, hash=NULL WHERE id=?").run(this.now(), row.id);
    const connection = this.view(row);
    for (const listener of this.gone) listener(connection);
    return connection;
  }
  private row(id: string) { return this.db.query<Row, [string]>("SELECT * FROM connections WHERE id=?").get(id) ?? undefined; }
  private own(id: string, person: string): Row {
    const row = this.row(id);
    if (!row || row.removed !== null || row.person !== person) throw new ConnectionError(404, "There is no such connection.");
    return row;
  }
  private name(value: unknown, person: string, except?: string): string {
    const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
    if (!NAME.test(name)) throw new ConnectionError(400, "Give the connection a name of up to 60 characters.");
    if (this.list(person).some((c) => c.id !== except && c.name.toLowerCase() === name.toLowerCase()))
      throw new ConnectionError(409, "You already have a connection named " + name + ". Give this one another name.");
    return name;
  }
  private agent(person: string, asked: string | undefined): string {
    const choices = this.o.agentsFor(person);
    if (asked === undefined) {
      const own = choices.find((c) => c.preselected) ?? choices[0];
      if (!own) throw new ConnectionError(409, "The project has no agent yet that can take messages.");
      return own.id;
    }
    if (typeof asked !== "string" || !choices.some((c) => c.id === asked)) throw new ConnectionError(400, "Choose an agent from the list.");
    return asked;
  }
  private view(r: Row): Connection {
    return { id: r.id, name: r.name, person: r.person, agent: r.agent, via: r.via, createdAt: iso(r.created), lastUsedAt: r.used === null ? null : iso(r.used) };
  }
}
