// Factory Settings data, matching backend-lead's task 9 contract.
// Only allowlisted metadata crosses the bridge. Secrets go host-ward once and never return.

export type Role = "owner" | "admin" | "user";
export type Viewer = { principal: string; role: Role };
export type Member = { principal: string; role: Role; status: "active" | "removed" };
export type CredentialStatus = "active" | "withdrawn" | "revoked";
export type Credential = {
  id: string; provider: string; kind: string; label: string; contributor: string;
  enabled: boolean; status: CredentialStatus; usable: boolean; canManage: boolean; reason?: string;
};
// kind (#1147): which limit an observed Claude window is, e.g. five_hour, seven_day, seven_day_opus.
// limitReached (#1294): the provider refused work for this window. usedPercent stays null unless it also measured one.
// runStatus (#2137 @69bdf47, #1828 r32): the provider's own status from a run, on observed windows only (allowed → ok,
// allowed_warning → warning, rejected → limited, which always comes with limitReached). Only these values.
export type RunStatus = "ok" | "warning" | "limited";
const runStatuses: RunStatus[] = ["ok", "warning", "limited"];
export type Window = { name: string; kind?: string; usedPercent: number | null; windowMinutes: number | null; resetsAt: number | null; limitReached?: true; runStatus?: RunStatus };
export type Subscription = {
  id: string; member: string; provider: string; label: string; status: "active" | "unavailable" | "revoked";
  enabled: boolean; mine: boolean; canManage: boolean; plan: string | null; windows: Window[];
  checkedAt: string | null; models: string[];
};
export type Model = { provider: string; id: string; default: boolean; available: boolean; sources: string[] };
export type Agent = { name: string; description: string };
export type Capacity = "personal" | "team" | "pooled";
// Accounts (backend-lead #383). Each account runs its holder's jobs; pool says whether it can now. shared: others' work too.
export type AccountSource = "setup-token" | "device-login" | "codex-login" | "env";
// #489 rev 28, all optional (older hosts omit them). usage is the host's own statement about this source.
export type UsageStatement = "reported" | "not_reported" | "unsupported";
export type CheckCode = "signed_out" | "rate_limited" | "probe_failed" | "permission" | "unsupported";
// detail (#2189, provisional): the host's own sentence for why a check couldn't run, e.g. a custom /usage or a privacy
// setting. Shown as written on a failed check, in place of the code's sentence; never inferred here.
export type LastCheck = { at: number | null; ok: boolean; code?: CheckCode; detail?: string };
export type Account = {
  id: string; provider: string; label: string; holder: string; mine: boolean; source: string;
  state: "connected" | "unavailable"; reason?: string; pool: { eligible: boolean; reason?: string };
  // windows and checkedAt always hold the last good data; a failed check never clears them.
  canDisconnect: boolean; canRefresh: boolean; windows: Window[] | null; checkedAt: number | null;
  // Task 343, optional: this viewer may delete the account from this Mac, and it's the only one its holder's agents can
  // run on. Only from the host, on a local read; older hosts and relayed reads omit both.
  canDelete?: true; lastRunnable?: true;
  // #489, optional: where an env variable was found (name only, never a value), and one next step.
  env?: { where: "file" | "environment"; file?: string; loaded?: boolean }; hint?: string;
  usage?: UsageStatement; lastCheck?: LastCheck; checking?: true; stale?: boolean;
  // #1841, optional: whether the host can read this account's usage on request. Absent on older hosts.
  live?: boolean;
  // #2137/#2442, usage sign-in rows only (owner only): the Claude account that sign-in reads, each part only when the host
  // names it. null today; the host fills it later (#2189). Never shown for any other row.
  account?: { email?: string; plan?: string } | null;
  // Task 455, optional. shared: its holder shares it with the team. canShare: for the holder only, whether they can.
  // shareRefusal: why not. "keychain": Codex keeps the login there. "organization": its plan is one an organization sets up.
  shared?: true; canShare?: boolean; shareRefusal?: "keychain" | "organization";
};
// One turn someone else ran on a shared account. Only its holder ever gets these.
export type AccountUse = { person: string; agent: string; at: number };
// Steps are owner-only host instructions. Only `command` is ever copied.
export type AddStep = { text: string; command?: string };
// usageSignin (#2442 r10/r11): this host lets its owner add usage sign-ins. Only its presence counts, never its value.
// claudeSignin (task 453): this host lets the viewer, a teammate, sign in with their own Claude. Presence only.
export type CanAdd = { claude?: { method: "cli"; hint: string; steps?: AddStep[] }; codex?: { method: "device" }; usageSignin?: true; claudeSignin?: true };
export type Team = {
  status: "ok"; factory: string; viewer: Viewer; capacity: Capacity; revision: number | null;
  members: Member[]; credentials: Credential[]; subscriptions: Subscription[]; models: Model[]; agents: Agent[];
  // null: the host doesn't report accounts (older lm). [] means it reports none. Never holds usage sign-ins.
  accounts: Account[] | null; canAdd: CanAdd;
  // #2442: the owner's usage sign-ins (source "usage-signin"), kept apart from accounts so they're never agent accounts,
  // teammates' accounts or job capacity. Absent or [] for everyone else.
  usageSignins?: Account[];
  // Task 455: engines of the accounts other people share with the viewer now. Absent on older hosts.
  sharedEngines?: string[];
};
// #2137/#2442 usage sign-in progress, as the bridge passes it on. url only while waiting and only on an allowed host;
// badUrl when the host sent a link that isn't allowed (said as an error, never shown as a link). error only when failed.
// localUrl (task 33): the same login's page that returns to Claude Code's listener on the host's own loopback, sent
// only to a request from the host's machine and offered only when this page is served from that machine too.
export type UsageSigninState = "waiting" | "signed_in" | "failed" | "cancelled";
// invalid_code and conflict come from Sign in with Claude (task 38): a code from another sign-in, or another account on Sign in again.
// duplicate: a teammate's own sign-in (task 453) to an account that is already connected in this Factory.
export type UsageSigninFailure = "did_not_start" | "login_failed" | "not_signed_in" | "expired" | "invalid_code" | "conflict" | "duplicate";
// account: signed_in only, the id of the Claude sign-in it made or signed in again (task 38), for focus. ms_…: a teammate's own.
export type UsageSignin = { id: string; label: string; state: UsageSigninState; url?: string; localUrl?: string; badUrl?: true; error?: UsageSigninFailure;
  account?: string };
