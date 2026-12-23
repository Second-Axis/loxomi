import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InitiatorRefused, type Account, type Limits, type Pool, type Principal, type UserPrincipal } from "@secondaxis/core";
import { ENV_VARIABLES, OPEN_FRESH_MS, USAGE_TTL_MS, UsageChecks, envKey, type CheckCode, type CheckOutcome, type HostAccount, type HostAccounts, type HostLogin, type LastCheck, type OpenKind, type UsageSupport } from "./hostAccounts";
import { UsageSigninError, type UsageSignins, type UsageSigninView } from "./usageSignins";
import { ClaudeSigninError, isSigninAccountName, type ClaudeLoginView, type ClaudeSigninErrorCode } from "./claudeSignin/contract";
import type { ClaudeLogins } from "./claudeSignin/login";
import type { ClaudeSignins } from "./claudeSignin/store";
import { IdentityRegistry } from "@secondaxis/gateway";
import { AccountError, childEnv, label, privateDir } from "./accounts";
import { codexQuota } from "./codex";
import type { TeamCapacity } from "./engines";

// Capacity for one Factory, in two separate kinds.
//
// Team credentials are usage-billed API keys a member contributes for every
// member's jobs in this Factory. They are sealed with AES-256-GCM. The key is
// in the OS secret store and the ciphertext is bound to Factory + credential.
//
// Subscriptions are a member's own Codex "Sign in with ChatGPT" logins. They
// are created only through the official device flow, kept in a private
// CODEX_HOME per subscription and only run turns authored by that member.
// Teammates see plan, limits and models. Nobody else's turn uses them.
//
// No API response, error or log contains a secret, login code of another
// member, account email or file path.

type SecretStore = Pick<typeof Bun.secrets, "get" | "set" | "delete">;
export type TeamRole = "owner" | "admin" | "user";
export type Capacity = "personal" | "team" | "pooled";
export const TEAM_PREFIX = "team-";
export const SUB_PREFIX = "sub-";
const SERVICE = "dev.loxomi.team-credentials";
const KINDS = { "anthropic-api-key": "claude", "openai-api-key": "codex" } as const;
type Kind = keyof typeof KINDS;
type Provider = "claude" | "codex";
const LOGIN_TTL_MS = 15 * 60_000;
const VERIFY_HOSTS = new Set(["auth.openai.com", "chatgpt.com"]);
// Split so secret scanners do not rewrite the prefix itself.

export class TeamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface TeamMember {
  principal: string;
  role: TeamRole;
  status: "active" | "removed";
  addedBy?: string;
  updatedAt?: string;
}
export interface TeamCredential {
  id: string;
  provider: Provider;
  kind: Kind;
  label: string;
  contributor: string;
  enabled: boolean;
  status: "active" | "withdrawn" | "revoked";
  usable: boolean;
  createdAt: string;
  updatedAt: string;
  canManage: boolean;
  /** API keys are kept but never selected: Factory capacity is subscriptions only. */
  reason?: "api_keys_not_used";
}
export interface UsageWindow {
  /** "observed" is a rate-limit signal a real Claude run reported, one per `kind`.
   *  "plan" is one usage row of Claude Code's own sign-in, read with /usage (#1828). */
  name: "primary" | "secondary" | "observed" | "plan";
  /** For "observed" and "plan": the window kind, e.g. five_hour, seven_day, seven_day_opus, or the
   *  server's own kind for a plan row it doesn't map. Absent when the provider gave none. */
  kind?: string;
  /** 0 and 100 are real values. null means the provider did not report it, even when limitReached. */
  usedPercent: number | null;
  windowMinutes: number | null;
  /** Only the provider's own reset time; never made up. */
  resetsAt: number | null;
  /** Present only when the provider rejected work for this window kind. */
  limitReached?: true;
  /** "observed" only: the provider's own status in the run's rate-limit signal for this window
   *  (Claude rate_limit_info.status: allowed → "ok", allowed_warning → "warning", rejected →
   *  "limited"). Absent when the provider sent none, and in quota files written before it;
   *  never inferred from usedPercent. Provisional name (#1828). */
  runStatus?: "ok" | "warning" | "limited";
}
export interface Subscription {
  id: string;
  member: string;
  provider: "codex";
  label: string;
  status: "active" | "revoked" | "unavailable";
  enabled: boolean;
  mine: boolean;
  canManage: boolean;
  plan: string | null;
  windows: UsageWindow[] | null;
  checkedAt: string | null;
  models: string[];
  createdAt: string;
  updatedAt: string;
}
/** The supported way to add one or more Claude accounts on the host. */
export const ENROLL_HINT = "To add Claude accounts, run claude setup-token once per account (sign in as that account), " +
  "then on the host run lm accounts enroll <name> [<name>…] and paste each token when asked.";
/** The same steps, structured: each command is exact and copyable. Tokens are never entered in the web UI. */
export const ENROLL_STEPS: { text: string; command?: string }[] = [
  { text: "For each Claude account, run this on any computer and sign in as that account. It prints a setup token.", command: "claude setup-token" },
  { text: "On the host, enroll the tokens. Replace the example names with one short name per account, then paste each token when asked.", command: "lm accounts enroll claude-work claude-personal" },
];
/** Refresh on an account with no usage read: Claude setup tokens, the host sign-in, environment variables. */
export const NO_USAGE_READ = "This account doesn't report usage on request. Figures appear here if a run reports them.";
/**
 * Who may ask for a usage check, and why not (#1294). The one rule behind the
 * projected canRefresh and the refresh routes, which refuse before any host,
 * probe or provider action. `reads`: the account has a usage read on request
 * (Codex only). `mine`: the viewer holds it. `ready`: a member subscription is
 * connected and on (host rows always are; their check reports sign-out itself).
 */
/** Task 38: the HTTP status for each sign-in error, so the dialog reads them like usage sign-in errors. */
const CLAUDE_SIGNIN_STATUS: Record<ClaudeSigninErrorCode, number> = {
  invalid: 400, conflict: 409, not_found: 404, resignin: 409, unavailable: 503, locked: 409, internal: 500,
};
export function refreshRefusal(f: { reads: boolean; mine: boolean; ready: true | "disabled" | "signed_out" }): TeamError | undefined {
  if (!f.reads) return new TeamError(409, "refresh_unsupported", NO_USAGE_READ);
  if (!f.mine) return new TeamError(403, "forbidden", "Only the account holder can refresh it");
  if (f.ready === "disabled") return new TeamError(409, "not_connected", "This subscription is turned off. Turn it on to check its usage.");
  if (f.ready === "signed_out") return new TeamError(409, "not_connected", "This subscription is signed out. Connect it again to check its usage.");
  return undefined;
}
/** One provider account as Settings shows it (docs/factory-team.md, "Accounts"). */
export interface AccountView {
  id: string;
  provider: Provider;
  label: string;
  holder: string;
  mine: boolean;
  source: "setup-token" | "device-login" | "codex-login" | "env" | "claude-code-login" | "usage-signin" | "claude-signin";
  /** "usage_signin": a Claude sign-in the owner added only to read its plan usage (#2137). Local owner only. */
  kind?: "usage_signin";
  /** kind "usage_signin": the account it was added as (email) and the plan its last read showed
   *  (accountInfo().subscriptionType; null until a read). Local owner only. */
  account?: { email: string | null; plan: string | null } | null;
  state: "connected" | "unavailable";
  reason?: string;
  /** source "env" only: where the variable was found. "file" with loaded false means it is only in the file. */
  env?: { where: "file" | "environment"; file?: string; loaded?: boolean };
  /** One supported next step, for rows agents do not use. */
  hint?: string;
  /** Holder-only: eligible means it can serve the holder's own jobs now. */
  pool: { eligible: boolean; reason?: string };
  canDisconnect: boolean;
  /** Task 343: this viewer may delete the account, from this Mac only: DELETE accounts/:id, or usage-signins/:id for
   *  a Claude sign-in. Absent on a relayed request and on every row the viewer may not delete. */
  canDelete?: true;
  /** With canDelete: its holder's agents have no other account to run on, so they stop once it is deleted. */
  lastRunnable?: true;
  /** This viewer may ask for a usage check now. The refresh routes apply the same rule (refreshRefusal). */
  canRefresh: boolean;
  /** The last good usage and when it was obtained. A failed check never clears them. */
  windows: UsageWindow[] | null;
  checkedAt: string | null;
  /** "reported": windows hold data. "not_reported": none yet, or the last read reported none.
   *  "unsupported": this credential type has no usage source on this host. */
  usage?: UsageSupport;
  /** The most recent check, good or not. Absent: never checked (or nothing to check). */
  lastCheck?: LastCheck;
  /** A check is in flight, including one started when Accounts opened. */
  checking?: boolean;
  /** checkedAt is older than USAGE_TTL_MS (10 minutes). */
  stale?: boolean;
  /** The host can read this account's usage on demand (Codex logins, Claude Code's own sign-in when
   *  supported), whatever the viewer may do. false: only figures real runs reported. Absent: older host. */
  live?: boolean;
}
export interface LoginView {
  id: string;
  status: "pending" | "completed" | "expired" | "cancelled" | "failed" | "duplicate";
  verificationUrl?: string;
  userCode?: string;
  expiresAt: number;
  subscription?: Subscription;
}
/** What a provider probe reports. Unknown values stay undefined. */
export interface Probe {
  /** Set when a read failed; the fields it would have filled stay undefined. */
  failure?: Extract<CheckCode, "rate_limited" | "permission" | "probe_failed">;
  type?: string;
  email?: string;
  plan?: string;
  windows?: UsageWindow[];
  used?: number;
  resetsAt?: number;
  models?: string[];
  defaultModel?: string;
}
/** Device login and account probe for one provider client. Tests use a fake. */
export interface LoginClient {
  start(home: string, signal: AbortSignal): Promise<{ verificationUrl: string; userCode: string; done: Promise<boolean> }>;
  probe(home: string): Promise<Probe>;
}

