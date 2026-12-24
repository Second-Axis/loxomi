import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InitiatorRefused, personName, withoutAddresses, type Account, type LedgerEvent, type Limits, type Pool, type Principal, type ProjectPerson, type UserPrincipal } from "@secondaxis/core";
import { ENV_VARIABLES, OPEN_FRESH_MS, USAGE_TTL_MS, UsageChecks, envKey, type CheckCode, type CheckOutcome, type HostAccount, type HostAccounts, type HostLogin, type LastCheck, type OpenKind, type UsageSupport } from "./hostAccounts";
import { UsageSigninError, type UsageSignins, type UsageSigninView } from "./usageSignins";
import { ClaudeSigninError, SIGNIN_PREFIX, isSigninAccountName, type ClaudeLoginView, type ClaudeSigninErrorCode, type ClaudeSigninGrant } from "./claudeSignin/contract";
import type { ClaudeLogins } from "./claudeSignin/login";
import { MemberSignins, type MemberSigninsOptions } from "./claudeSignin/memberSignins";
import type { ClaudeSignins } from "./claudeSignin/store";
import { Sharing, claudeManaged, codexLogin, linkLogin, type LoginRef } from "./sharing";
import type { SigninUsageView } from "./claudeSignin/usage";
import { IdentityRegistry } from "@secondaxis/gateway";
import { AccountError, childEnv, label, privateDir } from "./accounts";
import { codexQuota } from "./codex";
import { memberCodex } from "./memberCodex";
import type { TeamCapacity } from "./engines";
import { McpError, MemberMcps, type MemberMcpOpts } from "./memberMcps";

// Capacity for one Factory, in two separate kinds.
//
// Team credentials are usage-billed API keys a member contributes for every
// member's jobs in this Factory. They are sealed with AES-256-GCM. The key is
// in the OS secret store and the ciphertext is bound to Factory + credential.
//
// Subscriptions are a member's own logins, and only run turns that member
// started. Teammates see plan, limits and models. Nobody else's turn uses them.
// - Codex "Sign in with ChatGPT": created only through the official device
//   flow, kept in a private CODEX_HOME per subscription.
// - "Sign in with Claude" (task 453): LM's own grant, sealed in a store of that
//   member's own (claudeSignin/memberSignins.ts). The row here says who holds it
//   and whether it may run; ms_<hex> is sign-in signin-<hex>.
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
/** A member sign-in unused this long ends. Use is recorded at most once an hour. */
const GRANT_IDLE_MS = 30 * 24 * 3_600_000;
const GRANT_TOUCH_MS = 3_600_000;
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
  provider: Provider;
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
/** A member's Claude row and its sign-in share the hex digits. */
const signinOf = (row: { id: string }) => SIGNIN_PREFIX + row.id.slice(3);
const claudeRowId = (signin: string) => "ms_" + signin.slice(SIGNIN_PREFIX.length);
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
  invalid: 400, conflict: 409, duplicate: 409, not_found: 404, resignin: 409, unavailable: 503, locked: 409, internal: 500,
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
   *  (accountInfo().subscriptionType; null until a read). Local owner only: null on a relayed claude-signin row. */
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
  /** Task 455: its holder shares it with the team, so teammates' work may run on it. Every viewer of the row sees this. */
  shared?: true;
  /** For the holder only, on an account that runs their agents: whether it can be shared, and why not. "keychain": Codex
   *  keeps the login there. "organization": its ChatGPT plan is one whose organization sets Codex up. */
  canShare?: boolean;
  shareRefusal?: "keychain" | "organization";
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
  id: string; factory: string; member: string; provider: Provider; label: string; status: "active" | "revoked";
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
  /** The project's Git remotes, without logins, for a teammate's own Mac to know its checkout by (task 993). */
  remotes?: () => string[];
  /** Members' own MCP servers (memberMcps.ts): only a test changes these. */
  mcp?: Pick<MemberMcpOpts, "allowed" | "openMs">;
  /** Task 453: members may sign in with their own Claude, for their own turns only. Absent: Codex only. */
  memberClaude?: MemberSigninsOptions;
  /** Whether an organization sets up Claude Code for an account (sharing.ts claudeManaged): only a test changes it. */
  claudeManaged?: (token: string) => Promise<boolean | undefined>;
}

/** Who is in a Factory's team, read before its store is open: a worker never gets a teammate's name. */
export function teammateNames(dir: string): string[] {
  const path = join(dir, "team.db");
  if (!existsSync(path)) return [];
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    return db.query<{ principal: string }, []>("SELECT principal FROM team_members WHERE status='active'").all()
      .map((m) => m.principal.replace(/^user:/, ""));
  } catch { return []; } // Names that no first name is on are safe without it too.
  finally { db?.close(); }
}

/** A teammate whose id is an address goes by their name in chats and on the Queue. */
const called = <P extends Principal>(p: P): P => p.kind === "user" && (p.name ?? p.id).includes("@") ? { ...p, name: personName(p.id) } : p;

/** An engine event without whose account ran the turn, and how much of it is used. That is its holder's and the owner's to know. */
function withoutAccount(evt: LedgerEvent): LedgerEvent {
  if (!evt.kind.startsWith("ext.engine.") || !evt.payload || typeof evt.payload !== "object") return evt;
  const { account: _, from: _from, tags: _tags, holder: _holder, lent: _lent, session: _session, ...rest } = evt.payload as Record<string, unknown>;
  return { ...evt, payload: evt.kind === "ext.engine.quota" ? {} : rest };
}