// A teammate's own remote MCP server (task 317): only its holder ever gets these rows. The host never sends the full
// address or the token.
export type MemberMcp = { id: string; name: string; host: string; hasToken: boolean; tools: number; problem?: string };
export type MemberMcps = { status: "ok"; servers: MemberMcp[] } | { status: "unsupported" };
export type LoginStatus = "pending" | "completed" | "expired" | "cancelled" | "failed" | "duplicate";
export type Login = { id: string; status: LoginStatus; verificationUrl?: string; userCode?: string; expiresAt: number | null };
// Membership comes from the host. "unauthorized" and "unsupported" are host answers, not guesses.
export type TeamState = Team | { status: "unauthorized"; message: string } | { status: "unsupported"; message: string };
export type FactoryRef = { id: string; role: Role };

// Host routes owned by backend-lead (task 9). Change here only.
const base = (factory: string) => "/factories/" + factory;
export const routes = {
  auth: "/auth",
  factories: "/factories",
  // #1867: "open" is the Accounts page's explicit open (?open=1); "passive" is every other read (?passive=1), which
  // starts no usage checks. Older hosts ignore both queries.
  team: (factory: string, read?: "open" | "passive") => base(factory) + "/team" + (read ? "?" + read + "=1" : ""),
  settings: (factory: string) => base(factory) + "/settings",
  member: (factory: string, id: string) => base(factory) + "/members/" + encodeURIComponent(id),
  credentials: (factory: string) => base(factory) + "/credentials",
  credential: (factory: string, id: string) => base(factory) + "/credentials/" + id,
  logins: (factory: string) => base(factory) + "/subscriptions/logins",
  login: (factory: string, id: string) => base(factory) + "/subscriptions/logins/" + id,
  subscription: (factory: string, id: string) => base(factory) + "/subscriptions/" + id,
  refresh: (factory: string, id: string) => base(factory) + "/subscriptions/" + id + "/refresh",
  jobs: (factory: string) => base(factory) + "/jobs",
  mcps: (factory: string) => base(factory) + "/mcp",
  mcp: (factory: string, id: string) => base(factory) + "/mcp/" + id,
  account: (factory: string, id: string) => base(factory) + "/accounts/" + id,
  accountUses: (factory: string, id: string) => base(factory) + "/accounts/" + id + "/uses",
  accountRefresh: (factory: string, id: string) => base(factory) + "/accounts/" + id + "/refresh",
  // #2137 usage sign-ins: owner-only and local; never relayed.
  usageSignins: (factory: string) => base(factory) + "/usage-signins",
  usageSignin: (factory: string, id: string) => base(factory) + "/usage-signins/" + id,
  usageSigninCode: (factory: string, id: string) => base(factory) + "/usage-signins/" + id + "/code",
  usageSigninCancel: (factory: string, id: string) => base(factory) + "/usage-signins/" + id + "/cancel",
};

// Device sign-in pages the adapter will pass to the browser. Anything else is dropped.
export const verificationHosts = ["auth.openai.com", "chatgpt.com"];
// Claude sign-in pages (#2442): https on claude.ai, claude.com or anthropic.com (or a subdomain), default port, no
// credentials in the URL. Anything else is never a link.
const SIGNIN_HOST = /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/;
export function signinUrl(v: unknown) {
  if (typeof v !== "string" || v.length > 4096) return undefined;
  try {
    const url = new URL(v);
    return url.protocol === "https:" && SIGNIN_HOST.test(url.hostname) && !url.port && !url.username && !url.password
      ? url.href : undefined;
  } catch { return undefined; }
}
// task 33: a Claude sign-in page (signinUrl) whose redirect_uri is a loopback listener with a port, as Claude Code's own
// login opens it. Anything else is never offered as the local sign-in link.
// The IPv4 loopback range is a pattern, not a literal address: the hosted bundle's build refuses any literal
// local address in its output (packages/remote/scripts/build-web.mjs).
const loopback = (hostname: string) => hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
export function loopbackSigninUrl(v: unknown) {
  const page = signinUrl(v);
  if (!page) return undefined;
  try {
    const back = new URL(new URL(page).searchParams.get("redirect_uri") ?? "");
    return back.protocol === "http:" && loopback(back.hostname) && back.port && !back.username && !back.password ? page : undefined;
  } catch { return undefined; }
}
// task 33: this page is served from the host's own machine, so a loopback return can reach Claude Code there.
export const pageOnLoopback = (hostname = globalThis.location?.hostname) => !!hostname && loopback(hostname);

// A name for a usage sign-in, as the host accepts it: 1 to 60 characters after trimming, no control characters.
export const signinLabel = (v: unknown) => {
  const s = typeof v === "string" ? v.trim() : "";
  return /^[^\u0000-\u001f\u007f]{1,60}$/.test(s) ? s : undefined;
};
// The code Claude's page shows (#2442 r10): trimmed, then 1 to 2048 printable ASCII characters with no spaces.
export const signinCode = (v: unknown) => {
  const s = typeof v === "string" ? v.trim() : "";
  return /^[\x21-\x7e]{1,2048}$/.test(s) ? s : undefined;
};