type CredRow = {
  id: string; factory: string; contributor: string; provider: Provider; kind: Kind; label: string;
  enabled: number; status: TeamCredential["status"]; sealed: string | null; created_at: string; updated_at: string;
  used: number | null; resets_at: number | null;
};
type SubRow = {
  id: string; factory: string; member: string; provider: "codex"; label: string; status: "active" | "revoked";
  enabled: number; account_hash: string | null; plan: string | null; windows: string | null; models: string | null;
  default_model: string | null; checked_at: string | null; probe_ok: number; used: number | null; resets_at: number | null;
  created_at: string; updated_at: string;
};
type Login = {
  id: string; member: string; label: string; status: LoginView["status"]; expiresAt: number;
  verificationUrl?: string; userCode?: string; subscription?: string; abort: AbortController; home: string;
};

const pkey = (p: Principal) => p.kind + ":" + p.id;
// Member IDs (docs/factory-team.md): a username (case kept) or a lowercase
// Workspace email. Emails are never case-folded or tag-stripped here, so
// a+ops@x and a@x stay distinct principals. One "user:" prefix is accepted.
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EMAIL = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const isMemberId = (id: string) => USERNAME.test(id) || (id.length <= 254 && EMAIL.test(id));
const memberId = (raw: string) => {
  const id = raw.startsWith("user:") ? raw.slice(5) : raw;
  if (!isMemberId(id)) throw new TeamError(400, "invalid", "Invalid member ID");
  return id;
};
/** Decodes a path segment exactly once; malformed escapes are a client error. */
const segment = (v: string) => {
  try { return decodeURIComponent(v); } catch { throw new TeamError(400, "invalid", "Invalid path"); }
};
const fingerprint = (value: string) => createHash("sha256").update(value.trim().toLowerCase()).digest("hex");

export interface TeamStoreOpts {
  keys?: SecretStore;
  now?: () => number;
  /** Client for Codex device login and probes. Absent → subscriptions unavailable. */
  codex?: LoginClient;
  /** Models the host is configured to use without a subscription probe. */
  configuredModels?: () => { provider: Provider; id: string }[];
  /** Queue a member-authored job for a Factory agent. */
  jobs?: (agent: string, author: Principal, text: string) => Response;
  /** Factory agents a member may address with a job. */
  agents?: () => { name: string; description: string }[];
  /** The owner's existing accounts on this host, read-only. */
  host?: HostAccounts;
  /** account-refresh waits this long for its check, then answers with checking:true. */
  refreshWait?: number;
  /** The owner's usage sign-ins (#2137): rows, reads, and the start, progress, code, cancel and remove ops. */
  usageSignins?: UsageSignins;
  /** Task 38: the one "Sign in with Claude". LM holds each sign-in on this Mac, refreshes it, and agents here and on
   *  SSH machines use it. When set, start, progress, code and cancel run this flow and never add a usage sign-in;
   *  usage sign-ins added before keep their rows, reads and remove. */
  claudeSignins?: { store: ClaudeSignins; logins: ClaudeLogins };
}

