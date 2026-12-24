// The owner's existing provider accounts on this host, as Settings shows
// them. Nothing here adds, shares or imports a credential or changes a CLI
// login. remove() is the owner's Delete (task 343): it deletes what LM holds
// (accounts.ts remove) and makes LM ignore what it only found, an environment
// variable or Codex's own login. Usage comes only from supported sources:
//   - Codex: app-server account/rateLimits/read for that account's home, a
//     metadata read with no model turn. It runs when the owner opens Accounts
//     (?open=1: at most once per OPEN_FRESH_MS), on an older client's plain
//     team read (at most once per USAGE_TTL_MS, as before #1878), or on Refresh
//     (skips the freshness bound only). Passive polls start nothing. Backed off
//     after failures, one at a time per account, every due account queued
//     behind OPEN_CONCURRENCY.
//   - Claude Code's own sign-in on this host: no usage read today (#2189). The
//     host wires no reader (main.ts), so the row is not live, usage
//     "unsupported", Refresh refused, and nothing is spawned for it. Given a
//     gated reader (claudeUsage.ts ClaudeUsageReader), the read runs only on
//     the explicit open (?open=1) and Refresh, never on a plain or passive read,
//     when the installed Claude Code passes the version gate. In memory only,
//     and a failed read clears it.
//   - Claude setup tokens: on this credential path the host has no usage read
//     (the token is inference-only), so only the rate-limit signals real runs
//     returned are shown, one window per kind, each with its observation time.
// Credential values are never returned. Environment variables are reported
// by name only, and Factory agents never read them.
//
// Three different things can look alike, and Settings tells them apart:
//   - a provider variable written in a dotenv file in the host's directory
//     ("file"; `loaded` when Bun put that same value into the host process),
//   - a variable exported by the shell or launcher ("environment"),
//   - Claude Code's own sign-in on this host ("claude-code-login").
// None of them is used by Factory agents. Dotenv files are only read here to
// see which provider names they define; nothing is loaded or kept.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { candidates, type Account, type Routing } from "@secondaxis/core";
import { AccountError, CODEX_LOCAL, label, type Accounts } from "./accounts";
import { usageVersionOk, type ClaudeUsageReader, type ClaudeUsageResult } from "./claudeUsage";
import { codexLogin, type LoginRef } from "./sharing";
import { codexHome } from "./subscriptions";
import type { LoginClient, Probe, UsageWindow } from "./teamCredentials";

export type HostSource = "setup-token" | "device-login" | "codex-login";
export type HostReason = "missing_secret" | "signed_out" | "probe_failed" | "not_checked" | "duplicate";
/** Why the last usage check did not succeed. A code, never a provider message. */
export type CheckCode = "signed_out" | "rate_limited" | "probe_failed" | "permission" | "unsupported";
/** The fixed host sentences a failed check may carry (#2189). Each is one line of at most 160
 *  characters, and goes out only on affirmative evidence of its case; any other failure has
 *  a code and no detail. Never provider text, paths, identifiers, emails or settings values. */
export const CHECK_DETAILS = {
  /** The session listed a command named usage, and it is not Claude Code's own. */
  customUsage: "A custom /usage command replaces Claude Code's own on this Mac.",
  /** A nonessential-traffic variable is present in the environment the read inherits. */
  privacy: "Your privacy setting turns off usage reads.",
} as const;
export type CheckDetail = (typeof CHECK_DETAILS)[keyof typeof CHECK_DETAILS];
/** `detail`: present only when ok is false, and then only one of CHECK_DETAILS (a fixed host sentence). */
export interface LastCheck { at: string; ok: boolean; code?: CheckCode; detail?: CheckDetail }
/** What one check reports to UsageChecks. */
export type CheckOutcome = { ok: boolean; code?: CheckCode; detail?: CheckDetail };
/**
 * How Accounts was read (#2189). "open": the explicit page open (?open=1): due
 * checks at OPEN_FRESH_MS, plus Claude Code's sign-in (cleared and read again).
 * "poll": an older client's plain team read, every 15 s: Codex only, at the
 * pre-#1878 USAGE_TTL_MS; never the sign-in.
 */
