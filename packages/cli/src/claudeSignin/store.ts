// The Claude sign-in store and broker on this Mac (contract.ts, v2).
//
// One record per account in <root> (~/.loxomi/claude-signins, 0700):
//   <id>.json  0600: metadata plus the sealed tokens (AES-256-GCM, AAD = id);
//   <id>.lock  0600: the flock every refresh of that account holds.
// The key of each record is in the OS secret store (macOS Keychain), never on
// disk. Tests inject their own key store.
//
// Exactly one refresher per login: refresh() runs only under the account's
// flock, re-reads the record there, uses the refresh token it just read, and
// writes the answer (fsync, then rename) before it unlocks. Every other process
// that wanted a refresh then reads the new record and finds it fresh. A refresh
// token is therefore never sent twice, so rotation cannot revoke the login.
//
// The process that sent a refresh token must live until the answer is stored,
// or the login is lost. So a host does not send it itself: refreshChild.ts does,
// in a process that a stop, kill or crash of the host does not reach. Only the
// host uses the OS secret store. The other process gets the record's key from it,
// and if it fails before it sends the token, the host refreshes in its own.
//
// Nothing here logs, returns or throws a token. Errors carry fixed sentences.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { privateDir } from "../accounts";
import {
  CLAUDE_OAUTH, ClaudeSigninError, SIGNIN_ACCOUNT, SIGNIN_PREFIX,
  type ClaudeAccess, type ClaudeAccessBroker, type ClaudeOAuthClient, type ClaudeSigninGrant, type ClaudeSigninState,
  type ClaudeSigninStore, type ClaudeSigninView, type ClaudeTokenResponse,
} from "./contract";
import { LockUnavailable, withLock } from "./lock";
import { SigninUsage, type SigninUsageOptions } from "./usage";

export type KeyStore = Pick<typeof Bun.secrets, "get" | "set" | "delete">;
const SERVICE = "dev.loxomi.claude-signins";
/** How long one token request may take. Waiters on the lock wait longer than this. */
export const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = TOKEN_REQUEST_TIMEOUT_MS * 2 + 5_000;
/** Backoff after a transient refresh failure: 5 s doubling, at most 5 minutes. */
const backoff = (failures: number) => Math.min(5_000 * 2 ** Math.max(0, failures - 1), 300_000);
const LABEL = /^[^\u0000-\u001f\u007f]{1,60}$/;
const iso = (ms: number) => new Date(ms).toISOString();

/** What is on disk. `sealed` is absent in "resignin": the dead tokens are erased. */
interface StoredRecord {
  version: 1;
  id: string;
  label: string;
  email: string | null;
  accountUuid: string | null;
  scopes: string[];
  createdAt: string;
  refreshedAt: string;
  /** Epoch ms of the grant or refresh that issued the current access token. */
  obtainedAt: number;
  /** Epoch ms when it expires. */
  expiresAt: number;
  state: ClaudeSigninState;
  failedAt?: string;
  failures?: number;
  /** No refresh before this (transient failures only). */
  retryAt?: number;
  sealed?: string;
}
type Tokens = { access: string; refresh: string };

/** The refreshes this process waits for, whichever ClaudeSignins began them: the refresher and each chat session have
 *  their own over one directory. Each settles once its answer is stored. */
const refreshes = new Set<Promise<unknown>>();
function track<T>(work: Promise<T>): Promise<T> {
  refreshes.add(work);
  const done = () => { refreshes.delete(work); };
  work.then(done, done);
  return work;
}
/** Less than the 5 s launchd gives a host that it stops. */
export const REFRESH_STOP_MS = 4_000;
let ended: Promise<void> | undefined;
/** The host is stopping. From the first call on, this process starts no refresh. Resolves once the running ones are
 *  stored, at most `limitMs` after that call. */
export function endRefreshes(limitMs = REFRESH_STOP_MS): Promise<void> {
  return ended ??= Promise.race([Promise.allSettled(refreshes).then(() => {}), Bun.sleep(limitMs)]);
}