export class TeamStore {
  private db: Database;
  readonly identities: IdentityRegistry;
  private logins = new Map<string, Login>();
  // Bumped on every removal. A bearer verified in an earlier epoch never
  // regains access if the same member is re-added; only a fresh sign-in does.
  private epochs = new Map<string, number>();
  private sessions = new WeakMap<Principal, number>();
  private removed: ((p: Principal) => void)[] = [];
  private hostAccounts: HostAccount[] = [];
  private hostLogins: HostLogin[] = [];
  private hostAt = 0;
  private subChecks: UsageChecks;
  /** Why a projected row has canRefresh false, for the routes. Never serialized. */
  private refusals = new WeakMap<AccountView, TeamError>();
  private keys: SecretStore;
  private now: () => number;
  constructor(
    readonly dir: string,
    readonly factory: string,
    readonly owner: Principal,
    private opts: TeamStoreOpts = {},
  ) {
    this.keys = opts.keys ?? Bun.secrets;
    this.now = opts.now ?? Date.now;
    this.subChecks = new UsageChecks(() => this.now());
    privateDir(dir);
    const path = join(dir, "team.db");
    const created = !existsSync(path);
    this.db = new Database(path, { create: true, strict: true });
    if (created) chmodSync(path, 0o600);
    this.identities = new IdentityRegistry({ org: "factory:" + factory, persistPath: join(dir, "members.json"), now: this.now, validId: isMemberId });
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS team_members (
        factory TEXT NOT NULL, principal TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin','user')),
        status TEXT NOT NULL CHECK (status IN ('active','removed')),
        added_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (factory, principal));
      CREATE TABLE IF NOT EXISTS team_credentials (
        id TEXT PRIMARY KEY, factory TEXT NOT NULL, contributor TEXT NOT NULL,
        provider TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
        enabled INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','withdrawn','revoked')),
        sealed TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, used REAL, resets_at INTEGER);
      CREATE INDEX IF NOT EXISTS team_credentials_factory ON team_credentials (factory, created_at);
      CREATE TABLE IF NOT EXISTS member_subscriptions (
        id TEXT PRIMARY KEY, factory TEXT NOT NULL, member TEXT NOT NULL, provider TEXT NOT NULL,
        label TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','revoked')),
        enabled INTEGER NOT NULL, account_hash TEXT, plan TEXT, windows TEXT, models TEXT, default_model TEXT,
        checked_at TEXT, probe_ok INTEGER NOT NULL DEFAULT 0, used REAL, resets_at INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS member_subscriptions_account
        ON member_subscriptions (provider, account_hash) WHERE status = 'active';
      CREATE TABLE IF NOT EXISTS team_settings (
        factory TEXT PRIMARY KEY, capacity TEXT NOT NULL CHECK (capacity IN ('personal','team','pooled')),
        revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 1;`);
  }
  close() {
    for (const login of this.logins.values()) login.abort.abort();
    this.db.close();
  }
  private stamp() {
    return new Date(this.now()).toISOString();
  }
  private home(kind: "subscriptions" | "logins", id: string) {
    return join(this.dir, kind, id);
  }

  // ------------------------------------------------------------- authority
  // Authority always derives from the authenticated principal, never a body field.
  roleOf(p: Principal): TeamRole | null {
    if (p.kind !== "user") return null;
    if (pkey(p) === pkey(this.owner)) return "owner";
    const epoch = this.sessions.get(p);
    if (epoch !== undefined && epoch !== (this.epochs.get(pkey(p)) ?? 0)) return null;
    const row = this.db.query("SELECT role FROM team_members WHERE factory = ? AND principal = ? AND status = 'active'")
      .get(this.factory, pkey(p)) as { role: "admin" | "user" } | null;
    return row?.role ?? null;
  }
  /** A verified, active, non-owner member. The owner keeps its own engine checks. */
  isMember(p: Principal) {
    const role = this.roleOf(p);
    return role === "admin" || role === "user";
  }
  private require(p: Principal, factory: string, admin = false): TeamRole {
    const role = factory === this.factory ? this.roleOf(p) : null;
    if (!role) throw new TeamError(404, "factory_not_found", "Factory not found");
    if (admin && role === "user") throw new TeamError(403, "forbidden", "Factory Admin required");
    return role;
  }
  private active(key: string) {
    return key === pkey(this.owner) ||
      !!this.db.query("SELECT 1 FROM team_members WHERE factory = ? AND principal = ? AND status = 'active'")
        .get(this.factory, key);
  }
  settings() {
    const row = this.db.query("SELECT capacity, revision FROM team_settings WHERE factory = ?").get(this.factory) as
      { capacity: Capacity; revision: number } | null;
    return row ?? { capacity: "personal" as Capacity, revision: 0 };
  }
  factories(p: Principal) {
    const role = this.roleOf(p);
    return role ? [{ id: this.factory, role }] : [];
  }

  // ----------------------------------------------------------------- views
  private credView(row: CredRow, viewer: string, role: TeamRole): TeamCredential {
    return {
      id: row.id, provider: row.provider, kind: row.kind, label: row.label, contributor: row.contributor,
      enabled: !!row.enabled, status: row.status,
      usable: false, reason: "api_keys_not_used",
      createdAt: row.created_at, updatedAt: row.updated_at,
      canManage: row.status === "active" && (role !== "user" || row.contributor === viewer),
    };
  }
  // ------------------------------------------------------------- accounts
  /** Re-reads the owner's host accounts when the snapshot is older than maxAge. */
  async syncHost(maxAge = 60_000) {
    if (!this.opts.host || this.now() - this.hostAt < maxAge) return;
    this.hostAccounts = await this.opts.host.list();
    this.hostLogins = (await this.opts.host.logins?.()) ?? [];
    this.hostAt = this.now();
  }
  /** The owner's view re-detects Claude Code's sign-in on every team read (a presence
   *  check only, no provider call), so a sign-out clears its figures even between opens. */
  async syncLogins(p: Principal) {
    if (!this.opts.host?.logins || pkey(p) !== pkey(this.owner)) return;
    this.hostLogins = await this.opts.host.logins();
  }
  /** The host's accounts as last listed, without any deleted since, by this host or another on this Mac. */
  private presentHost() {
    return this.hostAccounts.filter((h) => this.opts.host?.has?.(h.key) !== false);
  }
  /** Stable while other variables come and go, so a repeated Delete can't reach another one. */
  private envId(e: { provider: Provider; variable: string }) {
    return "env_" + e.provider + "_" + (ENV_VARIABLES.findIndex(([, v]) => v === e.variable) + 1);
  }
  private accountId(key: string) {
    return "acc_" + createHash("sha256").update(this.factory + "\0" + key).digest("hex").slice(0, 16);
  }
  /** Holder-only capacity: each account serves only its holder's jobs (owner:
   *  the owner's own and delegated agent work). Never another person's. */
  private accounts(subs: SubRow[], viewer: string, role: TeamRole, local: boolean): AccountView[] {
    const owner = pkey(this.owner);
    const isOwner = viewer === owner;
    const capacity = this.settings().capacity;
    // canRefresh and the routes' refusal come from one rule (refreshRefusal).
    const rule = (view: AccountView, facts: Parameters<typeof refreshRefusal>[0]): AccountView => {
      const refusal = refreshRefusal(facts);
      view.canRefresh = !refusal;
      if (refusal) this.refusals.set(view, refusal);
      return view;
    };
    // Task 343: Delete, for the owner on this Mac. The last account agents can run on says so.
    const runnable = isOwner && local ? this.opts.host?.runnable?.() ?? [] : [];
    const removable = (key?: string) => isOwner && local
      ? { canDelete: true as const, ...(key && runnable.length === 1 && runnable[0] === key ? { lastRunnable: true as const } : {}) } : {};
    const host = this.presentHost().map((snapshot): AccountView => {
      const h = this.opts.host?.current?.(snapshot) ?? snapshot;
      return rule({
        id: this.accountId(h.key), provider: h.provider, label: h.label, holder: owner, mine: isOwner,
        source: h.source, state: h.state, ...(h.reason ? { reason: h.reason } : {}),
        pool: h.state === "connected" && h.reason !== "duplicate" ? { eligible: true } : { eligible: false, reason: h.reason === "duplicate" ? "duplicate" : "unavailable" },
        canDisconnect: false, ...(this.opts.host?.remove ? removable(h.key) : {}),
        // A setup token has no usage read: its rows already show every observation, so Refresh would add nothing.
        canRefresh: false,
        live: h.live ?? h.provider === "codex",
        ...this.usageFields(h.windows, h.checkedAt, h.usage, h.lastCheck, h.checking),
      }, { reads: h.provider === "codex", mine: isOwner, ready: true });
    });
    const notUsed = { state: "unavailable" as const, reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" },
      holder: owner, mine: true, canDisconnect: false, canRefresh: false, windows: null, checkedAt: null, usage: "unsupported" as const };
    const unused = { reads: false, mine: true, ready: true } as const;
    const env = isOwner ? (this.opts.host?.env() ?? []).map((e): AccountView => rule({
      id: this.envId(e), provider: e.provider, label: e.variable, source: "env", ...notUsed, live: false,
      ...(this.opts.host?.remove ? removable() : {}),
      ...(e.where ? { env: { where: e.where, ...(e.file ? { file: e.file } : {}), ...(e.where === "file" ? { loaded: e.loaded === true } : {}) } } : {}),
      hint: e.variable === "CLAUDE_CODE_OAUTH_TOKEN" ? ENROLL_HINT : "API keys are not used. Factory capacity is subscriptions only.",
    }, unused)) : [];
    // Owner only. Not agent capacity; when this host can read its usage (/usage), the row is live
    // and refreshable, with the same check fields as Codex.
    const logins = isOwner ? this.hostLogins.filter((l) => l.state === "signed_in").map((snapshot): AccountView => {
      const l = this.opts.host?.currentLogin?.(snapshot) ?? snapshot;
      const live = l.live === true;
      return rule({
        id: "login_" + l.provider, provider: l.provider, label: "Claude Code sign-in on this host", source: l.source, ...notUsed,
        hint: "Claude Code's own sign-in is not shared with agents. " + ENROLL_HINT,
        live,
        ...(live || l.lastCheck ? this.usageFields(l.windows ?? null, l.checkedAt ?? null, l.usage, l.lastCheck, l.checking) : {}),
        ...(live ? {} : { usage: "unsupported" as const }),
      }, { reads: live, mine: true, ready: true });
    }) : [];
    // The local owner only (#2137): usage sign-ins, read for usage and nothing else. Never agent
    // capacity, and never on a request the remote connector relayed (x-loxomi-remote).
    const signins = isOwner && local ? (this.opts.usageSignins?.usage() ?? []).map((u): AccountView => {
      const signedOut = u.lastCheck?.ok === false && u.lastCheck.code === "signed_out";
      return rule({
        id: u.id, provider: "claude", label: u.label, holder: owner, mine: true, source: "usage-signin", kind: "usage_signin",
        account: u.account, state: signedOut ? "unavailable" : "connected", ...(signedOut ? { reason: "signed_out" } : {}),
        pool: { eligible: false, reason: "usage_only" }, canDisconnect: false, ...removable(), canRefresh: false, live: u.live,
        ...this.usageFields(u.windows, u.checkedAt, u.usage, u.lastCheck, u.checking),
      }, { reads: u.live, mine: true, ready: true });
    }) : [];
    // Task 38: LM's own Claude sign-ins, agent capacity for the owner. Listed to the local owner only, like usage
    // sign-ins: the email never leaves this Mac. "sign_in_again": the login was revoked or refused, and agents skip it.
    // Task 186: live plan usage, read on this Mac from Claude Code's usage endpoint with the login's own token
    // (claudeSignin/usage.ts). The refresher reads it every SIGNIN_USAGE_EVERY_MS; no agent turn is needed.
    const held = isOwner && local ? (this.opts.claudeSignins?.store.list() ?? []).map((v): AccountView => {
      const store = this.opts.claudeSignins!.store;
      const usable = store.usable(v.id);
      const reason = v.state === "resignin" ? "sign_in_again" : !usable ? "refresh_failing" : undefined;
      const u = store.usage.view(v.id);
      return rule({
        id: v.id, provider: "claude", label: v.label, holder: owner, mine: true, source: "claude-signin",
        account: { email: v.email || null, plan: null }, state: usable ? "connected" : "unavailable", ...(reason ? { reason } : {}),
        pool: usable ? { eligible: true } : { eligible: false, reason: reason! },
        canDisconnect: false, ...removable("claude:" + v.id), canRefresh: false, live: true,
        ...this.usageFields(u.windows, u.checkedAt, undefined, u.lastCheck, u.checking),
      }, { reads: false, mine: true, ready: true });
    }) : [];
    // A member's jobs run on their own subscriptions only. The owner's agents never use these (TeamPool).
    const serving = subs.filter((r) => r.member !== owner && r.status === "active" && r.enabled && r.probe_ok && capacity === "team");
    const members = subs.filter((r) => r.status === "active").map((r): AccountView => {
      const view = this.subView(r, viewer, role);
      const connected = view.status === "active" && view.enabled;
      const reason = !this.active(r.member) ? "removed" : !view.enabled ? "disabled" : view.status !== "active" ? "signed_out" : undefined;
      const eligible = connected && capacity === "team";
      return rule({
        id: r.id, provider: r.provider, label: r.label, holder: r.member, mine: view.mine,
        source: "device-login", state: connected ? "connected" : "unavailable", ...(reason ? { reason } : {}),
        pool: eligible ? { eligible: true } : { eligible: false, reason: reason ?? "capacity_not_team" },
        canDisconnect: view.canManage, canRefresh: false, live: r.provider === "codex",
        ...(view.canManage && local ? { canDelete: true as const,
          ...(eligible && !serving.some((s) => s.member === r.member && s.id !== r.id) && r.member !== owner ? { lastRunnable: true as const } : {}) } : {}),
        ...this.usageFields(view.windows, view.checkedAt, undefined, this.subChecks.lastCheck(r.id), this.subChecks.checking(r.id)),
      }, { reads: r.provider === "codex", mine: view.mine, ready: connected ? true : !view.enabled ? "disabled" : "signed_out" });
    });
    return [...host, ...held, ...logins, ...signins, ...env, ...members];
  }
  /** Usage as every viewer of the row sees it (the shipped visibility: holders and teammates alike).
   *  Only typed codes and lastCheck.detail (a fixed host sentence, CHECK_DETAILS) leave, unchanged:
   *  never a provider message, identity or credential. */
  private usageFields(windows: UsageWindow[] | null, checkedAt: string | null, usage: UsageSupport | undefined, lastCheck: LastCheck | undefined, checking: boolean | undefined) {
    const at = checkedAt === null ? NaN : Date.parse(checkedAt);
    return {
      windows, checkedAt,
      usage: usage ?? (windows?.length ? "reported" as const : "not_reported" as const),
      ...(lastCheck ? { lastCheck } : {}),
      ...(checking ? { checking: true } : {}),
      ...(Number.isFinite(at) && this.now() - at > USAGE_TTL_MS ? { stale: true } : {}),
    };
  }
  /**
   * The viewer read Accounts (OpenKind; passive polls never call this). Checks
   * start only for the viewer's own accounts: the owner's host accounts and,
   * on "open" only, Claude Code's sign-in, and the viewer's own connected
   * subscriptions. Each is single-flight, fresh for OPEN_FRESH_MS ("open") or
   * USAGE_TTL_MS ("poll", the pre-#1878 bound), backed off and queued behind
   * the concurrency limit. Returns at once.
   */
  openUsage(p: Principal, kind: OpenKind, local = false) {
    const viewer = pkey(p);
    if (viewer === pkey(this.owner)) this.opts.host?.open?.([
      ...this.hostAccounts.map((h) => h.key),
      ...this.hostLogins.flatMap((l) => l.state === "signed_in" && l.key ? [l.key] : []),
    ], kind);
    // Usage sign-ins (#2137): the local owner's explicit open only. A relayed (remote) read never starts one.
    if (viewer === pkey(this.owner) && local) this.opts.usageSignins?.open(kind);
    // Task 186: Sign in with Claude rows, read again on the local owner's open when older than two minutes.
    if (viewer === pkey(this.owner) && local && kind === "open") this.opts.claudeSignins?.store.usage.open();
    const mine = (this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? AND member = ? AND status = 'active' AND enabled = 1 ORDER BY created_at, rowid")
      .all(this.factory, viewer) as SubRow[]).filter((r) => this.active(r.member));
    this.subChecks.open(mine.map((r) => r.id), (id) => this.checkSub(id), undefined, kind === "open" ? OPEN_FRESH_MS : USAGE_TTL_MS);
  }
  /** Waits for a check up to refreshWait. Past it, the view answers checking:true. */
  private async bounded(check: Promise<void> | undefined) {
    if (!check) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([check, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.opts.refreshWait ?? 10_000); })]);
    } finally { clearTimeout(timer); }
  }
  /** The row as this viewer sees it, refused by the same rule as its canRefresh.
   *  Runs before any host, probe or provider action. Unknown or invisible: 404. */
  private refreshable(p: Principal, role: TeamRole, id: string, local: boolean): AccountView {
    const subs = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as SubRow[];
    const view = this.accounts(subs, pkey(p), role, local).find((a) => a.id === id);
    if (!view) throw new TeamError(404, "not_found", "Account not found");
    const refusal = this.refusals.get(view);
    if (refusal) throw refusal;
    return view;
  }
  async refreshAccount(p: Principal, factory: string, id: string, local = false) {
    const role = this.require(p, factory);
    if (id.startsWith("ms_")) {
      await this.refreshSubscription(p, factory, id);
      return this.accountOf(p, role, id, local);
    }
    // A usage sign-in (#2137), known by its row in the store, not by its id's shape: the local
    // owner's alone. A relayed (remote) request is refused here, before the rule or any reader.
    const signin = this.opts.usageSignins?.row(id) ? this.opts.usageSignins : undefined;
    if (signin && !local) throw new TeamError(403, "local_only", "Usage sign-ins are managed on this Mac only.");
    this.refreshable(p, role, id, local);
    if (signin) {
      let gone = false;
      await this.bounded(signin.refresh(id).catch((e) => { gone = e instanceof UsageSigninError && e.status === 404; }));
      if (gone) throw new TeamError(404, "not_found", "Account not found");
      return this.accountOf(p, role, id, local);
    }
    // A live sign-in row (refreshable() already refused anything else) or a host account.
    const login = this.hostLogins.find((l) => "login_" + l.provider === id && l.state === "signed_in" && l.key);
    const key = login?.key ?? this.presentHost().find((h) => this.accountId(h.key) === id)?.key;
    if (!key || !this.opts.host) throw new TeamError(404, "not_found", "Account not found");
    const check = this.opts.host.refresh(key);
    let unknown = false;
    await this.bounded(check.catch((e) => { unknown = /Unknown account/.test(String((e as Error)?.message)); }));
    if (unknown) throw new TeamError(404, "not_found", "Account not found");
    if (!this.opts.host.current) {
      this.hostAt = 0;
      await this.syncHost();
    }
    return this.accountOf(p, role, id, local);
  }
  disconnectAccount(p: Principal, factory: string, id: string, local = false) {
    const role = this.require(p, factory);
    if (id.startsWith("ms_")) {
      this.removeSubscription(p, factory, id);
      return this.accountOf(p, role, id, local, true);
    }
    throw new TeamError(404, "not_found", "Account not found");
  }
  /**
   * DELETE accounts/:id. A member subscription disconnects as before. An account on this host (acc_, env_) is
   * the owner's to delete, on this Mac only (task 343): never a member's, whatever their role, and never
   * through a relayed request. A Claude sign-in goes through usage-signins/:id.
   */
  async deleteAccount(p: Principal, factory: string, id: string, local: boolean): Promise<AccountView> {
    const role = this.require(p, factory);
    if (!/^(acc|env)_/.test(id)) return this.disconnectAccount(p, factory, id, local);
    await this.syncHost();
    const viewer = pkey(p);
    // Anyone else gets the same 404 as for an unknown id.
    const row = viewer === pkey(this.owner) ? this.accounts([], viewer, role, local).find((a) => a.id === id) : undefined;
    if (!row) throw new TeamError(404, "not_found", "Account not found");
    if (!local) throw new TeamError(403, "local_only", "This account can be deleted on its own computer only.");
    if (!this.opts.host?.remove) throw new TeamError(409, "managed_on_host", "This account is managed on the host, not in Settings");
    const key = row.source === "env" ? envKey(row.label) : this.presentHost().find((h) => this.accountId(h.key) === id)?.key;
    if (!key) throw new TeamError(404, "not_found", "Account not found");
    try { await this.opts.host.remove(key); } catch (e) {
      if (!(e instanceof AccountError)) throw e;
      if (e.code === "not_found") throw new TeamError(404, "not_found", "Account not found");
      throw new TeamError(e.code === "busy" ? 409 : 503, e.code === "busy" ? "conflict" : "keychain_locked", e.message);
    }
    this.hostAt = 0;
    const { canDelete: _, lastRunnable: __, checking: ___, ...gone } = row;
    return { ...gone, state: "unavailable", reason: "disconnected", pool: { eligible: false, reason: "disconnected" }, canRefresh: false };
  }
  /** Usage sign-ins (#2137) are the owner's alone: a member gets 403 forbidden, an outsider 404, and a host
   *  without them 404. Task 33: the sign-in itself (start, progress, code, cancel) also answers a relayed
   *  request, since the code page works from any browser; anything else relayed (remove) gets 403 local_only. */
  usageSigninGate(p: Principal, factory: string, local: boolean, signin = false) { this.signinGate(p, factory, local, signin); }
  // Authorization always comes first (#2137 r33): a relayed request that isn't the sign-in itself gets 403 local_only,
  // a member 403 forbidden, an outsider 404. Only the owner can ever see 409 unsupported (start and code without the SDK).
  private signinGate(p: Principal, factory: string, local: boolean, signin = false) {
    if (!local && !signin) throw new TeamError(403, "local_only", "Usage sign-ins are managed on this Mac only.");
    this.require(p, factory);
    if (pkey(p) !== pkey(this.owner)) throw new TeamError(403, "forbidden", "Only the Factory owner can manage usage sign-ins");
    if (!this.opts.usageSignins && !this.opts.claudeSignins) throw new TeamError(404, "not_found", "Usage sign-ins are not available on this host");
  }
  private signinStore(p: Principal, factory: string, local: boolean, signin = false): UsageSignins {
    this.signinGate(p, factory, local, signin);
    if (!this.opts.usageSignins) throw new TeamError(404, "not_found", "Sign-in not found");
    return this.opts.usageSignins;
  }
  /** Task 38: LM's own sign-in flow, after the same gate. Undefined when this host has none (usage sign-ins only). */
  private claudeFlow(p: Principal, factory: string, local: boolean, signin = false) {
    this.signinGate(p, factory, local, signin);
    return this.opts.claudeSignins;
  }
  private async signinOp<T>(op: () => T | Promise<T>): Promise<T> {
    try { return await op(); } catch (e) {
      if (e instanceof UsageSigninError) throw new TeamError(e.status, e.code, e.message);
      if (e instanceof ClaudeSigninError) throw new TeamError(CLAUDE_SIGNIN_STATUS[e.code], e.code, e.message);
      throw e;
    }
  }
  startUsageSignin(p: Principal, factory: string, local: boolean, body: Record<string, unknown>): Promise<UsageSigninView | ClaudeLoginView> {
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow) {
      const replace = body.replace === undefined ? undefined : typeof body.replace === "string" ? body.replace : "";
      return this.signinOp(() => flow.logins.start({ label: body.label as string, local, ...(replace !== undefined ? { replace } : {}) }));
    }
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.start(body.label, { local }));
  }
  usageSigninProgress(p: Principal, factory: string, local: boolean, id: string): Promise<UsageSigninView | ClaudeLoginView> {
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.progress(id, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.progress(id, { local }));
  }
  usageSigninCode(p: Principal, factory: string, local: boolean, id: string, body: Record<string, unknown>): Promise<UsageSigninView | ClaudeLoginView> {
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.code(id, body.code as string, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.code(id, body.code, { local }));
  }
  cancelUsageSignin(p: Principal, factory: string, local: boolean, id: string): Promise<UsageSigninView | ClaudeLoginView> {
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.cancel(id, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.cancel(id));
  }
  async removeUsageSignin(p: Principal, factory: string, local: boolean, id: string) {
    const flow = this.claudeFlow(p, factory, local);
    if (flow && isSigninAccountName(id)) {
      await this.signinOp(() => flow.store.remove(id));
      return { id, removed: true };
    }
    const store = this.signinStore(p, factory, local);
    await this.signinOp(() => store.remove(id));
    return { id, removed: true };
  }
  private accountOf(p: Principal, role: TeamRole, id: string, local: boolean, includeRevoked = false): AccountView {
    const subs = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as SubRow[];
    const found = this.accounts(subs, pkey(p), role, local).find((a) => a.id === id);
    if (found) return found;
    const row = includeRevoked ? subs.find((r) => r.id === id) : undefined;
    if (!row) throw new TeamError(404, "not_found", "Account not found");
    return {
      id: row.id, provider: row.provider, label: row.label, holder: row.member, mine: row.member === pkey(p), source: "device-login",
      state: "unavailable", reason: "disconnected", pool: { eligible: false, reason: "disconnected" },
      canDisconnect: false, canRefresh: false, windows: null, checkedAt: null,
    };
  }
  private subView(row: SubRow, viewer: string, role: TeamRole): Subscription {
    const windows = row.windows ? (JSON.parse(row.windows) as UsageWindow[]) : null;
    return {
      id: row.id, member: row.member, provider: row.provider, label: row.label,
      status: row.status === "revoked" ? "revoked" : row.probe_ok && this.active(row.member) ? "active" : "unavailable",
      enabled: !!row.enabled, mine: row.member === viewer,
      canManage: row.status === "active" && (role !== "user" || row.member === viewer),
      plan: row.plan, windows, checkedAt: row.checked_at,
      models: row.models ? JSON.parse(row.models) : [],
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  private cred(factory: string, id: string) {
    const row = this.db.query("SELECT * FROM team_credentials WHERE id = ? AND factory = ?").get(id, factory) as CredRow | null;
    if (!row) throw new TeamError(404, "not_found", "Credential not found");
    return row;
  }
  private sub(factory: string, id: string) {
    const row = this.db.query("SELECT * FROM member_subscriptions WHERE id = ? AND factory = ?").get(id, factory) as SubRow | null;
    if (!row) throw new TeamError(404, "not_found", "Subscription not found");
    return row;
  }
  private models(subs: SubRow[]) {
    const out = new Map<string, { provider: Provider; id: string; default: boolean; available: boolean; sources: string[] }>();
    const add = (provider: Provider, id: string, source: string, available: boolean, isDefault: boolean) => {
      const key = provider + ":" + id;
      const item = out.get(key) ?? { provider, id, default: false, available: false, sources: [] };
      item.available ||= available;
      item.default ||= isDefault;
      if (!item.sources.includes(source)) item.sources.push(source);
      out.set(key, item);
    };
    for (const s of subs) {
      if (s.status !== "active") continue;
      const ok = !!s.probe_ok && !!s.enabled && this.active(s.member);
      for (const id of s.models ? (JSON.parse(s.models) as string[]) : []) add("codex", id, s.id, ok, id === s.default_model);
    }
    for (const m of this.opts.configuredModels?.() ?? []) add(m.provider, m.id, "configured", true, true);
    return [...out.values()];
  }

  team(p: Principal, factory: string, local = false) {
    const role = this.require(p, factory);
    const viewer = pkey(p);
    const members = this.db.query(
      "SELECT principal, role, status, added_by, updated_at FROM team_members WHERE factory = ? ORDER BY created_at, rowid",
    ).all(this.factory) as { principal: string; role: "admin" | "user"; status: "active" | "removed"; added_by: string; updated_at: string }[];
    const creds = this.db.query("SELECT * FROM team_credentials WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as CredRow[];
    const subs = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as SubRow[];
    return {
      factory: this.factory,
      viewer: { principal: viewer, role },
      settings: this.settings(),
      members: [
        { principal: pkey(this.owner), role: "owner", status: "active" } as TeamMember,
        ...members.map((m): TeamMember => ({
          principal: m.principal, role: m.role, status: m.status, addedBy: m.added_by, updatedAt: m.updated_at,
        })),
      ],
      credentials: creds.map((r) => this.credView(r, viewer, role)),
      subscriptions: subs.map((r) => this.subView(r, viewer, role)),
      accounts: this.accounts(subs, viewer, role, local),
      canAdd: viewer === pkey(this.owner)
        ? { claude: { method: "cli", hint: ENROLL_HINT, steps: ENROLL_STEPS }, codex: { method: "device" },
          // #2137: only where this host can run usage sign-ins (the feature is wired and Claude Code is
          // 2.1.330 or later), and only for the owner, never a member. Task 33: a relayed request too, since the
          // sign-in itself works from any browser through Claude's code page; its rows stay local (below).
          // Without the Agent SDK installed (#2137 r29/r33: resolve-only, checked first so nothing is spawned): absent.
          // Task 38: with LM's own sign-in it is always offered; it needs neither the SDK nor a Claude Code binary.
          ...(this.opts.claudeSignins || (this.opts.usageSignins?.sdkPresent() && this.opts.usageSignins.supported())
            ? { usageSignin: { method: "signin" as const } } : {}) }
        : { codex: { method: "device" } },
      models: this.models(subs),
      agents: this.opts.jobs ? (this.opts.agents?.() ?? []) : [],
    };
  }

  // ------------------------------------------------------ team credentials
  async contribute(p: Principal, factory: string, body: Record<string, unknown>) {
    this.require(p, factory);
    // Factory capacity is subscriptions only. Nothing is read from the body.
    throw new TeamError(409, "subscriptions_only", "Factory capacity uses each person's own Claude or Codex subscription. API keys are not used.");
  }
  private manageCred(p: Principal, factory: string, id: string) {
    const role = this.require(p, factory);
    const row = this.cred(factory, id);
    if (role === "user" && row.contributor !== pkey(p))
      throw new TeamError(403, "forbidden", "Only the contributor or a Factory Admin can change this credential");
    return { role, row };
  }
  setCredentialEnabled(p: Principal, factory: string, id: string, enabled: unknown) {
    if (typeof enabled !== "boolean") throw new TeamError(400, "invalid", "enabled must be true or false");
    const { role, row } = this.manageCred(p, factory, id);
    if (row.status !== "active") throw new TeamError(409, "conflict", "This credential was withdrawn");
    this.db.query("UPDATE team_credentials SET enabled = ?, updated_at = ? WHERE id = ? AND factory = ?")
      .run(enabled ? 1 : 0, this.stamp(), id, this.factory);
    return this.credView(this.cred(this.factory, id), pkey(p), role);
  }
  // Withdrawal destroys the secret. The metadata row remains for audit.
  async removeCredential(p: Principal, factory: string, id: string) {
    const { role, row } = this.manageCred(p, factory, id);
    if (row.status === "active") {
      const status = row.contributor === pkey(p) ? "withdrawn" : "revoked";
      this.db.query("UPDATE team_credentials SET status = ?, enabled = 0, sealed = NULL, updated_at = ? WHERE id = ? AND factory = ?")
        .run(status, this.stamp(), id, this.factory);
      await this.keys.delete({ service: SERVICE, name: id }).catch(() => false);
    }
    return this.credView(this.cred(this.factory, id), pkey(p), role);
  }

  // ----------------------------------------------------- personal subscriptions
  private codex() {
    if (!this.opts.codex) throw new TeamError(503, "provider_unavailable", "Codex is not available on this host");
    return this.opts.codex;
  }
  private loginView(l: Login, viewer: string, role: TeamRole): LoginView {
    if (l.status === "pending" && l.expiresAt <= this.now()) this.finishLogin(l, "expired");
    return {
      id: l.id, status: l.status, expiresAt: l.expiresAt,
      ...(l.status === "pending" && l.verificationUrl ? { verificationUrl: l.verificationUrl, userCode: l.userCode! } : {}),
      ...(l.subscription ? { subscription: this.subView(this.sub(this.factory, l.subscription), viewer, role) } : {}),
    };
  }
  private finishLogin(l: Login, status: LoginView["status"]) {
    if (l.status !== "pending") return;
    l.status = status;
    delete l.verificationUrl;
    delete l.userCode;
    l.abort.abort();
    if (status !== "completed") rmSync(l.home, { recursive: true, force: true });
  }
  async startLogin(p: Principal, factory: string, body: Record<string, unknown>): Promise<LoginView> {
    const role = this.require(p, factory);
    if (body.provider !== "codex") throw new TeamError(400, "unsupported_credential", "Only Codex subscriptions can be connected here");
    let name: string;
    try { name = label(String(body.label ?? "")); }
    catch { throw new TeamError(400, "invalid", "Use a short label with letters, digits, dots, underscores or dashes."); }
    const client = this.codex();
    for (const l of this.logins.values())
      if (l.member === pkey(p) && l.status === "pending" && l.expiresAt > this.now())
        throw new TeamError(409, "conflict", "Finish or cancel your current sign-in first");
    const id = "ml_" + randomBytes(6).toString("hex");
    const home = privateDir(this.home("logins", id));
    privateDir(join(this.dir, "logins"));
    const abort = new AbortController();
    const login: Login = { id, member: pkey(p), label: name, status: "pending", expiresAt: this.now() + LOGIN_TTL_MS, abort, home };
    this.logins.set(id, login);
    const timer = setTimeout(() => this.finishLogin(login, "expired"), LOGIN_TTL_MS);
    timer.unref?.();
    try {
      const started = await client.start(home, abort.signal);
      // Only relay a provider verification page, never an arbitrary link.
      let host = "";
      try { host = new URL(started.verificationUrl).hostname; } catch {}
      if (!started.verificationUrl.startsWith("https://") || !VERIFY_HOSTS.has(host) || !/^[A-Z0-9-]{4,16}$/.test(started.userCode))
        throw new Error("Unexpected device login output");
      login.verificationUrl = started.verificationUrl;
      login.userCode = started.userCode;
      void started.done.then(
        (ok) => this.completeLogin(login, ok),
        () => this.finishLogin(login, "failed"),
      ).finally(() => clearTimeout(timer));
    } catch {
      clearTimeout(timer);
      this.finishLogin(login, "failed");
      throw new TeamError(503, "provider_unavailable", "Could not start ChatGPT sign-in");
    }
    return this.loginView(login, pkey(p), role);
  }
  private async completeLogin(l: Login, ok: boolean) {
    if (l.status !== "pending") return;
    if (!ok) return this.finishLogin(l, l.expiresAt <= this.now() ? "expired" : "failed");
    let probe: Probe;
    try { probe = await this.codex().probe(l.home); } catch { return this.finishLogin(l, "failed"); }
    if (l.status !== "pending") return;
    if (probe.type !== "chatgpt" || !probe.email) return this.finishLogin(l, "failed");
    const hash = fingerprint(probe.email);
    if (this.db.query("SELECT 1 FROM member_subscriptions WHERE provider = 'codex' AND account_hash = ? AND status = 'active'").get(hash))
      return this.finishLogin(l, "duplicate");
    if (!this.active(l.member)) return this.finishLogin(l, "failed");
    const id = "ms_" + randomBytes(6).toString("hex");
    const target = this.home("subscriptions", id);
    privateDir(join(this.dir, "subscriptions"));
    renameSync(l.home, target);
    const at = this.stamp();
    try {
      this.db.query(`INSERT INTO member_subscriptions (id, factory, member, provider, label, status, enabled, account_hash,
        created_at, updated_at) VALUES (?, ?, ?, 'codex', ?, 'active', 1, ?, ?, ?)`)
        .run(id, this.factory, l.member, l.label, hash, at, at);
    } catch {
      rmSync(target, { recursive: true, force: true });
      return this.finishLogin(l, "duplicate");
    }
    this.applyProbe(id, probe);
    l.subscription = id;
    l.home = target;
    this.finishLogin(l, "completed");
  }
  /** Account health always follows the probe. Plan, models and usage change
   *  only when this probe read them, so a failed read keeps the last good ones,
   *  and checked_at stays the time usage was last read. */
  private applyProbe(id: string, probe: Probe) {
    const ok = probe.type === "chatgpt";
    const read = ok && !probe.failure;
    this.db.query(`UPDATE member_subscriptions SET plan = COALESCE(?, plan), windows = CASE WHEN ? THEN ? ELSE windows END,
      models = CASE WHEN ? THEN ? ELSE models END, default_model = CASE WHEN ? THEN ? ELSE default_model END,
      checked_at = CASE WHEN ? THEN ? ELSE checked_at END, probe_ok = ?,
      used = CASE WHEN ? THEN ? ELSE used END, resets_at = CASE WHEN ? THEN ? ELSE resets_at END WHERE id = ? AND factory = ?`).run(
      probe.plan ?? null, read ? 1 : 0, JSON.stringify(probe.windows ?? []),
      probe.models ? 1 : 0, JSON.stringify(probe.models ?? []), probe.models ? 1 : 0, probe.defaultModel ?? null,
      read ? 1 : 0, this.stamp(), ok ? 1 : 0,
      read ? 1 : 0, probe.used ?? null, read ? 1 : 0, probe.resetsAt ?? null, id, this.factory);
  }
  loginStatus(p: Principal, factory: string, id: string) {
    const role = this.require(p, factory);
    const l = this.logins.get(id);
    // Only the initiating member may see a device code.
    if (!l || l.member !== pkey(p)) throw new TeamError(404, "not_found", "Sign-in not found");
    return this.loginView(l, pkey(p), role);
  }
  cancelLogin(p: Principal, factory: string, id: string) {
    const role = this.require(p, factory);
    const l = this.logins.get(id);
    if (!l || l.member !== pkey(p)) throw new TeamError(404, "not_found", "Sign-in not found");
    this.finishLogin(l, "cancelled");
    return this.loginView(l, pkey(p), role);
  }
  private manageSub(p: Principal, factory: string, id: string) {
    const role = this.require(p, factory);
    const row = this.sub(factory, id);
    if (role === "user" && row.member !== pkey(p))
      throw new TeamError(403, "forbidden", "Only the subscriber or a Factory Admin can change this subscription");
    return { role, row };
  }
  setSubscriptionEnabled(p: Principal, factory: string, id: string, enabled: unknown) {
    if (typeof enabled !== "boolean") throw new TeamError(400, "invalid", "enabled must be true or false");
    const { role, row } = this.manageSub(p, factory, id);
    if (row.status !== "active") throw new TeamError(409, "conflict", "This subscription was revoked");
    this.db.query("UPDATE member_subscriptions SET enabled = ?, updated_at = ? WHERE id = ? AND factory = ?")
      .run(enabled ? 1 : 0, this.stamp(), id, this.factory);
    return this.subView(this.sub(this.factory, id), pkey(p), role);
  }
  removeSubscription(p: Principal, factory: string, id: string) {
    const { role, row } = this.manageSub(p, factory, id);
    if (row.status === "active") this.revokeSub(id);
    return this.subView(this.sub(this.factory, id), pkey(p), role);
  }
  private revokeSub(id: string) {
    this.db.query("UPDATE member_subscriptions SET status = 'revoked', enabled = 0, account_hash = NULL, updated_at = ? WHERE id = ? AND factory = ?")
      .run(this.stamp(), id, this.factory);
    rmSync(this.home("subscriptions", id), { recursive: true, force: true });
  }
  async refreshSubscription(p: Principal, factory: string, id: string) {
    const role = this.require(p, factory);
    const row = this.sub(factory, id);
    // Holder only, Admins and the owner included (#1294); a revoked row is not projected, so it is answered first.
    if (row.member !== pkey(p)) throw new TeamError(403, "forbidden", "Only the account holder can refresh it");
    if (row.status !== "active") throw new TeamError(409, "conflict", "This subscription was revoked");
    this.refreshable(p, role, id, false); // a member subscription: never a usage sign-in
    await this.bounded(this.subChecks.run(id, () => this.checkSub(id), true));
    return this.subView(this.sub(this.factory, id), pkey(p), role);
  }
  /** One probe of a member subscription. A failed read keeps the last good plan, windows and checkedAt. */
  private async checkSub(id: string): Promise<CheckOutcome> {
    let probe: Probe;
    try { probe = await this.codex().probe(this.home("subscriptions", id)); }
    catch { return { ok: false, code: "probe_failed" }; }
    if (probe.failure && probe.type === undefined) return { ok: false, code: probe.failure };
    this.applyProbe(id, probe);
    if (probe.type !== "chatgpt") return { ok: false, code: "signed_out" };
    return probe.failure ? { ok: false, code: probe.failure } : { ok: true };
  }

  // --------------------------------------------------------------- members
  setMember(p: Principal, factory: string, raw: string, role: unknown, reissue?: unknown) {
    this.require(p, factory, true);
    const id = memberId(raw);
    const key = "user:" + id;
    if (key === pkey(this.owner)) throw new TeamError(403, "forbidden", "The Factory owner's role cannot be changed");
    if (role !== "admin" && role !== "user") throw new TeamError(400, "invalid", "role must be admin or user");
    const at = this.stamp();
    this.db.query(`INSERT INTO team_members (factory, principal, role, status, added_by, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?)
      ON CONFLICT (factory, principal) DO UPDATE SET role = excluded.role, status = 'active', added_by = excluded.added_by, updated_at = excluded.updated_at`)
      .run(this.factory, key, role, pkey(p), at, at);
    // A token is returned only when enrolling or on an explicit re-issue,
    // which invalidates any unused earlier token.
    if (reissue !== undefined && typeof reissue !== "boolean") throw new TeamError(400, "invalid", "reissue must be true or false");
    let enrollmentToken: string | undefined;
    if (!this.identities.isActiveUser(id)) enrollmentToken = this.identities.addUser(id).token;
    else if (reissue === true) enrollmentToken = this.identities.reissueToken(id).token;
    return { member: this.member(key), ...(enrollmentToken ? { enrollmentToken } : {}) };
  }
  // A removed member loses enrollment, and their credentials and subscriptions
  // are disabled so re-adding them never silently restores capacity.
  removeMember(p: Principal, factory: string, raw: string) {
    this.require(p, factory, true);
    const id = memberId(raw);
    const key = "user:" + id;
    if (key === pkey(this.owner)) throw new TeamError(403, "forbidden", "The Factory owner cannot be removed");
    const at = this.stamp();
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE team_members SET status = 'removed', updated_at = ?, added_by = ? WHERE factory = ? AND principal = ? AND status = 'active'")
        .run(at, pkey(p), this.factory, key);
      if (!changed.changes) throw new TeamError(404, "not_found", "Member not found");
      this.db.query("UPDATE team_credentials SET enabled = 0, updated_at = ? WHERE factory = ? AND contributor = ? AND status = 'active'")
        .run(at, this.factory, key);
      this.db.query("UPDATE member_subscriptions SET enabled = 0, updated_at = ? WHERE factory = ? AND member = ? AND status = 'active'")
        .run(at, this.factory, key);
    })();
    if (this.identities.isActiveUser(id)) this.identities.revoke(id);
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    for (const l of this.logins.values()) if (l.member === key) this.finishLogin(l, "cancelled");
    const gone: Principal = { kind: "user", id };
    for (const listener of this.removed) listener(gone);
    return { member: this.member(key) };
  }
  private member(key: string): TeamMember {
    const m = this.db.query("SELECT principal, role, status, added_by, updated_at FROM team_members WHERE factory = ? AND principal = ?")
      .get(this.factory, key) as { principal: string; role: "admin" | "user"; status: "active" | "removed"; added_by: string; updated_at: string };
    return { principal: m.principal, role: m.role, status: m.status, addedBy: m.added_by, updatedAt: m.updated_at };
  }
  /** Called after a member is removed: the host ends their bearers, sockets and queued jobs. */
  onMemberRemoved(listener: (p: Principal) => void) {
    this.removed.push(listener);
  }
  /** Verifier for HarnessServer /auth. Only enrolled, active members pass, and
   *  an enrollment token works exactly once: a successful exchange rotates the
   *  stored hash to a token nobody holds. A new sign-in needs a re-issue. */
  verifier() {
    return {
      verify: async (token: string) => {
        const verified = this.identities.verify(token);
        if (!verified || !this.isMember(verified.principal)) return null;
        this.identities.reissueToken(verified.principal.id);
        this.sessions.set(verified.principal, this.epochs.get(pkey(verified.principal)) ?? 0);
        return verified;
      },
    };
  }

  // Choosing "pooled" spends the owner's personal subscriptions, so only the
  // owner may change capacity.
  setCapacity(p: Principal, factory: string, capacity: unknown, revision?: unknown) {
    const role = this.require(p, factory);
    if (role !== "owner") throw new TeamError(403, "forbidden", "Only the Factory owner can change capacity");
    if (capacity !== "personal" && capacity !== "team" && capacity !== "pooled")
      throw new TeamError(400, "invalid", "capacity must be personal, team or pooled");
    const current = this.settings();
    if (revision !== undefined && revision !== current.revision) throw new TeamError(409, "conflict", "Settings changed. Reload and try again.");
    this.db.query(`INSERT INTO team_settings (factory, capacity, revision, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (factory) DO UPDATE SET capacity = excluded.capacity, revision = excluded.revision,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(this.factory, capacity, current.revision + 1, pkey(p), this.stamp());
    return this.settings();
  }

  submitJob(p: Principal, factory: string, body: Record<string, unknown>) {
    this.require(p, factory);
    if (this.settings().capacity !== "team")
      throw new TeamError(409, "capacity_not_team", "Member jobs need this Factory to run on team capacity");
    if (typeof body.agent !== "string" || typeof body.text !== "string" || !body.text.trim() || body.text.length > 20_000)
      throw new TeamError(400, "invalid", "agent and text are required");
    if (!this.opts.jobs) throw new TeamError(503, "provider_unavailable", "This host does not accept member jobs");
    return this.opts.jobs(body.agent, p, body.text);
  }

  // ------------------------------------------------------------ job runtime
  /** Wiring for `native()`: requester-aware pool, launch-time credentials and member check. */
  capacity(): TeamCapacity {
    return { pool: (personal) => new TeamPool(this, personal), credentials: this, members: (a) => this.isMember(a) };
  }
  apiHome() {
    return privateDir(join(this.dir, "api-home"));
  }
  /** Team API keys are never offered: Factory capacity is subscriptions only.
   *  Legacy key rows stay listed (usable: false) so they can be withdrawn. */
  teamAccounts(): Account[] {
    return [];
  }
  /** The author's own enabled subscriptions. Never another member's. */
  subscriptionAccounts(author: Principal): Account[] {
    if (author.kind !== "user" || !this.active(pkey(author))) return [];
    const rows = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? AND member = ? AND status = 'active' AND enabled = 1 ORDER BY created_at, rowid")
      .all(this.factory, pkey(author)) as SubRow[];
    return rows.map((r) => ({ provider: r.provider, name: SUB_PREFIX + r.id.slice(3), tags: ["subscription"] }));
  }
  private credId(name: string) {
    return "tc_" + name.slice(TEAM_PREFIX.length);
  }
  private subId(name: string) {
    return "ms_" + name.slice(SUB_PREFIX.length);
  }
  /** Team keys are never decrypted for a launch. A stale team candidate
   *  therefore fails closed in both adapters. */
  async secret(_account: Account): Promise<{ kind: Kind; value: string } | undefined> {
    return undefined;
  }
  /** Private CODEX_HOME for a subscription, re-checked against its holder. */
  subscriptionHome(account: Account, author?: Principal): string | undefined {
    if (!account.name.startsWith(SUB_PREFIX)) return;
    const row = this.db.query("SELECT * FROM member_subscriptions WHERE id = ? AND factory = ?").get(this.subId(account.name), this.factory) as SubRow | null;
    if (!row || row.status !== "active" || !row.enabled || !this.active(row.member)) return;
    if (author && pkey(author) !== row.member) return;
    return this.home("subscriptions", row.id);
  }
  limits(name: string): Limits | undefined {
    const row = (name.startsWith(TEAM_PREFIX)
      ? this.db.query("SELECT used, resets_at FROM team_credentials WHERE id = ? AND factory = ?").get(this.credId(name), this.factory)
      : this.db.query("SELECT used, resets_at FROM member_subscriptions WHERE id = ? AND factory = ?").get(this.subId(name), this.factory)) as
      { used: number | null; resets_at: number | null } | null;
    if (row?.used == null || (row.resets_at ?? 0) <= this.now()) return;
    return { used: row.used, resetsAt: row.resets_at! };
  }
  record(name: string, limits: Limits) {
    const table = name.startsWith(TEAM_PREFIX) ? "team_credentials" : "member_subscriptions";
    const id = name.startsWith(TEAM_PREFIX) ? this.credId(name) : this.subId(name);
    this.db.query(`UPDATE ${table} SET used = ?, resets_at = ? WHERE id = ? AND factory = ?`)
      .run(limits.used, limits.resetsAt ?? this.now() + 300_000, id, this.factory);
  }
}

/** Capacity for jobs in one Factory, decided per selection for the human the
 *  work is billed to (docs/factory-team.md, "Who pays for agent work").
 *  - The owner, or agent work the owner started: the owner's personal
 *    accounts, minus subscriptions belonging to anyone.
 *  - A member, or agent work a member started (any depth of delegation): that
 *    member's own active subscriptions, only while they are an active member
 *    and capacity is "team". Never the owner's accounts.
 *  - Agent work with no verified initiator: refused.
 *  A refusal throws, so the turn records why it did not run. */
export class TeamPool implements Pool {
  constructor(
    private team: TeamStore,
    private personal: Pool,
  ) {}
  async accounts(author?: Principal, initiator?: UserPrincipal): Promise<Account[]> {
    const payer = author?.kind === "user" ? author : author === undefined ? this.team.owner : initiator;
    if (author?.kind === "user" && initiator && initiator.id !== author.id)
      throw new InitiatorRefused("A person's turn cannot be billed to someone else.");
    if (!payer)
      throw new InitiatorRefused("This agent work has no verified initiator, so it was not run. It is never charged to the owner by default.");
    if (payer.kind !== "user") throw new InitiatorRefused("Agent work can only be billed to a person.");
    if (payer.id !== this.team.owner.id) {
      if (!this.team.isMember(payer))
        throw new InitiatorRefused(`${payer.id} is not an active member of this Factory, so work they started was not run.`);
      if (this.team.settings().capacity !== "team")
        throw new InitiatorRefused(`Member capacity is off in this Factory, so work ${payer.id} started was not run on any account.`);
      const own = this.team.subscriptionAccounts(payer);
      if (!own.length)
        throw new InitiatorRefused(`${payer.id} has no connected subscription available, so work they started was not run.`);
      return own;
    }
    // Subscriptions only, and only the holder's own: providers do not allow
    // one person's account to serve another. API keys are never selected.
    return (await this.personal.accounts()).filter((a) => !a.name.startsWith(TEAM_PREFIX) && !a.name.startsWith(SUB_PREFIX));
  }
  limits(name: string) {
    return name.startsWith(TEAM_PREFIX) || name.startsWith(SUB_PREFIX) ? this.team.limits(name) : this.personal.limits(name);
  }
  unavailable() {
    return this.personal.unavailable?.();
  }
  record(name: string, limits: Limits) {
    if (name.startsWith(TEAM_PREFIX) || name.startsWith(SUB_PREFIX)) this.team.record(name, limits);
    else this.personal.record(name, limits);
  }
}

// ---------------------------------------------------------------- Codex client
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
  }
  if (buffer) each(buffer);
}
const ansi = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Reuses LM's existing `codex login --device-auth` and app-server account
 *  methods. The CLI prints the URL and code for the user to enter on the
 *  provider's site. Nothing secret is parsed or passed on the command line. */
export function codexClient(binary: string): LoginClient {
  return {
    async start(home, signal) {
      const proc = Bun.spawn([binary, "login", "--device-auth"], {
        cwd: home, env: { ...childEnv(), CODEX_HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      signal.addEventListener("abort", () => proc.exitCode === null && proc.kill(), { once: true });
      let url = "", code = "";
      let found: (v: { url: string; code: string }) => void;
      const ready = new Promise<{ url: string; code: string }>((resolve) => (found = resolve));
      const scan = (raw: string) => {
        const line = raw.replace(ansi, "");
        url ||= line.match(/https:\/\/[^\s)]+/)?.[0] ?? "";
        code ||= line.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/)?.[0] ?? "";
        if (url && code) found({ url, code });
      };
      const out = Promise.all([lines(proc.stdout, scan), lines(proc.stderr, scan)]);
      const exited = proc.exited;
      const first = await Promise.race([ready, exited.then(() => null), Bun.sleep(20_000).then(() => null)]);
      if (!first) {
        if (proc.exitCode === null) proc.kill();
        throw new Error("Device login did not start");
      }
      return { verificationUrl: first.url, userCode: first.code, done: out.then(() => exited).then((code) => code === 0) };
    },
    async probe(home) {
      const proc = Bun.spawn([binary, "app-server"], {
        cwd: home, env: { ...childEnv(), CODEX_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "ignore",
      });
      const send = (m: unknown) => { proc.stdin.write(JSON.stringify(m) + "\n"); void proc.stdin.flush(); };
      const result: Probe = {};
      const timer = setTimeout(() => proc.kill(), 15_000);
      let accountRead = false;
      let limitsRead = false;
      try {
        send({ id: 1, method: "initialize", params: { clientInfo: { name: "loxomi", title: "Loxomi", version: "1.0" }, capabilities: { experimentalApi: true } } });
        let done = false;
        await lines(proc.stdout, (line) => {
          if (done || !line.trim()) return;
          let m: { id?: number; result?: any; error?: unknown };
          try { m = JSON.parse(line); } catch { return; }
          if (m.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "account/read", params: { refreshToken: false } }); }
          else if (m.id === 2 && m.error) {
            accountRead = true;
            result.failure = readFailure(m.error);
            done = true; proc.stdin.end(); return;
          } else if (m.id === 2) {
            accountRead = true;
            const account = m.result?.account;
            if (account?.type) result.type = account.type;
            if (typeof account?.email === "string") result.email = account.email;
            if (typeof account?.planType === "string") result.plan = account.planType;
            if (account?.type !== "chatgpt") { done = true; proc.stdin.end(); return; }
            send({ id: 3, method: "account/rateLimits/read", params: {} });
          } else if (m.id === 3) {
            limitsRead = true;
            if (m.error) result.failure = readFailure(m.error);
            const limits = m.result?.rateLimits;
            if (limits) {
              const window = (name: "primary" | "secondary"): UsageWindow | undefined => {
                const w = limits[name];
                if (!w) return;
                return {
                  name,
                  usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : null,
                  windowMinutes: typeof w.windowDurationMins === "number" ? w.windowDurationMins : null,
                  resetsAt: typeof w.resetsAt === "number" ? w.resetsAt * 1000 : null,
                };
              };
              result.windows = [window("primary"), window("secondary")].filter((w): w is UsageWindow => !!w);
              const q = codexQuota(limits);
              result.used = q.used;
              if (q.resetsAt) result.resetsAt = q.resetsAt;
            }
            send({ id: 4, method: "model/list", params: { limit: 100 } });
          } else if (m.id === 4) {
            const data: { model?: string; isDefault?: boolean }[] = m.result?.data ?? [];
            result.models = data.map((d) => d.model).filter((x): x is string => typeof x === "string");
            const d = data.find((x) => x.isDefault)?.model;
            if (d) result.defaultModel = d;
            done = true;
            proc.stdin.end();
          }
        });
      } finally {
        clearTimeout(timer);
        if (proc.exitCode === null) proc.kill();
      }
      // Ended (timeout, crash) before a read answered: that is not "signed out".
      if (!accountRead) result.failure = "probe_failed";
      else if (result.type === "chatgpt" && !limitsRead) result.failure ??= "probe_failed";
      return result;
    },
  };
}

/** A typed code for an app-server read error. The message itself is never kept. */
function readFailure(error: unknown): NonNullable<Probe["failure"]> {
  const text = typeof error === "object" && error ? JSON.stringify(error) : String(error);
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return "rate_limited";
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|permission/i.test(text)) return "permission";
  return "probe_failed";
}