export type OpenKind = "open" | "poll";
/** "unsupported": this credential type has no usage source on this host. */
export type UsageSupport = "reported" | "not_reported" | "unsupported";
export interface HostAccount {
  /** Stable host-side key. Never sent to clients; the API hashes it. */
  key: string;
  provider: "claude" | "codex";
  label: string;
  source: HostSource;
  state: "connected" | "unavailable";
  reason?: HostReason;
  /** The last good usage and when it was obtained. A failed check never clears them. */
  windows: UsageWindow[] | null;
  checkedAt: string | null;
  usage?: UsageSupport;
  lastCheck?: LastCheck;
  checking?: boolean;
  /** The host can read this account's usage on demand: Codex logins yes, Claude setup tokens no. */
  live?: boolean;
}
export interface HostVariable {
  provider: "claude" | "codex";
  variable: string;
  /** "file": defined in a dotenv file (named in `file`). "environment": exported to the host process. */
  where?: "file" | "environment";
  file?: string;
  /** For "file": Bun loaded this same value into the host process. */
  loaded?: boolean;
}
export interface HostLogin {
  provider: "claude";
  source: "claude-code-login";
  /** Detected from host metadata only: Claude Code's credential entry exists. */
  state: "signed_in" | "not_detected";
  /** Host key for open/refresh, present when this host can read the sign-in's usage. */
  key?: string;
  /** Detected and the installed Claude Code passes the usage version gate. */
  live?: boolean;
  /** The last good read and its time. A failed read clears them (no carry-over between sign-ins). */
  windows?: UsageWindow[] | null;
  checkedAt?: string | null;
  usage?: UsageSupport;
  lastCheck?: LastCheck;
  checking?: boolean;
}
export interface HostAccounts {
  list(): Promise<HostAccount[]>;
  /** Owner-only. Re-reads one account's usage: skips the TTL, never the backoff
   *  or the check already in flight. Resolves when that check settles. */
  refresh(key: string): Promise<void>;
  env(): HostVariable[];
  logins?(): Promise<HostLogin[]>;
  /** Accounts was read (OpenKind): queue the checks that are due. Only "open" reads the sign-in. Returns at once. */
  open?(keys: string[], kind: OpenKind): void;
  /** The same account with its current usage, state and check status, without re-discovery. */
  current?(account: HostAccount): HostAccount;
  /** The same sign-in with its current usage and check status, without re-detection. */
  currentLogin?(login: HostLogin): HostLogin;
  /** False once an account was deleted, by any host on this Mac, whatever an earlier list() said. */
  has?(key: string): boolean;
  /** The login behind an account, hashed, so that sharing it (task 455) ends when another login takes its name. For Codex,
   *  also its login file. Undefined when the account can't be lent. */
  loginOf?(key: string): LoginRef | undefined;
  /** The setup token of a Claude account, to ask about its organization before it is shared. Never leaves this process. */
  token?(key: string): Promise<string | undefined>;
  /** The owner's Delete (task 343), by key: an account's own, or envKey() for a variable. Throws AccountError. */
  remove?(key: string): Promise<void>;
  /** Keys of every account this host's agents can run on now, Claude sign-ins included, and of those in `more`
   *  (the Codex accounts the owner connected in Settings). Quota does not count. */
  runnable?(more?: readonly Account[]): string[];
}

/** Usage older than this is marked `stale` in the projection. A plain team read (an older
 *  client's poll) checks a Codex account again only once its last good check is this old. */
export const USAGE_TTL_MS = 10 * 60_000;
/** An explicit open (?open=1) checks an account again once its last good check is this old.
 *  Passive polls start nothing, so this only caps how often reopening re-reads. */
export const OPEN_FRESH_MS = 120_000;
/** At most this many checks run at once; an open queues every due account behind it. */
export const OPEN_CONCURRENCY = 2;
/** The host key of Claude Code's own sign-in, for open and refresh. */
export const CLAUDE_LOGIN_KEY = "login:claude";
const FIRST_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const RATE_LIMITED_BACKOFF_MS = 15 * 60_000;
const iso = (at: number) => new Date(at).toISOString();

/**
 * Usage checks for a set of accounts: one in flight per account (a second
 * caller joins it), automatic checks only once the last good one is older than
 * the open's freshness bound (OPEN_FRESH_MS unless given), at most
 * OPEN_CONCURRENCY running with the rest of an open queued, and backoff after
 * a failure that a manual Refresh does not skip.
 */
