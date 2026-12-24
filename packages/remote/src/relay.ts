// The relay: the only internet-facing process. It authenticates browsers by
// Google ID token, allows only the remote operation set, and
// forwards the request, with the ID token unchanged, to the outbound connector
// serving that workspace. It doesn't decide identity, membership or role: the
// connector re-verifies the token, and the host decides using the member's own
// bearer (backend v2). It holds no owner or member credential, only the SHA-256 of
// each connector secret, and keeps no sessions or cookies.
// Without a Google Workspace domain the relay can't tell an invited account from a
// stranger's, so /v1/session asks the connector and names only workspaces it admits.
//
//   GET  /  /app.js  /config.js …      the built page, only with config.webDir
//   GET  /healthz                      liveness, no detail
//   GET  /v1/session                   { email, workspaces:[{ id, name, online }] }
//   POST /v1/factory                   { op, project:<workspaceId>, ... } -> host-derived JSON
//   /mcp, /oauth/*, /.well-known/*     agents that run elsewhere, only with config.publicUrl (mcpEntry.ts)
//   GET  /v1/connect   (WebSocket)     connector: Authorization: Bearer <secret>, X-Connector-Id
//                                      [, X-Connector-Protocol: 2]. Close 4001 = duplicate
//                                      protocol-2 connector; 409 = older connector refused
//                                      while a protocol-2 one holds the id.

import type { Server, ServerWebSocket } from "bun";
import { loadPage, type PageServer } from "./page";
import { createHash, timingSafeEqual } from "node:crypto";
import type { RelayConfig, Workspace } from "./config";
import { AuthError, type Identity } from "./google";
import type { Away } from "./mcpAway";
import { SignInError, type FetchDocument, type SignInRequest } from "./mcpClients";
import { McpEntry } from "./mcpEntry";
import { connectOp, relayOp } from "./policy";
import { makeLog, redactText, type Log } from "./redact";
import { MAX_BODY, MAX_FRAME, type Control, type McpCall, type ToConnector, type ToRelay } from "./wire";

type Verify = (token: string) => Promise<Identity>;
// protocol 2 (#1770): connectors that send x-connector-protocol: 2. Older connectors are 1.
// mcp: it serves outside agents (x-connector-features: mcp). seen: when its last frame came. awake: a check under way.
interface Conn { id: string; workspaces: Set<string>; protocol: 1 | 2; mcp: boolean; seen: number; awake?: { ok: Promise<boolean>; heard: () => void } }
type McpAnswer = { status: number; text: string; type: string } | { away: Away };
interface Pending {
  workspace: string;
  head: (h: { status: number; kind: "json" | "ndjson" }) => void;
  fail: (status: number, message: string) => void;
  data: (chunk: string) => void;
  end: () => void;
}

