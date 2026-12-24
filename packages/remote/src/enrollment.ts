// Member pairing by the host's existing one-time enrollment code (backend v2,
// single-use since 7948bae). An admin issues the code (PUT /factories/:id/
// members/:id). The member signs in with Google on the hosted page and enters
// it once. The connector exchanges it at POST /auth {identityToken} and binds
// the bearer only if the host's principal is "user:<the Google-verified email>".
//
// A binding is keyed per workspace and pinned to the Google subject (`sub`)
// that paired it. A different Google account with the same email gets nothing.
// A bearer is never logged, or sent to the relay or browser. It's dropped when the
// host rejects it (the member was removed) or when the subject changes. The
// connector secret can't mint or select a bearer for anyone.
//
// StoredEnrollments (task 317) also keeps each binding across a connector restart, in
// members.json (0600): workspace, member, subject, and the bearer sealed with AES-256-GCM.
// The key is in the OS secret store, as for team credentials, so the file alone signs
// nobody in. If that store can't be used, a binding lives in memory only, as before.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  protected bindings = new Map<string, Binding>();
  private attempts = new Map<string, number[]>();
  constructor(private transport: typeof fetch = fetch,
              private limits: EnrollmentLimits = { perMember: 5, perWorkspace: 30, windowMs: 10 * 60_000 },
              private now: () => number = Date.now) {}
  private key = (member: string, workspace: string) => workspace + "|" + member;
  /** Reads bindings kept from an earlier run, once. */
  protected async ready(): Promise<void> {}
  /** The bindings changed. */
  protected async changed(): Promise<void> {}

  async bearer(who: Who, workspace: string) {
    await this.ready();
    const b = this.bindings.get(this.key(who.member, workspace));
    if (!b) return null;
    // Pinned to the Google account that paired. A recreated account with the same email must pair again.
    if (b.sub !== who.sub) { this.drop(who, workspace); return null; }
    return b.bearer;
  }
  invalidate(who: Who, workspace: string) { this.drop(who, workspace); }
  private drop(who: Who, workspace: string) { if (this.bindings.delete(this.key(who.member, workspace))) void this.changed(); }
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
    await this.ready();
    this.bindings.set(this.key(who.member, workspace), { bearer: out.token, sub: who.sub });
    await this.changed();
    return { principal };
  }
}

interface Binding { bearer: string; sub: string }
type SecretStore = Pick<typeof Bun.secrets, "get" | "set">;
interface StoredFile { version: 1; members: { at: string; sub: string; iv: string; tag: string; sealed: string }[] }
const SECRET = { service: "dev.loxomi.remote-members", name: "members-key" };
/** A locked store can wait for a person forever. A member's request never does. */
const SECRET_MS = 3_000;
const RETRY_MS = 60_000;

/** The OS secret store, or null where asking could only fail or raise a system dialog: macOS with no keychain in this home. */
const osSecrets = (): SecretStore | null =>
  process.platform === "darwin" && !existsSync(join(homedir(), "Library", "Keychains")) ? null : Bun.secrets;

/** Pairings that survive a connector restart. Every problem reading or writing them only means pairing again. */
export class StoredEnrollments extends MemoryEnrollments {
  private path: string;
  private loading: Promise<void> | undefined;
  /** Whether what was stored is known. Until then nothing is written, so a store that is locked now loses no pairing. */
  private loaded = false;
  private failedAt = -Infinity;
  private secret: Buffer | null = null;
  private writing: Promise<void> = Promise.resolve();
  private keys: SecretStore | null;
  constructor(dir: string, private o: { keys?: SecretStore; transport?: typeof fetch; limits?: EnrollmentLimits; now?: () => number;
    log?: (event: string) => void; secretMs?: number } = {}) {
    super(o.transport, o.limits, o.now);
    this.path = join(dir, "members.json");
    this.keys = o.keys ?? osSecrets();
  }
  private at() { return (this.o.now ?? Date.now)(); }
  protected override ready() {
    if (this.loaded || !this.keys || (!this.loading && this.at() - this.failedAt < RETRY_MS)) return Promise.resolve();
    return this.loading ??= this.load().finally(() => { this.loading = undefined; });
  }
  private async within<T>(ask: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    ask.catch(() => {}); // an answer after the time limit is nobody's
    try {
      return await Promise.race([ask, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("secret store timed out")), this.o.secretMs ?? SECRET_MS); })]);
    } finally { clearTimeout(timer); }
  }

  private async load() {
    let file: StoredFile | undefined;
    try {
      const st = statSync(this.path, { throwIfNoEntry: false });
      if (st) {
        if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.() || st.size > 1_048_576) throw new Error("unsafe file");
        file = JSON.parse(readFileSync(this.path, "utf8")) as StoredFile;
      }
    } catch { this.o.log?.("members.unreadable"); }
    try {
      const kept = await this.within(this.keys!.get(SECRET));
      if (kept && /^[0-9a-f]{64}$/.test(kept)) this.secret = Buffer.from(kept, "hex");
    } catch { this.failedAt = this.at(); this.o.log?.("members.locked"); return; }
    this.loaded = true;
    // Anyone who paired while the store was locked is written now, with the pairings read below.
    if (this.bindings.size) void this.changed();
    if (!this.secret || file?.version !== 1 || !Array.isArray(file.members)) return;
    for (const m of file.members) {
      try {
        const open = createDecipheriv("aes-256-gcm", this.secret, Buffer.from(m.iv, "base64"));
        // Bound to its member and subject: an edited row doesn't open.
        open.setAAD(Buffer.from(m.at + "\n" + m.sub));
        open.setAuthTag(Buffer.from(m.tag, "base64"));
        const bearer = open.update(Buffer.from(m.sealed, "base64"), undefined, "utf8") + open.final("utf8");
        if (!this.bindings.has(m.at)) this.bindings.set(m.at, { bearer, sub: m.sub });
      } catch { /* not ours to open: that member pairs again */ }
    }
  }

  // One write at a time, each of the bindings as they are then, so a removal is never undone by an older write.
  protected override changed() { return this.writing = this.writing.then(() => this.write()); }
  private async write() {
    if (!this.keys || !this.loaded || (!this.secret && this.bindings.size && this.at() - this.failedAt < RETRY_MS)) { this.o.log?.("members.not_stored"); return; }
    try {
      if (this.bindings.size === 0) { rmSync(this.path, { force: true }); return; }
      if (!this.secret) {
        const made = randomBytes(32);
        try { await this.within(this.keys.set({ ...SECRET, value: made.toString("hex") })); } catch (e) { this.failedAt = this.at(); throw e; }
        this.secret = made;
      }
      const members = [...this.bindings].map(([at, b]) => {
        const iv = randomBytes(12), seal = createCipheriv("aes-256-gcm", this.secret!, iv);
        seal.setAAD(Buffer.from(at + "\n" + b.sub));
        const sealed = Buffer.concat([seal.update(b.bearer, "utf8"), seal.final()]);
        return { at, sub: b.sub, iv: iv.toString("base64"), tag: seal.getAuthTag().toString("base64"), sealed: sealed.toString("base64") };
      });
      mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
      const tmp = this.path + "." + randomBytes(4).toString("hex") + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, members } satisfies StoredFile), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.path);
    } catch {
      // A stale file must not outlive a removal; without it the pairings are this process's memory only.
      try { rmSync(this.path, { force: true }); } catch { /* nothing to remove */ }
      this.o.log?.("members.not_stored");
    }
  }
}