export class UsageChecks {
  private inflight = new Map<string, Promise<void>>();
  /** Due keys an open queued behind the concurrency limit, in order. `always`: freshness doesn't hold it. */
  private queued = new Map<string, { check: () => Promise<CheckOutcome>; always: boolean; freshMs: number }>();
  /** An `always` key opened while its check was in flight runs once more after it. */
  private again = new Map<string, () => Promise<CheckOutcome>>();
  private last = new Map<string, { at: number; ok: boolean; code?: CheckCode; detail?: CheckDetail; okAt?: number; failures: number; notBefore: number }>();
  /** Provider checks started, per key. Fixtures read it to prove opens do not repeat them. */
  readonly started = new Map<string, number>();
  constructor(private now: () => number) {}
  /** In flight, or queued by an open and about to start. */
  checking(key: string) { return this.inflight.has(key) || this.queued.has(key) || this.again.has(key); }
  /** A check for `key` is running now. */
  running(key: string) { return this.inflight.has(key); }
  lastCheck(key: string): LastCheck | undefined {
    const l = this.last.get(key);
    return l ? { at: iso(l.at), ok: l.ok, ...(l.code ? { code: l.code } : {}), ...(!l.ok && l.detail ? { detail: l.detail } : {}) } : undefined;
  }
  private due(key: string, manual: boolean, freshMs = OPEN_FRESH_MS) {
    const l = this.last.get(key);
    if (!l) return true;
    if (this.now() < l.notBefore) return false;
    return manual || l.okAt === undefined || this.now() - l.okAt >= freshMs;
  }
  /** Start or join the check for `key`. Undefined when freshness or backoff holds it. */
  run(key: string, check: () => Promise<CheckOutcome>, manual = false, freshMs = OPEN_FRESH_MS): Promise<void> | undefined {
    const running = this.inflight.get(key);
    if (running) return running;
    if (!this.due(key, manual, freshMs)) return undefined;
    this.queued.delete(key);
    this.started.set(key, (this.started.get(key) ?? 0) + 1);
    const settle = (outcome: CheckOutcome) => {
      const prev = this.last.get(key);
      const at = this.now();
      if (outcome.ok) return void this.last.set(key, { at, ok: true, okAt: at, failures: 0, notBefore: 0 });
      const failures = (prev?.failures ?? 0) + 1;
      const wait = Math.max(outcome.code === "rate_limited" ? RATE_LIMITED_BACKOFF_MS : 0,
        Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1)));
      this.last.set(key, { at, ok: false, ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.detail ? { detail: outcome.detail } : {}),
        ...(prev?.okAt !== undefined ? { okAt: prev.okAt } : {}), failures, notBefore: at + wait });
    };
    const job = Promise.resolve()
      .then(check)
      .then(settle, () => settle({ ok: false, code: "probe_failed" }))
      .finally(() => {
        this.inflight.delete(key);
        const again = this.again.get(key);
        if (again) {
          this.again.delete(key);
          this.queued.set(key, { check: again, always: true, freshMs: OPEN_FRESH_MS });
        }
        this.pump();
      });
    this.inflight.set(key, job);
    return job;
  }
  /** Queue every due key among `keys` that isn't running or queued, then start
   *  what the concurrency limit allows. The rest start as checks finish. Returns at once.
   *  `freshMs` is the freshness bound for this open (OPEN_FRESH_MS unless given).
   *  An `always` key skips the freshness bound (never backoff); opened while in flight,
   *  it runs once more after the running check. */
  open(keys: string[], check: (key: string) => Promise<CheckOutcome>, always?: (key: string) => boolean, freshMs = OPEN_FRESH_MS) {
    for (const key of keys) {
      const fresh = always?.(key) === true;
      if (this.inflight.has(key)) {
        if (fresh) this.again.set(key, () => check(key));
        continue;
      }
      if (this.queued.has(key) || !this.due(key, fresh, freshMs)) continue;
      this.queued.set(key, { check: () => check(key), always: fresh, freshMs });
    }
    this.pump();
  }
  private pump() {
    for (const [key, entry] of this.queued) {
      if (this.inflight.size >= OPEN_CONCURRENCY) return;
      this.queued.delete(key);
      if (this.inflight.has(key) || !this.due(key, entry.always, entry.freshMs)) continue;
      void this.run(key, entry.check, entry.always, entry.freshMs);
    }
  }
}

