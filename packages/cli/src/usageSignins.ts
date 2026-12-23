// Named Claude "usage sign-ins" (#2137): the local owner adds any number of
// ordinary Claude Code browser sign-ins, each kept in its own Claude Code
// configuration directory, used ONLY to read plan usage (usageSigninRead.ts).
// Agent credentials, routing and the Mac's default Claude login are never
// touched: every command here runs with CLAUDE_CONFIG_DIR set to that sign-in's
// own directory and no credential variable. Every operation is the owner's
// alone: members get 403. A request the remote connector relayed
// (x-loxomi-remote) may start, follow, finish with a code and cancel a sign-in
// (task 33); the rows, their reads and remove stay local_only (teamCredentials.ts).
//
// Documented behaviour this relies on (code.claude.com/docs/en):
//   - cli-reference.md, CLI commands: `claude auth login` (--claudeai is the
//     default; never --console, which creates an API key), `claude auth logout`,
//     `claude auth status` (JSON by default; exit 0 when logged in, 1 when not;
//     authMethod, configDirectory, loginExpiresAt).
//   - troubleshoot-install.md, "OAuth login fails in WSL2, SSH, or containers":
//     `claude auth login` prints the login URL, and reads a pasted code from
//     standard input when the browser shows one instead of returning to localhost.
//   - env-vars.md: CLAUDE_CODE_FULL_SIGN_IN_LINK=1 prints the full login URL for
//     scripts that read it (2.1.330+). LM checks its host and where it returns
//     (signinPage) before relaying it.
//   - Observed on 2.1.346 (task 33), not documented: `auth login` prints the page
//     that returns to platform.claude.com/oauth/code/callback (it shows a code),
//     and at the same time opens, with the program BROWSER names (else the
//     system opener), the same login's page that returns to a listener on
//     127.0.0.1:<random port>. Both carry the same state and PKCE challenge, so
//     either finishes the one login. LM sets BROWSER to browserHook, so nothing
//     opens on this host. A version that ignored BROWSER would open that tab as
//     before; the code page is still what LM relays to any browser.
//   - authentication.md, credential management: with CLAUDE_CONFIG_DIR set,
//     `.credentials.json` lives in that directory and the macOS Keychain entry is
//     keyed to it, so each directory is a separate sign-in.
//   - Agent SDK, Query.accountInfo() (AccountInfo: email, subscriptionType,
//     apiKeySource, apiProvider): the account a directory is signed in to.
//
// LM never reads, copies, logs or moves a credential. A pasted code goes to the
// login's stdin and nowhere else, and is never logged, stored or echoed. Only the
// documented `auth status` fields are used (loggedIn, authMethod). The account
// comes from accountInfo() in a session that sends nothing: its email is kept in
// the 0600 index (the email this sign-in was added as) so that every later read
// can refuse a directory that is signed in to anyone else. The email is shown
// only to the local owner, and is never logged or returned to members or remote.
//
// Reads follow #1878/#2189: only on the explicit open (?open=1) and Refresh,
// never on a plain or passive read; per-row generations (a read that an open or
// Refresh overtook publishes nothing); one in flight per row, at most
// OPEN_CONCURRENCY at once; a failed read clears the row's figures; a read that
// shows model activity stops every usage sign-in read until restart.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicFile, privateDir } from "./accounts";
import { CLAUDE_USAGE_SINCE, usageVersionOk } from "./claudeUsage";
import { CHECK_DETAILS, UsageChecks, type CheckDetail, type CheckOutcome, type LastCheck, type OpenKind, type UsageSupport } from "./hostAccounts";
import type { UsageWindow } from "./teamCredentials";
import type { SigninAccount, SigninReadResult, UsageSigninReader } from "./usageSigninRead";

