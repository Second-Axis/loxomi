// The local connector: runs next to lm on the home machine and dials OUT to
// the relay over wss. Nothing listens on this machine for remote traffic, and
// the owner console (127.0.0.1:3410) is never contacted or tunneled.
//
// Every request:
//   1. verifies the forwarded Google ID token itself (signature against cached
//      JWKS, audience, expiry, issuer, verified Workspace email). No identity
//      or role from the relay or the body is trusted. A bad token gets 401.
//   2. maps the verified email to the host member "user:<email>" (task 134).
//   3. "enroll": pairs this member and Google subject by one-time code.
//      Anything else: uses that member's paired bearer, and answers 403
//      enrollment_required when there isn't one.
//   4. calls the host's /factories routes with that bearer and returns the
//      host's answer. Host-side 401 (removed) becomes 403 enrollment_required,
//      so a host problem never signs the person out of Google. Agent chats run
//      through the console's bridge with the same member bearer (memberDispatch).
// An outside agent's request (task 886) carries a connection's own secret instead of a Google token. The
// connector passes it to the project's host and the host's answer back. Only the host can tell whose it is.
// A member's request never uses the owner bearer. Who is a member is the host's
// to say: a kept pairing (enrollment.ts) is useless once the host drops it.

import { MemoryEnrollments, type CredentialSource, type Who } from "./enrollment";
import { AuthError, NotInvited, type Identity } from "./google";
import { memberFor } from "./memberid";
import { memberChatOp, ownerOp, publicOp, remoteOp } from "./policy";
import { isOwner, ownerBinding, OwnerError, pendingFor, requestOwner } from "./owner";
import type { MemberDispatch, OwnerDispatch } from "./ownerBridge";
import { remoteDir, workspaceStarting } from "./host";
import { redactText, type Log, makeLog } from "./redact";
import { LmError, settingsDispatch, validLoopback, type MemberHost, type Reply } from "./settings";
import type { Control, McpCall, ToConnector, ToRelay } from "./wire";
export type { CredentialSource } from "./enrollment";

export interface ConnectorOpts {
  relayUrl: string;           // wss://relay.example.com/v1/connect, or ws://127.0.0.1:<port>/v1/connect in local mode
  connectorId: string;
  secret: string;             // connector secret; the relay holds only its SHA-256
  workspaces: string[];       // workspace ids this connector serves
  /** Independent Google ID token verification (googleVerifier with cached JWKS). */
  verify: (idToken: string, workspace: string) => Promise<Identity>;
  /** Defaults to in-memory pairing by enrollment code (MemoryEnrollments). */
  credentials?: CredentialSource;
  baseFor: (workspace: string) => Promise<string>; // loopback host base, e.g. http://127.0.0.1:4100
  /** The project whose id starts with these 16 characters, for an outside agent. Defaults to the ones LM runs here. */
  projectStarting?: (start: string) => Promise<string | null>;
  allowInsecureRelay?: boolean; // the relay on this machine (local mode) and tests: permits ws://127.0.0.1, nothing else
  transport?: typeof fetch;
  log?: Log;
  reconnect?: boolean;
  /** Owner requests from a bound owner identity (owner.ts) run through the console's own dispatch. Absent: member-only, as before. */
  owner?: OwnerDispatch;
  /** A paired member's agent chats (task 317), on the member's own bearer. Absent: Settings, jobs and the Queue only. */
  member?: MemberDispatch;
  /** Where owner.json and owner-pending.json live. Defaults to ~/.loxomi/remote. */
  ownerDir?: string;
  /** How often an open stream rechecks the owner's binding or the member's pairing. */
  ownerRecheckMs?: number;
  /** The relay replaced this connector: 4001 = another protocol-2 connector, 4000 = an older relay. The connector stays stopped. */
  onReplaced?: (code: 4000 | 4001) => void;
  /** First reconnect delay; doubles up to 60 s. Tests shorten it. */
  retryMs?: number;
  /** Liveness: a {t:"ping"} this often, and a reconnect when no {t:"pong"} arrives within pongTimeoutMs. */
  pingMs?: number;
  pongTimeoutMs?: number;
}