/** Window length for a Claude rate-limit kind, when the kind says it. */
function kindMinutes(kind: string | undefined) {
  if (kind === "five_hour") return 300;
  if (kind?.startsWith("seven_day")) return 10080;
  return null;
}
const KIND_ORDER = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
/** A stored provider status (Agent SDK SDKRateLimitEvent.rate_limit_info.status) as shown on a row. */
const RUN_STATUS: Record<string, NonNullable<UsageWindow["runStatus"]>> = { allowed: "ok", allowed_warning: "warning", rejected: "limited" };

/** Dotenv files Bun loads from the working directory, most specific last. */
export function dotenvFiles(nodeEnv = process.env.NODE_ENV) {
  const mode = nodeEnv || "development";
  return [".env", ".env." + mode, ...(mode === "test" ? [] : [".env.local"]), ".env." + mode + ".local"];
}
const unquote = (v: string) => {
  const t = v.trim();
  const q = t[0];
  if ((q === '"' || q === "'" || q === "`") && t.endsWith(q) && t.length > 1) return t.slice(1, -1);
  return t.replace(/\s+#.*$/, "");
};
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
/** Provider names a dotenv file defines, with a digest of each value for comparison. Other lines are ignored. */
function dotenvNames(text: string, wanted: ReadonlySet<string>) {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m && wanted.has(m[1]!)) out.set(m[1]!, digest(unquote(m[2]!)));
  }
  return out;
}

/** Claude Code keeps its sign-in in the macOS Keychain, or in
 *  <config dir>/.credentials.json elsewhere. Presence only: no value is read. */
export async function claudeCodeSignedIn(env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  if (existsSync(join(dir, ".credentials.json"))) return true;
  if (platform() !== "darwin") return false;
  try {
    // Without -w/-g the secret is not returned; output is discarded either way.
    const p = Bun.spawn(["/usr/bin/security", "find-generic-password", "-s", "Claude Code-credentials"], { stdout: "ignore", stderr: "ignore" });
    return (await p.exited) === 0;
  } catch {
    return false;
  }
}

/** The provider variables LM looks for. A variable's place here is part of its row's id: append only. */
export const ENV_VARIABLES = [
  ["claude", "ANTHROPIC_API_KEY"], ["claude", "ANTHROPIC_AUTH_TOKEN"], ["claude", "CLAUDE_CODE_OAUTH_TOKEN"],
  ["codex", "OPENAI_API_KEY"], ["codex", "CODEX_API_KEY"],
] as const;

/** The host key of an environment variable, for remove(). */
export const envKey = (variable: string) => "env:" + variable;

/** A Codex account's state from its last check, and its last good usage. */
type Checked = { state: HostAccount["state"]; reason?: HostReason; windows: UsageWindow[] | null; okAt: number | null; identity?: string };

export class HostAccountsSource implements HostAccounts {
  private checked = new Map<string, Checked>();
  private duplicates = new Set<string>();
  private duplicatesAt: number | null = null;
  private known = new Map<string, Account>();
  /** Keys the store held when list() last ran: has() says when one of them is gone. */
  private listed = new Set<string>();
  /** Keys whose token was missing when list() last ran: no turn can use them. */
  private missing = new Set<string>();
  /** The sign-in's published read. Memory only: a restart starts empty; an open, a sign-out or a failed read clears it. */
  private login: { windows: UsageWindow[] | null; okAt: number | null } = { windows: null, okAt: null };
  /** Bumped by every open, Refresh and detected sign-out. Only a read that started in the
   *  current generation publishes, so figures read before a switch of sign-in never show. */
  private loginGen = 0;
  /** A Claude Code version whose /usage run showed model activity: no further reads until restart. */
  private tripped: string | undefined;
  readonly checks: UsageChecks;
  constructor(
    private store: Accounts,
    private pool: { accounts(): Promise<Account[]> },
    private codex: LoginClient | undefined,
    private opts: {
      env?: Record<string, string | undefined>; now?: () => number; hasSecret?: (name: string) => Promise<boolean>;
      /** Directory whose dotenv files Bun loaded at startup. */
      cwd?: string; nodeEnv?: string; read?: (path: string) => string;
      claudeLogin?: () => Promise<boolean>;
      /** A gated /usage reader for the sign-in (claudeUsage.ts). Absent, as the host wires it today:
       *  the sign-in has no usage read here, and nothing is spawned for it. */
      claudeUsage?: ClaudeUsageReader;
      /** How this host picks accounts (--mode, --account, --tags), for runnable(). */
      route?: Routing;
    } = {},
  ) {
    this.checks = new UsageChecks(() => this.now());
  }
  private now() { return (this.opts.now ?? Date.now)(); }