export interface RelayOpts {
  config: RelayConfig;
  verify: Verify;
  log?: Log;
  /** Requests per minute per verified email. */
  rateLimit?: number;
  headTimeoutMs?: number;
  /** Bun's HTTP idle timeout in seconds (Bun's default is 10). Tests shorten it. */
  httpIdleTimeoutSec?: number;
  now?: () => number;
  /** How long a machine may take to show that it is awake, and an outside agent's request to be answered. Tests shorten both. */
  awakeMs?: number;
  mcpTimeoutMs?: number;
  fetchDocument?: FetchDocument;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const TOO_LARGE = { code: "too_large", error: "This is over the 28 MB remote limit." };

export class BodyTooLarge extends Error {}
/** Reads a body chunk by chunk and stops once it passes `limit` bytes, with or without Content-Length. */
export async function readCapped(req: Request, limit: number): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) { await reader.cancel().catch(() => {}); throw new BodyTooLarge(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class Relay {
  private servers: Server<Conn>[] = [];
  private page: PageServer | null;
  private sockets = new Map<string, ServerWebSocket<Conn>>();
  private pending = new Map<string, Pending>();
  private buckets = new Map<string, { n: number; reset: number }>();
  private swept = 0;
  private seq = 0;
  private asked = new Map<string, { ws: ServerWebSocket<Conn>; done: (r: McpAnswer) => void }>();
  private mcp: McpEntry | null;
  private workspaces: Workspace[];
  readonly log: Log;

  constructor(private o: RelayOpts) {
    this.log = o.log ?? makeLog(() => []);
    this.workspaces = o.config.connectors.flatMap(c => c.workspaces);
    this.page = o.config.webDir ? loadPage(o.config.webDir) : null;
    this.mcp = o.config.publicUrl ? new McpEntry({ publicUrl: o.config.publicUrl, page: o.config.allowedOrigin, log: this.log,
      pass: (call, req) => this.pass(call, req), take: (key, limit) => this.take(key, limit), read: readCapped,
      ...(o.fetchDocument ? { fetchDocument: o.fetchDocument } : {}) }) : null;
  }

  get url() { return `http://${this.servers[0]!.hostname}:${this.servers[0]!.port}`; }
  /** For tests: live rate-limit buckets. */
  get bucketCount() { return this.buckets.size; }

  start(): this {
    try { for (const host of [this.o.config.host, ...this.o.config.moreHosts ?? []]) this.servers.push(this.listen(host)); }
    catch (e) { this.stop(); throw e; }
    return this;
  }

  private listen(hostname: string): Server<Conn> {
    return Bun.serve<Conn>({
      hostname,
      port: this.o.config.port,
      maxRequestBodySize: MAX_BODY + 1024,
      ...(this.o.httpIdleTimeoutSec !== undefined ? { idleTimeout: this.o.httpIdleTimeoutSec } : {}),
      fetch: (req, server) => this.handle(req, server),
      websocket: {
        maxPayloadLength: MAX_FRAME,
        idleTimeout: 120,
        open: ws => {
          // A second protocol-2 connector for the same id is a duplicate: 4001 tells
          // it to stay stopped. Anything else keeps the old 4000 "replaced", which an
          // older connector answers by reconnecting once (and is then refused below).
          const prior = this.sockets.get(ws.data.id);
          if (prior && prior !== ws) {
            if (prior.data.protocol === 2 && ws.data.protocol === 2) prior.close(4001, "duplicate");
            else prior.close(4000, "replaced");
          }
          this.sockets.set(ws.data.id, ws);
          if (ws.data.mcp && this.mcp) ws.send(JSON.stringify({ t: "hello", mcpUrl: this.mcp.resource } satisfies Control));
          this.log("connector.open", { connector: ws.data.id, protocol: ws.data.protocol });
        },
        close: ws => {
          ws.data.awake?.heard();
          for (const a of [...this.asked.values()]) if (a.ws === ws) a.done({ away: "lost" });
          if (this.sockets.get(ws.data.id) !== ws) return;
          this.sockets.delete(ws.data.id);
          this.log("connector.close", { connector: ws.data.id });
          for (const [id, p] of this.pending) if (ws.data.workspaces.has(p.workspace)) { p.fail(503, "Factory went offline."); this.pending.delete(id); }
        },
        message: (ws, raw) => this.fromConnector(ws, raw),
      },
    });
  }

  stop() { for (const s of this.servers) s.stop(true); this.servers = []; }

  private allows(origin: string | null): origin is string {
    return origin !== null && (origin === this.o.config.allowedOrigin || !!this.o.config.moreOrigins?.includes(origin));
  }

  /** Names the origin this request came from, never the others that are allowed. */
  private cors(req: Request): Record<string, string> {
    const origin = req.headers.get("origin");
    return {
      "Access-Control-Allow-Origin": this.allows(origin) ? origin : this.o.config.allowedOrigin,
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };
  }

  private deny(req: Request, status: number, error: string) {
    return Response.json({ error }, { status, headers: this.cors(req) });
  }

  private async handle(req: Request, server: Server<Conn>): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (url.pathname === "/healthz" && req.method === "GET") return Response.json({ ok: true });
    if (url.pathname === "/v1/connect") return this.connect(req, server);
    if (this.mcp) {
      // An outside agent's read waits for news longer than Bun's idle timeout.
      if (url.pathname === "/mcp") server.timeout(req, 0);
      // The proxy in front adds the caller's address last. It only counts requests.
      const from = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || server.requestIP(req)?.address || "";
      const answer = await this.mcp.handle(req, url, from);
      if (answer) return answer;
    }
    if (!url.pathname.startsWith("/v1/")) return this.page?.(req, url.pathname) ?? new Response("Not found", { status: 404 });

    // Browser routes: an exact allowed origin only. A missing Origin is refused too, except from the page
    // this relay serves: browsers send no Origin on a same-origin GET. A cross-site request
    // without one still says so in Sec-Fetch-Site.
    const origin = req.headers.get("origin");
    const ownPage = !!this.page && origin === null && req.method === "GET" && (req.headers.get("sec-fetch-site") ?? "same-origin") === "same-origin";
    if (!this.allows(origin) && !ownPage) {
      return Response.json({ error: "Origin not allowed." }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: this.cors(req) });

    const m = /^Bearer ([A-Za-z0-9._-]{20,8192})$/.exec(req.headers.get("authorization") ?? "");
    if (!m) return this.deny(req, 401, "Sign in required.");
    let who: Identity;
    try { who = await this.o.verify(m[1]!); }
    catch (e) {
      this.log("auth.denied", { reason: e instanceof AuthError ? e.message : "verifier unavailable" });
      return e instanceof AuthError ? this.deny(req, 401, "Sign-in rejected.") : this.deny(req, 503, "Sign-in unavailable.");
    }
    if (!this.take(who.email)) return this.deny(req, 429, "Slow down.");

    if (url.pathname === "/v1/session" && req.method === "GET") {
      if (!this.o.config.domain) return this.invitedSession(req, server, who, m[1]!);
      return Response.json({
        email: who.email,
        workspaces: this.workspaces.map(w => ({ id: w.id, name: w.name, online: this.socketFor(w.id) !== null })),
      }, { headers: this.cors(req) });
    }
    if (url.pathname === "/v1/factory" && req.method === "POST") return this.factory(req, server, who, m[1]!);
    return this.deny(req, 404, "Not found.");
  }

  /** No Workspace domain: list only the workspaces whose connector admits this account. */
  private async invitedSession(req: Request, server: Server<Conn>, who: Identity, idToken: string): Promise<Response> {
    const asked = await Promise.all(this.workspaces.flatMap(w => {
      const ws = this.socketFor(w.id);
      if (!ws) return [];
      return [this.forward(req, server, ws, { workspace: w.id, idToken, body: { op: "session", project: w.id } })
        .then(async r => ({ w, status: r.status, body: await r.json().catch(() => null) as { error?: string; code?: string } | null }))];
    }));
    // With every connector away nobody can vouch for this account, so no workspace is named.
    if (!asked.length) return this.deny(req, 503, "Factory is offline.");
    const admitted = asked.filter(a => a.status === 200).map(a => ({ id: a.w.id, name: a.w.name, online: true }));
    if (admitted.length) return Response.json({ email: who.email, workspaces: admitted }, { headers: this.cors(req) });
    const a = asked.find(a => a.status !== 403) ?? asked[0]!;
    this.log("session.refused", { email: who.email, status: a.status });
    return Response.json({ error: a.body?.error ?? "Sign-in unavailable.", ...(a.body?.code ? { code: a.body.code } : {}) }, { status: a.status, headers: this.cors(req) });
  }

  private async factory(req: Request, server: Server<Conn>, who: Identity, idToken: string): Promise<Response> {
    if (req.headers.get("content-type") !== "application/json") return this.deny(req, 415, "JSON required.");
    // The rest of an oversized upload is never read, so close the socket instead of leaving it half-read for reuse.
    const tooLarge = () => Response.json(TOO_LARGE, { status: 413, headers: { ...this.cors(req), Connection: "close" } });
    if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY) return tooLarge();
    let text: string;
    try { text = await readCapped(req, MAX_BODY); }
    catch { return tooLarge(); }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    } catch { return this.deny(req, 400, "Invalid JSON."); }

    if (!relayOp(body.op)) {
      this.log("op.refused", { email: who.email, op: String(body.op).slice(0, 40) });
      return this.deny(req, 403, "That action isn't available remotely.");
    }
    const workspace = typeof body.project === "string" ? body.project : "";
    if (!this.workspaces.some(w => w.id === workspace)) return this.deny(req, 404, "Unknown workspace.");
    const ws = this.socketFor(workspace);
    if (!ws) return this.deny(req, 503, "Factory is offline.");
    this.log("op.forward", { email: who.email, workspace, op: body.op });
    if (connectOp(body.op)) return this.connectProgram(req, server, ws, { workspace, idToken, body });
    // The connector re-verifies this token itself; the relay asserts no identity.
    return this.forward(req, server, ws, { workspace, idToken, body });
  }

  /** The person's choices and their yes for a program that signs in (mcpEntry.ts). */
  private async connectProgram(req: Request, server: Server<Conn>, ws: ServerWebSocket<Conn>, r: Omit<Extract<ToConnector, { t: "req" }>, "t" | "id">): Promise<Response> {
    if (!this.mcp) return this.deny(req, 403, "That action isn't available remotely.");
    let checked: { request: SignInRequest; body: Record<string, unknown> };
    try { checked = await this.mcp.checked(r.body); }
    catch (e) { return this.deny(req, 400, e instanceof SignInError ? e.message : "The sign-in can't go on right now."); }
    const res = await this.forward(req, server, ws, { ...r, body: checked.body });
    if (!res.ok) return res;
    const answer = await res.json() as Record<string, unknown>;
    if (r.body.op === "connect-approve")
      return typeof answer.code === "string" ? Response.json({ to: this.mcp.way(checked.request, { code: answer.code }) }, { headers: this.cors(req) }) : this.deny(req, 502, "LM gave no answer to the sign-in.");
    return Response.json({ ...answer, client: checked.body.client, cancel: this.mcp.way(checked.request, { error: "access_denied" }) }, { headers: this.cors(req) });
  }

  private forward(req: Request, server: Server<Conn>, ws: ServerWebSocket<Conn>, r: Omit<Extract<ToConnector, { t: "req" }>, "t" | "id">): Promise<Response> {
    const id = `r${++this.seq}`;
    return new Promise<Response>(resolve => {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      let settled = false;
      const enc = new TextEncoder();
      const timer = setTimeout(() => p.fail(504, "Factory did not answer."), this.o.headTimeoutMs ?? 20_000);
      const cleanup = () => { clearTimeout(timer); this.pending.delete(id); };
      const stream = new ReadableStream<Uint8Array>({
        start: c => { ctl = c; },
        cancel: () => { cleanup(); ws.send(JSON.stringify({ t: "cancel", id } satisfies ToConnector)); },
      });
      const p: Pending = {
        workspace: r.workspace,
        head: ({ status, kind }) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          // A stream may stay quiet longer than Bun's HTTP idle timeout (10 s by
          // default) between 15 s pings, so streamed answers are exempt from it.
          // The browser's abort and the connector's end still close it.
          if (kind === "ndjson") server.timeout(req, 0);
          resolve(new Response(stream, { status, headers: { ...this.cors(req), "Content-Type": kind === "ndjson" ? "application/x-ndjson" : "application/json" } }));
        },
        fail: (status, message) => {
          cleanup();
          if (!settled) { settled = true; resolve(this.deny(req, status, message)); }
          else try { ctl.close(); } catch { /* closed */ }
        },
        data: chunk => { try { ctl.enqueue(enc.encode(redactText(chunk, [], r.body.op))); } catch { /* closed */ } },
        end: () => { cleanup(); try { ctl.close(); } catch { /* closed */ } },
      };
      const frame = JSON.stringify({ t: "req", id, ...r } satisfies ToConnector);
      if (Buffer.byteLength(frame) > MAX_FRAME) { settled = true; clearTimeout(timer); resolve(Response.json(TOO_LARGE, { status: 413, headers: this.cors(req) })); return; }
      this.pending.set(id, p);
      req.signal.addEventListener("abort", () => {
        if (!this.pending.has(id)) return;
        cleanup(); ws.send(JSON.stringify({ t: "cancel", id } satisfies ToConnector));
      }, { once: true });
      ws.send(frame);
    });
  }

  /** One request of an outside agent, to the machine that serves its project. */
  private async pass(call: Omit<McpCall, "t" | "id">, req: Request): Promise<McpAnswer> {
    const own = this.workspaces.find(w => w.id.startsWith(call.project));
    // The owner's other projects aren't in the settings. With one machine there is no question which one has them.
    const ws = own ? this.socketFor(own.id) : this.o.config.connectors.length === 1 ? this.sockets.get(this.o.config.connectors[0]!.id) : undefined;
    if (!ws) return { away: own || this.o.config.connectors.length === 1 ? "machine" : "host" };
    if (!ws.data.mcp) return { away: "old" };
    // Asked before the request leaves: a machine that fell asleep keeps its connection open for a while, and
    // would get the request when it wakes up, after its sender was told that nothing was sent.
    if (!await this.awake(ws)) return { away: "machine" };
    const id = `m${++this.seq}`;
    return new Promise(resolve => {
      const done = (r: McpAnswer) => { if (this.asked.delete(id)) { clearTimeout(timer); resolve(r); } };
      const giveUp = () => { if (this.asked.has(id)) ws.send(JSON.stringify({ t: "cancel", id } satisfies ToConnector)); done({ away: "lost" }); };
      const timer = setTimeout(giveUp, this.o.mcpTimeoutMs ?? 40_000);
      this.asked.set(id, { ws, done });
      req.signal.addEventListener("abort", giveUp, { once: true });
      ws.send(JSON.stringify({ t: "mcp", id, ...call } satisfies ToConnector));
    });
  }

  private awake(ws: ServerWebSocket<Conn>): Promise<boolean> {
    if (Date.now() - ws.data.seen < 2_000) return Promise.resolve(true);
    if (ws.data.awake) return ws.data.awake.ok;
    let heard!: () => void;
    const ok = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        this.log("connector.asleep", { connector: ws.data.id });
        resolve(false);
        ws.terminate();
      }, this.o.awakeMs ?? 4_000);
      heard = () => { clearTimeout(timer); delete ws.data.awake; resolve(ws.readyState === WebSocket.OPEN); };
    });
    ws.data.awake = { ok, heard };
    ws.send(JSON.stringify({ t: "ping" } satisfies Control));
    return ok;
  }

  private fromConnector(ws: ServerWebSocket<Conn>, raw: string | Buffer) {
    ws.data.seen = Date.now();
    ws.data.awake?.heard();
    let f: ToRelay;
    try { f = JSON.parse(String(raw)); } catch { ws.close(1003, "bad frame"); return; }
    if ((f as ToRelay | Control | undefined)?.t === "ping") { ws.send(JSON.stringify({ t: "pong" } satisfies Control)); return; }
    if (f?.t === "answer" || f?.t === "away") {
      const a = this.asked.get(f.id);
      if (a?.ws !== ws) return;
      if (f.t === "away") a.done({ away: f.sent ? "lost" : "host" });
      else if (Number.isInteger(f.status) && f.status >= 200 && f.status <= 599 && typeof f.text === "string" && typeof f.type === "string") a.done({ status: f.status, text: f.text, type: f.type });
      return;
    }
    const p = this.pending.get(f?.id);
    // A connector may only answer requests that were routed to it.
    if (!p || !ws.data.workspaces.has(p.workspace)) return;
    if (f.t === "head" && Number.isInteger(f.status) && f.status >= 200 && f.status <= 599 && (f.kind === "json" || f.kind === "ndjson")) p.head(f);
    else if (f.t === "data" && typeof f.chunk === "string") p.data(f.chunk);
    else if (f.t === "end") p.end();
  }

  private connect(req: Request, server: Server<Conn>): Response | undefined {
    const id = req.headers.get("x-connector-id") ?? "";
    const m = /^Bearer (\S{32,512})$/.exec(req.headers.get("authorization") ?? "");
    const spec = this.o.config.connectors.find(c => c.id === id);
    // Constant-time compare of equal-length digests; a malformed configured hash never reaches timingSafeEqual.
    const want = spec && /^[0-9a-f]{64}$/.test(spec.secretSha256) ? Buffer.from(spec.secretSha256, "hex") : null;
    const ok = !!(want && m && timingSafeEqual(sha256(m[1]!), want));
    if (!ok || req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      this.log("connector.denied", { connector: id.slice(0, 64) });
      return new Response("Unauthorized", { status: 401 });
    }
    // Only an authenticated connector reaches this point. While a protocol-2 connector
    // holds this id, an older one is refused before the upgrade, so it never takes
    // the id back. Older code treats a refused handshake as final and goes quiet.
    const protocol = req.headers.get("x-connector-protocol") === "2" ? 2 : 1;
    if (protocol === 1 && this.sockets.get(spec!.id)?.data.protocol === 2) {
      this.log("connector.legacy_refused", { connector: spec!.id });
      return new Response("A newer connector is connected.", { status: 409 });
    }
    if (server.upgrade(req, { data: { id: spec!.id, workspaces: new Set(spec!.workspaces.map(w => w.id)), protocol,
      mcp: (req.headers.get("x-connector-features") ?? "").split(",").includes("mcp"), seen: Date.now() } })) return undefined;
    return new Response("Upgrade failed", { status: 400 });
  }

  private socketFor(workspace: string): ServerWebSocket<Conn> | null {
    for (const ws of this.sockets.values()) if (ws.data.workspaces.has(workspace)) return ws;
    return null;
  }

  private take(key: string, limit = this.o.rateLimit ?? 240): boolean {
    const now = (this.o.now ?? Date.now)();
    // Drop expired buckets at most once a minute so the map stays bounded by active users.
    if (now - this.swept > 60_000) {
      for (const [k, v] of this.buckets) if (v.reset < now) this.buckets.delete(k);
      this.swept = now;
    }
    const b = this.buckets.get(key);
    if (!b || b.reset < now) { this.buckets.set(key, { n: 1, reset: now + 60_000 }); return true; }
    return ++b.n <= limit;
  }
}
