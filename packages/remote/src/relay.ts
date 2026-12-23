// The relay: the only internet-facing process. It authenticates browsers by
// Google Workspace ID token, allows only the remote operation set, and
// forwards the request, with the ID token unchanged, to the outbound connector
// serving that workspace. It doesn't decide identity, membership or role: the
// connector re-verifies the token, and the host decides using the member's own
// bearer (backend v2). It holds no owner or member credential, only the SHA-256 of
// each connector secret, and keeps no sessions or cookies.
//
//   GET  /healthz                      liveness, no detail
//   GET  /v1/session                   { email, workspaces:[{ id, name, online }] }
//   POST /v1/factory                   { op, project:<workspaceId>, ... } -> host-derived JSON
//   GET  /v1/connect   (WebSocket)     connector: Authorization: Bearer <secret>, X-Connector-Id
//                                      [, X-Connector-Protocol: 2]. Close 4001 = duplicate
//                                      protocol-2 connector; 409 = older connector refused
//                                      while a protocol-2 one holds the id.

import type { Server, ServerWebSocket } from "bun";
import { createHash, timingSafeEqual } from "node:crypto";
import type { RelayConfig, Workspace } from "./config";
import { AuthError, type Identity } from "./google";
import { relayOp } from "./policy";
import { makeLog, redactText, type Log } from "./redact";
import { MAX_BODY, MAX_FRAME, type Control, type ToConnector, type ToRelay } from "./wire";

type Verify = (token: string) => Promise<Identity>;
// protocol 2 (#1770): connectors that send x-connector-protocol: 2. Older connectors are 1.
interface Conn { id: string; workspaces: Set<string>; protocol: 1 | 2 }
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
  private server: Server<Conn> | null = null;
  private sockets = new Map<string, ServerWebSocket<Conn>>();
  private pending = new Map<string, Pending>();
  private buckets = new Map<string, { n: number; reset: number }>();
  private swept = 0;
  private seq = 0;
  private workspaces: Workspace[];
  readonly log: Log;

  constructor(private o: RelayOpts) {
    this.log = o.log ?? makeLog(() => []);
    this.workspaces = o.config.connectors.flatMap(c => c.workspaces);
  }

  get url() { return `http://${this.server!.hostname}:${this.server!.port}`; }
  /** For tests: live rate-limit buckets. */
  get bucketCount() { return this.buckets.size; }

  start(): this {
    this.server = Bun.serve<Conn>({
      hostname: this.o.config.host,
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
          this.log("connector.open", { connector: ws.data.id, protocol: ws.data.protocol });
        },
        close: ws => {
          if (this.sockets.get(ws.data.id) !== ws) return;
          this.sockets.delete(ws.data.id);
          this.log("connector.close", { connector: ws.data.id });
          for (const [id, p] of this.pending) if (ws.data.workspaces.has(p.workspace)) { p.fail(503, "Factory went offline."); this.pending.delete(id); }
        },
        message: (ws, raw) => this.fromConnector(ws, raw),
      },
    });
    return this;
  }

  stop() { this.server?.stop(true); this.server = null; }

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
    if (!url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404 });

    // Browser routes: an exact allowed origin only. A missing Origin is refused too.
    if (!this.allows(req.headers.get("origin"))) {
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
      return Response.json({
        email: who.email,
        workspaces: this.workspaces.map(w => ({ id: w.id, name: w.name, online: this.socketFor(w.id) !== null })),
      }, { headers: this.cors(req) });
    }
    if (url.pathname === "/v1/factory" && req.method === "POST") return this.factory(req, who, m[1]!);
    return this.deny(req, 404, "Not found.");
  }

  private async factory(req: Request, who: Identity, idToken: string): Promise<Response> {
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
    // The connector re-verifies this token itself; the relay asserts no identity.
    return this.forward(req, ws, { workspace, idToken, body });
  }

  private forward(req: Request, ws: ServerWebSocket<Conn>, r: Omit<Extract<ToConnector, { t: "req" }>, "t" | "id">): Promise<Response> {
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
          if (kind === "ndjson") this.server?.timeout(req, 0);
          resolve(new Response(stream, { status, headers: { ...this.cors(req), "Content-Type": kind === "ndjson" ? "application/x-ndjson" : "application/json" } }));
        },
        fail: (status, message) => {
          cleanup();
          if (!settled) { settled = true; resolve(this.deny(req, status, message)); }
          else try { ctl.close(); } catch { /* closed */ }
        },
        data: chunk => { try { ctl.enqueue(enc.encode(redactText(chunk, []))); } catch { /* closed */ } },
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

  private fromConnector(ws: ServerWebSocket<Conn>, raw: string | Buffer) {
    let f: ToRelay;
    try { f = JSON.parse(String(raw)); } catch { ws.close(1003, "bad frame"); return; }
    if ((f as ToRelay | Control | undefined)?.t === "ping") { ws.send(JSON.stringify({ t: "pong" } satisfies Control)); return; }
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
    if (server.upgrade(req, { data: { id: spec!.id, workspaces: new Set(spec!.workspaces.map(w => w.id)), protocol } })) return undefined;
    return new Response("Upgrade failed", { status: 400 });
  }

  private socketFor(workspace: string): ServerWebSocket<Conn> | null {
    for (const ws of this.sockets.values()) if (ws.data.workspaces.has(workspace)) return ws;
    return null;
  }

  private take(email: string): boolean {
    const now = (this.o.now ?? Date.now)();
    // Drop expired buckets at most once a minute so the map stays bounded by active users.
    if (now - this.swept > 60_000) {
      for (const [k, v] of this.buckets) if (v.reset < now) this.buckets.delete(k);
      this.swept = now;
    }
    const b = this.buckets.get(email);
    if (!b || b.reset < now) { this.buckets.set(email, { n: 1, reset: now + 60_000 }); return true; }
    return ++b.n <= (this.o.rateLimit ?? 240);
  }
}