// --------------------------------------------------------------------- HTTP
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** HTTP surface mounted by HarnessServer at /factories. The principal comes
 *  from the server's bearer authentication. */
export function teamSettingsApi(store: TeamStore) {
  return async (req: Request, principal: Principal, path: string): Promise<Response> => {
    try {
      if (path === "/factories" && req.method === "GET") return reply(200, { factories: store.factories(principal) });
      const m = path.match(/^\/factories\/([^/]+)\/(team|settings|credentials|members|subscriptions|jobs|accounts|usage-signins)(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (!m) throw new TeamError(404, "not_found", "Not found");
      const factory = segment(m[1]!);
      const area = m[2]!;
      const item = m[3] === undefined ? undefined : segment(m[3]);
      const sub = m[4] === undefined ? undefined : segment(m[4]);
      const body = async () => {
        const value = await req.json().catch(() => null);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new TeamError(400, "invalid", "Expected a JSON object");
        return value as Record<string, unknown>;
      };
      const method = req.method;
      const one = !sub;
      // A request the remote connector relayed for the website owner (lib/bridge.ts forwards the
      // incoming x-loxomi-remote). It only ever narrows: usage sign-in rows and remove are local-only
      // (#2137); the sign-in itself answers relayed, without the loopback page (task 33).
      const local = !req.headers.has("x-loxomi-remote");
      if (area === "team" && !item && method === "GET") {
        store.team(principal, factory, local); // membership first; nothing host-side is read for outsiders
        await store.syncHost();
        await store.syncLogins(principal);
        // #2189. ?passive=1 (the page's polls) starts nothing and returns rows as they are; it wins over ?open.
        // ?open=1 is the explicit page open: the due checks of the viewer's own accounts at 120 s, and
        // Claude Code's sign-in read. A plain read is an older client's 15 s poll: Codex checks at the
        // pre-#1878 10-minute bound, never the sign-in. Rows with a check started say checking:true.
        const query = new URL(req.url).searchParams;
        const flag = (name: string) => { const v = query.get(name); return v === "1" || v === "true"; };
        if (!flag("passive")) store.openUsage(principal, flag("open") ? "open" : "poll", local);
        return reply(200, store.team(principal, factory, local));
      }
      if (area === "accounts" && item && sub === "refresh" && method === "POST")
        return reply(200, { account: await store.refreshAccount(principal, factory, item, local) });
      if (area === "accounts" && item && one && method === "DELETE")
        return reply(200, { account: await store.deleteAccount(principal, factory, item, local) });
      if (area === "settings" && !item && method === "PATCH") {
        const b = await body();
        return reply(200, { settings: store.setCapacity(principal, factory, b.capacity, b.revision) });
      }
      if (area === "credentials" && !item && method === "POST")
        return reply(201, { credential: await store.contribute(principal, factory, await body()) });
      if (area === "credentials" && item && one && method === "PATCH")
        return reply(200, { credential: store.setCredentialEnabled(principal, factory, item, (await body()).enabled) });
      if (area === "credentials" && item && one && method === "DELETE")
        return reply(200, { credential: await store.removeCredential(principal, factory, item) });
      if (area === "members" && item && one && method === "PUT")
      {
        const b = await body();
        return reply(200, store.setMember(principal, factory, item, b.role, b.reissue));
      }
      if (area === "members" && item && one && method === "DELETE")
        return reply(200, store.removeMember(principal, factory, item));
      if (area === "subscriptions" && item === "logins") {
        if (!sub && method === "POST") return reply(202, { login: await store.startLogin(principal, factory, await body()) });
        if (sub && method === "GET") return reply(200, { login: store.loginStatus(principal, factory, sub) });
        if (sub && method === "DELETE") return reply(200, { login: store.cancelLogin(principal, factory, sub) });
      } else if (area === "subscriptions" && item) {
        if (one && method === "PATCH")
          return reply(200, { subscription: store.setSubscriptionEnabled(principal, factory, item, (await body()).enabled) });
        if (one && method === "DELETE") return reply(200, { subscription: store.removeSubscription(principal, factory, item) });
        if (sub === "refresh" && method === "POST") return reply(200, { subscription: await store.refreshSubscription(principal, factory, item) });
      }
      if (area === "jobs" && !item && method === "POST") return store.submitJob(principal, factory, await body());
      // Usage sign-ins (#2137): the owner only. Members and outsiders are refused before any body is read, and so
      // is a relayed request for anything but the sign-in itself (task 33: start, progress, code, cancel).
      if (area === "usage-signins") {
        store.usageSigninGate(principal, factory, local, !(item && one && method === "DELETE"));
        if (!item && method === "POST") return reply(202, { signin: await store.startUsageSignin(principal, factory, local, await body()) });
        if (item && one && method === "GET") return reply(200, { signin: await store.usageSigninProgress(principal, factory, local, item) });
        if (item && one && method === "DELETE") return reply(200, await store.removeUsageSignin(principal, factory, local, item));
        if (item && sub === "code" && method === "POST") return reply(200, { signin: await store.usageSigninCode(principal, factory, local, item, await body()) });
        if (item && sub === "cancel" && method === "POST") return reply(200, { signin: await store.cancelUsageSignin(principal, factory, local, item) });
      }
      throw new TeamError(405, "invalid", "Method not allowed");
    } catch (error) {
      if (error instanceof TeamError) return reply(error.status, { error: error.message, code: error.code });
      // Never echo internal errors. They could include request content.
      return reply(500, { error: "Factory settings unavailable", code: "internal" });
    }
  };
}
