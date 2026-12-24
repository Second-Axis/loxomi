// A teammate's own MCP servers in one Factory (docs/factory-team.md, "Your own MCP servers").
//
// A teammate adds a remote server by its web address and, when it needs one, a token. The address (it can hold a
// token too) and the token are sealed with AES-256-GCM. The key is in the OS secret store, one per server, and the
// ciphertext is bound to Factory + teammate + server. Nobody else sees a server or that it exists: not the owner, not
// an admin. No API answer, error or log holds the full address or the token, and both are cut from whatever the server
// sends back.
//
// The servers are opened when a turn the teammate started begins, on their turns only, and closed when it ends.
//
// This host makes the requests, for someone who is not its owner. So a server must be https on a public address,
// redirects are not followed, and nothing in the settings can read this host's environment.
import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  McpHttpError, mcpToolDef, openRemoteMcp,
  type CapabilityBroker, type McpConnection, type McpToolInfo, type Principal, type ToolDef, type UserPrincipal,
} from "@secondaxis/core";
import { publicAddress } from "../../remote/src/publicAddress";

type SecretStore = Pick<typeof Bun.secrets, "get" | "set" | "delete">;
const SERVICE = "dev.loxomi.member-mcp";
const SECRET_MS = 3_000;
const OPEN_MS = 10_000;
/** A server that didn't answer is not asked again for this long, so it doesn't slow every message down. */
const REST_MS = 60_000;
export const MAX_SERVERS = 10;

/** What a teammate sees of their own server. */
export interface MemberMcp {
  id: string; name: string; host: string; hasToken: boolean;
  /** Tools it listed last time, or why it couldn't be used last time. */
  tools: number; problem?: string; createdAt: string;
}
export class McpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
type Row = { id: string; member: string; name: string; host: string; token: number; sealed: string; tools: number; problem: string | null; created_at: string };
type Settings = { url: string; headers: Record<string, string> };

export interface MemberMcpOpts {
  db: Database;
  factory: string;
  owner: Principal;
  /** Whether this principal key is an active member now. */
  active: (member: string) => boolean;
  keys?: SecretStore;
  now?: () => number;
  /** Refuses an address this host must not call for a teammate. Tests with a server on this machine replace it. */
  allowed?: (url: URL) => Promise<void>;
  openMs?: number;
}

export { publicAddress };