  env(): HostVariable[] {
    const env = this.opts.env ?? process.env;
    const wanted = new Set<string>(ENV_VARIABLES.map(([, v]) => v));
    // Later files override earlier ones, as Bun applies them.
    const inFile = new Map<string, { file: string; digest: string }>();
    for (const file of dotenvFiles(this.opts.nodeEnv ?? env.NODE_ENV)) {
      let text: string;
      const path = join(this.opts.cwd ?? process.cwd(), file);
      try { text = this.opts.read ? this.opts.read(path) : readFileSync(path, "utf8"); } catch { continue; }
      for (const [name, d] of dotenvNames(text, wanted)) if (d !== digest("")) inFile.set(name, { file, digest: d });
    }
    const out: HostVariable[] = [];
    for (const [provider, variable] of ENV_VARIABLES) {
      if (this.store.ignored(variable)) continue;
      const value = env[variable];
      const file = inFile.get(variable);
      if (file && (!value || digest(value) === file.digest)) out.push({ provider, variable, where: "file", file: file.file, loaded: !!value });
      else if (value) out.push({ provider, variable, where: "environment" });
    }
    return out;
  }

  private signedIn() {
    return (this.opts.claudeLogin ?? (() => claudeCodeSignedIn(this.opts.env ?? process.env)))().catch(() => false);
  }
  /** The installed Claude Code can answer /usage without the model, and no run tripped the breaker. */
  private loginReadable() {
    const reader = this.opts.claudeUsage;
    if (!reader) return false;
    let version: number[] | null = null;
    try { version = reader.version(); } catch { version = null; }
    return usageVersionOk(version) && version.join(".") !== this.tripped;
  }

  async logins(): Promise<HostLogin[]> {
    const signedIn = await this.signedIn();
    if (!signedIn) this.resetLogin();
    const login: HostLogin = { provider: "claude", source: "claude-code-login", state: signedIn ? "signed_in" : "not_detected" };
    return [this.opts.claudeUsage ? this.currentLogin({ ...login, key: CLAUDE_LOGIN_KEY }) : login];
  }

  /** Earlier figures can't be trusted to belong to the current sign-in: drop them, and any read in flight. */
  private resetLogin() {
    this.loginGen++;
    this.login = { windows: null, okAt: null };
  }

  currentLogin(login: HostLogin): HostLogin {
    if (login.key !== CLAUDE_LOGIN_KEY || login.state !== "signed_in") return login;
    const live = this.loginReadable();
    const lastCheck = this.checks.lastCheck(CLAUDE_LOGIN_KEY);
    const windows = live ? this.login.windows : null;
    return {
      ...login, live,
      windows, checkedAt: windows && this.login.okAt !== null ? iso(this.login.okAt) : null,
      usage: !live ? "unsupported" : windows?.length ? "reported" : "not_reported",
      ...(lastCheck ? { lastCheck } : {}),
      ...(live && this.checks.checking(CLAUDE_LOGIN_KEY) ? { checking: true } : {}),
    };
  }

  async list(): Promise<HostAccount[]> {
    const accounts = (await this.pool.accounts()).filter((a) => !/^(team|sub|signin)-/.test(a.name));
    this.known = new Map(accounts.map((a) => [a.provider + ":" + a.name, a]));
    this.listed = new Set(accounts.filter((a) => this.store.has(a.name)).map((a) => a.provider + ":" + a.name));
    const out: HostAccount[] = [];
    const missing = new Set<string>();
    for (const a of accounts) {
      const present = a.provider === "claude" ? await this.secretPresent(a.name) : true;
      if (!present) missing.add(a.provider + ":" + a.name);
      out.push(this.row(a, present));
    }
    this.missing = missing;
    return out;
  }

