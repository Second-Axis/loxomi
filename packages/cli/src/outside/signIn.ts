// Signing in to LM's MCP address from the internet (task 886): the part that decides, on this machine.
//
// The relay (packages/remote/src/mcpEntry.ts) checks a program's request and shows the person the hosted page. The
// person says yes there, with their own Google account. Here that yes becomes a code, the code becomes a connection
// (connections.ts) with an access token and a renewal token, and the renewal token becomes the next pair.
//
//   GET  /mcp/sign-in    the person's bearer -> { project, agents }            what they can choose
//   POST /mcp/sign-in    the person's bearer, their choice -> { code }         their yes
//   POST /mcp/token      { grant, secret, client, redirectUri, verifier }      OAuth 2.1 answers
//
// - Only hashes are kept: codes in memory for two minutes, tokens next to the connections. The connection is looked up
//   on every use, so removing it, or its person, ends its tokens at once.
// - A code works once, for the program, the way back and the proof (PKCE) that it was made for. A second use removes
//   the connection that the first one made: one of the two was a thief.
// - A renewal token works until its successor has been used, plus LATE_MS. So an answer that got lost, or two windows
//   of one program that renew together, never cost the person a sign-in. After that a second use means that somebody
//   else has a copy, and the connection is removed.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { Principal } from "@secondaxis/core";

/** What this needs from Connections. person: the principal id, without "user:". */
export interface SignInConnections {
  readonly db: Database;
  /** This job's part: whose access token (lma_…) that is. */
  resolver?: (secret: string) => string | null;
  onRemoved(listener: (connection: { id: string }) => void): unknown;
  create(o: { person: string; agent: string; name: string; via: "sign-in" }): { connection: { id: string } };
  agentsFor(person: string): { id: string; name: string; preselected: boolean }[];
  list(person: string): { name: string }[];
  active(id: string): { id: string; person: string } | null | undefined;
  remove(id: string, person: string): unknown;
}
export interface McpSignInOpts {
  /** The project's workspace id, and its name for the page. */
  workspace: string;
  project: string;
  connections: SignInConnections;
  now?: () => number;
  accessMs?: number;
  log?: (event: string) => void;
}

const ACCESS_MS = 60 * 60_000;
const CODE_MS = 2 * 60_000;
export const LATE_MS = 10 * 60_000;
/** Spent renewal tokens are remembered this long, to notice a copy. */
const SPENT_MS = 30 * 24 * 60 * 60_000;
const MAX_CODES = 200;

type Code = { person: string; agent: string; name: string; client: string; redirectUri: string; challenge: string; until: number; made?: string };
type Row = { hash: string; kind: "access" | "renew"; connection: string; client: string; parent: string | null; until: number | null; spent: number | null; confirmed: number | null };
const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const text = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v) ? v : null;
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (error: string, error_description: string) => reply(400, { error, error_description });
const AGAIN = "Sign in again.";