/** Sent on the relay handshake. A protocol-2 relay refuses protocol-1 connectors while this one holds the id. */
export const CONNECTOR_PROTOCOL = "2";
/** The oldest LM.app that this Factory works with, as its team protocol (apps/factory-ui/lib/team/types.ts TEAM_PROTOCOL). An
 *  older app stops and says that it needs an update. Raise it only when an older one would show or do something wrong. */
export const TEAM_APP = 1;

/** Why an open stream was ended, sent as its last line. */
type StreamEnd = "owner_revoked" | "membership_ended" | "session_expired";
const NEEDS_OWNER = { error: "That action needs this Mac's owner.", code: "owner_required" };
const NOT_REMOTE = { error: "That action isn't available remotely." };
const MAX_RETRY_MS = 60_000;

const required = { error: "Enter the Factory sign-in code an admin gave you to finish signing in.", code: "enrollment_required" };

export class Connector {
  private ws: WebSocket | null = null;
  private inflight = new Map<string, AbortController>();
  private stopped = false;
  private everOpened = false;
  private backoff: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private credentials: CredentialSource;
  readonly log: Log;

  constructor(private o: ConnectorOpts) {
    const u = new URL(o.relayUrl);
    const insecureOk = o.allowInsecureRelay && u.protocol === "ws:" && u.hostname === "127.0.0.1";
    if (u.protocol !== "wss:" && !insecureOk) throw new Error("connector: relay URL must be wss://");
    if (!/^[a-z0-9-]{1,64}$/.test(o.connectorId)) throw new Error("connector: bad id");
    if (typeof o.secret !== "string" || o.secret.length < 32) throw new Error("connector: secret must be at least 32 characters");
    if (o.workspaces.length === 0) throw new Error("connector: no workspaces");
    if (typeof o.verify !== "function") throw new Error("connector: a Google ID token verifier is required");
    this.credentials = o.credentials ?? new MemoryEnrollments(o.transport);
    if (typeof this.credentials.bearer !== "function") throw new Error("connector: invalid member credential source");
    this.log = o.log ?? makeLog(() => [this.o.secret]);
    this.backoff = o.retryMs ?? 1000;
  }