  has(key: string) {
    return !this.listed.has(key) || this.store.has(key.slice(key.indexOf(":") + 1));
  }

  async token(key: string) {
    return key.startsWith("claude:") ? this.store.token(key.slice("claude:".length)).catch(() => undefined) : undefined;
  }
  loginOf(key: string): LoginRef | undefined {
    const name = key.slice(key.indexOf(":") + 1);
    if (!this.store.has(name)) return;
    if (key.startsWith("codex:")) {
      return codexLogin(join(codexHome(this.store, { provider: "codex", name, tags: [], ...(name === CODEX_LOCAL ? { local: true } : {}) }), "auth.json"));
    }
    try { return { id: createHash("sha256").update(readFileSync(this.store.file(name, ".enc"))).digest("hex") }; } catch { return; }
  }

  async remove(key: string) {
    const name = key.slice(key.indexOf(":") + 1);
    if (key.startsWith("env:")) {
      if (!ENV_VARIABLES.some(([, v]) => v === name)) throw new AccountError("not_found", "Unknown account");
      return this.store.ignore(name);
    }
    await this.store.remove(name);
    this.known.delete(key);
    this.checked.delete(key);
    this.duplicatesAt = null;
  }

  /** What list() last found and nobody deleted since, with the accounts added since and the Claude sign-ins as they are now. */
  runnable(more: readonly Account[] = []): string[] {
    const found = [
      ...[...this.known].filter(([key]) => this.has(key) && !this.missing.has(key)).map(([, a]) => a),
      ...this.store.list().filter((a) => !this.known.has(a.provider + ":" + a.name)),
      ...this.store.signins.accounts(),
      ...more,
    ];
    const unmeasured = { accounts: async () => found, limits: () => undefined, record() {} };
    return candidates(found, unmeasured, this.opts.route ?? { preferred: "claude" }).map((a) => a.provider + ":" + a.name);
  }

  current(account: HostAccount): HostAccount {
    const a = this.known.get(account.key);
    return a ? this.row(a, account.reason !== "missing_secret") : account;
  }

  private row(a: Account, present: boolean): HostAccount {
    const key = a.provider + ":" + a.name;
    if (a.provider === "claude") {
      // No usage read exists for a setup token here: what real runs reported, nothing else.
      const observed = this.observed(a.name);
      const reported = !!observed && observed.windows.length > 0;
      return {
        key, provider: "claude", label: a.name, source: "setup-token", live: false,
        state: present ? "connected" : "unavailable",
        ...(!present ? { reason: "missing_secret" as const } : this.duplicates.has(key) ? { reason: "duplicate" as const } : {}),
        windows: reported ? observed.windows : null, checkedAt: reported ? iso(observed.at) : null,
        usage: reported ? "reported" : "not_reported",
      };
    }
    const c = this.checked.get(key);
    const lastCheck = this.checks.lastCheck(key);
    const reason = c?.reason ?? (lastCheck ? undefined : "not_checked" as const);
    return {
      key, provider: "codex", label: a.name, source: a.local ? "codex-login" : "device-login", live: true,
      state: c?.state ?? "connected", ...(reason ? { reason } : {}),
      windows: c?.windows ?? null, checkedAt: c?.okAt != null ? iso(c.okAt) : null,
      usage: c?.windows?.length ? "reported" : "not_reported",
      ...(lastCheck ? { lastCheck } : {}),
      ...(this.checks.checking(key) ? { checking: true } : {}),
    };
  }

  open(keys: string[], kind: OpenKind) {
    // Local only, no provider call: compare Claude tokens at most once per TTL.
    if (keys.some((k) => k.startsWith("claude:")) && (this.duplicatesAt === null || this.now() - this.duplicatesAt >= USAGE_TTL_MS)) {
      this.duplicatesAt = this.now();
      void this.markClaudeDuplicates().catch(() => {});
    }
    // The sign-in, on the explicit open only: every open clears its figures and reads it again
    // (no freshness reuse; backoff still holds). A read already in flight is discarded and
    // followed by one more. A poll never reads it and never touches its generation.
    const login = kind === "open" && keys.includes(CLAUDE_LOGIN_KEY) && this.loginReadable() ? [CLAUDE_LOGIN_KEY] : [];
    if (login.length) this.resetLogin();
    this.checks.open([...keys.filter((k) => k.startsWith("codex:") && this.known.has(k)), ...login],
      (k) => k === CLAUDE_LOGIN_KEY ? this.checkClaudeLogin() : this.checkCodex(k), (k) => k === CLAUDE_LOGIN_KEY,
      kind === "open" ? OPEN_FRESH_MS : USAGE_TTL_MS);
  }