/** CLAUDE_CODE_FULL_SIGN_IN_LINK (env-vars.md) and the /usage gate, whichever is later. */
export const USAGE_SIGNIN_SINCE = [2, 1, 330] as const;
/** The fixed host sentence for every usage sign-in op on a tree without the Agent SDK installed (409 unsupported). */
export const USAGE_SIGNIN_NEEDS_UPDATE = "Usage sign-ins need an update on this Mac.";
/** A sign-in left waiting this long is stopped. */
export const USAGE_SIGNIN_TTL_MS = 10 * 60_000;
/** How long `claude auth login` may take to print its URL. */
const URL_WAIT_MS = 20_000;
/** After the code page is found, how long to wait for the loopback page Claude Code hands to BROWSER. */
const LOOPBACK_WAIT_MS = 1_500;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_STATUS = 64 * 1024;
/** Only a login page on a Claude or Anthropic host is relayed, never an arbitrary link. */
const SIGNIN_HOST = /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/;
const LOOPBACK_HOST = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const iso = (at: number) => new Date(at).toISOString();

/**
 * A Claude login page and where it sends the browser back to, from its redirect_uri (#task 33):
 *  - "code": Claude's own page, which shows a code to paste (https on a Claude or Anthropic host, or no
 *    redirect_uri). It works from any browser: this Mac, the hosted page, a phone or the iOS app.
 *  - "loopback": Claude Code's listener on this host (http://localhost:<port>/…). It works only from a browser
 *    on this host, and only while the login runs. Anywhere else "localhost" is that device, not this host.
 * The page itself must be https on a Claude or Anthropic host, on the default port, with no credentials in it.
 * Anything else, including any other redirect, is not a login page LM relays. Pure.
 */
export function signinPage(raw: string): { url: string; returns: "code" | "loopback" } | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== "https:" || !SIGNIN_HOST.test(url.hostname) || url.port || url.username || url.password) return undefined;
  const back = url.searchParams.get("redirect_uri");
  if (back === null) return { url: url.href, returns: "code" };
  let to: URL;
  try { to = new URL(back); } catch { return undefined; }
  if (to.username || to.password) return undefined;
  if (to.protocol === "https:" && SIGNIN_HOST.test(to.hostname) && !to.port) return { url: url.href, returns: "code" };
  if (to.protocol === "http:" && LOOPBACK_HOST.has(to.hostname) && to.port) return { url: url.href, returns: "loopback" };
  return undefined;
}

/** A path a POSIX shell script can name without quoting surprises. */
const PLAIN_PATH = /^[A-Za-z0-9_./-]+$/;

/** One index row (index.json, 0600). `email`: the account this sign-in was added as. Never leaves the host. */
export type UsageSigninRow = { id: string; label: string; createdAt: string; email: string };
export type UsageSigninState = "waiting" | "signed_in" | "failed" | "cancelled";
export interface UsageSigninView {
  id: string;
  label: string;
  state: UsageSigninState;
  /** waiting only: Claude's login page that ends by showing a code to paste. It works from any browser. */
  url?: string;
  /** waiting only, and only to a request from this host's own machine (never one the remote connector relayed):
   *  the same login's page that returns to Claude Code's loopback listener here, so a browser on this machine
   *  finishes with no code. The page offers it only when it is itself served from this machine. */
  localUrl?: string;
  /** failed only: a typed reason, never provider text. */
  error?: "did_not_start" | "login_failed" | "not_signed_in" | "expired";
}
/** What `claude auth status --json` says about one directory: documented fields only
 *  (cli-reference.md, `claude auth status`). Anything else it prints is ignored. */
export type UsageSigninStatus = { loggedIn: boolean; authMethod: string | null };
/** One usage sign-in with its current usage and check status, for the owner's Accounts rows. */
export interface UsageSigninUsage {
  id: string;
  label: string;
  /** This host can read it: Claude Code passes both version gates and no read tripped the breaker. */
  live: boolean;
  /** The account it was added as, with the plan its last read showed. Owner only. */
  account: { email: string; plan: string | null };
  windows: UsageWindow[] | null;
  checkedAt: string | null;
  usage: UsageSupport;
  lastCheck?: LastCheck;
  checking?: boolean;
}

export class UsageSigninError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

type Login = {
  id: string; label: string; dir: string; state: UsageSigninState; url?: string; loopback?: string; error?: UsageSigninView["error"];
  discarding?: Promise<void>;
  proc?: ReturnType<typeof Bun.spawn>; cwd?: string; timer?: ReturnType<typeof setTimeout>;
  /** browserHook's own private directory, apart from the login's empty cwd. */
  hook?: string;
};
type Published = { windows: UsageWindow[] | null; okAt: number | null; plan: string | null };