// Names for API keys stored by older hosts. Settings can no longer add keys; jobs don't use them.
export const keyKinds: Record<string, string> = { "anthropic-api-key": "Anthropic API key", "openai-api-key": "OpenAI API key" };
// Member IDs, per backend's task 134 contract: a case-preserved username or a lowercase email
// (plus tags kept, + and % allowed), with at most one "user:" prefix. Routes path-encode the ID once.
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EMAIL = /^(?=.{1,254}$)[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const memberName = {
  test(value: string) {
    const id = value.startsWith("user:") ? value.slice(5) : value;
    return USERNAME.test(id) || EMAIL.test(id);
  },
};
// The email form must be lowercase; usernames keep their case.
export const normalizeMember = (value: string) => {
  const id = value.trim();
  return id.includes("@") ? id.toLowerCase() : id;
};

const roles: Role[] = ["owner", "admin", "user"];
const statuses: CredentialStatus[] = ["active", "withdrawn", "revoked"];
const text = (v: unknown, limit = 120) => typeof v === "string" && v.length > 0 && v.length <= limit ? v : undefined;
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
export const safeId = (v: unknown) => {
  const s = text(v, 160);
  return s && /^[A-Za-z0-9_-]+$/.test(s) ? s : undefined;
};
// The host sends principals as "kind:id" strings in payloads and as {kind, id} from POST /auth.
export const principal = (v: unknown) => {
  if (v && typeof v === "object") {
    const p = v as { kind?: unknown; id?: unknown };
    v = typeof p.kind === "string" && typeof p.id === "string" ? p.kind + ":" + p.id : undefined;
  }
  const s = text(v, 270);
  return s && /^[A-Za-z0-9_.:@%+-]+$/.test(s) ? s : undefined;
};
const rows = (v: unknown) => Array.isArray(v) ? (v as unknown[]).slice(0, 500)
  .filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : [];

// Allowlist every field. Unknown fields (secrets, prefixes, hashes, paths) are dropped. Malformed rows are skipped.
export function credential(v: unknown): Credential | undefined {
  if (!v || typeof v !== "object") return;
  const r = v as Record<string, unknown>;
  const id = safeId(r.id), provider = safeId(r.provider), kind = safeId(r.kind), label = text(r.label, 80);
  const contributor = principal(r.contributor);
  if (!id || !provider || !kind || !label || !contributor) return;
  const status = statuses.includes(r.status as CredentialStatus) ? r.status as CredentialStatus : "revoked";
  const reason = safeId(r.reason);
  return { id, provider, kind, label, contributor, enabled: r.enabled === true, status,
    usable: r.usable === true && status === "active", canManage: r.canManage === true && status === "active",
    ...(reason ? { reason } : {}) };
}

export function member(v: unknown): Member | undefined {
  const m = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const p = principal(m.principal);
  return p ? { principal: p, role: roles.includes(m.role as Role) ? m.role as Role : "user",
    status: m.status === "active" ? "active" : "removed" } : undefined;
}

export function subscription(v: unknown): Subscription | undefined {
  if (!v || typeof v !== "object") return;
  const r = v as Record<string, unknown>;
  const id = safeId(r.id), who = principal(r.member), provider = safeId(r.provider), label = text(r.label, 80);
  if (!id || !who || !provider || !label) return;
  // "unavailable" means the host couldn't read the account right now. It still belongs to its holder.
  const status = r.status === "active" || r.status === "unavailable" ? r.status : "revoked";
  return {
    id, member: who, provider, label, status, enabled: r.enabled === true, mine: r.mine === true,
    canManage: r.canManage === true && status !== "revoked", plan: text(r.plan, 40) ?? null,
    windows: windows(r.windows),
    checkedAt: text(r.checkedAt, 40) ?? null,
    models: (Array.isArray(r.models) ? r.models : []).flatMap(m => text(m, 80) ?? []).slice(0, 100),
  };
}

const windows = (v: unknown): Window[] => rows(v).slice(0, 6).map(w => {
  const kind = typeof w.kind === "string" && /^[a-z0-9_]{1,40}$/.test(w.kind) ? w.kind : undefined;
  return { name: text(w.name, 40) ?? "window", ...(kind ? { kind } : {}),
    usedPercent: num(w.usedPercent), windowMinutes: num(w.windowMinutes), resetsAt: num(w.resetsAt),
    ...(w.limitReached === true ? { limitReached: true as const } : {}),
    ...(w.name === "observed" && runStatuses.includes(w.runStatus as RunStatus) ? { runStatus: w.runStatus as RunStatus } : {}) };
});
// ISO string or epoch ms from the host; anything else is unknown.
const instant = (v: unknown) => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

export function account(v: unknown): Account | undefined {
  if (!v || typeof v !== "object") return;
  const r = v as Record<string, unknown>;
  const id = safeId(r.id), provider = safeId(r.provider), label = text(r.label, 80), holder = principal(r.holder);
  const source = safeId(r.source);
  if (!id || !provider || !label || !holder || !source) return;
  const pool = (r.pool && typeof r.pool === "object" ? r.pool : {}) as Record<string, unknown>;
  const reason = safeId(r.reason), poolReason = safeId(pool.reason), hint = text(r.hint, 400);
  const e = (r.env && typeof r.env === "object" ? r.env : null) as Record<string, unknown> | null;
  // Only a dotenv file name is kept: no path, no value.
  const file = typeof e?.file === "string" && /^\.env[A-Za-z0-9._-]{0,40}$/.test(e.file) ? e.file : undefined;
  const env = e?.where === "file" ? { where: "file" as const, ...(file ? { file } : {}), loaded: e.loaded === true }
    : e?.where === "environment" ? { where: "environment" as const } : undefined;
  // #489 rev 28: each field only when the host sends a known value. Absent means an older host.
  // usage is only ever the host's statement string (#1828 r32); windows and checkedAt are top-level.
  const usage = usages.includes(r.usage as UsageStatement) ? r.usage as UsageStatement : undefined;
  const lc = (r.lastCheck && typeof r.lastCheck === "object" ? r.lastCheck : null) as Record<string, unknown> | null;
  // One plain line of host text, only on a failed check.
  const detail = lc?.ok === false && !/[\u0000-\u001f]/.test(String(lc.detail ?? "")) ? text(lc.detail, 160) : undefined;
  const lastCheck: LastCheck | undefined = lc && typeof lc.ok === "boolean" ? { at: instant(lc.at), ok: lc.ok,
    ...(checkCodes.includes(lc.code as CheckCode) ? { code: lc.code as CheckCode } : {}), ...(detail ? { detail } : {}) } : undefined;
  return {
    id, provider, label, holder, mine: r.mine === true, source,
    state: r.state === "connected" ? "connected" : "unavailable", ...(reason ? { reason } : {}),
    // Only an explicit true makes an account eligible, and only ever for its holder.
    pool: { eligible: pool.eligible === true, ...(poolReason ? { reason: poolReason } : {}) },
    canDisconnect: r.canDisconnect === true, canRefresh: r.canRefresh === true,
    ...(r.canDelete === true ? { canDelete: true as const, ...(r.lastRunnable === true ? { lastRunnable: true as const } : {}) } : {}),
    windows: Array.isArray(r.windows) ? windows(r.windows) : null, checkedAt: instant(r.checkedAt),
    ...(env ? { env } : {}), ...(hint ? { hint } : {}),
    ...(usage ? { usage } : {}), ...(lastCheck ? { lastCheck } : {}),
    ...(r.checking === true ? { checking: true as const } : {}), ...(typeof r.stale === "boolean" ? { stale: r.stale } : {}),
    ...(typeof r.live === "boolean" ? { live: r.live } : {}),
    ...(source === "usage-signin" || source === "claude-signin" ? { account: signedInAs(r.account) } : {}),
    ...(r.shared === true ? { shared: true as const } : {}), ...(typeof r.canShare === "boolean" ? { canShare: r.canShare } : {}),
    ...(r.shareRefusal === "keychain" || r.shareRefusal === "organization" ? { shareRefusal: r.shareRefusal } : {}),
  };
}
export function accountUses(v: unknown): AccountUse[] {
  const r = (v && typeof v === "object" ? v : {}) as { uses?: unknown };
  return rows(r.uses).flatMap(u => {
    const person = principal(u.person), agent = text(u.agent, 80), at = instant(u.at);
    return person && agent && at !== null ? [{ person, agent, at }] : [];
  });
}
// A usage sign-in's Claude account: an email and a plan name, each only when the host sends a plain one.
function signedInAs(v: unknown): Account["account"] {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const email = typeof r.email === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(r.email) ? r.email : undefined;
  const plan = typeof r.plan === "string" && /^[^\u0000-\u001f\u007f]{1,40}$/.test(r.plan) ? r.plan : undefined;
  return email || plan ? { ...(email ? { email } : {}), ...(plan ? { plan } : {}) } : null;
}

const signinStates: UsageSigninState[] = ["waiting", "signed_in", "failed", "cancelled"];
const signinFailures: UsageSigninFailure[] = ["did_not_start", "login_failed", "not_signed_in", "expired", "invalid_code", "conflict", "duplicate"];
// One usage sign-in's progress, allowlisted. Runs in the bridge on the host's reply and again in the browser, so it
// also accepts its own output (badUrl). A url outside the sign-in hosts becomes badUrl and is never passed on.
export function usageSignin(v: unknown): UsageSignin | undefined {
  if (!v || typeof v !== "object") return;
  const r = v as Record<string, unknown>;
  const id = safeId(r.id), label = text(r.label, 60);
  if (!id || !label || !signinStates.includes(r.state as UsageSigninState)) return;
  const state = r.state as UsageSigninState;
  const url = state === "waiting" ? signinUrl(r.url) : undefined;
  const bad = state === "waiting" && !url && (r.url !== undefined || r.badUrl === true);
  // Only alongside a code page, which every browser can use: the loopback page is an extra for this machine.
  const localUrl = url ? loopbackSigninUrl(r.localUrl) : undefined;
  const error = state === "failed" && signinFailures.includes(r.error as UsageSigninFailure) ? r.error as UsageSigninFailure : undefined;
  const account = state === "signed_in" && typeof r.account === "string" && /^(?:signin-|ms_)[0-9a-f]{16}$/.test(r.account) ? r.account : undefined;
  return { id, label, state, ...(url ? { url } : {}), ...(localUrl ? { localUrl } : {}), ...(bad ? { badUrl: true as const } : {}),
    ...(error ? { error } : {}), ...(account ? { account } : {}) };
}
const usages: UsageStatement[] = ["reported", "not_reported", "unsupported"];
const checkCodes: CheckCode[] = ["signed_out", "rate_limited", "probe_failed", "permission", "unsupported"];

function canAdd(v: unknown): CanAdd {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, Record<string, unknown> | undefined>;
  const out: CanAdd = {};
  const hint = text(r.claude?.hint, 200);
  // Steps are plain text plus an optional command. Nothing else from the host is kept.
  const steps = rows(r.claude?.steps).slice(0, 12).flatMap(s => {
    const t = text(s.text, 400), command = text(s.command, 400);
    return t ? [{ text: t, ...(command ? { command } : {}) }] : [];
  });
  if (r.claude?.method === "cli" && (hint || steps.length))
    out.claude = { method: "cli", hint: hint ?? "", ...(steps.length ? { steps } : {}) };
  if (r.codex?.method === "device") out.codex = { method: "device" };
  // Presence only (#2442 r11): the value is not read.
  if (r.usageSignin && typeof r.usageSignin === "object") out.usageSignin = true;
  if (r.claudeSignin && typeof r.claudeSignin === "object") out.claudeSignin = true;
  return out;
}

export function team(v: unknown): Team {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const viewer = (r.viewer ?? {}) as Record<string, unknown>;
  const settings = (r.settings ?? {}) as Record<string, unknown>;
  const capacity = ["personal", "team", "pooled"].includes(settings.capacity as string) ? settings.capacity as Capacity : "personal";
  const all = Array.isArray(r.accounts) ? rows(r.accounts).flatMap(a => account(a) ?? []) : null;
  return {
    status: "ok", factory: safeId(r.factory) ?? "",
    viewer: { principal: principal(viewer.principal) ?? "", role: roles.includes(viewer.role as Role) ? viewer.role as Role : "user" },
    capacity, revision: Number.isSafeInteger(settings.revision) ? settings.revision as number : null,
    members: rows(r.members).flatMap(m => member(m) ?? []),
    credentials: rows(r.credentials).flatMap(c => credential(c) ?? []),
    subscriptions: rows(r.subscriptions).flatMap(c => subscription(c) ?? []),
    models: rows(r.models).flatMap(m => {
      const provider = safeId(m.provider), id = text(m.id, 80);
      return provider && id ? [{ provider, id, default: m.default === true, available: m.available === true,
        sources: (Array.isArray(m.sources) ? m.sources : []).flatMap(s => safeId(s) ?? []).slice(0, 50) }] : [];
    }),
    // #2442: usage sign-ins (#2137, source "usage-signin") never join accounts, so agent groups, Teammates and team jobs
    // never see them. They're listed apart, for the owner's own group on Accounts.
    accounts: all ? all.filter(a => a.source !== "usage-signin") : null,
    usageSignins: all ? all.filter(a => a.source === "usage-signin") : [],
    ...(Array.isArray(r.sharedEngines) ? { sharedEngines: r.sharedEngines.flatMap(e => safeId(e) ?? []).slice(0, 10) } : {}),
    canAdd: canAdd(r.canAdd),
    agents: rows(r.agents).flatMap(a => {
      const name = text(a.name, 40);
      return name && /^[a-z][a-z0-9-]*$/.test(name) ? [{ name, description: text(a.description, 400) ?? "" }] : [];
    }),
  };
}

export function factories(v: unknown): FactoryRef[] {
  return rows((v as { factories?: unknown } | null)?.factories).flatMap(f => {
    const id = safeId(f.id);
    return id ? [{ id, role: roles.includes(f.role as Role) ? f.role as Role : "user" }] : [];
  });
}

// A code and link appear only while pending, and only for an allowlisted https sign-in page.
export function login(v: unknown): Login | undefined {
  const r = ((v as { login?: unknown } | null)?.login ?? null) as Record<string, unknown> | null;
  const id = safeId(r?.id);
  const statuses: LoginStatus[] = ["pending", "completed", "expired", "cancelled", "failed", "duplicate"];
  if (!r || !id || !statuses.includes(r.status as LoginStatus)) return;
  const out: Login = { id, status: r.status as LoginStatus, expiresAt: num(r.expiresAt) };
  if (out.status !== "pending") return out;
  try {
    const url = new URL(String(r.verificationUrl));
    if (url.protocol === "https:" && verificationHosts.includes(url.hostname) && !url.username && !url.password)
      out.verificationUrl = url.href;
  } catch { /* drop */ }
  if (typeof r.userCode === "string" && /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?$/.test(r.userCode)) out.userCode = r.userCode;
  return out;
}

export function usageText(w: Window, now = Date.now()) {
  const span = w.windowMinutes === 300 ? "5-hour" : w.windowMinutes === 10080 ? "Weekly"
    : w.windowMinutes ? (w.windowMinutes >= 1440 ? Math.round(w.windowMinutes / 1440) + "-day" : Math.round(w.windowMinutes / 60) + "-hour") : w.name;
  const used = w.usedPercent === null ? "usage unavailable" : Math.round(w.usedPercent) + "% used";
  const reset = w.resetsAt && w.resetsAt > now ? " · resets in " + duration(w.resetsAt - now) : w.resetsAt === null ? " · reset unavailable" : "";
  return span + " · " + used + reset;
}

export function duration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 90) return minutes + " min";
  const hours = Math.round(minutes / 60);
  return hours < 48 ? hours + " h" : Math.round(hours / 24) + " days";
}