/** `sent`: the token may have been sent, so nobody else may send it. `why`: the other process failed before that. */
type Apart = { sent: boolean; why?: string };
const children = new Map<string, Promise<Apart>>();
/** The other process waits for the login's lock at most LOCK_WAIT_MS. One that has not sent the token by then hangs. */
const CHILD_SEND_MS = LOCK_WAIT_MS + 5_000;
/** Refreshes one sign-in in a process of its own (refreshChild.ts), once for every caller that waits for it. */
function refreshApart(root: string, id: string, key: Buffer): Promise<Apart> {
  const name = join(root, id);
  let run = children.get(name);
  if (!run) children.set(name, run = track((async (): Promise<Apart> => {
    let sent = false;
    try {
      const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "refreshChild.ts"), root, id],
        { cwd: root, stdin: key, stdout: "pipe", stderr: "ignore", detached: true });
      const late = setTimeout(() => { if (!sent) child.kill("SIGKILL"); }, CHILD_SEND_MS);
      for await (const _ of child.stdout) sent = true;
      const code = await child.exited;
      clearTimeout(late);
      return sent || code === 0 ? { sent } : { sent, why: child.signalCode ? "was ended (" + child.signalCode + ")"
        : code === KEY_REFUSED ? "could not open the sign-in with its key" : "failed (exit " + code + ")" };
    } catch (e) {
      return { sent, why: "did not start (" + ((e as NodeJS.ErrnoException).code ?? "error") + ")" };
    } finally { children.delete(name); }
  })()));
  return run;
}
/** refreshChild.ts's exit code when the key it got does not open the record. */
export const KEY_REFUSED = 3;

const noted = new Map<string, number>();
/** A refresh problem, once an hour, in ~/.loxomi/logs/claude-refresh.log: a host that LM or launchd started has no
 *  output of its own. Fixed words and the sign-in's id, never a token or a key. */
function note(id: string, what: string) {
  const line = id + " " + what, now = Date.now();
  if (now - (noted.get(line) ?? 0) < 3_600_000) return;
  noted.set(line, now);
  try {
    appendFileSync(join(privateDir(join(privateDir(join(homedir(), ".loxomi")), "logs")), "claude-refresh.log"),
      iso(now) + " " + line + "\n", { mode: 0o600 });
  } catch { /* the refresh matters more */ }
}

/** A token is fresh while more than half its lifetime is left. Every consumer asks for a fresh one. */
export function fresh(r: { obtainedAt: number; expiresAt: number }, now: number) {
  return r.expiresAt - now > (r.expiresAt - r.obtainedAt) / 2;
}

export interface ClaudeSigninsOptions {
  keys?: KeyStore;
  oauth?: ClaudeOAuthClient;
  now?: () => number;
  fetch?: typeof fetch;
  newId?: () => string;
  /** Task 453: never write who the account is (email, account id) to disk. A teammate's sign-in is kept on the owner's
   *  Mac, where the record's metadata can be read; the tokens are sealed either way. */
  anonymous?: boolean;
  /** Refresh in a process of its own. Default: yes, unless a test gave its own keys, client, clock or fetch, which
   *  another process can't be given. */
  apart?: boolean;
  /** Called right before a refresh token is sent. If it throws, nothing is sent. */
  onSend?: () => void;
  /** Called when a sign-in was removed. */
  onRemove?: (id: string) => void;
  /** The usage poller's own options (task 186). fetch and now default to the store's. */
  usage?: SigninUsageOptions;
}

export function defaultSigninRoot(home = homedir()) {
  return join(home, ".loxomi", "claude-signins");
}