  /** Re-reads one account's usage from its supported source. Never a paid run. */
  async refresh(key: string) {
    if (key === CLAUDE_LOGIN_KEY) {
      if (!this.loginReadable()) throw new Error("Unknown account");
      // Refresh is an open of this one row: clear, and read again; a read in flight
      // publishes nothing and is followed by one more, which this waits for.
      const check = () => this.checkClaudeLogin();
      this.resetLogin();
      if (this.checks.running(key)) {
        this.checks.open([key], check, () => true);
        await this.checks.run(key, check, true);
      }
      await this.checks.run(key, check, true);
      return;
    }
    await this.account(key);
    if (key.startsWith("claude:")) {
      this.duplicatesAt = this.now();
      await this.markClaudeDuplicates();
      return;
    }
    await this.checks.run(key, () => this.checkCodex(key), true);
  }

  private async account(key: string) {
    const known = this.known.get(key);
    if (known) return known;
    const [provider, name] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const account = (await this.pool.accounts()).find((a) => a.provider === provider && a.name === name && !/^(team|sub|signin)-/.test(a.name));
    if (!account) throw new Error("Unknown account");
    this.known.set(key, account);
    return account;
  }

  /** One account/rateLimits/read. The last good windows survive any failure. */
  private async checkCodex(key: string): Promise<CheckOutcome> {
    const account = await this.account(key);
    if (!this.codex) return { ok: false, code: "probe_failed" };
    const prev = this.checked.get(key);
    const kept = { windows: prev?.windows ?? null, okAt: prev?.okAt ?? null };
    let probe: Probe;
    try { probe = await this.codex.probe(codexHome(this.store, account)); }
    catch { return { ok: false, code: "probe_failed" }; }
    // The account itself could not be read: nothing is known beyond what was.
    if (probe.failure && probe.type === undefined) return { ok: false, code: probe.failure };
    if (probe.type !== "chatgpt") {
      this.checked.set(key, { state: "unavailable", reason: "signed_out", ...kept });
      return { ok: false, code: "signed_out" };
    }
    const identity = probe.email ? fingerprint(probe.email) : undefined;
    const duplicate = !!identity && [...this.checked.entries()].some(([k, c]) => k !== key && k.startsWith("codex:") && c.identity === identity);
    const base = { state: "connected" as const, ...(duplicate ? { reason: "duplicate" as const } : {}), ...(identity ? { identity } : {}) };
    if (probe.failure) {
      this.checked.set(key, { ...base, ...kept });
      return { ok: false, code: probe.failure };
    }
    // Read, possibly with no window reported: [] is "checked, nothing reported".
    this.checked.set(key, { ...base, windows: probe.windows ?? [], okAt: this.now() });
    return { ok: true };
  }

  /**
   * One /usage read of Claude Code's own sign-in. A success replaces every
   * window; any failure clears them, so no figure outlives the sign-in it came
   * from (the host has no documented way to tell two sign-ins apart). A read
   * that an open, Refresh or sign-out overtook publishes nothing.
   */
  private async checkClaudeLogin(): Promise<CheckOutcome> {
    const gen = this.loginGen;
    const publish = (login: { windows: UsageWindow[] | null; okAt: number | null }) => {
      if (gen === this.loginGen) this.login = login;
    };
    const fail = (code: CheckCode, detail?: CheckDetail): CheckOutcome => {
      publish({ windows: null, okAt: null });
      return { ok: false, code, ...(detail ? { detail } : {}) };
    };
    const reader = this.opts.claudeUsage;
    if (!reader || !this.loginReadable()) return fail("unsupported");
    if (!(await this.signedIn())) return fail("signed_out");
    const outcome: ClaudeUsageResult = await reader.read().catch((): ClaudeUsageResult => ({ ok: false, code: "probe_failed" }));
    if (!outcome.ok) {
      if (outcome.inference) {
        try { this.tripped = reader.version()?.join("."); } catch { /* the gate already passed */ }
        console.error("loxomi: Claude Code sign-in usage reads are off until restart: a /usage run reported model activity.");
      }
      return fail(outcome.code, outcome.reason === "custom_usage" ? CHECK_DETAILS.customUsage
        : outcome.reason === "privacy" ? CHECK_DETAILS.privacy : undefined);
    }
    publish({ windows: outcome.windows, okAt: this.now() });
    return { ok: true };
  }