export function displayName(p: string, viewer: Viewer) {
  return p === viewer.principal ? "You" : p.replace(/^user:/, "");
}

export function credentialState(c: Credential) {
  if (c.status === "withdrawn") return "Withdrawn";
  if (c.status === "revoked") return "Revoked by an admin";
  if (!c.enabled) return "Paused";
  // Hosts with accounts mark every key unusable with a reason: jobs no longer use API keys.
  if (c.reason) return reasonLabel(c.reason);
  if (!c.usable) return "Not counting · contributor is no longer a member";
  return "Available to Factory jobs";
}

// --- Account wording (#383 contract, docs/factory-team.md "Accounts in Settings"). ---
// Reason codes are provisional: known ones read as short words, anything else as "Unavailable".
export const sourceLabel = (s: string) => ({
  "setup-token": "Claude Code setup token", "device-login": "Codex sign-in",
  "codex-login": "Codex CLI login on the host", env: "Environment variable on the host",
  "claude-code-login": "Claude Code sign-in on this host", "usage-signin": "Claude usage sign-in on this Mac",
  "claude-signin": "Sign in with Claude, kept on this Mac",
} as Record<string, string>)[s] ?? "Other source";
// A sign-in a person made for their own work (Codex or, task 453, Claude), listed with its holder. The holder can turn it
// off and on and delete it anywhere they can open Settings.
export const personal = (a: Account) => /^ms_[0-9a-f]+$/.test(a.id);
export const accountSource = (a: Account) => a.source === "claude-signin" && personal(a) ? "Sign in with Claude, kept on the owner's Mac" : sourceLabel(a.source);
// Rows agents never use (env variables, Claude Code's own host sign-in). Owner-only at the host.
export const notUsed = (a: Account) => a.reason === "not_used_by_agents" || a.pool.reason === "not_used_by_agents";
export function envBadge(a: Account) {
  if (a.source !== "env") return "Not used by agents";
  if (a.env?.where === "environment") return "Exported";
  if (a.env?.where === "file") return a.env.loaded ? "From .env (loaded)" : "In .env only";
  return "Environment variable";
}
const reasons: Record<string, string> = {
  missing_secret: "Token missing on the host", signed_out: "Signed out", probe_failed: "Couldn't check this account",
  not_checked: "Not checked yet", duplicate: "Same account as another row", disabled: "Turned off", removed: "Holder removed",
  not_used_by_agents: "Not used by agents", managed_on_host: "Managed on the host", unavailable: "Account unavailable",
  capacity_not_team: "Team jobs are off in this Factory", usage_only: "Usage only",
  sign_in_again: "Login ended", refresh_failing: "Can't refresh right now",
  api_keys_not_used: "Not used: Factory jobs run on connected accounts", subscriptions_only: "Factory jobs run on connected accounts only, so API keys can't be added",
};
export const reasonLabel = (code: string) => reasons[code] ?? "Unavailable";
export const providerLabel = (p: string) => p === "claude" ? "Claude Code" : p === "codex" ? "Codex" : "Other provider";

