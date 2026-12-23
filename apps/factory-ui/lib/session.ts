import { randomBytes } from "node:crypto";

// A member's bearer lives only in this Node process. The browser holds an opaque
// random ID in an HttpOnly cookie. Once a browser has signed in as a member it is
// marked, and it never falls back to the owner's loopback token, even after sign-out.
export type MemberSession = {
  id: string; project: string; base: string; token: string; principal: string;
  factories: string[]; expiresAt: number;
};
export type Mode =
  | { kind: "owner" }
  | { kind: "member"; session: MemberSession }
  | { kind: "signed-out"; reason: string };

export const SESSION_COOKIE = "lxf_member";
export const MODE_COOKIE = "lxf_mode";
const PATH = "Path=/api/factory; HttpOnly; SameSite=Strict";
export const MAX_SESSION_MS = 12 * 3600_000;

export class Sessions {
  private map = new Map<string, MemberSession>();
  constructor(private now = () => Date.now()) {}
  create(data: Omit<MemberSession, "id" | "expiresAt"> & { expiresAt?: number | null }): MemberSession {
    const limit = this.now() + MAX_SESSION_MS;
    const expiresAt = data.expiresAt && data.expiresAt > this.now() ? Math.min(data.expiresAt, limit) : limit;
    const session = { ...data, id: randomBytes(32).toString("base64url"), expiresAt };
    this.map.set(session.id, session);
    return session;
  }
  get(id: string | undefined) {
    if (!id) return;
    const session = this.map.get(id);
    if (session && session.expiresAt <= this.now()) { this.map.delete(id); return; }
    return session;
  }
  delete(id: string | undefined) { if (id) this.map.delete(id); }
}

// One store per server process, shared across route module reloads in development.
const store = globalThis as { __factorySessions?: Sessions };
export const sessions = () => (store.__factorySessions ??= new Sessions());

export function cookies(header: string | null) {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

export function mode(req: Request, store: Sessions): Mode {
  const jar = cookies(req.headers.get("cookie"));
  const session = store.get(jar[SESSION_COOKIE]);
  if (session) return { kind: "member", session };
  if (jar[SESSION_COOKIE]) return { kind: "signed-out", reason: "Your member sign-in expired. Sign in again." };
  if (jar[MODE_COOKIE] === "member") return { kind: "signed-out", reason: "Sign in as a member to continue." };
  return { kind: "owner" };
}

export function signedIn(session: MemberSession, now = Date.now()) {
  const age = Math.max(1, Math.floor((session.expiresAt - now) / 1000));
  return [SESSION_COOKIE + "=" + session.id + "; " + PATH + "; Max-Age=" + age,
    MODE_COOKIE + "=member; " + PATH + "; Max-Age=31536000"];
}

// Sign-out drops the session but keeps the member marker, so no owner fallback.
export const signedOut = [SESSION_COOKIE + "=; " + PATH + "; Max-Age=0", MODE_COOKIE + "=member; " + PATH + "; Max-Age=31536000"];