export class TeamStore {
  private db: Database;
  readonly identities: IdentityRegistry;
  /** Each member's own remote MCP servers. */
  readonly mcps: MemberMcps;
  /** Accounts their holders share with the team (task 455). */
  private sharing: Sharing;
  private logins = new Map<string, Login>();
  // Bumped on every removal. A bearer verified in an earlier epoch never
  // regains access if the same member is re-added; only a fresh sign-in does.
  private epochs = new Map<string, number>();
  private sessions = new WeakMap<Principal, number>();
  private removed: ((p: Principal) => void)[] = [];
  private joined: ((p: Principal) => void)[] = [];
  private known: string[] | undefined;
  private hostAccounts: HostAccount[] = [];
  private hostLogins: HostLogin[] = [];
  private hostAt = 0;
  private subChecks: UsageChecks;
  /** Why a projected row has canRefresh false, for the routes. Never serialized. */
  private refusals = new WeakMap<AccountView, TeamError>();
  private keys: SecretStore;
  private now: () => number;
  /** Members' own Claude sign-ins (task 453). The host's background refresher runs over it. */
  readonly memberClaude?: MemberSignins;
  /** Deletions of members' Claude sign-ins under way. */
  private purging = new Set<Promise<void>>();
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
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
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
      CREATE TABLE IF NOT EXISTS member_grants (
        hash TEXT PRIMARY KEY, factory TEXT NOT NULL, principal TEXT NOT NULL,
        created_at INTEGER NOT NULL, used_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS person_seen (
        factory TEXT NOT NULL, principal TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY (factory, principal));
      CREATE TABLE IF NOT EXISTS team_settings (
        factory TEXT PRIMARY KEY, capacity TEXT NOT NULL CHECK (capacity IN ('personal','team','pooled')),
        revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 1;`);
    this.mcps = new MemberMcps({ db: this.db, factory, owner, active: (m) => this.active(m), now: this.now,
      ...(opts.keys ? { keys: opts.keys } : {}), ...opts.mcp });
    this.sharing = new Sharing(this.db, factory, join(dir, "shared-homes"), this.now);
    this.sharing.sweep();
    if (opts.memberClaude) this.memberClaude = new MemberSignins(join(dir, "claude-signins"), { ...opts.memberClaude, keys: opts.memberClaude.keys ?? this.keys },
      (member, store, input) => this.saveClaude(member, store, input),
      (id) => !!this.db.query("SELECT 1 FROM member_subscriptions WHERE id = ? AND status = 'active'").get(claudeRowId(id)));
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
  /** Throws unless this principal belongs to the Factory now. */
  checkMember(p: Principal, factory: string) {
    this.require(p, factory);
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
    // Who and which project, as a teammate's LM.app shows them (task 993): apps/factory-ui/lib/team/join.ts reads this.
    return role ? [{ id: this.factory, role, owner: { name: personName(this.owner.id) }, you: { id: pkey(p), name: personName(p.id) },
      remotes: this.opts.remotes?.() ?? [] }] : [];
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
  /** Each account serves its holder's jobs (owner: the owner's own and delegated agent work), and other people's only
   *  while the holder shares it (`shared`). `pool` is about the holder's jobs. */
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
    const runnable = isOwner && local ? this.opts.host?.runnable?.(this.subscriptionAccounts(this.owner)) ?? [] : [];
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
    // Task 38: LM's own Claude sign-ins, agent capacity for the owner. Listed to the owner only. "sign_in_again": the
    // login was revoked or refused, and agents skip it. Task 370: a relayed read (the owner's phone, the hosted page)
    // lists them too, from the usage record alone; openUsage() starts no read for it. The email never leaves this Mac.
    // Task 186: live plan usage, read on this Mac from Claude Code's usage endpoint with the login's own token
    // (claudeSignin/usage.ts). The refresher reads it every SIGNIN_USAGE_EVERY_MS; no agent turn is needed.
    const held = isOwner ? (this.opts.claudeSignins?.store.list() ?? []).map((v): AccountView => {
      const store = this.opts.claudeSignins!.store;
      const usable = store.usable(v.id);
      const reason = v.state === "resignin" ? "sign_in_again" : !usable ? "refresh_failing" : undefined;
      const u = store.usage.view(v.id);
      return rule({
        id: v.id, provider: "claude", label: v.label, holder: owner, mine: true, source: "claude-signin",
        account: local ? { email: v.email || null, plan: null } : null, state: usable ? "connected" : "unavailable", ...(reason ? { reason } : {}),
        pool: usable ? { eligible: true } : { eligible: false, reason: reason! },
        canDisconnect: false, ...removable("claude:" + v.id), canRefresh: false, live: true,
        ...this.usageFields(u.windows, u.checkedAt, undefined, u.lastCheck, u.checking),
      }, { reads: false, mine: true, ready: true });
    }) : [];
    // A member's jobs run on their own subscriptions only, on team capacity. The owner's own serve the owner's
    // jobs on any capacity, beside the host's accounts (TeamPool).
    const serving = subs.filter((r) => r.member !== owner && r.status === "active" && r.enabled && this.ready(r) && capacity === "team");
    const last = (r: SubRow, eligible: boolean) => r.member === owner
      ? runnable.length === 1 && runnable[0] === r.provider + ":" + SUB_PREFIX + r.id.slice(3)
      : eligible && !serving.some((s) => s.member === r.member && s.id !== r.id);
    const members = subs.filter((r) => r.status === "active").map((r): AccountView => {
      const view = this.subView(r, viewer, role);
      const connected = view.status === "active" && view.enabled;
      // Task 453: a member's own Claude sign-in, with the owner's states. Its email is not kept, so nobody can be shown it.
      const claude = r.provider === "claude" ? this.claudeState(r) : undefined;
      const reason = !this.active(r.member) ? "removed" : !view.enabled ? "disabled" : view.status !== "active" ? claude?.reason ?? "signed_out" : undefined;
      const eligible = connected && (r.member === owner || capacity === "team");
      return rule({
        id: r.id, provider: r.provider, label: r.label, holder: r.member, mine: view.mine,
        source: claude ? "claude-signin" : "device-login", state: connected ? "connected" : "unavailable", ...(reason ? { reason } : {}),
        pool: eligible ? { eligible: true } : { eligible: false, reason: reason ?? "capacity_not_team" },
        canDisconnect: view.canManage, canRefresh: false, live: true,
        ...(view.canManage && local ? { canDelete: true as const, ...(last(r, eligible) ? { lastRunnable: true as const } : {}) } : {}),
        ...(claude ? this.usageFields(view.windows, view.checkedAt, undefined, claude.usage?.lastCheck, claude.usage?.checking)
          : this.usageFields(view.windows, view.checkedAt, undefined, this.subChecks.lastCheck(r.id), this.subChecks.checking(r.id))),
      }, { reads: r.provider === "codex", mine: view.mine, ready: connected ? true : !view.enabled ? "disabled" : "signed_out" });
    });
    const rows = [...host, ...held, ...logins, ...signins, ...env, ...members];
    for (const view of rows) {
      const key = this.shareKey(view.id);
      if (!key) continue;
      if (this.sharer(key)) view.shared = true;
      if (!view.mine) continue;
      const login = this.loginOf(key), refusal = !login ? "keychain" as const : login.managed ? "organization" as const : undefined;
      view.canShare = !refusal;
      if (refusal) view.shareRefusal = refusal;
    }
    return rows;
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
    // Task 453: the same for a member's own Claude sign-ins. Between opens, the background refresher reads them.
    if (viewer !== pkey(this.owner) && kind === "open" && this.active(viewer)) this.memberClaude?.store(viewer).usage.open();
    const mine = (this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? AND member = ? AND provider = 'codex' AND status = 'active' AND enabled = 1 ORDER BY created_at, rowid")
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
    this.sharing.forget(key);
    const { canDelete: _, lastRunnable: __, checking: ___, shared: ____, canShare: _____, ...gone } = row;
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
    if (signin && this.memberFlow(p)) return;
    if (pkey(p) !== pkey(this.owner)) throw new TeamError(403, "forbidden", "Only the Factory owner can manage usage sign-ins");
    if (!this.opts.usageSignins && !this.opts.claudeSignins) throw new TeamError(404, "not_found", "Usage sign-ins are not available on this host");
  }
  /** Task 453: the sign-in itself (start, progress, code, cancel) for a member, on their own store and nobody else's.
   *  Undefined for the owner, whose flow is claudeFlow, and on a host without members' Claude sign-ins. */
  private memberFlow(p: Principal) {
    return pkey(p) !== pkey(this.owner) && this.isMember(p) ? this.memberClaude?.logins(pkey(p)) : undefined;
  }
  private async memberStep(op: () => ClaudeLoginView | Promise<ClaudeLoginView>): Promise<ClaudeLoginView> {
    const view = await this.signinOp(op);
    return view.account ? { ...view, account: claudeRowId(view.account) } : view;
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
    this.signinGate(p, factory, local, true);
    const mine = this.memberFlow(p);
    if (mine) {
      // The person confirmed the notice: where the login is kept, what it runs and how to remove it.
      if (body.accept !== true) throw new TeamError(400, "notice_required", "Read and confirm the notice first.");
      const again = body.replace === undefined ? undefined : typeof body.replace === "string" && /^ms_[0-9a-f]{16}$/.test(body.replace) ? signinOf({ id: body.replace }) : "";
      // No loopback page: their browser is usually on another computer. Claude's code page works from any.
      return this.memberStep(() => mine.start({ label: body.label as string, ...(again !== undefined ? { replace: again } : {}) }));
    }
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow) {
      const replace = body.replace === undefined ? undefined : typeof body.replace === "string" ? body.replace : "";
      return this.signinOp(() => flow.logins.start({ label: body.label as string, local, ...(replace !== undefined ? { replace } : {}) }));
    }
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.start(body.label, { local }));
  }
  usageSigninProgress(p: Principal, factory: string, local: boolean, id: string): Promise<UsageSigninView | ClaudeLoginView> {
    this.signinGate(p, factory, local, true);
    const mine = this.memberFlow(p);
    if (mine) return this.memberStep(() => mine.progress(id));
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.progress(id, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.progress(id, { local }));
  }
  usageSigninCode(p: Principal, factory: string, local: boolean, id: string, body: Record<string, unknown>): Promise<UsageSigninView | ClaudeLoginView> {
    this.signinGate(p, factory, local, true);
    const mine = this.memberFlow(p);
    if (mine) return this.memberStep(() => mine.code(id, body.code as string));
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.code(id, body.code as string, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.code(id, body.code, { local }));
  }
  cancelUsageSignin(p: Principal, factory: string, local: boolean, id: string): Promise<UsageSigninView | ClaudeLoginView> {
    this.signinGate(p, factory, local, true);
    const mine = this.memberFlow(p);
    if (mine) return this.memberStep(() => mine.cancel(id));
    const flow = this.claudeFlow(p, factory, local, true);
    if (flow && id.startsWith("cl_")) return this.signinOp(() => flow.logins.cancel(id, local));
    const store = this.signinStore(p, factory, local, true);
    return this.signinOp(() => store.cancel(id));
  }
  async removeUsageSignin(p: Principal, factory: string, local: boolean, id: string) {
    const flow = this.claudeFlow(p, factory, local);
    if (flow && isSigninAccountName(id)) {
      await this.signinOp(() => flow.store.remove(id));
      this.sharing.forget("claude:" + id);
      return { id, removed: true };
    }
    const store = this.signinStore(p, factory, local);
    await this.signinOp(() => store.remove(id));
    return { id, removed: true };
  }
  // ------------------------------------------------------------- sharing (task 455)
  /** The name an account is shared under: a subscription's id, or a host account's key. Undefined for rows agents never use. */
  private shareKey(id: string): string | undefined {
    if (id.startsWith("ms_")) return id;
    if (isSigninAccountName(id)) return "claude:" + id;
    return this.presentHost().find((h) => this.accountId(h.key) === id)?.key;
  }
  /** The login behind it. A sign-in's id names one login for good; a host account's name can be used again for another. */
  private loginOf(key: string): LoginRef | undefined {
    if (key.startsWith("claude:" + SIGNIN_PREFIX)) return { id: key };
    if (!key.startsWith("ms_")) return this.opts.host?.loginOf?.(key);
    const row = this.db.query("SELECT provider FROM member_subscriptions WHERE id = ? AND factory = ?").get(key, this.factory) as Pick<SubRow, "provider"> | null;
    if (row?.provider === "claude") return { id: key };
    const login = row ? codexLogin(join(this.home("subscriptions", key), "auth.json")) : undefined;
    return login ? { ...login, id: key } : undefined;
  }
  /** Who has sharing on for this account. Undefined when nobody does: off, another login by now, or its holder left. */
  private sharer(key: string): string | undefined {
    const share = this.sharing.get(key), login = share && this.active(share.holder) ? this.loginOf(key) : undefined;
    return login && !login.managed && login.id === share!.login ? share!.holder : undefined;
  }
  /** The same, while other people's work may run on it: on capacity "team" only, and only on an account that is on and signed in. */
  private lender(key: string): string | undefined {
    const holder = this.sharer(key);
    if (!holder || this.settings().capacity !== "team") return;
    if (key.startsWith("claude:" + SIGNIN_PREFIX)) return this.opts.claudeSignins?.store.usable(key.slice("claude:".length)) ? holder : undefined;
    if (!key.startsWith("ms_")) return holder;
    const row = this.db.query("SELECT * FROM member_subscriptions WHERE id = ? AND factory = ?").get(key, this.factory) as SubRow | null;
    return row && row.member === holder && row.status === "active" && row.enabled && this.ready(row) ? holder : undefined;
  }
  /** What other people share with this person now, as routing names it. `personal`: the owner's own accounts, once listed. */
  private lentKeys(person: Principal) {
    if (person.kind !== "user" || !this.active(pkey(person))) return [];
    return this.sharing.all().flatMap(({ account }) => {
      const holder = this.lender(account);
      return holder && holder !== pkey(person) ? [{ key: account, holder }] : [];
    });
  }
  async lentTo(person: Principal, personal: () => Promise<Account[]>): Promise<Account[]> {
    const keys = this.lentKeys(person);
    const host = keys.some((k) => !k.key.startsWith("ms_")) ? await personal() : [];
    return keys.flatMap(({ key, holder }): Account[] => {
      const row = key.startsWith("ms_") ? this.sub(this.factory, key) : undefined;
      const account = row ? { provider: row.provider, name: SUB_PREFIX + key.slice(3), tags: ["subscription"] }
        : host.find((a) => a.provider + ":" + a.name === key);
      return account ? [{ ...account, holder, lent: true }] : [];
    });
  }
  /** The engines of the accounts other people share with this person now. */
  private lentEngines(person: Principal): Provider[] {
    return [...new Set(this.lentKeys(person).map(({ key }) => key.startsWith("ms_") ? this.sub(this.factory, key).provider
      : key.startsWith("claude:") ? "claude" as const : "codex" as const))];
  }
  /** The engines a person's work can run on: their own accounts', then shared ones'. */
  enginesFor(person: Principal): Provider[] {
    return [...new Set([...this.subscriptionAccounts(person).map((a) => a.provider), ...this.lentEngines(person)])];
  }
  /** The token of a Claude account that can be shared. Undefined when it can't be had now. */
  private async claudeToken(key: string): Promise<string | undefined> {
    if (!key.startsWith("ms_") && !key.startsWith("claude:" + SIGNIN_PREFIX)) return this.opts.host?.token?.(key);
    const row = key.startsWith("ms_") ? this.sub(this.factory, key) : undefined;
    const store = row ? this.memberClaude!.store(row.member) : this.opts.claudeSignins!.store;
    try { return (await store.access(row ? signinOf(row) : key.slice("claude:".length))).accessToken; } catch (e) {
      if (e instanceof ClaudeSigninError) return;
      throw e;
    }
  }
  /** The launch of a shared account for someone else's turn (protocol.ts CredentialSource). Everything is checked again. */
  async lend(account: Account, initiator?: Principal, turn?: { id: string; agent: string }): Promise<{ home: string; token?: string } | undefined> {
    const key = account.name.startsWith(SUB_PREFIX) ? this.subId(account.name) : account.provider + ":" + account.name;
    const allowed = () => {
      const holder = initiator?.kind === "user" && this.active(pkey(initiator)) ? this.lender(key) : undefined;
      return !!holder && holder !== pkey(initiator!);
    };
    if (!allowed()) return;
    const person = pkey(initiator!), home = this.sharing.home(key, person);
    let token: string | undefined;
    if (account.provider === "codex") {
      const auth = this.loginOf(key)?.auth;
      if (!auth || !linkLogin(home, auth)) return;
    } else {
      token = await this.claudeToken(key);
      if (!token || await (this.opts.claudeManaged ?? claudeManaged)(token) !== false) return;
      if (!allowed()) return; // a refresh or that answer may outlast a change
    }
    if (turn) this.sharing.use(key, person, turn);
    return { home, ...(token ? { token } : {}) };
  }
  owns(person: Principal) { return pkey(person) === pkey(this.owner); }
  /** The holder's switch, and nobody else's: not an admin's, not the owner's for a teammate's account. */
  async setShared(p: Principal, factory: string, id: string, shared: unknown, local: boolean): Promise<AccountView> {
    const theirs = () => {
      const view = this.accountOf(p, this.require(p, factory), id, local);
      if (!view.mine) throw new TeamError(403, "forbidden", "Only the person whose account this is can share it");
      return view;
    };
    theirs();
    if (typeof shared !== "boolean") throw new TeamError(400, "invalid", "shared must be true or false");
    const key = this.shareKey(id);
    if (!key) throw new TeamError(409, "not_shareable", "Agents don't use this account, so it can't be shared");
    if (!shared) this.sharing.off(key);
    else {
      const login = this.loginOf(key);
      if (!login) throw new TeamError(409, "not_shareable", "Codex keeps this login in the Keychain, so it can't be shared");
      if (login.managed) throw new TeamError(409, "not_shareable", "An organization manages this ChatGPT plan, so the account can't be shared");
      if (!login.auth) {
        const token = await this.claudeToken(key), managed = token ? await (this.opts.claudeManaged ?? claudeManaged)(token) : undefined;
        if (managed) throw new TeamError(409, "not_shareable", "This account's organization manages Claude Code, so it can't be shared");
        if (managed === undefined) throw new TeamError(503, "unavailable", "Couldn't check this account with Claude. Try again.");
        theirs(); // it may have gone meanwhile
      }
      this.sharing.on(key, pkey(p), login.id);
    }
    this.sharing.sweep();
    return theirs();
  }
  /** Who else used the account, newest first. For its holder only. */
  accountUses(p: Principal, factory: string, id: string, local: boolean) {
    const view = this.accountOf(p, this.require(p, factory), id, local);
    if (!view.mine) throw new TeamError(403, "forbidden", "Only the person whose account this is can see who used it");
    const key = this.shareKey(id);
    return key ? this.sharing.uses(key) : [];
  }
  private accountOf(p: Principal, role: TeamRole, id: string, local: boolean, includeRevoked = false): AccountView {
    const subs = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as SubRow[];
    const found = this.accounts(subs, pkey(p), role, local).find((a) => a.id === id);
    if (found) return found;
    const row = includeRevoked ? subs.find((r) => r.id === id) : undefined;
    if (!row) throw new TeamError(404, "not_found", "Account not found");
    return {
      id: row.id, provider: row.provider, label: row.label, holder: row.member, mine: row.member === pkey(p),
      source: row.provider === "claude" ? "claude-signin" : "device-login",
      state: "unavailable", reason: "disconnected", pool: { eligible: false, reason: "disconnected" },
      canDisconnect: false, canRefresh: false, windows: null, checkedAt: null,
    };
  }
  /** A member's Claude sign-in as its store has it now: whether a turn can use it, why not, and its plan usage. */
  private claudeState(row: SubRow): { usable: boolean; reason?: string; usage?: SigninUsageView } {
    const store = this.memberClaude?.store(row.member), id = signinOf(row);
    // probe_ok: the sign-in finished. Until then, or when its record is gone, there is no login.
    const v = row.probe_ok ? store?.get(id) : undefined;
    if (!store || !v) return { usable: false, reason: "signed_out" };
    const usable = store.usable(id);
    return { usable, ...(v.state === "resignin" ? { reason: "sign_in_again" } : !usable ? { reason: "refresh_failing" } : {}), usage: store.usage.view(id) };
  }
  /** Signed in and able to run its holder's turns. */
  private ready(row: SubRow) {
    return row.provider === "claude" ? this.claudeState(row).usable : !!row.probe_ok;
  }
  /**
   * A member finished Sign in with Claude. The row names the holder before the login is stored, so another host on this
   * Mac never takes it for one without a holder (MemberSignins.sweep). If the member or the account was removed while
   * the login was being stored, the login goes too.
   */
  private async saveClaude(member: string, store: ClaudeSignins, input: { label: string; grant: ClaudeSigninGrant; replace?: string }) {
    if (!this.active(member)) throw new ClaudeSigninError("invalid", "Only a member of this Factory can sign in.");
    // Claude's own random account id, hashed: enough to spot the same account again, and it names nobody.
    const uuid = input.grant.account?.uuid, hash = uuid ? fingerprint("claude:" + uuid) : null;
    const signin = input.replace ?? SIGNIN_PREFIX + randomBytes(8).toString("hex"), id = claudeRowId(signin), at = this.stamp();
    const same = hash ? this.db.query("SELECT id FROM member_subscriptions WHERE provider = 'claude' AND account_hash = ? AND status = 'active'")
      .get(hash) as { id: string } | null : null;
    if (input.replace) {
      const row = this.db.query("SELECT * FROM member_subscriptions WHERE id = ? AND factory = ? AND member = ? AND status = 'active'")
        .get(id, this.factory, member) as SubRow | null;
      if (!row) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
      if (hash && row.account_hash && row.account_hash !== hash)
        throw new ClaudeSigninError("conflict", "That is a different Claude account. Sign in as the same account, or add it as a new sign-in.");
      if (same && same.id !== id) throw new ClaudeSigninError("duplicate", "That Claude account is already connected.");
    } else {
      if (same) throw new ClaudeSigninError("duplicate", "That Claude account is already connected.");
      try {
        this.db.query(`INSERT INTO member_subscriptions (id, factory, member, provider, label, status, enabled, account_hash,
          created_at, updated_at) VALUES (?, ?, ?, 'claude', ?, 'active', 1, ?, ?, ?)`).run(id, this.factory, member, input.label, hash, at, at);
      } catch {
        // The unique index: another host on this Mac connected the same account first.
        throw new ClaudeSigninError("duplicate", "That Claude account is already connected.");
      }
    }
    try {
      await store.add({ label: input.label, grant: input.grant, ...(input.replace ? { replace: input.replace } : { id: signin }) });
    } catch (e) {
      if (!input.replace) this.db.query("DELETE FROM member_subscriptions WHERE id = ?").run(id);
      throw e;
    }
    const kept = this.db.query("UPDATE member_subscriptions SET probe_ok = 1, account_hash = COALESCE(?, account_hash), updated_at = ? WHERE id = ? AND status = 'active'")
      .run(hash, this.stamp(), id);
    if (!kept.changes) {
      await this.memberClaude!.remove(member, signin);
      throw new ClaudeSigninError("not_found", "This sign-in was removed.");
    }
    return { id: signin };
  }
  /** Deletes a member's stored Claude login. Its row is already revoked, so nothing can use it meanwhile. */
  private dropClaude(row: Pick<SubRow, "id" | "member">) {
    if (!this.memberClaude) return;
    const drop: Promise<void> = this.memberClaude.remove(row.member, signinOf(row))
      .catch(() => { /* busy or locked: the refresher's next pass deletes it (MemberSignins.sweep) */ })
      .finally(() => this.purging.delete(drop));
    this.purging.add(drop);
  }
  /** Waits for the deletions under way, up to refreshWait. */
  settled() { return this.bounded(Promise.all(this.purging).then(() => {})); }
  private subView(row: SubRow, viewer: string, role: TeamRole): Subscription {
    const claude = row.provider === "claude" && row.status === "active" ? this.claudeState(row).usage : undefined;
    const windows = claude ? claude.windows : row.windows ? (JSON.parse(row.windows) as UsageWindow[]) : null;
    return {
      id: row.id, member: row.member, provider: row.provider, label: row.label,
      status: row.status === "revoked" ? "revoked" : this.ready(row) && this.active(row.member) ? "active" : "unavailable",
      enabled: !!row.enabled, mine: row.member === viewer,
      canManage: row.status === "active" && (role !== "user" || row.member === viewer),
      plan: row.plan, windows, checkedAt: claude ? claude.checkedAt : row.checked_at,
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
      sharedEngines: this.lentEngines(p),
      canAdd: viewer === pkey(this.owner)
        ? { claude: { method: "cli", hint: ENROLL_HINT, steps: ENROLL_STEPS }, codex: { method: "device" },
          // #2137: only where this host can run usage sign-ins (the feature is wired and Claude Code is
          // 2.1.330 or later), and only for the owner, never a member. Task 33: a relayed request too, since the
          // sign-in itself works from any browser through Claude's code page; its rows stay local (below).
          // Without the Agent SDK installed (#2137 r29/r33: resolve-only, checked first so nothing is spawned): absent.
          // Task 38: with LM's own sign-in it is always offered; it needs neither the SDK nor a Claude Code binary.
          ...(this.opts.claudeSignins || (this.opts.usageSignins?.sdkPresent() && this.opts.usageSignins.supported())
            ? { usageSignin: { method: "signin" as const } } : {}) }
        : { codex: { method: "device" }, ...(this.memberClaude ? { claudeSignin: { method: "signin" as const } } : {}) },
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
    const row = this.sub(this.factory, id);
    this.db.query("UPDATE member_subscriptions SET status = 'revoked', enabled = 0, account_hash = NULL, updated_at = ? WHERE id = ? AND factory = ?")
      .run(this.stamp(), id, this.factory);
    this.sharing.forget(id);
    if (row.provider === "claude") return this.dropClaude(row);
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
    this.known = undefined;
    // A token is returned only when enrolling or on an explicit re-issue,
    // which invalidates any unused earlier token.
    if (reissue !== undefined && typeof reissue !== "boolean") throw new TeamError(400, "invalid", "reissue must be true or false");
    let enrollmentToken: string | undefined;
    if (!this.identities.isActiveUser(id)) enrollmentToken = this.identities.addUser(id).token;
    else if (reissue === true) enrollmentToken = this.identities.reissueToken(id).token;
    return { member: this.member(key), ...(enrollmentToken ? { enrollmentToken } : {}) };
  }
  // A removed member loses enrollment, and their credentials and subscriptions
  // are disabled so re-adding them never silently restores capacity. Their
  // Claude sign-ins are deleted (task 453).
  removeMember(p: Principal, factory: string, raw: string) {
    const id = memberId(raw);
    const key = "user:" + id;
    // A teammate may leave (task 993). Removing anyone else takes an admin.
    this.require(p, factory, key !== pkey(p));
    if (key === pkey(this.owner)) throw new TeamError(403, "forbidden", "The Factory owner cannot be removed");
    const at = this.stamp();
    const claude = this.db.query("SELECT id, member FROM member_subscriptions WHERE factory = ? AND member = ? AND provider = 'claude' AND status = 'active'")
      .all(this.factory, key) as Pick<SubRow, "id" | "member">[];
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE team_members SET status = 'removed', updated_at = ?, added_by = ? WHERE factory = ? AND principal = ? AND status = 'active'")
        .run(at, pkey(p), this.factory, key);
      if (!changed.changes) throw new TeamError(404, "not_found", "Member not found");
      this.db.query("UPDATE team_credentials SET enabled = 0, updated_at = ? WHERE factory = ? AND contributor = ? AND status = 'active'")
        .run(at, this.factory, key);
      this.db.query("UPDATE member_subscriptions SET enabled = 0, updated_at = ? WHERE factory = ? AND member = ? AND status = 'active'")
        .run(at, this.factory, key);
      this.db.query("UPDATE member_subscriptions SET status = 'revoked', account_hash = NULL WHERE factory = ? AND member = ? AND provider = 'claude' AND status = 'active'")
        .run(this.factory, key);
      // Nothing of theirs stays shared: re-adding them starts with it off.
      for (const s of this.sharing.all()) if (s.holder === key) this.sharing.off(s.account);
      // Their sign-ins end here, for good: re-adding the member never brings one back.
      this.db.query("DELETE FROM member_grants WHERE factory = ? AND principal = ?").run(this.factory, key);
      this.db.query("DELETE FROM person_seen WHERE factory = ? AND principal = ?").run(this.factory, key);
    })();
    if (this.identities.isActiveUser(id)) this.identities.revoke(id);
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    for (const l of this.logins.values()) if (l.member === key) this.finishLogin(l, "cancelled");
    this.memberClaude?.logins(key).cancelAll();
    for (const row of claude) this.dropClaude(row);
    const gone: Principal = { kind: "user", id };
    this.mcps.removeAll(gone);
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
  /** Called when a member signs in with their one-time code. */
  onMemberJoined(listener: (p: Principal) => void) {
    this.joined.push(listener);
  }
  /** The ids of the active members with a sign-in on this host. */
  joinedMembers(): string[] {
    return this.db.query<{ principal: string }, [string]>(`SELECT principal FROM team_members m WHERE factory = ? AND status = 'active'
      AND EXISTS (SELECT 1 FROM member_grants g WHERE g.factory = m.factory AND g.principal = m.principal) ORDER BY created_at, rowid`)
      .all(this.factory).map((m) => m.principal.slice("user:".length));
  }
  /** Everyone who is or ever was a member, oldest first, with the owner. Their old work and messages still name them. */
  everyone(): string[] {
    return this.known ??= [this.owner.kind === "user" ? this.owner.id : "", ...(this.db.query("SELECT principal FROM team_members WHERE factory = ? ORDER BY created_at, rowid")
      .all(this.factory) as { principal: string }[]).map((m) => m.principal.slice("user:".length))];
  }
  /** What this person may not read in the host's answers: the addresses of the others. The owner invited them, and an
   *  admin manages them in Settings by their address. */
  redactFor(principal: string, path = ""): ((text: string) => string) | undefined {
    const self: Principal = { kind: "user", id: principal.replace(/^user:/, "") };
    if (principal === pkey(this.owner) || (/^\/factories\/[^/]+(?!.*\/(?:tasks|board)(?:\/|$))/.test(path) && this.roleOf(self) === "admin")) return undefined;
    return (text) => withoutAddresses(text, this.everyone(), self.id);
  }
  /** Someone was here now. */
  saw(principal: string) {
    if (!this.active(principal)) return;
    this.db.query(`INSERT INTO person_seen (factory, principal, seen) VALUES (?, ?, ?)
      ON CONFLICT (factory, principal) DO UPDATE SET seen = excluded.seen`).run(this.factory, principal, this.now());
  }
  /** What the host's server needs to know about people. */
  hooks() {
    return { onSeen: (who: string) => this.saw(who), redactFor: (who: string, path?: string) => this.redactFor(who, path),
      eventFor: (who: string, evt: LedgerEvent) => who === pkey(this.owner) ? evt : withoutAccount(evt) };
  }
  /** Everyone who has joined this Factory, the owner first: who they are to the others, and when they were last here. */
  people(isHere: (principal: string) => boolean): ProjectPerson[] {
    const members = this.db.query(`SELECT m.principal, m.role FROM team_members m WHERE m.factory = ? AND m.status = 'active'
      AND (EXISTS (SELECT 1 FROM member_grants g WHERE g.factory = m.factory AND g.principal = m.principal)
        OR EXISTS (SELECT 1 FROM person_seen s WHERE s.factory = m.factory AND s.principal = m.principal)) ORDER BY m.created_at, m.rowid`)
      .all(this.factory) as { principal: string; role: "admin" | "user" }[];
    const seen = new Map((this.db.query("SELECT principal, seen FROM person_seen WHERE factory = ?").all(this.factory) as { principal: string; seen: number }[])
      .map((r) => [r.principal, r.seen]));
    return [{ principal: pkey(this.owner), role: "owner" as const }, ...members].map(({ principal, role }) => ({
      id: principal.slice("user:".length), role: role === "user" ? "teammate" as const : role, here: isHere(principal), seen: seen.get(principal) }));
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
        const principal = called(verified.principal);
        this.sessions.set(principal, this.epochs.get(pkey(principal)) ?? 0);
        for (const listener of this.joined) listener(principal);
        return { ...verified, principal };
      },
    };
  }

  /** Member sign-ins that outlive a host restart, for HarnessServer. Only the SHA-256 of each random bearer is
   *  stored, so team.db holds nothing that signs in. Removal deletes a member's; GRANT_IDLE_MS unused ends one. */
  grants() {
    const touched = new Map<string, number>();
    const digest = (bearer: string) => createHash("sha256").update(bearer).digest("hex");
    return {
      save: (bearer: string, p: Principal) => {
        if (!this.isMember(p)) return;
        const now = this.now();
        this.db.query("DELETE FROM member_grants WHERE used_at < ?").run(now - GRANT_IDLE_MS);
        this.db.query("INSERT INTO member_grants (hash, factory, principal, created_at, used_at) VALUES (?, ?, ?, ?, ?)")
          .run(digest(bearer), this.factory, pkey(p), now, now);
      },
      find: (bearer: string): Principal | null => {
        const row = this.db.query("SELECT principal FROM member_grants WHERE hash = ? AND factory = ? AND used_at >= ?")
          .get(digest(bearer), this.factory, this.now() - GRANT_IDLE_MS) as { principal: string } | null;
        if (!row) return null;
        const id = row.principal.slice("user:".length);
        const p: Principal = called({ kind: "user", id });
        this.sessions.set(p, this.epochs.get(row.principal) ?? 0);
        return this.isMember(p) ? p : null;
      },
      used: (bearer: string) => {
        const now = this.now(), hash = digest(bearer);
        if (now - (touched.get(hash) ?? 0) < GRANT_TOUCH_MS) return;
        touched.set(hash, now);
        this.db.query("UPDATE member_grants SET used_at = ? WHERE hash = ? AND factory = ?").run(now, hash, this.factory);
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
    return { pool: (personal) => new TeamPool(this, personal), credentials: this, members: (a) => this.isMember(a),
      engines: (a) => this.enginesFor(a) };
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
    // A Claude sign-in that needs its holder is left out, as the owner's are (claudeSignin/source.ts).
    return rows.filter((r) => r.provider !== "claude" || this.ready(r))
      .map((r) => ({ provider: r.provider, name: SUB_PREFIX + r.id.slice(3), tags: ["subscription"] }));
  }
  /** Why a member with a Claude sign-in has no capacity, when signing in again fixes it. */
  signInAgain(member: Principal): string | undefined {
    const rows = this.db.query("SELECT * FROM member_subscriptions WHERE factory = ? AND member = ? AND provider = 'claude' AND status = 'active' AND enabled = 1")
      .all(this.factory, pkey(member)) as SubRow[];
    return rows.some((r) => this.claudeState(r).reason === "sign_in_again")
      ? `${member.id}'s Claude sign-in has ended, so work they started was not run. They can sign in again in Settings › Accounts.` : undefined;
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
    if (!row || row.provider !== "codex" || row.status !== "active" || !row.enabled || !this.active(row.member)) return;
    if (author && pkey(author) !== row.member) return;
    return this.home("subscriptions", row.id);
  }
  /** The access token and private Claude Code config directory for one turn on a member's own Claude sign-in (task 453).
   *  Only for a turn that member started: an unknown initiator gets nothing. Checked again after a refresh, which may
   *  outlast a removal. */
  async subscriptionClaude(account: Account, initiator?: Principal): Promise<{ token: string; home: string } | undefined> {
    const claude = this.memberClaude;
    if (!claude || !initiator || !account.name.startsWith(SUB_PREFIX)) return;
    const held = () => {
      const row = this.db.query("SELECT * FROM member_subscriptions WHERE id = ? AND factory = ?").get(this.subId(account.name), this.factory) as SubRow | null;
      return row && row.provider === "claude" && row.status === "active" && row.enabled && row.probe_ok &&
        row.member === pkey(initiator) && this.active(row.member) ? row : undefined;
    };
    const row = held();
    if (!row) return;
    let token: string;
    try { token = (await claude.store(row.member).access(signinOf(row))).accessToken; } catch (e) {
      if (e instanceof ClaudeSigninError) return;
      throw e;
    }
    return held() ? { token, home: claude.home(row.member, signinOf(row)) } : undefined;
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
 *    accounts, and the subscriptions the owner connected in Settings.
 *  - A member, or agent work a member started (any depth of delegation): that
 *    member's own active subscriptions, only while they are an active member
 *    and capacity is "team".
 *  - Then, for either, the accounts other people share with the team (task 455).
 *    Without a share that is nothing, and nobody's account serves anyone else.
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
    const held = (own: Account[]) => own.map((a) => ({ ...a, holder: pkey(payer) }));
    if (payer.id !== this.team.owner.id) {
      if (!this.team.isMember(payer))
        throw new InitiatorRefused(`${payer.id} is not an active member of this Factory, so work they started was not run.`);
      if (this.team.settings().capacity !== "team")
        throw new InitiatorRefused(`Member capacity is off in this Factory, so work ${payer.id} started was not run on any account.`);
      const all = [...held(this.team.subscriptionAccounts(payer)), ...await this.team.lentTo(payer, () => this.hosts())];
      if (!all.length)
        throw new InitiatorRefused(this.team.signInAgain(payer) ?? `${payer.id} has no connected subscription available, so work they started was not run.`);
      return all;
    }
    return [...held(await this.hosts()), ...held(this.team.subscriptionAccounts(this.team.owner)), ...await this.team.lentTo(payer, async () => [])];
  }
  /** The owner's own accounts on this host. Subscriptions only: API keys are never selected. */
  private async hosts() {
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
 *  provider's site. Nothing secret is parsed or passed on the command line.
 *  The login is a teammate's unless the caller starts Codex its own way. */
export function codexClient(binary: string, command = memberCodex): LoginClient {
  return {
    async start(home, signal) {
      const proc = Bun.spawn([...command(binary), "login", "--device-auth"], {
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
      const proc = Bun.spawn([...command(binary), "app-server"], {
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
      const m = path.match(/^\/factories\/([^/]+)\/(team|settings|credentials|members|subscriptions|jobs|accounts|usage-signins|mcp)(?:\/([^/]+))?(?:\/([^/]+))?$/);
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
      // Its holder shares it with the team, or stops (task 455), and sees who used it.
      if (area === "accounts" && item && one && method === "PATCH")
        return reply(200, { account: await store.setShared(principal, factory, item, (await body()).shared, local) });
      if (area === "accounts" && item && sub === "uses" && method === "GET")
        return reply(200, { uses: store.accountUses(principal, factory, item, local) });
      if (area === "accounts" && item && one && method === "DELETE") {
        const account = await store.deleteAccount(principal, factory, item, local);
        await store.settled();
        return reply(200, { account });
      }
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
      if (area === "members" && item && one && method === "DELETE") {
        const removed = store.removeMember(principal, factory, item);
        await store.settled();
        return reply(200, removed);
      }
      if (area === "subscriptions" && item === "logins") {
        if (!sub && method === "POST") return reply(202, { login: await store.startLogin(principal, factory, await body()) });
        if (sub && method === "GET") return reply(200, { login: store.loginStatus(principal, factory, sub) });
        if (sub && method === "DELETE") return reply(200, { login: store.cancelLogin(principal, factory, sub) });
      } else if (area === "subscriptions" && item) {
        if (one && method === "PATCH")
          return reply(200, { subscription: store.setSubscriptionEnabled(principal, factory, item, (await body()).enabled) });
        if (one && method === "DELETE") {
          const subscription = store.removeSubscription(principal, factory, item);
          await store.settled();
          return reply(200, { subscription });
        }
        if (sub === "refresh" && method === "POST") return reply(200, { subscription: await store.refreshSubscription(principal, factory, item) });
      }
      // The caller's own MCP servers. Never anyone else's, whatever their role.
      if (area === "mcp") {
        store.checkMember(principal, factory);
        if (!item && method === "GET") return reply(200, { servers: store.mcps.list(principal) });
        if (!item && method === "POST") return reply(201, { server: await store.mcps.add(principal, await body()) });
        if (item && one && method === "DELETE") return reply(200, { server: store.mcps.remove(principal, item) });
      }
      if (area === "jobs" && !item && method === "POST") return store.submitJob(principal, factory, await body());
      // Usage sign-ins (#2137): the owner only, and a member for the steps of their own Claude sign-in (task 453). Anyone
      // else is refused before any body is read, and so is a relayed request for anything but the sign-in itself
      // (task 33: start, progress, code, cancel).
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
      if (error instanceof TeamError || error instanceof McpError) return reply(error.status, { error: error.message, code: error.code });
      // Never echo internal errors. They could include request content.
      return reply(500, { error: "Factory settings unavailable", code: "internal" });
    }
  };
}
