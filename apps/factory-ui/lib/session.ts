import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { KEY_HEADER, KEY_SECONDS, OPEN_HINT, ownerCookie, type OwnerKey, type OwnerKeys } from "./owner-keys";

// The browser holds an opaque random ID in an HttpOnly cookie; the member's bearer stays on this
// side. Browsers send that cookie to every port of 127.0.0.1, so it is only half of a sign-in, as with the owner's key
// (owner-keys.ts). The page keeps the other half in its own storage and sends it as a header (task 551). Once a browser has signed in as a member it is marked, and it never falls back to the
// owner's access, even after sign-out. The owner's browser holds a key of its own (owner-keys.ts):
// a request without one is nobody's (task 504).
//
// A sign-in survives a restart of this server (task 317): each session is one 0600 file, named by the
// ID's hash and encrypted with a key derived from the ID. The ID itself is never written, so a file
// can't be read without the browser's cookie.
export type MemberSession = {
  id: string; project: string; base: string; token: string; principal: string;
  factories: string[]; expiresAt: number;
  /** The hash of the half that the page keeps. */
  page: string;
};
export type Mode =
  /** key: absent only for the connector's own calls in this process (bridge.ts relayedOwner). */
  | { kind: "owner"; key?: OwnerKey }
  | { kind: "member"; session: MemberSession }
  | { kind: "signed-out"; reason: string };

export const SESSION_COOKIE = "lxf_member";
export const MODE_COOKIE = "lxf_mode";
const PATH = "Path=/api/factory; HttpOnly; SameSite=Strict";
export const MAX_SESSION_MS = 12 * 3600_000;

const digest = (label: string, id: string) => createHash("sha256").update(label + "\n" + id).digest();
const pageHash = (page: string) => digest("lxf member page", page).toString("hex");
const ID = /^[A-Za-z0-9_-]{43}$/;

export class Sessions {
  private map = new Map<string, MemberSession>();
  /** dir: where sessions are kept across restarts. Absent: this process's memory only. */
  constructor(private now = () => Date.now(), private dir?: string) {}
  private file(id: string) { return join(this.dir!, digest("lxf member session file", id).toString("hex") + ".json"); }
  // Keeping a session is best effort: when the disk refuses, it lives in memory as before.
  private keep(session: MemberSession) {
    if (!this.dir) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      chmodSync(this.dir, 0o700);
      this.sweep();
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", digest("lxf member session key", session.id), iv);
      const { id: _, ...data } = session;
      const sealed = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
      const path = this.file(session.id), tmp = path + "." + randomBytes(4).toString("hex") + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, expiresAt: session.expiresAt, iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"), sealed: sealed.toString("base64") }), { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch { /* memory only */ }
  }
  private load(id: string): MemberSession | undefined {
    if (!this.dir || !ID.test(id)) return;
    try {
      const f = JSON.parse(readFileSync(this.file(id), "utf8")) as { version: number; iv: string; tag: string; sealed: string };
      if (f.version !== 1) return;
      const open = createDecipheriv("aes-256-gcm", digest("lxf member session key", id), Buffer.from(f.iv, "base64"));
      open.setAuthTag(Buffer.from(f.tag, "base64"));
      const session = { ...JSON.parse(open.update(Buffer.from(f.sealed, "base64"), undefined, "utf8") + open.final("utf8")), id } as MemberSession;
      this.map.set(id, session);
      return session;
    } catch { return; }
  }
  /** Files of sessions that ran out while nobody asked for them. */
  private sweep() {
    for (const name of readdirSync(this.dir!)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const path = join(this.dir!, name);
      try { if (!((JSON.parse(readFileSync(path, "utf8")) as { expiresAt: number }).expiresAt > this.now())) rmSync(path, { force: true }); }
      catch { rmSync(path, { force: true }); }
    }
  }
  /** `key` is the page's half. It goes to the browser once and is kept nowhere here. */
  create(data: Omit<MemberSession, "id" | "expiresAt" | "page"> & { expiresAt?: number | null }): MemberSession & { key: string } {
    const limit = this.now() + MAX_SESSION_MS;
    const expiresAt = data.expiresAt && data.expiresAt > this.now() ? Math.min(data.expiresAt, limit) : limit;
    const key = randomBytes(32).toString("base64url");
    const session = { ...data, id: randomBytes(32).toString("base64url"), expiresAt, page: pageHash(key) };
    this.map.set(session.id, session);
    this.keep(session);
    return { ...session, key };
  }
  /** The session of a request that brings both halves. */
  open(id: string | undefined, page: string | null) {
    const session = this.get(id);
    return session && page && session.page === pageHash(page) ? session : undefined;
  }
  get(id: string | undefined) {
    if (!id) return;
    const session = this.map.get(id) ?? this.load(id);
    if (session && session.expiresAt <= this.now()) { this.delete(id); return; }
    return session;
  }
  delete(id: string | undefined) {
    if (!id) return;
    this.map.delete(id);
    if (this.dir && ID.test(id)) try { rmSync(this.file(id), { force: true }); } catch { /* already gone */ }
  }
}

// One store per server process, shared across route module reloads in development.
const store = globalThis as { __factorySessions?: Sessions };
export const sessions = () => (store.__factorySessions ??= new Sessions(undefined, join(homedir(), ".loxomi", "web-sessions")));

export function cookies(header: string | null) {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

export function mode(req: Request, store: Sessions, keys: OwnerKeys, port: number): Mode {
  const jar = cookies(req.headers.get("cookie"));
  const session = store.open(jar[SESSION_COOKIE], req.headers.get(KEY_HEADER));
  if (session) return { kind: "member", session };
  if (jar[SESSION_COOKIE]) return { kind: "signed-out", reason: "Your member sign-in expired. Sign in again." };
  if (jar[MODE_COOKIE] === "member") return { kind: "signed-out", reason: "Sign in as a member to continue." };
  const key = { cookie: jar[ownerCookie(port)] ?? "", page: req.headers.get(KEY_HEADER) ?? "" };
  return keys.valid(key, port) ? { kind: "owner", key } : { kind: "signed-out", reason: OPEN_HINT };
}

/** The owner's cookie, new or with its time started again. */
export const ownerSignedIn = (key: OwnerKey, port: number) => ownerCookie(port) + "=" + key.cookie + "; " + PATH + "; Max-Age=" + KEY_SECONDS;
export const ownerSignedOut = (port: number) => ownerCookie(port) + "=; " + PATH + "; Max-Age=0";
/** Ends a browser's time as a member: the owner opened this page in it. */
export const memberCleared = [SESSION_COOKIE + "=; " + PATH + "; Max-Age=0", MODE_COOKIE + "=; " + PATH + "; Max-Age=0"];

export function signedIn(session: MemberSession, now = Date.now()) {
  const age = Math.max(1, Math.floor((session.expiresAt - now) / 1000));
  return [SESSION_COOKIE + "=" + session.id + "; " + PATH + "; Max-Age=" + age,
    MODE_COOKIE + "=member; " + PATH + "; Max-Age=31536000"];
}

// Sign-out drops the session but keeps the member marker, so no owner fallback.
export const signedOut = [SESSION_COOKIE + "=; " + PATH + "; Max-Age=0", MODE_COOKIE + "=member; " + PATH + "; Max-Age=31536000"];