/** The store, the broker and the refresher's single step, over one directory. */
export class ClaudeSignins implements ClaudeSigninStore, ClaudeAccessBroker {
  private keys: KeyStore;
  readonly oauth: ClaudeOAuthClient;
  private apart: boolean;
  private keyCache = new Map<string, Buffer>();
  /** Each sign-in's plan usage, read with its own access token (task 186). */
  readonly usage: SigninUsage;
  constructor(readonly root = defaultSigninRoot(), private o: ClaudeSigninsOptions = {}) {
    this.keys = o.keys ?? Bun.secrets;
    this.oauth = o.oauth ?? CLAUDE_OAUTH;
    this.apart = o.apart ?? (this.keys === Bun.secrets && !o.oauth && !o.now && !o.fetch);
    this.usage = new SigninUsage(this, { ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.now ? { now: o.now } : {}), ...o.usage });
  }
  private now() { return (this.o.now ?? Date.now)(); }
  private file(id: string) { return join(this.root, id + ".json"); }
  private lockFile(id: string) { return join(this.root, id + ".lock"); }
  private checkId(id: string) {
    if (!SIGNIN_ACCOUNT.test(id)) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
  }

  // ---------------------------------------------------------------- records

  private read(id: string): StoredRecord | undefined {
    this.checkId(id);
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.file(id), "utf8")); } catch { return undefined; }
    const r = data as StoredRecord;
    if (!r || r.version !== 1 || r.id !== id || typeof r.label !== "string" || typeof r.expiresAt !== "number" ||
      typeof r.obtainedAt !== "number" || !["ok", "refresh_failing", "resignin"].includes(r.state)) return undefined;
    return r;
  }
  /** fsync before rename: a refresh's rotated token must survive a crash right after the answer. */
  private write(r: StoredRecord) {
    privateDir(this.root);
    const tmp = this.file(r.id) + "." + randomBytes(6).toString("hex");
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify(r) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file(r.id));
  }
  private view(r: StoredRecord): ClaudeSigninView {
    return {
      id: r.id, label: r.label, email: r.email, state: r.state,
      accessExpiresAt: r.state === "resignin" ? null : iso(r.expiresAt),
      refreshedAt: r.refreshedAt, createdAt: r.createdAt, ...(r.failedAt ? { failedAt: r.failedAt } : {}),
    };
  }

  list(): ClaudeSigninView[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root)
      .filter((f) => f.endsWith(".json") && SIGNIN_ACCOUNT.test(f.slice(0, -5)))
      .map((f) => this.read(f.slice(0, -5)))
      .filter((r): r is StoredRecord => !!r)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => this.view(r));
  }
  get(id: string) {
    if (!SIGNIN_ACCOUNT.test(id)) return undefined;
    const r = this.read(id);
    return r ? this.view(r) : undefined;
  }

  // ---------------------------------------------------------------- sealing

  private async key(id: string, create = false): Promise<Buffer> {
    const cached = this.keyCache.get(id);
    if (cached) return cached;
    let value: string | null = null;
    try { value = await this.keys.get({ service: SERVICE, name: id }); } catch { value = null; }
    if (!value && create) {
      const fresh = randomBytes(32);
      await this.keys.set({ service: SERVICE, name: id, value: fresh.toString("base64") });
      value = fresh.toString("base64");
    }
    if (!value) throw new ClaudeSigninError("locked", "Unlock the Loxomi Keychain entry for this Claude sign-in.");
    const key = Buffer.from(value, "base64");
    this.keyCache.set(id, key);
    return key;
  }
  private async seal(id: string, t: Tokens): Promise<string> {
    const key = await this.key(id, true);
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(Buffer.from(id));
    const data = Buffer.concat([c.update(JSON.stringify({ a: t.access, r: t.refresh }), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
  }
  private async unseal(r: StoredRecord): Promise<Tokens> {
    if (!r.sealed) throw new ClaudeSigninError("resignin", "Sign in with Claude again.");
    const raw = Buffer.from(r.sealed, "base64");
    const open = (key: Buffer) => {
      const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      d.setAAD(Buffer.from(r.id));
      d.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as { a: string; r: string };
    };
    let t: { a: string; r: string };
    try { t = open(await this.key(r.id)); } catch (e) {
      if (e instanceof ClaudeSigninError) throw e;
      this.keyCache.delete(r.id);
      try { t = open(await this.key(r.id)); } catch { throw new ClaudeSigninError("locked", "This Claude sign-in cannot be read. Sign in with Claude again."); }
    }
    return { access: t.a, refresh: t.r };
  }

  // ---------------------------------------------------------------- store

  /** `id`: the id a new sign-in gets, when the caller has already recorded it (memberSignins.ts). */
  async add(input: { label: string; grant: ClaudeSigninGrant; replace?: string; id?: string }): Promise<ClaudeSigninView> {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const g = input.grant;
    if (!LABEL.test(label)) throw new ClaudeSigninError("invalid", "Name this sign-in (up to 60 characters).");
    if (!g || typeof g.accessToken !== "string" || !g.accessToken || typeof g.refreshToken !== "string" || !g.refreshToken ||
      typeof g.expiresAt !== "number" || !Number.isFinite(g.expiresAt))
      throw new ClaudeSigninError("invalid", "The sign-in did not return a usable credential.");
    const now = this.now();
    const email = this.o.anonymous ? null : g.account?.email ?? null;
    let id: string;
    let createdAt = iso(now);
    if (input.replace !== undefined) {
      id = input.replace;
      const prior = this.read(id);
      if (!prior) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
      if (prior.email && email && prior.email.toLowerCase() !== email.toLowerCase())
        throw new ClaudeSigninError("conflict", "That is a different Claude account. Sign in as the same account, or add it as a new sign-in.");
      createdAt = prior.createdAt;
    } else {
      if (this.list().some((v) => v.label.toLowerCase() === label.toLowerCase()))
        throw new ClaudeSigninError("conflict", "A Claude sign-in with this name already exists.");
      id = input.id ?? this.o.newId?.() ?? SIGNIN_PREFIX + randomBytes(8).toString("hex");
      this.checkId(id);
    }
    privateDir(this.root);
    // Under the account's lock: a refresher of a replaced record must not write over the new grant.
    return withLock(this.lockFile(id), async () => {
      const prior = input.replace !== undefined ? this.read(id) : undefined;
      const record: StoredRecord = {
        version: 1, id, label: input.replace !== undefined ? prior?.label ?? label : label,
        email: email ?? prior?.email ?? null, accountUuid: this.o.anonymous ? null : g.account?.uuid ?? prior?.accountUuid ?? null,
        scopes: Array.isArray(g.scopes) ? g.scopes.filter((s) => typeof s === "string") : [],
        createdAt, refreshedAt: iso(now), obtainedAt: now, expiresAt: g.expiresAt, state: "ok",
        sealed: await this.seal(id, { access: g.accessToken, refresh: g.refreshToken }),
      };
      this.write(record);
      return this.view(record);
    }, { timeoutMs: LOCK_WAIT_MS });
  }

  async remove(id: string): Promise<void> {
    if (!this.read(id)) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
    await withLock(this.lockFile(id), async () => {
      rmSync(this.file(id), { force: true });
      try { await this.keys.delete({ service: SERVICE, name: id }); } catch { /* already gone */ }
      this.keyCache.delete(id);
    }, { timeoutMs: LOCK_WAIT_MS });
    rmSync(this.lockFile(id), { force: true });
    this.usage.remove(id);
    this.o.onRemove?.(id);
  }

  // ---------------------------------------------------------------- broker

  /** A fresh access token, refreshing first when needed. See ClaudeAccessBroker. */
  async access(id: string): Promise<ClaudeAccess> {
    const r = this.read(id);
    if (!r) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
    if (r.state === "resignin") throw new ClaudeSigninError("resignin", "Sign in with Claude again.");
    if (fresh(r, this.now())) return this.handout(r);
    return this.refresh(id);
  }
  private async handout(r: StoredRecord): Promise<ClaudeAccess> {
    const t = await this.unseal(r);
    return { account: r.id, accessToken: t.access, expiresAt: r.expiresAt };
  }

  /**
   * The one refresh path. Under the account's lock: read the record again; if it
   * is fresh now (another process refreshed), use it. Otherwise send the refresh
   * token just read, and write the answer before unlocking.
   */
  async refresh(id: string): Promise<ClaudeAccess> {
    let sent = false;
    if (this.apart && !ended) {
      let key: Buffer;
      try { key = await this.key(id); } catch (e) {
        note(id, "this host could not read the sign-in's key from the Keychain, so it could not refresh it.");
        throw e;
      }
      // `ended` again: the host may have begun to stop meanwhile.
      const other = ended ? undefined : await refreshApart(this.root, id, key);
      if (other?.why) note(id, "the separate refresh process " + other.why + ". This host refreshes the sign-in itself.");
      // It may have sent the token: this process only reads what it stored.
      sent = !!other?.sent;
    }
    try {
      return await withLock(this.lockFile(id), async () => {
        const r = this.read(id);
        if (!r) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
        if (r.state === "resignin") throw new ClaudeSigninError("resignin", "Sign in with Claude again.");
        const now = this.now();
        if (fresh(r, now)) return this.handout(r);
        if (sent || ended || (r.retryAt && now < r.retryAt)) {
          if (r.expiresAt > now) return this.handout(r);
          throw new ClaudeSigninError("unavailable", "Claude sign-in could not refresh. LM is retrying.");
        }
        return track(this.send(r));
      }, { timeoutMs: LOCK_WAIT_MS });
    } catch (e) {
      if (e instanceof LockUnavailable) throw new ClaudeSigninError("unavailable", "Claude sign-in is busy refreshing. Try again.");
      throw e;
    }
  }
  /** Sends the record's refresh token and stores the answer. Only under the account's lock, and never cut short. */
  private async send(r: StoredRecord): Promise<ClaudeAccess> {
    const tokens = await this.unseal(r);
    this.o.onSend?.();
    const outcome = await this.request(tokens.refresh);
    const at = this.now();
    if (outcome.kind === "ok") {
      const next: StoredRecord = {
        ...r, state: "ok", refreshedAt: iso(at), obtainedAt: at, expiresAt: at + outcome.body.expires_in * 1000,
        ...(outcome.body.scope ? { scopes: outcome.body.scope.split(" ").filter(Boolean) } : {}),
        sealed: await this.seal(r.id, { access: outcome.body.access_token, refresh: outcome.body.refresh_token ?? tokens.refresh }),
      };
      delete next.failedAt; delete next.failures; delete next.retryAt;
      this.write(next);
      return { account: r.id, accessToken: outcome.body.access_token, expiresAt: next.expiresAt };
    }
    if (outcome.kind === "dead") {
      const dead: StoredRecord = { ...r, state: "resignin", failedAt: iso(at) };
      delete dead.sealed; delete dead.retryAt; delete dead.failures;
      this.write(dead);
      throw new ClaudeSigninError("resignin", "Sign in with Claude again.");
    }
    const failures = (r.failures ?? 0) + 1;
    this.write({ ...r, state: "refresh_failing", failedAt: r.state === "refresh_failing" && r.failedAt ? r.failedAt : iso(at),
      failures, retryAt: at + backoff(failures) });
    if (r.expiresAt > at) return this.handout(r);
    throw new ClaudeSigninError("unavailable", "Claude sign-in could not refresh. LM is retrying.");
  }

  /** One refresh_token grant. Classifies the answer; never returns or logs its text. */
  private async request(refreshToken: string):
    Promise<{ kind: "ok"; body: ClaudeTokenResponse } | { kind: "dead" } | { kind: "transient" }> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.oauth.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: this.oauth.clientId }),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { kind: "transient" };
    }
    const body = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.ok) {
      const ok = body && typeof body.access_token === "string" && body.access_token && typeof body.expires_in === "number" &&
        body.expires_in > 0 && (body.refresh_token === undefined || (typeof body.refresh_token === "string" && body.refresh_token));
      return ok ? { kind: "ok", body: body as unknown as ClaudeTokenResponse } : { kind: "transient" };
    }
    if (res.status === 401 || res.status === 403) return { kind: "dead" };
    if (res.status === 400 && body?.error === "invalid_grant") return { kind: "dead" };
    return { kind: "transient" };
  }

  /** One pass of the background refresher: every usable sign-in that is no longer fresh is refreshed. */
  async refreshDue(): Promise<void> {
    const now = this.now();
    for (const v of this.list()) {
      if (v.state === "resignin") continue;
      const r = this.read(v.id);
      if (!r || fresh(r, now) || (r.retryAt && now < r.retryAt)) continue;
      await this.refresh(v.id).catch(() => {});
    }
  }

  /** Usable for an agent turn now: not "resignin", and its token is fresh or can be made fresh. */
  usable(id: string): boolean {
    const r = SIGNIN_ACCOUNT.test(id) ? this.read(id) : undefined;
    if (!r || r.state === "resignin" || !r.sealed) return false;
    const now = this.now();
    return r.state === "ok" || r.expiresAt > now || !r.retryAt || now >= r.retryAt;
  }
}

/**
 * Runs refreshDue, then the usage reads that are due, every `everyMs` (default 30 s)
 * until stopped. Each LM host on this Mac runs one; they share the locks, so only one
 * of them refreshes a given login, and one reads its usage per SIGNIN_USAGE_EVERY_MS.
 * `signins` is one store, or whatever offers the same two steps over several (memberSignins.ts).
 */
export function startRefresher(signins: { refreshDue(): Promise<void>; usage: { pollDue(): Promise<void> } }, everyMs = 30_000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await signins.refreshDue(); } catch { /* next tick */ }
    try { await signins.usage.pollDue(); } catch { /* next tick */ } finally { running = false; }
  };
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref?.();
  void tick();
  return () => clearInterval(timer);
}