  /**
   * Resolves once the relay accepts the socket; rejects when the FIRST attempt is refused (the
   * supervisor's backoff handles that). After a socket has opened once, every drop, refusal or
   * dead relay is retried with backoff (retryMs doubling to 60 s) until it connects again. Only
   * stop() and a relay replacement (4000/4001, see onReplaced) end it.
   */
  start(): Promise<void> {
    this.stopped = false;
    return this.connect();
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.o.relayUrl, { headers: {
        authorization: "Bearer " + this.o.secret, "x-connector-id": this.o.connectorId, "x-connector-protocol": CONNECTOR_PROTOCOL,
        "x-connector-features": "mcp",
      } } as unknown as string[]);
      this.ws = ws;
      let opened = false;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        opened = true; this.everOpened = true; this.backoff = this.o.retryMs ?? 1000;
        this.log("relay.open", { connector: this.o.connectorId });
        this.startPing(ws);
        resolve();
      };
      ws.onmessage = ev => { if (this.ws === ws) void this.onFrame(String(ev.data), ws); };
      ws.onclose = (ev: CloseEvent) => {
        if (!opened) reject(new Error("connector: relay refused the connection"));
        if (this.ws !== ws) return; // already given up on (dead relay) or superseded
        this.ws = null;
        this.dropSocketState();
        if (opened && !this.stopped && (ev.code === 4000 || ev.code === 4001)) {
          // Replaced: never flap against another connector. The supervisor decides what happens next.
          this.stopped = true;
          this.log("relay.replaced", { connector: this.o.connectorId, code: ev.code });
          this.o.onReplaced?.(ev.code);
          return;
        }
        if (opened) this.log("relay.closed", { connector: this.o.connectorId, code: ev.code });
        if (this.everOpened) this.retry();
      };
      ws.onerror = () => { /* onclose follows */ };
    });
  }

  private retry() {
    if (this.stopped || this.o.reconnect === false) return;
    const wait = this.backoff; this.backoff = Math.min(this.backoff * 2, MAX_RETRY_MS);
    this.log("relay.retry", { connector: this.o.connectorId, inMs: wait });
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { if (!this.stopped) this.connect().catch(() => { /* onclose schedules the next try */ }); }, wait);
  }

  private startPing(ws: WebSocket) {
    this.stopPing();
    const every = this.o.pingMs ?? 30_000, grace = this.o.pongTimeoutMs ?? 10_000;
    this.pingTimer = setInterval(() => {
      if (this.ws !== ws || this.pongTimer) return;
      try { ws.send(JSON.stringify({ t: "ping" } satisfies Control)); } catch { /* the pong timer decides */ }
      this.pongTimer = setTimeout(() => this.giveUp(ws), grace);
    }, every);
  }
  private stopPing() {
    clearInterval(this.pingTimer); this.pingTimer = undefined;
    clearTimeout(this.pongTimer); this.pongTimer = undefined;
  }
  /** No pong: treat the relay as gone (e.g. a half-open TCP connection after a host change) and reconnect now. */
  private giveUp(ws: WebSocket) {
    if (this.ws !== ws) return;
    this.log("relay.unresponsive", { connector: this.o.connectorId });
    this.log("relay.closed", { connector: this.o.connectorId, code: 1006 });
    this.ws = null;
    this.dropSocketState();
    try { ws.close(); } catch { /* already gone */ }
    this.retry();
  }
  private dropSocketState() {
    this.stopPing();
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.stopPing();
    const ws = this.ws; this.ws = null;
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
    ws?.close();
  }

  /** Frames go only to the socket the request arrived on; after a reconnect, an old request's frames are dropped. */
  private send(ws: WebSocket, f: ToRelay | Control) { if (this.ws === ws) ws.send(JSON.stringify(f)); }

  private replyOn(ws: WebSocket, id: string, status: number, body: unknown, secrets: string[] = [], op?: unknown) {
    const chunk = redactText(JSON.stringify(body), [this.o.secret, ...secrets], op);
    for (const f of [{ t: "head", id, status, kind: "json" }, { t: "data", id, chunk }, { t: "end", id }] as ToRelay[]) this.send(ws, f);
  }

  private async outside(f: McpCall, ws: WebSocket) {
    const ctl = new AbortController();
    this.inflight.set(f.id, ctl);
    try {
      if (f.path !== "/mcp" && f.path !== "/mcp/token") return;
      let base: string;
      try {
        const workspace = this.o.workspaces.find(w => w.startsWith(f.project)) ?? await (this.o.projectStarting ?? workspaceStarting)(f.project);
        if (!workspace) throw new Error("not running");
        base = validLoopback(await this.o.baseFor(workspace));
      } catch { return this.send(ws, { t: "away", id: f.id }); }
      const res = await (this.o.transport ?? fetch)(base + f.path, { method: "POST", headers: f.headers, body: f.body, redirect: "error",
        signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(35_000)]) });
      const text = await res.text();
      this.log("mcp.done", { project: f.project, path: f.path, status: res.status });
      // 503: LM is stopping there, and took nothing.
      this.send(ws, res.status === 503 ? { t: "away", id: f.id } : { t: "answer", id: f.id, status: res.status, type: res.headers.get("content-type") ?? "application/json", text });
    } catch (e) {
      const refused = /ConnectionRefused|ECONNREFUSED/.test(String((e as { code?: unknown }).code));
      this.log("mcp.failed", { project: f.project, path: f.path, reason: refused ? "not running" : ctl.signal.aborted ? "cancelled" : "no answer" });
      // Anything but a refused connection may have reached LM.
      if (!ctl.signal.aborted) this.send(ws, { t: "away", id: f.id, ...(refused ? {} : { sent: true }) });
    } finally { this.inflight.delete(f.id); }
  }

  private async onFrame(raw: string, ws: WebSocket) {
    let f: ToConnector | Control;
    try { f = JSON.parse(raw); } catch { return; }
    // Anything that isn't a frame object (null, a number, an array) is ignored: a throw here would end the process.
    if (!f || typeof f !== "object" || Array.isArray(f)) return;
    if (f.t === "pong") { clearTimeout(this.pongTimer); this.pongTimer = undefined; return; }
    if (f.t === "ping") { this.send(ws, { t: "pong" }); return; }
    if (f.t === "hello") { if (typeof f.mcpUrl === "string") this.log("mcp.address", { url: f.mcpUrl }); return; }
    if (f.t === "mcp") return this.outside(f, ws);
    if (f.t === "cancel") { this.inflight.get(f.id)?.abort(); this.inflight.delete(f.id); return; }
    if (f.t !== "req" || typeof f.id !== "string") return;
    const { id, workspace, idToken, body } = f;
    const secrets = typeof idToken === "string" ? [idToken] : [];
    const reply = (rid: string, status: number, b: unknown, more: string[] = [], op?: unknown) => this.replyOn(ws, rid, status, b, more, op);
    if (!this.o.workspaces.includes(workspace) || body?.project !== workspace) return reply(id, 403, { error: "Workspace not served here." }, secrets);
    const ownerCapable = !!this.o.owner && (ownerOp(body.op) || publicOp(body.op));
    if (!remoteOp(body.op) && !ownerCapable) return reply(id, 403, NOT_REMOTE, secrets);

    let identity: Identity;
    try { identity = await this.o.verify(String(idToken ?? ""), workspace); }
    catch (e) {
      this.log("auth.denied", { reason: e instanceof AuthError ? e.message : "verifier unavailable" });
      if (e instanceof NotInvited) return reply(id, 403, { error: e.message, code: "not_invited" }, secrets);
      return e instanceof AuthError ? reply(id, 401, { error: "Sign in again." }) : reply(id, 503, { error: "Sign-in unavailable." });
    }
    // Owner authority: a verified token matching the locally approved binding for this workspace. Re-read every request.
    const ownerDir = this.o.ownerDir ?? remoteDir();
    const bound = this.o.owner ? ownerBinding(identity, workspace, ownerDir) : null;
    if (bound) {
      if (publicOp(body.op)) return reply(id, 200, { mode: "owner", workspace, expiresAt: bound.expiresAt }, secrets);
      if (!ownerOp(body.op)) return reply(id, 403, NOT_REMOTE, secrets);
      return this.ownerRequest(ws, id, identity, workspace, body, secrets, ownerDir, typeof identity.exp === "number" ? identity.exp * 1000 : 0);
    }
    const member = memberFor(identity.email);
    if (!member) return reply(id, 403, { error: "This account's email can't be a Factory member ID. Ask an admin." });
    const who: Who = { member, sub: identity.sub };
    if (!remoteOp(body.op)) {
      // Not the bound owner. owner-request asks the Mac's owner explicitly; session only reports; owner ops stay refused.
      if (body.op === "owner-request") {
        try {
          const r = requestOwner(identity, workspace, ownerDir);
          this.log("owner.requested", { workspace });
          return reply(id, 202, { code: "owner_binding_pending", ...r }, secrets);
        } catch (e) {
          if (e instanceof OwnerError && e.status === 429) return reply(id, 429, { error: e.message, code: e.code }, secrets);
          this.log("owner.request_failed", { reason: e instanceof OwnerError ? e.code : "error" });
          return reply(id, 503, { error: "Owner requests aren't available on this Mac right now.", code: "owner_unavailable" }, secrets);
        }
      }
      if (body.op !== "session") return reply(id, 403, NEEDS_OWNER, secrets);
      const ctl = new AbortController();
      const paired = await this.credentials.bearer(who, workspace, ctl.signal).catch(() => null);
      if (paired) return reply(id, 200, { mode: "member", principal: member, app: TEAM_APP }, [...secrets, paired]);
      const pending = pendingFor(identity, workspace, ownerDir);
      return reply(id, 200, { mode: "signed-out", reason: "enrollment_required", owner: pending ? "pending" : "none", app: TEAM_APP,
        ...(pending ? { expiresAt: pending.expiresAt } : {}) }, secrets);
    }

    const ctl = new AbortController();
    this.inflight.set(id, ctl);
    const code = body.op === "enroll" && typeof body.enrollmentToken === "string" ? body.enrollmentToken : "";
    let token: string | null = null;
    const hide = () => [...secrets, ...(token ? [token] : []), ...(code ? [code] : [])];
    try {
      const base = validLoopback(await this.o.baseFor(workspace));
      if (body.op === "enroll") {
        if (!this.credentials.enroll) throw new LmError(403, "Pairing isn't available on this host.");
        if (Object.keys(body).some(k => !["op", "project", "enrollmentToken"].includes(k))) throw new LmError(400, "Unexpected field.");
        const r = await this.credentials.enroll(who, workspace, code, base, ctl.signal);
        this.log("member.enrolled", { member, workspace });
        return reply(id, 200, { mode: "member", principal: r.principal }, hide());
      }
      token = await this.credentials.bearer(who, workspace, ctl.signal);
      if (!token) { this.log("member.unpaired", { member, workspace }); return reply(id, 403, required, hide()); }
      const host: MemberHost = { base, token };
      if (memberChatOp(body.op)) {
        if (!this.o.member) return reply(id, 403, NOT_REMOTE, hide());
        const { project: _, ...params } = body;
        const res = await this.o.member(params, host, ctl.signal);
        if (res.status === 401) {
          this.credentials.invalidate?.(who, workspace);
          this.log("member.dropped", { member, workspace, reason: "host 401" });
          return reply(id, 403, required, hide());
        }
        // The stream lasts as long as this pairing and the verified token do.
        const bearer = token, exp = typeof identity.exp === "number" ? identity.exp * 1000 : 0;
        await this.relayResponse(ws, id, res, ctl, hide(), { event: "member.stream", fields: { member, workspace, op: body.op } },
          async () => (await this.credentials.bearer(who, workspace, ctl.signal)) !== bearer ? "membership_ended"
            : Date.now() >= exp ? "session_expired" : undefined);
        this.log("op.done", { member, workspace, op: body.op, status: res.status });
        return;
      }
      const r: Reply = await settingsDispatch(body, host, ctl.signal, this.o.transport);
      if (r.status === 401) {
        // The host no longer knows this bearer (restart or revocation). Pair again; don't sign out of Google.
        this.credentials.invalidate?.(who, workspace);
        this.log("member.dropped", { member, workspace, reason: "host 401" });
        return reply(id, 403, required, hide());
      }
      if (r.status === 404 && (r.body as { code?: string } | null)?.code === "factory_not_found" && !(await this.stillMember(host, ctl.signal))) {
        this.credentials.invalidate?.(who, workspace);
        this.log("member.dropped", { member, workspace, reason: "removed" });
      }
      this.log("op.done", { member, workspace, op: body.op, status: r.status });
      reply(id, r.status, r.body, hide(), body.op);
    } catch (e) {
      const status = e instanceof LmError ? e.status : 503;
      const error = e instanceof LmError ? e.message : "Host unavailable.";
      const errCode = e instanceof LmError ? e.code : undefined;
      this.log("op.failed", { member, workspace, op: body.op, status, ...(errCode ? { code: errCode } : {}) });
      reply(id, status === 401 ? 403 : status, { error, ...(errCode ? { code: errCode } : {}) }, hide());
    } finally { this.inflight.delete(id); }
  }

  /**
   * One owner request through the console's dispatch. JSON replies go as one frame; NDJSON streams
   * line by line. An open stream rechecks every ownerRecheckMs: a revoked, expired or changed binding
   * ends it with {"type":"error","code":"owner_revoked"}, the verified token's exp with
   * {"type":"error","code":"session_expired"} (renew, then resume with after=), each as a last line.
   */
  private async ownerRequest(ws: WebSocket, id: string, identity: Identity, workspace: string, body: Record<string, unknown>, secrets: string[],
    ownerDir: string, tokenExpiresAt: number) {
    const ctl = new AbortController();
    this.inflight.set(id, ctl);
    try {
      const res = await this.o.owner!(body, workspace, ctl.signal);
      await this.relayResponse(ws, id, res, ctl, secrets, { event: "owner.stream", fields: { workspace, op: body.op }, json: "owner.op" },
        async () => !isOwner(identity, workspace, ownerDir) ? "owner_revoked" : Date.now() >= tokenExpiresAt ? "session_expired" : undefined);
    } catch {
      this.log("owner.failed", { workspace, op: body.op });
      if (!ctl.signal.aborted) this.replyOn(ws, id, 503, { error: "Host unavailable." }, secrets);
      else this.send(ws, { t: "end", id });
    } finally { this.inflight.delete(id); }
  }

  /** Sends one bridge Response on: JSON as one frame, NDJSON line by line while `over` says the stream may go on. */
  private async relayResponse(ws: WebSocket, id: string, res: Response, ctl: AbortController, secrets: string[],
    log: { event: string; fields: Record<string, unknown>; json?: string }, over: () => Promise<StreamEnd | undefined>) {
    const hide = (text: string) => redactText(text, [this.o.secret, ...secrets], log.fields.op);
    let watch: ReturnType<typeof setInterval> | undefined;
    let ended: StreamEnd | undefined;
    try {
      const ndjson = (res.headers.get("content-type") ?? "").includes("ndjson") && res.body;
      if (!ndjson) {
        const text = hide(await res.text());
        if (log.json) this.log(log.json, { ...log.fields, status: res.status });
        for (const f of [{ t: "head", id, status: res.status, kind: "json" }, { t: "data", id, chunk: text }, { t: "end", id }] as ToRelay[]) this.send(ws, f);
        return;
      }
      this.send(ws, { t: "head", id, status: res.status, kind: "ndjson" });
      const reader = res.body!.getReader();
      const stop = () => { reader.cancel().catch(() => {}); };
      ctl.signal.addEventListener("abort", stop, { once: true });
      const check = async () => {
        if (ended) return;
        ended = await over();
        if (ended) { this.log(log.event + "_ended", { ...log.fields, code: ended }); ctl.abort(); }
      };
      watch = setInterval(() => void check(), this.o.ownerRecheckMs ?? 5_000);
      this.log(log.event, log.fields);
      const decoder = new TextDecoder();
      let buffered = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, nl + 1);
          buffered = buffered.slice(nl + 1);
          if (ctl.signal.aborted) break;
          this.send(ws, { t: "data", id, chunk: hide(line) });
        }
        if (ctl.signal.aborted) break;
      }
      if (ended) this.send(ws, { t: "data", id, chunk: JSON.stringify({ type: "error", code: ended }) + "\n" });
      this.send(ws, { t: "end", id });
    } finally { if (watch) clearInterval(watch); }
  }

  /** A Factory-specific 404 doesn't mean removal. Check whether this bearer still sees any Factory. */
  private async stillMember(host: MemberHost, signal: AbortSignal): Promise<boolean> {
    try {
      const r = await settingsDispatch({ op: "factories" }, host, signal, this.o.transport);
      const list = (r.body as { factories?: unknown[] } | null)?.factories;
      return r.status === 200 && Array.isArray(list) && list.length > 0;
    } catch { return true; } // A host hiccup isn't revocation; the next request checks again.
  }
}