// One line per window, never summed across windows or accounts. 0 stays 0; null is unavailable.
export function windowText(w: Window, now = Date.now()) {
  const used = w.usedPercent === null ? (w.limitReached ? "limit reached" : "Usage unavailable")
    : Math.round(w.usedPercent) + "% used" + (w.limitReached ? " · limit reached" : "");
  const reset = w.resetsAt && w.resetsAt > now ? " · resets in " + duration(w.resetsAt - now) : "";
  if (w.name === "observed") return w.usedPercent === null && !w.limitReached ? "Usage not reported yet" : "Last seen in a run: " + used + reset;
  const span = w.windowMinutes === 300 ? "5-hour" : w.windowMinutes === 10080 ? "Weekly"
    : w.windowMinutes ? w.windowMinutes + "-minute" : w.name;
  return span + " · " + used + reset;
}
export function accountUsage(a: Account, now = Date.now()): string[] {
  if (a.source === "env" || notUsed(a)) return [];
  // Claude setup tokens report usage only after a real run hits a signal; Codex is checked on refresh.
  if (a.windows === null) return [a.source === "setup-token" ? "Usage not reported yet" : "Usage not checked yet"];
  return a.windows.length ? a.windows.map(w => windowText(w, now)) : ["Usage unavailable"];
}
export function checkedText(at: number | null, now = Date.now()) {
  if (at === null) return "Not checked yet";
  return now - at < 60000 ? "Checked just now" : "Checked " + duration(now - at) + " ago";
}
// Exactly the host's pool flag: eligible means it serves its holder's jobs now. Whether it is shared is a.shared.
export function poolText(a: Account) {
  return a.pool.eligible ? "Used for this Factory's jobs" : "Not used for jobs" + (a.pool.reason ? ": " + reasonLabel(a.pool.reason).toLowerCase() : "");
}
// Why a row of yours has no Disconnect: host and .env accounts are managed on the host.
export function keepReason(a: Account) {
  if (a.canDisconnect || !a.mine) return "";
  return a.source === "env" || a.source === "setup-token" || a.source === "codex-login" || a.reason === "managed_on_host"
    ? "Managed on the host" : "";
}