/** https on a public address. Checked before every request; the certificate check then holds a name that changes in between. */
export async function publicHttps(url: URL) {
  if (url.protocol !== "https:") throw new McpError(400, "invalid", "Use an address that starts with https://.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  if (!found.length) throw new McpError(422, "unreachable", "No server was found at that address.");
  if (!found.every(publicAddress)) throw new McpError(400, "not_public", "Use a server on the public internet. This one is on a private network.");
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const RESERVED = new Set(["host", "content-length", "content-type", "accept", "connection", "transfer-encoding", "upgrade", "te", "trailer",
  "keep-alive", "expect", "cookie", "mcp-session-id", "mcp-protocol-version"]);
const key = (p: Principal) => p.kind + ":" + p.id;
/** The capability of a teammate's server. Its owner in the broker is that teammate, so an approval goes to them. */
export const memberCapability = (member: string, name: string) => "mcp:" + member + "/" + name;

export class MemberMcps {
  private keys: SecretStore | null;
  private now: () => number;
  private failed = new Map<string, number>();
  private open = new Map<string, Set<McpConnection>>();
  constructor(private o: MemberMcpOpts) {
    // Without a keychain in this home, asking macOS could only fail or raise a system dialog.
    this.keys = o.keys ?? (process.platform === "darwin" && !existsSync(join(homedir(), "Library", "Keychains")) ? null : Bun.secrets);
    this.now = o.now ?? Date.now;
    o.db.exec(`CREATE TABLE IF NOT EXISTS member_mcps (
      id TEXT PRIMARY KEY, factory TEXT NOT NULL, member TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL,
      token INTEGER NOT NULL, sealed TEXT NOT NULL, tools INTEGER NOT NULL, problem TEXT, created_at TEXT NOT NULL,
      UNIQUE (factory, member, name))`);
  }

  // ------------------------------------------------------------------ settings
  private mine(p: Principal) {
    if (key(p) === key(this.o.owner)) throw new McpError(403, "owner", "The owner's MCP servers are set up on this Mac, not here.");
    if (p.kind !== "user" || !this.o.active(key(p))) throw new McpError(404, "factory_not_found", "Factory not found");
    return key(p);
  }
  private rows(member: string) {
    return this.o.db.query("SELECT * FROM member_mcps WHERE factory = ? AND member = ? ORDER BY created_at, rowid").all(this.o.factory, member) as Row[];
  }
  private view(r: Row): MemberMcp {
    return { id: r.id, name: r.name, host: r.host, hasToken: !!r.token, tools: r.tools, ...(r.problem ? { problem: r.problem } : {}), createdAt: r.created_at };
  }
  list(p: Principal) {
    return this.rows(this.mine(p)).map(r => this.view(r));
  }

  /** Connects first: a server that can't be used is not kept. */
  async add(p: Principal, body: Record<string, unknown>) {
    const member = this.mine(p);
    const bad = (message: string) => new McpError(400, "invalid", message);
    const { name, url: address, token, header = "Authorization" } = body;
    if (typeof name !== "string" || !NAME.test(name) || name.includes("__"))
      throw bad("Use a short name with lowercase letters, digits, dashes or underscores.");
    if (typeof address !== "string" || address.length > 2048 || !URL.canParse(address)) throw bad("Enter the server's full web address.");
    const url = new URL(address);
    if (url.username || url.password || url.hash) throw bad("Put the token in the token field, not in the address.");
    if (token !== undefined && (typeof token !== "string" || !/^[\x21-\x7e](?:[\x20-\x7e]{0,8190}[\x21-\x7e])?$/.test(token))) throw bad("That token has characters a token can't have.");
    if (typeof header !== "string" || !HEADER.test(header) || RESERVED.has(header.toLowerCase())) throw bad("That header name can't be used.");
    const taken = this.rows(member);
    if (taken.some(r => r.name === name)) throw new McpError(409, "conflict", "You already have a server with that name.");
    if (taken.length >= MAX_SERVERS) throw new McpError(409, "limit", "You can add up to " + MAX_SERVERS + " servers. Remove one first.");
    await (this.o.allowed ?? publicHttps)(url);
    const settings: Settings = { url: url.href, headers: token === undefined ? {}
      : { [header]: header.toLowerCase() === "authorization" && !/^[A-Za-z]+ \S/.test(token) ? "Bearer " + token : token } };
    const id = "mm_" + randomBytes(9).toString("hex");
    let tools = 0;
    try {
      const { client, infos } = await this.connect(name, settings, AbortSignal.timeout(this.o.openMs ?? OPEN_MS));
      tools = infos.length;
      client.close();
    } catch (e) { throw new McpError(422, "unreachable", this.reason(e, settings)); }
    const sealed = await this.seal(member, id, settings);
    try {
      // Membership and the name are checked again: connecting took a while.
      this.mine(p);
      this.o.db.query("INSERT INTO member_mcps (id, factory, member, name, host, token, sealed, tools, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, this.o.factory, member, name, url.host, token === undefined ? 0 : 1, sealed, tools, new Date(this.now()).toISOString());
    } catch (e) {
      void this.forget(id);
      if (e instanceof McpError) throw e;
      throw new McpError(409, "conflict", "You already have a server with that name.");
    }
    return this.view(this.rows(member).find(r => r.id === id)!);
  }
  remove(p: Principal, id: string) {
    const row = this.rows(this.mine(p)).find(r => r.id === id);
    if (!row) throw new McpError(404, "not_found", "MCP server not found");
    this.drop(row);
    return this.view(row);
  }
  /** A removed member's servers end here, for good: re-adding the member brings none back. */
  removeAll(p: Principal) {
    for (const row of this.rows(key(p))) this.drop(row);
  }
  private drop(row: Row) {
    this.o.db.query("DELETE FROM member_mcps WHERE id = ?").run(row.id);
    for (const c of this.open.get(row.id) ?? []) c.close();
    this.open.delete(row.id);
    this.failed.delete(row.id);
    void this.forget(row.id);
  }

  // ------------------------------------------------------------------- secrets
  private async within<T>(ask: (keys: SecretStore) => Promise<T>): Promise<T> {
    const off = new McpError(503, "locked", "This Mac's keychain isn't available, so your token can't be stored safely. Try again later.");
    if (!this.keys) throw off;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const asked = ask(this.keys);
    asked.catch(() => {});
    try { return await Promise.race([asked, new Promise<never>((_, no) => { timer = setTimeout(() => no(off), SECRET_MS); })]); }
    catch { throw off; }
    finally { clearTimeout(timer); }
  }
  private forget(id: string) {
    return this.within(k => k.delete({ service: SERVICE, name: id })).catch(() => false);
  }
  private aad(member: string, id: string) {
    return Buffer.from([this.o.factory, member, id].join("\n"));
  }
  private async seal(member: string, id: string, settings: Settings) {
    const secret = randomBytes(32), iv = randomBytes(12), c = createCipheriv("aes-256-gcm", secret, iv).setAAD(this.aad(member, id));
    const text = Buffer.concat([c.update(JSON.stringify(settings), "utf8"), c.final()]);
    await this.within(k => k.set({ service: SERVICE, name: id, value: secret.toString("hex") }));
    return Buffer.concat([iv, c.getAuthTag(), text]).toString("base64");
  }
  private async unseal(row: Row): Promise<Settings> {
    const secret = await this.within(k => k.get({ service: SERVICE, name: row.id }));
    if (!secret) throw new McpError(410, "lost", "Its token is no longer in this Mac's keychain. Remove the server and add it again.");
    const raw = Buffer.from(row.sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", Buffer.from(secret, "hex"), raw.subarray(0, 12)).setAAD(this.aad(row.member, row.id));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as Settings;
  }

  // --------------------------------------------------------------- connections
  private async connect(name: string, settings: Settings, signal: AbortSignal): Promise<{ client: McpConnection; infos: McpToolInfo[] }> {
    const allowed = this.o.allowed ?? publicHttps;
    const guarded = (async (input: string, init?: RequestInit) => {
      await allowed(new URL(input));
      return fetch(input, { ...init, redirect: "manual" });
    }) as typeof fetch;
    const work = (async () => {
      const client = await openRemoteMcp(name, settings, { literal: true, fetch: guarded });
      try {
        const infos = await client.listTools();
        signal.throwIfAborted();
        return { client, infos: infos.filter(t => typeof t?.name === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(t.name)) };
      } catch (e) { client.close(); throw e; }
    })();
    const late = Promise.withResolvers<never>();
    const stop = () => late.reject(new McpError(504, "timeout", "The server didn't answer in time."));
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    late.promise.catch(() => {});
    work.catch(() => {});
    try { return await Promise.race([work, late.promise]); }
    finally { signal.removeEventListener("abort", stop); }
  }
  /** Plain words, without the address or the token. */
  private reason(e: unknown, settings: Settings) {
    if (e instanceof McpError) return e.message;
    if (e instanceof McpHttpError) {
      if (e.status === 401 || e.status === 403) return "The server refused the token. Servers that only offer a browser sign-in can't be used yet.";
      return "The server answered with error " + e.status + ". Check the address.";
    }
    return this.clean("Couldn't connect to the server. " + (e instanceof Error ? e.message : ""), settings).slice(0, 300).trim();
  }
  private clean(text: string, settings: Settings) {
    const values = Object.values(settings.headers);
    for (const secret of [settings.url, ...values, ...values.map(v => v.replace(/^[A-Za-z]+ /, ""))])
      if (secret.length >= 4) text = text.replaceAll(secret, "[hidden]");
    return text;
  }
  private note(id: string, tools: number | undefined, problem: string | null) {
    this.o.db.query("UPDATE member_mcps SET tools = COALESCE(?, tools), problem = ? WHERE id = ?").run(tools ?? null, problem, id);
  }

  /** AgentLoop initiatorTools: this teammate's servers, opened for one turn. A server that fails costs only its own tools. */
  async tools(who: UserPrincipal, signal: AbortSignal, broker: Pick<CapabilityBroker, "registerCapability">): Promise<{ tools: ToolDef[]; close(): void } | undefined> {
    const member = key(who);
    if (member === key(this.o.owner) || !this.o.active(member)) return;
    const rows = this.rows(member).filter(r => this.now() - (this.failed.get(r.id) ?? -Infinity) >= REST_MS);
    if (!rows.length) return;
    const within = AbortSignal.any([signal, AbortSignal.timeout(this.o.openMs ?? OPEN_MS)]);
    const closers: (() => void)[] = [];
    const found = await Promise.all(rows.map(async (row): Promise<ToolDef[]> => {
      let settings: Settings = { url: "", headers: {} };
      try {
        settings = await this.unseal(row);
        const { client, infos } = await this.connect(row.name, settings, within);
        const kept = () => this.o.active(member) && !!this.o.db.query("SELECT 1 FROM member_mcps WHERE id = ?").get(row.id);
        // Removed while it was opening.
        if (!kept()) { client.close(); return []; }
        const using = this.open.get(row.id) ?? new Set();
        this.open.set(row.id, using.add(client));
        closers.push(() => { using.delete(client); client.close(); });
        this.failed.delete(row.id);
        this.note(row.id, infos.length, null);
        const capability = memberCapability(who.id, row.name);
        broker.registerCapability(capability, { kind: "user", id: who.id });
        const guarded: Pick<McpConnection, "callTool"> = {
          callTool: async (name, args, at) => {
            if (!kept()) return "error: this MCP server was removed";
            try { return this.clean(await client.callTool(name, args, at), settings); }
            catch (e) { throw at?.aborted ? e : new Error(this.clean(e instanceof Error ? e.message : String(e), settings)); }
          },
        };
        return infos.map(info => mcpToolDef(guarded, row.name, info, capability));
      } catch (e) {
        if (!signal.aborted) {
          this.failed.set(row.id, this.now());
          this.note(row.id, undefined, this.reason(e, settings));
        }
        return [];
      }
    }));
    return { tools: found.flat(), close: () => { for (const c of closers) c(); } };
  }
}
