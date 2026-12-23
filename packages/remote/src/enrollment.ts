// Member pairing by the host's existing one-time enrollment code (backend v2,
// single-use since 7948bae). An admin issues the code (PUT /factories/:id/
// members/:id). The member signs in with Google on the hosted page and enters
// it once. The connector exchanges it at POST /auth {identityToken} and binds
// the bearer only if the host's principal is "user:<the Google-verified email>".
//
// A binding is keyed per workspace and pinned to the Google subject (`sub`)
// that paired it. A different Google account with the same email gets nothing.
// Bearers live in this process's memory only: they're never written, logged,
// or sent to the relay or browser. They're dropped when the host rejects them
// (removal, host restart) or when the subject changes. The connector secret
// can't mint or select a bearer for anyone.

import { isMemberId } from "./memberid";
import { LmError, validLoopback } from "./settings";

export interface Who { member: string; sub: string }
export interface CredentialSource {
  bearer(who: Who, workspace: string, signal: AbortSignal): Promise<string | null>;
  /** Called when the host stops honoring a bearer. */
  invalidate?(who: Who, workspace: string): void;
  /** Exchange a one-time enrollment code for this member's bearer. */
  enroll?(who: Who, workspace: string, code: string, base: string, signal: AbortSignal): Promise<{ principal: string }>;
}

const CODE = /^[\x21-\x7e]{8,512}$/;

/** Host principal as "kind:id". HarnessServer /auth returns {kind:"user", id}; a "user:<id>" string is accepted too. */
export function principalKey(p: unknown): string | null {
  if (typeof p === "string") return p.startsWith("user:") && isMemberId(p.slice(5)) ? p : null;
  if (p && typeof p === "object") {
    const { kind, id } = p as { kind?: unknown; id?: unknown };
    if (kind === "user" && typeof id === "string" && isMemberId(id)) return "user:" + id;
  }
  return null;
}

export interface EnrollmentLimits { perMember: number; perWorkspace: number; windowMs: number }

export class MemoryEnrollments implements CredentialSource {
  private bindings = new Map<string, { bearer: string; sub: string }>();
  private attempts = new Map<string, number[]>();
  constructor(private transport: typeof fetch = fetch,
              private limits: EnrollmentLimits = { perMember: 5, perWorkspace: 30, windowMs: 10 * 60_000 },
              private now: () => number = Date.now) {}
  private key = (member: string, workspace: string) => workspace + "|" + member;

  async bearer(who: Who, workspace: string) {
    const b = this.bindings.get(this.key(who.member, workspace));
    if (!b) return null;
    // Pinned to the Google account that paired. A recreated account with the same email must pair again.
    if (b.sub !== who.sub) { this.bindings.delete(this.key(who.member, workspace)); return null; }
    return b.bearer;
  }
  invalidate(who: Who, workspace: string) { this.bindings.delete(this.key(who.member, workspace)); }
  /** For tests and status: how many members are bound. */
  get size() { return this.bindings.size; }

  private allow(key: string, limit: number) {
    const t = this.now(), since = t - this.limits.windowMs;
    const list = (this.attempts.get(key) ?? []).filter(x => x > since);
    if (list.length >= limit) { this.attempts.set(key, list); return false; }
    list.push(t); this.attempts.set(key, list);
    return true;
  }

  async enroll(who: Who, workspace: string, code: string, base: string, signal: AbortSignal) {
    if (!this.allow("m|" + this.key(who.member, workspace), this.limits.perMember) || !this.allow("w|" + workspace, this.limits.perWorkspace))
      throw new LmError(429, "Too many attempts. Wait a minute, then try again.", "enrollment_rate_limited");
    if (typeof code !== "string" || !CODE.test(code)) throw new LmError(403, "That code wasn't accepted.", "enrollment_invalid");
    const r = await this.transport(validLoopback(base) + "/auth", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identityToken: code }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error",
    });
    // Never 401: to the browser a 401 means "Google sign-in expired" and signs the person out.
    if (r.status === 400 || r.status === 401 || r.status === 403)
      throw new LmError(403, "That code wasn't accepted. It may have been used or replaced by a newer one.", "enrollment_invalid");
    if (!r.ok) throw new LmError(503, "The host couldn't check the code.");
    let out: { token?: unknown; principal?: unknown };
    try { out = await r.json() as typeof out; } catch { throw new LmError(502, "The host returned an unexpected sign-in."); }
    const principal = principalKey(out.principal);
    if (typeof out.token !== "string" || !/^[A-Za-z0-9._~-]{16,1024}$/.test(out.token) || !principal)
      throw new LmError(502, "The host returned an unexpected sign-in.");
    // The code must belong to the signed-in Google identity. Another member's code binds nothing.
    // The real host has already consumed that single-use code, so the attempt fails closed.
    // Exact comparison (task 134): never case-folded or tag-stripped.
    if (principal !== who.member)
      throw new LmError(403, "That code was issued to a different member.", "enrollment_mismatch");
    this.bindings.set(this.key(who.member, workspace), { bearer: out.token, sub: who.sub });
    return { principal };
  }
}