export class McpSignIn {
  private codes = new Map<string, Code>();
  private now: () => number;
  private log: (event: string) => void;
  private get db() { return this.o.connections.db; }
  constructor(private o: McpSignInOpts) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.db.exec(`CREATE TABLE IF NOT EXISTS mcp_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, connection TEXT NOT NULL, client TEXT NOT NULL,
      parent TEXT, until INTEGER, spent INTEGER, confirmed INTEGER)`);
    this.db.exec("CREATE INDEX IF NOT EXISTS mcp_tokens_connection ON mcp_tokens (connection)");
    o.connections.resolver = this.resolver;
    o.connections.onRemoved((c) => this.forget(c.id));
  }

  private resolver = (secret: string): string | null => {
    const row = this.find(secret, "access");
    if (!row || row.until! <= this.now()) return null;
    this.arrived(row);
    return row.connection;
  };

  /** The three routes above, for OutsideRoutes.signIn. who: whose bearer came with the request. */
  route = async (req: Request, path: string, who: Principal | null): Promise<Response | undefined> => {
    if (path !== "/mcp/sign-in" && path !== "/mcp/token") return;
    const person = who?.kind === "user" ? who.id : null;
    if (req.method === "GET" && path === "/mcp/sign-in") return person === null ? reply(401, { error: "Sign in first." }) : reply(200, { project: this.o.project, agents: this.o.connections.agentsFor(person) });
    if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, { error: "invalid_request" });
    if (path === "/mcp/token") return this.token(body);
    return person === null ? reply(401, { error: "Sign in first." }) : this.approve(body, person);
  };

  private secret(kind: "lmo" | "lma" | "lmr") { return kind + "_" + this.o.workspace.slice(0, 16) + "_" + randomBytes(32).toString("base64url"); }

  private approve(b: Record<string, unknown>, person: string): Response {
    const client = b.client && typeof b.client === "object" ? b.client as Record<string, unknown> : {};
    const id = text(client.id, 4096), agent = text(b.agent, 200), redirectUri = text(b.redirectUri, 1000), challenge = text(b.codeChallenge, 43);
    const name = text(client.name, 120);
    if (!id || !agent || !redirectUri || !name || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? "")) return reply(400, { error: "Start again from the program that asked to connect.", code: "invalid" });
    if (!this.o.connections.agentsFor(person).some(a => a.id === agent)) return reply(409, { error: "Choose one of your agents.", code: "agent" });
    for (const [k, c] of this.codes) if (c.until <= this.now() || this.codes.size >= MAX_CODES) this.codes.delete(k);
    const code = this.secret("lmo");
    this.codes.set(sha256(code), { person, agent, name, client: id, redirectUri, challenge: challenge!, until: this.now() + CODE_MS });
    return reply(200, { code });
  }

  private token(b: Record<string, unknown>): Response {
    const secret = typeof b.secret === "string" ? b.secret : "";
    if (b.grant === "authorization_code") return this.redeem(secret, b);
    if (b.grant === "refresh_token") return this.renew(secret, b);
    return refuse("unsupported_grant_type", "Only authorization_code and refresh_token.");
  }

  private redeem(secret: string, b: Record<string, unknown>): Response {
    const at = sha256(secret), c = this.codes.get(at);
    if (!c || c.until <= this.now()) return refuse("invalid_grant", AGAIN);
    if (c.made) {
      this.codes.delete(at);
      this.end(c.made, "code used twice");
      return refuse("invalid_grant", AGAIN);
    }
    const proof = typeof b.verifier === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(b.verifier) && sha256(b.verifier) === c.challenge;
    if (!proof || b.client !== c.client || (b.redirectUri != null && b.redirectUri !== c.redirectUri) || !this.o.connections.agentsFor(c.person).some(a => a.id === c.agent)) {
      this.codes.delete(at);
      this.log("mcp sign-in refused: the code doesn't belong to this request");
      return refuse("invalid_grant", AGAIN);
    }
    try { c.made = this.o.connections.create({ person: c.person, agent: c.agent, name: this.free(c.name, c.person), via: "sign-in" }).connection.id; }
    catch (e) { return refuse("invalid_grant", (e as Error).message); }
    return this.issue(c.made, c.client, null);
  }

  /** Two computers with one program are two connections: "Claude Code" and "Claude Code 2". */
  private free(name: string, person: string): string {
    const taken = new Set(this.o.connections.list(person).map(c => c.name.toLowerCase()));
    for (let n = 1, next = name; ; next = [...name].slice(0, 56).join("") + " " + ++n) if (!taken.has(next.toLowerCase())) return next;
  }

  private renew(secret: string, b: Record<string, unknown>): Response {
    const row = this.find(secret, "renew"), now = this.now();
    if (!row || row.client !== b.client) return refuse("invalid_grant", AGAIN);
    if (!this.o.connections.active(row.connection)) { this.forget(row.connection); return refuse("invalid_grant", "This connection was removed. " + AGAIN); }
    if (row.spent !== null && row.confirmed !== null && now - row.confirmed >= LATE_MS) {
      this.end(row.connection, "renewal token used twice");
      return refuse("invalid_grant", AGAIN);
    }
    this.arrived(row);
    this.db.query("UPDATE mcp_tokens SET spent = COALESCE(spent, ?) WHERE hash = ?").run(now, row.hash);
    return this.issue(row.connection, row.client, row.hash);
  }

  private issue(connection: string, client: string, parent: string | null): Response {
    const access = this.secret("lma"), renewal = this.secret("lmr"), now = this.now(), life = this.o.accessMs ?? ACCESS_MS;
    const add = this.db.query("INSERT INTO mcp_tokens (hash, kind, connection, client, parent, until) VALUES (?, ?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.query("DELETE FROM mcp_tokens WHERE (kind = 'access' AND until <= ?) OR (kind = 'renew' AND confirmed <= ?)").run(now, now - SPENT_MS);
      add.run(sha256(access), "access", connection, client, parent, now + life);
      add.run(sha256(renewal), "renew", connection, client, parent, null);
    })();
    return reply(200, { access_token: access, token_type: "Bearer", expires_in: Math.floor(life / 1000), refresh_token: renewal });
  }

  private find(secret: string, kind: Row["kind"]) {
    return this.db.query("SELECT * FROM mcp_tokens WHERE hash = ? AND kind = ?").get(sha256(secret), kind) as Row | null;
  }
  /** This token reached its program, so the renewal token before it isn't needed any more. */
  private arrived(row: Row) {
    if (row.parent) this.db.query("UPDATE mcp_tokens SET confirmed = ? WHERE hash = ? AND confirmed IS NULL").run(this.now(), row.parent);
  }
  private forget(connection: string) { this.db.query("DELETE FROM mcp_tokens WHERE connection = ?").run(connection); }
  private end(connection: string, why: string) {
    const c = this.o.connections.active(connection);
    if (c) this.o.connections.remove(connection, c.person);
    this.forget(connection);
    this.log("mcp connection removed: " + why);
  }
}