  private async secretPresent(name: string) {
    if (this.opts.hasSecret) return this.opts.hasSecret(name);
    return existsSync(this.store.file(name, ".enc"));
  }
  /** Same token stored under two names: flag the later one. The secret is
   *  only hashed in memory and never leaves this process. */
  private async markClaudeDuplicates() {
    const seen = new Map<string, string>();
    const accounts = this.known.size ? [...this.known.values()] : await this.pool.accounts();
    const found = new Set<string>();
    for (const a of accounts.filter((x) => x.provider === "claude" && !/^(team|sub|signin)-/.test(x.name))) {
      let hash: string | undefined;
      try { hash = fingerprint(await this.store.token(a.name)); } catch { hash = undefined; }
      const duplicate = !!hash && seen.has(hash);
      if (hash && !duplicate) seen.set(hash, a.name);
      if (duplicate) found.add("claude:" + a.name);
    }
    this.duplicates = found;
  }
  /**
   * The rate-limit signals real runs reported for this account, one window per
   * kind. Each window is dropped on its own once its reported reset passes. A
   * value the provider did not report is null, never 0, and no reset time is
   * made up. `at` is when the newest shown window was observed.
   */
  private observed(name: string): { at: number; windows: UsageWindow[] } | undefined {
    const file = join(this.store.root, "quotas", label(name) + ".json");
    if (!existsSync(file)) return;
    let data: { used?: unknown; resetsAt?: unknown; exact?: unknown; observedAt?: unknown; windows?: unknown };
    try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
    const now = this.now();
    if (data.windows && typeof data.windows === "object" && !Array.isArray(data.windows)) {
      const entries = Object.entries(data.windows as Record<string, { used?: unknown; resetsAt?: unknown; observedAt?: unknown; limited?: unknown; status?: unknown }>)
        .sort(([a], [b]) => {
          const [x, y] = [KIND_ORDER.indexOf(a), KIND_ORDER.indexOf(b)];
          return (x < 0 ? 99 : x) - (y < 0 ? 99 : y) || a.localeCompare(b);
        });
      let at = 0;
      const windows: UsageWindow[] = [];
      for (const [kind, w] of entries) {
        if (!w || typeof w !== "object" || typeof w.observedAt !== "number") continue;
        const resetsAt = typeof w.resetsAt === "number" ? w.resetsAt : null;
        if (resetsAt !== null && resetsAt <= now) continue;
        const known = kind === "unknown" ? undefined : kind;
        windows.push({ name: "observed", ...(known ? { kind: known } : {}),
          usedPercent: typeof w.used === "number" ? w.used : null, windowMinutes: kindMinutes(known), resetsAt,
          ...(w.limited === true ? { limitReached: true as const } : {}),
          ...(typeof w.status === "string" && Object.hasOwn(RUN_STATUS, w.status) ? { runStatus: RUN_STATUS[w.status]! } : {}) });
        at = Math.max(at, w.observedAt);
      }
      return { at, windows };
    }
    // A record written before per-window entries.
    const resetsAt = typeof data.resetsAt === "number" ? data.resetsAt : null;
    if (resetsAt !== null && resetsAt <= now) return;
    const at = typeof data.observedAt === "number" ? data.observedAt : statSync(file).mtimeMs;
    // Older records have no "exact" flag: a 0 there may mean "no utilization reported".
    const usedPercent = data.exact === true && typeof data.used === "number" ? data.used : null;
    return { at, windows: [{ name: "observed" as UsageWindow["name"], usedPercent, windowMinutes: null, resetsAt }] };
  }
}

const fingerprint = (value: string) => createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