// What Delete does to this account, for its confirmation (task 343). The title names the account.
export function deleteText(a: Account): string {
  const what = a.source === "env"
    ? "LM will ignore the " + a.label + " variable in every project on this Mac. LM can't unset it, so to remove it completely, also delete it "
      + (a.env?.file ? "from " + a.env.file + " in this project." : "where you set it, such as your shell profile.")
    : a.source === "codex-login" ? "Agents stop using the Codex CLI's login on this Mac. The CLI stays signed in. To use it here again, run lm accounts add codex codex-local."
    : a.source === "claude-signin" && personal(a) ? "LM deletes this Claude login from the owner's Mac. " + (a.mine ? "Your" : "Its holder's") + " messages stop using it."
    : a.source === "claude-signin" ? "LM deletes this Claude sign-in from this Mac. Agents here and on your SSH machines stop using it."
    : a.source === "usage-signin" ? "LM signs this usage sign-in out on this Mac and deletes it. Its usage stops showing here."
    : a.source === "setup-token" ? "LM deletes this setup token from this Mac, and agents stop using it."
    : "LM deletes this sign-in from this Mac, and " + (a.mine ? "your" : "its holder's") + " jobs stop using it.";
  return what + (a.lastRunnable ? " This is the last account " + (a.mine ? "your" : "their") + " agents can run on, so they stop until another one is connected." : "");
}

// --- Accounts tab (#1124): remaining capacity per window, as the host reports it. ---
// Never summed across windows or accounts. A missing percentage is never shown as 0% or 100%.
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

