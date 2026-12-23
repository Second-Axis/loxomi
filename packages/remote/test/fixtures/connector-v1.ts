// TEST FIXTURE (#1770): the connector exactly as it is at b34e9dd, i.e. the protocol-1
// code running as the owner's manual connector today. Only the import paths differ.
// relay-handover.e2e uses it to prove that code goes quiet once a protocol-2 connector
// holds the id. Don't update it to newer connector code.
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
//      host's answer. Host-side 401 (restart) becomes 403 enrollment_required,
//      so a host problem never signs the person out of Google.
// The connector never holds the owner bearer and keeps no membership store.

import { MemoryEnrollments, type CredentialSource, type Who } from "../../src/enrollment";
import { AuthError, type Identity } from "../../src/google";
import { memberFor } from "../../src/memberid";
import { remoteOp } from "../../src/policy";
import { redactText, type Log, makeLog } from "../../src/redact";
import { LmError, settingsDispatch, validLoopback, type MemberHost, type Reply } from "../../src/settings";
import type { ToConnector, ToRelay } from "../../src/wire";
export type { CredentialSource } from "../../src/enrollment";

export interface ConnectorOpts {
  relayUrl: string;           // wss://relay.example.com/v1/connect
  connectorId: string;
  secret: string;             // connector secret; the relay holds only its SHA-256
  workspaces: string[];       // workspace ids this connector serves
  /** Independent Google ID token verification (googleVerifier with cached JWKS). */
  verify: (idToken: string) => Promise<Identity>;
  /** Defaults to in-memory pairing by enrollment code (MemoryEnrollments). */
  credentials?: CredentialSource;
  baseFor: (workspace: string) => Promise<string>; // loopback host base, e.g. http://127.0.0.1:4100
  allowInsecureRelay?: boolean; // tests only: permits ws://127.0.0.1
  transport?: typeof fetch;
  log?: Log;
  reconnect?: boolean;
}

const required = { error: "Enter the Factory sign-in code an admin gave you to finish signing in.", code: "enrollment_required" };

export class Connector {
  private ws: WebSocket | null = null;
  private inflight = new Map<string, AbortController>();
  private stopped = false;
  private backoff = 1000;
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
  }

  /** Resolves once the relay accepts the socket. */
  start(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.o.relayUrl, { headers: { authorization: "Bearer " + this.o.secret, "x-connector-id": this.o.connectorId } } as unknown as string[]);
      this.ws = ws;
      let opened = false;
      ws.onopen = () => { opened = true; this.backoff = 1000; this.log("relay.open", { connector: this.o.connectorId }); resolve(); };
      ws.onmessage = ev => void this.onFrame(String(ev.data));
      ws.onclose = () => {
        for (const c of this.inflight.values()) c.abort();
        this.inflight.clear();
        if (!opened) reject(new Error("connector: relay refused the connection"));
        if (!this.stopped && this.o.reconnect !== false && opened) {
          const wait = this.backoff; this.backoff = Math.min(this.backoff * 2, 60_000);
          setTimeout(() => { if (!this.stopped) this.start().catch(() => {}); }, wait);
        }
      };
      ws.onerror = () => { /* onclose follows */ };
    });
  }

  stop() { this.stopped = true; this.ws?.close(); }

  private reply(id: string, status: number, body: unknown, secrets: string[] = []) {
    const chunk = redactText(JSON.stringify(body), [this.o.secret, ...secrets]);
    for (const f of [{ t: "head", id, status, kind: "json" }, { t: "data", id, chunk }, { t: "end", id }] as ToRelay[]) this.ws?.send(JSON.stringify(f));
  }

  private async onFrame(raw: string) {
    let f: ToConnector;
    try { f = JSON.parse(raw); } catch { return; }
    if (f.t === "cancel") { this.inflight.get(f.id)?.abort(); this.inflight.delete(f.id); return; }
    if (f.t !== "req" || typeof f.id !== "string") return;
    const { id, workspace, idToken, body } = f;
    const secrets = typeof idToken === "string" ? [idToken] : [];
    if (!this.o.workspaces.includes(workspace) || body?.project !== workspace) return this.reply(id, 403, { error: "Workspace not served here." }, secrets);
    if (!remoteOp(body.op)) return this.reply(id, 403, { error: "That action isn't available remotely." }, secrets);

    let identity: Identity;
    try { identity = await this.o.verify(String(idToken ?? "")); }
    catch (e) {
      this.log("auth.denied", { reason: e instanceof AuthError ? e.message : "verifier unavailable" });
      return e instanceof AuthError ? this.reply(id, 401, { error: "Sign in again." }) : this.reply(id, 503, { error: "Sign-in unavailable." });
    }
    const member = memberFor(identity.email);
    if (!member) return this.reply(id, 403, { error: "This account's email can't be a Factory member ID. Ask an admin." });
    const who: Who = { member, sub: identity.sub };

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
        return this.reply(id, 200, { mode: "member", principal: r.principal }, hide());
      }
      token = await this.credentials.bearer(who, workspace, ctl.signal);
      if (!token) { this.log("member.unpaired", { member, workspace }); return this.reply(id, 403, required, hide()); }
      const host: MemberHost = { base, token };
      const r: Reply = await settingsDispatch(body, host, ctl.signal, this.o.transport);
      if (r.status === 401) {
        // The host no longer knows this bearer (restart or revocation). Pair again; don't sign out of Google.
        this.credentials.invalidate?.(who, workspace);
        this.log("member.dropped", { member, workspace, reason: "host 401" });
        return this.reply(id, 403, required, hide());
      }
      if (r.status === 404 && (r.body as { code?: string } | null)?.code === "factory_not_found" && !(await this.stillMember(host, ctl.signal))) {
        this.credentials.invalidate?.(who, workspace);
        this.log("member.dropped", { member, workspace, reason: "removed" });
      }
      this.log("op.done", { member, workspace, op: body.op, status: r.status });
      this.reply(id, r.status, r.body, hide());
    } catch (e) {
      const status = e instanceof LmError ? e.status : 503;
      const error = e instanceof LmError ? e.message : "Host unavailable.";
      const errCode = e instanceof LmError ? e.code : undefined;
      this.log("op.failed", { member, workspace, op: body.op, status, ...(errCode ? { code: errCode } : {}) });
      this.reply(id, status === 401 ? 403 : status, { error, ...(errCode ? { code: errCode } : {}) }, hide());
    } finally { this.inflight.delete(id); }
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