export class UsageSignins {
  private logins = new Map<string, Login>();
  /** Each row's published read, by id. Memory only: a restart starts empty. */
  private published = new Map<string, Published>();
  /** Per row: bumped by every open and Refresh. Only a read started in the current generation publishes. */
  private gens = new Map<string, number>();
  /** A Claude Code version whose /usage run showed model activity: no usage sign-in read until restart. */
  private tripped: string | undefined;
  readonly checks: UsageChecks;
  constructor(
    /** ~/.loxomi/claude-usage: one 0700 directory per sign-in, plus index.json (0600). */
    readonly root: string,
    private reader: UsageSigninReader,
    /** `newId`: fixtures only, for stable contract ids. */
    private o: { ttlMs?: number; urlWaitMs?: number; loopbackWaitMs?: number; now?: () => number; newId?: () => string } = {},
  ) {
    this.checks = new UsageChecks(() => this.now());
  }
  private now() { return (this.o.now ?? Date.now)(); }

  private indexPath() { return join(this.root, "index.json"); }
  dir(id: string) { return join(this.root, id); }

  /** Index rows, in creation order. A missing or unreadable index is empty. */
  rows(): UsageSigninRow[] {
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.indexPath(), "utf8")); } catch { return []; }
    const rows = (data as { version?: unknown; rows?: unknown })?.rows;
    if ((data as { version?: unknown })?.version !== 1 || !Array.isArray(rows)) return [];
    return rows.filter((r): r is UsageSigninRow =>
      !!r && typeof r === "object" && typeof r.id === "string" && /^us_[a-f0-9]{16}$/.test(r.id) &&
      typeof r.label === "string" && typeof r.createdAt === "string" && typeof r.email === "string" && r.email.length > 0);
  }
  row(id: string) { return this.rows().find((r) => r.id === id); }
  private writeRows(rows: UsageSigninRow[]) {
    privateDir(this.root);
    atomicFile(this.indexPath(), { version: 1, rows });
  }

  private version() {
    try { return this.reader.version(); } catch { return null; }
  }
  /** The Agent SDK is installed in this tree (resolve-only, cached). Without it nothing here runs:
   *  no login, no read, no Claude Code command at all (#2137 r29). */
  sdkPresent() {
    try { return this.reader.sdkPresent(); } catch { return false; }
  }
  /** The installed Claude Code prints a full login URL and answers /usage. Runs `claude --version` (cached). */
  supported() {
    const version = this.version();
    return atLeast(version, USAGE_SIGNIN_SINCE) && usageVersionOk(version);
  }
  /** Reads may run: the SDK is installed, Claude Code is supported, and no read has tripped the breaker
   *  for this version. The SDK check comes first, so a tree without it spawns nothing. */
  live() {
    return this.sdkPresent() && this.supported() && (this.tripped === undefined || this.tripped !== this.version()?.join("."));
  }

  /**
   * Starts `claude auth login --claudeai` in a new directory and answers with its login pages.
   *
   * Claude Code opens a browser itself: on this host, at the page that returns to its loopback listener
   * (http://localhost:<random port>/callback). That tab is on this host whatever device the owner is using, and
   * its return fails as soon as this login ends (cancel, expiry, a code pasted first, a restart): the "random
   * localhost URL" of task 33. So Claude Code never opens anything here: BROWSER is a script in the login's own
   * private directory that only writes the page it was handed to a file next to it, which LM reads. The page
   * Claude Code prints, which shows a code, is `url`; the loopback page is `localUrl`, for a request from this
   * machine only (`local`).
   */
  async start(rawLabel: unknown, o: { local?: boolean } = {}): Promise<UsageSigninView> {
    if (!this.sdkPresent()) throw new UsageSigninError(409, "unsupported", USAGE_SIGNIN_NEEDS_UPDATE);
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
    if (!/^[^\u0000-\u001f\u007f]{1,60}$/.test(label))
      throw new UsageSigninError(400, "invalid", "Name this sign-in (up to 60 characters).");
    if (!this.supported())
      throw new UsageSigninError(409, "unsupported", "This needs Claude Code " + USAGE_SIGNIN_SINCE.join(".") + " or later on this host.");
    for (const l of this.logins.values())
      if (l.state === "waiting") throw new UsageSigninError(409, "conflict", "Finish or cancel the sign-in in progress first.");
    if (this.rows().some((r) => r.label.toLowerCase() === label.toLowerCase()))
      throw new UsageSigninError(409, "conflict", "A usage sign-in with this name already exists.");

    const id = this.o.newId?.() ?? "us_" + randomBytes(8).toString("hex");
    privateDir(this.root);
    const dir = privateDir(this.dir(id));
    const cwd = mkdtempSync(join(tmpdir(), "lm-usage-signin-"));
    const hook = mkdtempSync(join(tmpdir(), "lm-usage-signin-hook-"));
    const login: Login = { id, label, dir, cwd, hook, state: "waiting" };
    this.logins.set(id, login);
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([this.reader.binary, "auth", "login", "--claudeai"], {
        cwd, env: { ...this.reader.env(dir), CLAUDE_CODE_FULL_SIGN_IN_LINK: "1", BROWSER: browserHook(hook) },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
    } catch {
      this.finish(login, "failed", "did_not_start");
      throw new UsageSigninError(502, "probe_failed", "The sign-in did not start.");
    }
    login.proc = proc;
    let found!: () => void;
    const ready = new Promise<void>((resolve) => { found = resolve; });
    // Each page is taken once, by where it returns. A page LM doesn't relay (another host, another redirect) is skipped.
    const take = (candidate: string) => {
      const page = signinPage(candidate);
      if (page?.returns === "code" && !login.url) { login.url = page.url; found(); }
      else if (page?.returns === "loopback" && !login.loopback) login.loopback = page.url;
    };
    const scan = (raw: string) => {
      for (const candidate of raw.replace(ANSI, "").match(/https:\/\/[^\s"'<>)\]]+/g) ?? []) take(candidate);
    };
    const out = Promise.all([lines(proc.stdout as ReadableStream<Uint8Array>, scan), lines(proc.stderr as ReadableStream<Uint8Array>, scan)]).catch(() => {});
    let wait: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      ready.then(() => true),
      proc.exited.then(() => false, () => false),
      new Promise<false>((resolve) => { wait = setTimeout(() => resolve(false), this.o.urlWaitMs ?? URL_WAIT_MS); }),
    ]);
    clearTimeout(wait);
    if (!started || login.state !== "waiting") {
      this.finish(login, "failed", "did_not_start");
      throw new UsageSigninError(502, "probe_failed", "The sign-in did not start.");
    }
    login.timer = setTimeout(() => this.finish(login, "failed", "expired"), this.o.ttlMs ?? USAGE_SIGNIN_TTL_MS);
    login.timer.unref?.();
    void out.then(() => proc.exited).then((code) => this.completed(login, code), () => this.finish(login, "failed", "login_failed"));
    // Only a browser on this machine can use the loopback page, so only a local start waits (briefly) for it.
    const local = o.local !== false;
    if (local) {
      const end = Date.now() + (this.o.loopbackWaitMs ?? LOOPBACK_WAIT_MS);
      while (!this.hooked(login) && login.state === "waiting" && Date.now() < end) await Bun.sleep(25);
    }
    return this.view(login, local);
  }

  /** Takes the loopback page Claude Code handed to BROWSER (browserHook), once it's there. True when one is known. */
  private hooked(login: Login) {
    if (login.loopback) return true;
    if (login.state !== "waiting" || !login.hook) return false;
    let text = "";
    try { text = readFileSync(join(login.hook, HOOK_FILE), "utf8"); } catch { return false; }
    if (text.length > 16 * 1024) return false;
    for (const candidate of text.replace(ANSI, "").split(/\s+/)) {
      const page = candidate ? signinPage(candidate) : undefined;
      if (page?.returns === "loopback") { login.loopback = page.url; return true; }
    }
    return false;
  }

  /** The login ended. Signed in with claude.ai (auth status), and the account check passes on a
   *  session that sends nothing: the row is added with that account's email. Anything else fails. */
  private async completed(login: Login, code: number) {
    if (login.state !== "waiting") {
      // A process exit can race cancellation. Wait for the initial logout
      // before checking whether a late login recreated the directory.
      await login.discarding;
      if (login.state !== "signed_in" && existsSync(login.dir)) await this.discard(login.dir);
      return;
    }
    if (code !== 0) return this.finish(login, "failed", "login_failed");
    const status = await this.status(login.id, login.dir).catch(() => null);
    if (login.state !== "waiting") return;
    if (!status?.loggedIn || status.authMethod !== "claude.ai") return this.finish(login, "failed", "not_signed_in");
    const checked = await this.reader.account(login.dir).catch(() => null);
    if (login.state !== "waiting") return;
    if (!checked?.ok) return this.finish(login, "failed", "not_signed_in");
    this.writeRows([...this.rows().filter((r) => r.id !== login.id),
      { id: login.id, label: login.label, createdAt: iso(this.now()), email: checked.account.email }]);
    this.published.set(login.id, { windows: null, okAt: null, plan: checked.account.plan });
    login.state = "signed_in";
    delete login.url;
    delete login.loopback;
    clearTimeout(login.timer);
    for (const tmp of [login.cwd, login.hook]) if (tmp) rmSync(tmp, { recursive: true, force: true });
  }

  /** Ends a waiting sign-in: stops the login through its own handle, signs that
   *  directory out (it may already hold a sign-in) and deletes it. */
  private finish(login: Login, state: "failed" | "cancelled", error?: UsageSigninView["error"]) {
    if (login.state !== "waiting") return;
    login.state = state;
    if (error) login.error = error;
    delete login.url;
    delete login.loopback;
    clearTimeout(login.timer);
    try { if (login.proc && login.proc.exitCode === null) login.proc.kill(); } catch { /* gone, or not permitted */ }
    login.discarding = this.discard(login.dir, login.cwd, login.hook);
  }

  /** Signs a directory out, then deletes it (and the login's cwd and hook directory). */
  private async discard(dir: string, ...tmp: (string | undefined)[]) {
    await this.logout(dir).catch(() => -1);
    rmSync(dir, { recursive: true, force: true });
    for (const t of tmp) if (t) rmSync(t, { recursive: true, force: true });
  }

  /** `local`: the request came from this machine, the only place the loopback page can return to. */
  private view(l: Login, local = true): UsageSigninView {
    const waiting = l.state === "waiting";
    return { id: l.id, label: l.label, state: l.state,
      ...(waiting && l.url ? { url: l.url } : {}),
      ...(waiting && local && l.url && this.hooked(l) ? { localUrl: l.loopback! } : {}),
      ...(l.state === "failed" && l.error ? { error: l.error } : {}) };
  }

  /** A sign-in started here since the host started. */
  progress(id: string, o: { local?: boolean } = {}): UsageSigninView {
    const l = this.logins.get(id);
    if (!l) throw new UsageSigninError(404, "not_found", "Sign-in not found");
    return this.view(l, o.local !== false);
  }

  /** Hands the code the browser showed to the waiting login's stdin. */
  async code(id: string, raw: unknown, o: { local?: boolean } = {}): Promise<UsageSigninView> {
    if (!this.sdkPresent()) throw new UsageSigninError(409, "unsupported", USAGE_SIGNIN_NEEDS_UPDATE);
    const l = this.logins.get(id);
    if (!l) throw new UsageSigninError(404, "not_found", "Sign-in not found");
    if (l.state !== "waiting" || !l.proc) throw new UsageSigninError(409, "conflict", "This sign-in is not waiting for a code.");
    const code = typeof raw === "string" ? raw.trim() : "";
    if (!/^[\x21-\x7e]{1,2048}$/.test(code)) throw new UsageSigninError(400, "invalid", "Paste the code the sign-in page showed.");
    const stdin = l.proc.stdin as { write(chunk: string): number; flush(): unknown };
    stdin.write(code + "\n");
    await stdin.flush();
    return this.view(l, o.local !== false);
  }

  cancel(id: string): UsageSigninView {
    const l = this.logins.get(id);
    if (!l) throw new UsageSigninError(404, "not_found", "Sign-in not found");
    if (l.state !== "waiting") throw new UsageSigninError(409, "conflict", "This sign-in is no longer waiting.");
    this.finish(l, "cancelled");
    return this.view(l);
  }

  /** Signs the directory out (`claude auth logout`), then deletes it and its row.
   *  If the sign-out fails while the directory is still signed in, nothing is deleted. */
  async remove(id: string): Promise<void> {
    const row = this.row(id);
    if (!row) throw new UsageSigninError(404, "not_found", "Usage sign-in not found");
    const dir = this.dir(id);
    if (existsSync(dir)) {
      const code = await this.logout(dir).catch(() => -1);
      if (code !== 0) {
        const still = await this.status(id, dir).catch(() => null);
        if (!still || still.loggedIn)
          throw new UsageSigninError(502, "sign_out_failed", "Claude Code could not sign this out. Nothing was removed.");
      }
    }
    this.bump(id);
    rmSync(dir, { recursive: true, force: true });
    this.writeRows(this.rows().filter((r) => r.id !== id));
    this.logins.delete(id);
    this.published.delete(id);
  }

  /** `claude auth status --json` in that sign-in's directory. Throws when it can't be read. */
  async status(id: string, dir = this.dir(id)): Promise<UsageSigninStatus> {
    const { code, out } = await this.run(["auth", "status", "--json"], dir, MAX_STATUS);
    const d = JSON.parse(out) as Record<string, unknown>;
    if (!d || typeof d !== "object") throw new Error("unexpected status");
    return { loggedIn: d.loggedIn === true && code === 0, authMethod: typeof d.authMethod === "string" ? d.authMethod : null };
  }

  private async logout(dir: string) {
    return (await this.run(["auth", "logout"], dir, 0)).code;
  }

  /** One short Claude Code command in that directory, with the reader's credential-free env. */
  private async run(args: string[], dir: string, keep: number): Promise<{ code: number; out: string }> {
    const cwd = mkdtempSync(join(tmpdir(), "lm-usage-signin-"));
    try {
      const proc = Bun.spawn([this.reader.binary, ...args], {
        cwd, env: this.reader.env(dir), stdin: "ignore", stdout: keep ? "pipe" : "ignore", stderr: "ignore", timeout: COMMAND_TIMEOUT_MS,
      });
      let out = "";
      if (keep) {
        const text = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
        if (text.length > keep) throw new Error("too much output");
        out = text;
      }
      return { code: await proc.exited, out };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- usage

  private gen(id: string) { return this.gens.get(id) ?? 0; }
  private bump(id: string) { this.gens.set(id, this.gen(id) + 1); }
  /** An open or Refresh: drop the row's figures and any read in flight. Its plan stays until a read says otherwise. */
  private reset(id: string) {
    this.bump(id);
    const prev = this.published.get(id);
    this.published.set(id, { windows: null, okAt: null, plan: prev?.plan ?? null });
  }

  /** Every row with its current usage and check status. Starts nothing. */
  usage(): UsageSigninUsage[] {
    const live = this.live();
    return this.rows().map((r) => {
      const p = this.published.get(r.id);
      const lastCheck = this.checks.lastCheck(r.id);
      const windows = live ? p?.windows ?? null : null;
      return {
        id: r.id, label: r.label, live, account: { email: r.email, plan: p?.plan ?? null },
        windows, checkedAt: windows && p?.okAt != null ? iso(p.okAt) : null,
        usage: !live ? "unsupported" : windows?.length ? "reported" : "not_reported",
        ...(lastCheck ? { lastCheck } : {}),
        ...(live && this.checks.checking(r.id) ? { checking: true } : {}),
      };
    });
  }

  /**
   * The owner opened Accounts locally. Only the explicit open ("open") reads:
   * every row's figures are cleared and read again (no freshness reuse; backoff
   * still holds), and a read already in flight is discarded and followed by one
   * more. A plain read ("poll") reads nothing. Returns at once.
   */
  open(kind: OpenKind) {
    if (kind !== "open" || !this.live()) return;
    const ids = this.rows().map((r) => r.id);
    for (const id of ids) this.reset(id);
    this.checks.open(ids, (id) => this.check(id), () => true);
  }

  /** Refresh of one row: clear it and read again; a read in flight publishes nothing and is
   *  followed by one more, which this waits for. */
  async refresh(id: string) {
    if (!this.row(id) || !this.live()) throw new UsageSigninError(404, "not_found", "Usage sign-in not found");
    this.reset(id);
    const check = () => this.check(id);
    if (this.checks.running(id)) {
      this.checks.open([id], check, () => true);
      await this.checks.run(id, check, true);
      return;
    }
    await this.checks.run(id, check, true);
  }

  /**
   * One read of a usage sign-in, in its own directory only: that directory's
   * `claude auth status` (signed out: no session at all), then the gated /usage
   * read, which first checks that the directory is still the account this
   * sign-in was added as. Figures and plan come from the same directory in the
   * same check, so a row never shows another row's figures. Any failure clears
   * the figures; a read an open or Refresh overtook publishes nothing.
   */
  private async check(id: string): Promise<CheckOutcome> {
    const gen = this.gen(id);
    const publish = (v: Published) => { if (gen === this.gen(id)) this.published.set(id, v); };
    const prior = () => this.published.get(id)?.plan ?? null;
    const fail = (code: CheckOutcome["code"], detail?: CheckDetail): CheckOutcome => {
      publish({ windows: null, okAt: null, plan: prior() });
      return { ok: false, ...(code ? { code } : {}), ...(detail ? { detail } : {}) };
    };
    const row = this.row(id);
    if (!row || !this.live()) return fail("unsupported");
    let status: UsageSigninStatus;
    try { status = await this.status(id); } catch { return fail("probe_failed"); }
    if (!status.loggedIn || status.authMethod !== "claude.ai") return fail("signed_out");
    const outcome: SigninReadResult = await this.reader.read(this.dir(id), row.email).catch((): SigninReadResult => ({ ok: false, code: "probe_failed" }));
    if (!outcome.ok) {
      if (outcome.inference) this.trip();
      // The same fixed sentences as the host sign-in (#2189), only on their affirmative evidence.
      return fail(outcome.code, outcome.reason === "custom_usage" ? CHECK_DETAILS.customUsage : outcome.reason === "privacy" ? CHECK_DETAILS.privacy : undefined);
    }
    publish({ windows: outcome.windows, okAt: this.now(), plan: outcome.account?.plan ?? prior() });
    return { ok: true };
  }

  /** A /usage run showed model activity: no usage sign-in read until restart. */
  private trip() {
    this.tripped = this.version()?.join(".") ?? "unknown";
    console.error("loxomi: Claude usage sign-in reads are off until restart: a /usage run reported model activity.");
  }
}

/** The file browserHook's script writes the page it was handed to, in the login's own private directory. */
const HOOK_FILE = "browser.url";
/**
 * BROWSER for `claude auth login` (task 33): a script in its own private 0700 directory (mkdtemp) that only writes
 * the page Claude Code would have opened to HOOK_FILE next to it. Nothing opens on this host. When that directory's
 * path isn't plain enough to name in a script, BROWSER is `true`: still nothing opens, and only the code page is
 * offered.
 */
function browserHook(dir: string) {
  const script = join(dir, "browser");
  if (!PLAIN_PATH.test(script)) return "true";
  try {
    writeFileSync(script, "#!/bin/sh\n# LM: Claude Code hands its sign-in page here instead of opening a browser on this host.\n" +
      "printf '%s\\n' \"$1\" > '" + join(dir, HOOK_FILE) + "'\n", { mode: 0o700 });
    return script;
  } catch { return "true"; }
}

function atLeast(version: number[] | null, since: readonly number[]): version is number[] {
  if (!version) return false;
  for (let i = 0; i < since.length; i++) {
    const [have, need] = [version[i] ?? 0, since[i]!];
    if (have !== need) return have > need;
  }
  return true;
}

async function lines(stream: ReadableStream<Uint8Array>, each: (line: string) => void) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      each(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
    // Only whole lines are scanned, so a URL split across chunks is never taken in part.
    if (buffer.length > 64 * 1024) buffer = "";
  }
  if (buffer) each(buffer);
}

export type { SigninAccount };