function spanLabel(w: Window) {
  const m = w.windowMinutes;
  if (m === 300) return "5-hour";
  if (m === 10080) return "This week";
  if (m && m % 1440 === 0) return m / 1440 + "-day";
  if (m && m % 60 === 0) return m / 60 + "-hour";
  if (m) return m + "-minute";
  return w.name === "observed" ? "Last run" : w.name;
}
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
// The host's kind names the limit: five_hour, seven_day, seven_day_<model>.
function kindLabel(kind: string) {
  if (kind === "five_hour") return "5-hour";
  if (kind === "seven_day") return "This week";
  const model = /^seven_day_([a-z0-9_]+)$/.exec(kind)?.[1];
  return model ? "This week · " + capital(model.replace(/_/g, " ")) : undefined;
}
// Window names for one account. Without a kind, two windows with the same span keep apart by the
// host's own name, so a per-model limit never reads as a second copy of the weekly one.
// A kind this UI doesn't know, with no span (#1841: the host passes Claude's other plan rows through raw), reads as
// the kind itself, so two such rows never both say the host's shared name ("plan").
export function windowLabels(ws: Window[]) {
  const base = ws.map(w => (w.kind && (kindLabel(w.kind) ?? (w.windowMinutes ? undefined : capital(w.kind.replace(/_/g, " "))))) || spanLabel(w));
  return ws.map((w, i) => {
    if (w.kind || base.indexOf(base[i]) === base.lastIndexOf(base[i])) return base[i];
    const extra = w.name.replace(/[_-]+/g, " ").trim();
    return extra && extra !== base[i] ? base[i] + " · " + extra : base[i];
  });
}
// Stable React keys: kind, then name, then position. Several observed windows share a name.
export const windowKey = (w: Window, i: number) => w.kind ?? w.name + "#" + i;
// Remaining = 100 − usedPercent. Exactly 0 used is 100 left and exactly 100 used is 0 left;
// anything in between never rounds to a full or empty bar.
export function remaining(w: Window): number | null {
  if (w.usedPercent === null) return null;
  if (w.usedPercent <= 0) return 100;
  if (w.usedPercent >= 100) return 0;
  return Math.min(99, Math.max(1, Math.round(100 - w.usedPercent)));
}
// The viewer's own time zone. Tests pin it with TZ.
const parts = (at: number, opts: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(new Intl.DateTimeFormat("en-GB", { ...opts, hourCycle: "h23" }).formatToParts(at)
    .map(p => [p.type, p.value])) as Record<string, string>;
// Local day and time of the next reset: "Resets 14:30" within 24h, "Resets Mon 09:00" within a week.
export function resetLabel(resetsAt: number | null, now = Date.now()) {
  if (resetsAt === null || resetsAt <= now) return "";
  const p = parts(resetsAt, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const time = p.hour + ":" + p.minute;
  if (resetsAt - now < DAY) return "Resets " + time;
  if (resetsAt - now < 7 * DAY) return "Resets " + p.weekday + " " + time;
  return "Resets " + p.day + " " + p.month + " " + time;
}
// Where "now" sits inside the window, from time alone (never from usage). Only when the host gives
// both the window length and its reset, and now falls inside that window.
export function timeMarker(w: Window, now = Date.now()): { at: number; caption: string } | null {
  if (!w.windowMinutes || w.resetsAt === null) return null;
  const length = w.windowMinutes * MIN, start = w.resetsAt - length;
  if (now < start || now > w.resetsAt) return null;
  const elapsed = now - start;
  const unit = w.windowMinutes % 1440 === 0 ? { ms: DAY, name: "day" } : w.windowMinutes % 60 === 0 ? { ms: HOUR, name: "hour" } : null;
  if (!unit) return null;
  const total = length / unit.ms;
  return { at: elapsed / length, caption: "Now: " + unit.name + " " + Math.min(total, Math.floor(elapsed / unit.ms) + 1) + " of " + total };
}
// The meter's full sentence, for aria-valuetext.
export function windowSentence(label: string, w: Window, now = Date.now()) {
  const left = remaining(w), reset = resetLabel(w.resetsAt, now);
  const value = left === null ? unmeasuredWords[unmeasured(w)].toLowerCase() : left + "% left" + (w.limitReached ? ", limited" : "");
  return label + ": " + value + (reset ? ", " + reset.replace(/^Resets/, "resets") : "");
}
// #1867 r8: a window with no number says only what the host said: limitReached, then an explicit runStatus, else
// "Usage not reported". A missing number is never "OK", and nothing is inferred from the reset or the age.
export type Unmeasured = RunStatus | "missing";
export const unmeasured = (w: Window): Unmeasured => w.limitReached ? "limited" : w.runStatus ?? "missing";
export const unmeasuredWords: Record<Unmeasured, string> = { limited: "Limited", warning: "Near limit", ok: "OK", missing: "Usage not reported" };
export function ago(at: number, now = Date.now()) {
  const ms = Math.max(0, now - at);
  if (ms < MIN) return "just now";
  if (ms < HOUR) return Math.floor(ms / MIN) + "m ago";
  if (ms < 48 * HOUR) return Math.floor(ms / HOUR) + "h ago";
  return Math.floor(ms / DAY) + "d ago";
}
// Freshness is the host's call: only its own stale flag, never a client clock rule.
export const isStale = (a: Account) => a.stale === true;
// lastCheck when the host sends it; otherwise the account's own reason (older hosts).
export const checkFailed = (a: Account) => a.lastCheck ? !a.lastCheck.ok : a.reason === "probe_failed";
// Claude setup-token windows come from runs, not checks. Their freshness says "as of last run".
export const runObserved = (a: Account) => a.source === "setup-token" || !!a.windows?.some(w => w.name === "observed");
// The host's usage statement, or what an older host's fields mean.
export function usageStatement(a: Account): UsageStatement | undefined {
  if (a.usage) return a.usage;
  if (a.windows?.length) return "reported";
  return a.windows === null && a.source === "setup-token" ? "not_reported" : undefined;
}
// Typed codes only. A provider's own message is never shown.
const failedAs: Record<CheckCode, string> = { signed_out: "found it signed out", rate_limited: "was rate limited",
  probe_failed: "failed", permission: "was refused", unsupported: "isn't supported for this account" };
const failedShort: Record<CheckCode, string> = { signed_out: "signed out", rate_limited: "rate limited",
  probe_failed: "", permission: "refused", unsupported: "not supported for this account" };
// A usage sign-in (#2442 r27): when its host can't read the usage it says only that, on this Mac (no Agent SDK, an older
// Claude Code), never that the account is why. Its rows say exactly that, and a failed check's own detail verbatim.
// Agent account rows keep their wording.
export const SIGNIN_UNREADABLE = "This Mac can't read usage for this sign-in.";
const signinFailedAs: Record<CheckCode, string> = { ...failedAs, unsupported: "couldn't read on this Mac" };
const signinFailedShort: Record<CheckCode, string> = { ...failedShort, unsupported: "couldn't read on this Mac" };
export const lastCheckText = (c: LastCheck, now = Date.now(), signin = false) => {
  const short = signin ? signinFailedShort : failedShort;
  const failed = signin && c.detail ? "Failed: " + c.detail : "Failed" + (c.code && short[c.code] ? " (" + short[c.code] + ")" : "");
  return (c.ok ? "Succeeded" : failed) + (c.at !== null ? " · " + ago(c.at, now) : "");
};

export type UsageView = {
  windows: Window[];          // the windows the host reports, in its order
  empty?: string;             // the one message when there are none
  note?: string;              // muted freshness or progress on the account line
  action?: "check" | "retry"; // inline action, only when the account can be refreshed now
  statement?: string;         // a standing fact above the windows (live usage unavailable)
  checking: boolean;          // a check is running and being followed
  stalled: boolean;           // the host still says checking, but this view stopped following it
  stale: boolean;
};
export const LIVE_UNAVAILABLE = "Live usage isn't available for this account";
// Exactly one usage state per account. busy: this browser's own pending check.
// stalled: the checking loop gave up; the row keeps its data and says the check is still running.
// opened (#1841): when this visit's open read went out. With it, windows say whether they're fresh (a good
// check at or after the open) or last-known ("As of <age>"). Without it (no open), the notes are as before.
export function usageView(a: Account, now = Date.now(), opts: { busy?: boolean; stalled?: boolean; opened?: number | null } = {}): UsageView {
  const stalled = !opts.busy && !!opts.stalled && a.checking === true;
  const checking = !!opts.busy || (a.checking === true && !stalled);
  const stale = isStale(a), failed = !checking && !stalled && checkFailed(a);
  const code = a.lastCheck?.code, detail = a.lastCheck?.ok === false ? a.lastCheck.detail : undefined;
  const signin = a.source === "usage-signin";
  if (a.usage === "unsupported") return { windows: [], empty: signin ? SIGNIN_UNREADABLE : "Usage isn't reported for this account",
    checking: false, stalled: false, stale: false };
  // Only the windows the host reports. Expiry is the host's call; nothing is hidden or computed here.
  const windows = a.windows ?? [];
  const can = a.canRefresh && !checking;
  // live:false (the host says it can't read this account on request) is said once, as a standing statement; the row
  // keeps its one usage state below, so nothing reported still reads as nothing reported.
  const unavailable = a.live === false;
  const view = (more: Partial<UsageView>): UsageView => ({ windows, checking, stalled, stale,
    ...(unavailable ? { statement: signin ? SIGNIN_UNREADABLE : LIVE_UNAVAILABLE } : {}), ...more });
  if (windows.length) {
    const age = a.checkedAt !== null ? ago(a.checkedAt, now) : "";
    // Fresh: the latest good check is from this visit (lastCheck when the host sends it, else checkedAt).
    const checked = a.lastCheck?.ok ? a.lastCheck.at : a.lastCheck ? null : a.checkedAt;
    const opened = opts.opened ?? null;
    const note = checking ? "Checking…" : stalled ? "Check still running"
      : failed ? (age ? "Checked " + age + " · " : "") + (detail ?? (age ? "latest check " : "Latest check ") + (signin ? signinFailedAs : failedAs)[code ?? "probe_failed"])
      : runObserved(a) ? (age ? "Last run " + age : undefined)
      : unavailable ? (age ? "Last reported " + age : undefined)
      : opened !== null && checked !== null && checked >= opened ? checkedText(checked, now)
      : opened !== null && age ? "As of " + age
      : stale && age ? "Checked " + age : undefined;
    return view({ note, ...(failed && can ? { action: "retry" as const } : {}) });
  }
  if (checking) return view({ empty: "Checking…" });
  if (stalled) return view({ empty: "Check still running" });
  if (failed) return view({ empty: detail ?? (signin && code === "unsupported" ? "Couldn't read usage on this Mac"
    : "Couldn't check usage" + (code && failedShort[code] ? ": " + failedShort[code] : "")), ...(can ? { action: "retry" as const } : {}) });
  // live:false and no reason from the host (r11): "Usage not reported", with the last report's age when there is one,
  // and no Check now, since the host can't read it on request. A host reason (unsupported, a failed check) is said above.
  if (unavailable) return view({ empty: "Usage not reported",
    ...(a.checkedAt !== null ? { note: (runObserved(a) ? "Last run " : "Last reported ") + ago(a.checkedAt, now) } : {}) });
  const said = a.usage;
  if (said === "not_reported") return a.windows === null && a.canRefresh && !a.lastCheck
    ? view({ empty: "Not checked yet", ...(can ? { action: "check" as const } : {}) }) : view({ empty: "No usage reported yet" });
  // "reported" with nothing to show, or an older host's empty list.
  if (said === "reported" || a.windows !== null) return view({ empty: "Usage unavailable" });
  // Older hosts: Claude setup tokens can't be checked on request, so promise nothing.
  if (runObserved(a)) return view({ empty: "No usage reported yet" });
  return view({ empty: "Not checked yet", ...(can ? { action: "check" as const } : {}) });
}

// While any row says checking, re-read the team every 2s, one request at a time, at most 15 times.
// fetch() is called only from the timer, and the next timer starts only when a fresh read arrives
// (update), so reads never overlap. stop() ends it for good (unmount or a Factory change).
export const CHECK_POLL_MS = 2000, CHECK_POLL_MAX = 15;
type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (id: unknown) => void };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id as ReturnType<typeof setTimeout>) };
export function checkingLoop(fetch: () => void, timers: Timers = realTimers) {
  let attempts = 0, timer: unknown = null, stopped = false;
  const cancel = () => { if (timer !== null) timers.clear(timer); timer = null; };
  return {
    // Call with every fresh team read. Returns true once the loop has given up on this run.
    update(checking: boolean) {
      cancel();
      if (stopped) return false;
      if (!checking) { attempts = 0; return false; }
      if (attempts >= CHECK_POLL_MAX) return true;
      timer = timers.set(() => { timer = null; if (stopped) return; attempts++; fetch(); }, CHECK_POLL_MS);
      return false;
    },
    // A Refresh the person asked for joins the loop with a fresh budget.
    restart() { attempts = 0; },
    stop() { stopped = true; cancel(); },
    get attempts() { return attempts; },
  };
}

export function memberMcp(v: unknown): MemberMcp | undefined {
  const r = v as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(r.id) || typeof r.name !== "string" || typeof r.host !== "string") return undefined;
  return { id: r.id, name: r.name.slice(0, 40), host: r.host.slice(0, 260), hasToken: r.hasToken === true,
    tools: Number.isSafeInteger(r.tools) ? r.tools as number : 0,
    ...(typeof r.problem === "string" && r.problem ? { problem: r.problem.slice(0, 400) } : {}) };
}
export function memberMcps(v: unknown): MemberMcps {
  const list = (v as { servers?: unknown } | null)?.servers;
  return Array.isArray(list) ? { status: "ok", servers: list.flatMap(r => memberMcp(r) ?? []) } : { status: "unsupported" };
}
