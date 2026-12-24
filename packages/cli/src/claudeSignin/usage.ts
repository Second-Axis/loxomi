// Plan usage of LM's own Claude sign-ins (task 186), read where Claude Code's
// /usage reads it: GET <usageUrl> (api.anthropic.com/api/oauth/usage) with the
// sign-in's access token as a Bearer and the `anthropic-beta: oauth-2025-04-20`
// header. The installed Claude Code (2.1.357) holds those strings
// ("/api/oauth/usage", "fetchUtilization", "oauth-2025-04-20"), and the pinned
// Agent SDK (sdk.d.ts) documents the body. It has top-level windows
// (five_hour, seven_day, seven_day_opus, seven_day_sonnet, ... each
// { utilization, resets_at } or null; SDKControlGetUsageResponse.rate_limits
// "from the claude.ai usage endpoint") and the server's own rows, limits[]
// ({ kind, group, percent, resets_at, scope, severity, is_active };
// SDKUsageReport.rate_limits.limits, "the usage endpoint's limits[]"). The
// endpoint needs the user:profile scope (rate_limits_available is "False when
// ... missing profile scope"). LM's own grant has it; a setup token doesn't.
//
// One poll per sign-in per SIGNIN_USAGE_EVERY_MS across every LM host on this
// Mac. Each host's refresher tick calls pollDue(). A poll runs only under a
// try-lock on <root>/<id>.usage.lock, and only when the shared record
// <root>/<id>.usage.json is older than the interval. A host that finds the lock
// held skips the sign-in until its next tick. The record holds windows, times
// and a typed outcome only: never a token, an email or the provider's text.
// The token comes from the broker (store.access), which refreshes under its
// own lock, so a usage read never sends a refresh token.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
// Types only: hostAccounts and teamCredentials import accounts.ts, which imports this module's store.
import type { CheckCode, LastCheck } from "../hostAccounts";
import type { UsageWindow } from "../teamCredentials";
import { ClaudeSigninError, SIGNIN_ACCOUNT } from "./contract";
import { withLock } from "./lock";
import type { ClaudeSignins } from "./store";

/** Claude Code's usage endpoint. Tests point ClaudeOAuthClient.usageUrl at a fake. */
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
/** How often each sign-in's usage is read, across every host on this Mac. */
export const SIGNIN_USAGE_EVERY_MS = 5 * 60_000;
/** Accounts opened: a record older than this is read again (hostAccounts OPEN_FRESH_MS). */
export const SIGNIN_USAGE_OPEN_FRESH_MS = 120_000;
export const USAGE_REQUEST_TIMEOUT_MS = 15_000;
/** The owner's nonessential-traffic switches (usageSigninRead PRIVACY_ENV). Set on the host: no read. */
const PRIVACY_ENV = ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_NONESSENTIAL_TRAFFIC"] as const;
/** hostAccounts CHECK_DETAILS.privacy, the fixed sentence for that case. */
const PRIVACY: NonNullable<LastCheck["detail"]> = "Your privacy setting turns off usage reads.";
const MAX_BODY = 256 * 1024;
const MAX_WINDOWS = 16;
const MAX_RETRY_AFTER_MS = 3600_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const percent = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null;
const time = (v: unknown) => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};
/** A model's display name as a window kind suffix: "Opus 4" → "opus_4". */
const slug = (v: string) => v.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

/** The top-level windows Claude Code's panel shows, in its order, with their length. */
const TOP: [string, number][] = [["five_hour", 300], ["seven_day", 10080], ["seven_day_opus", 10080], ["seven_day_sonnet", 10080]];

/**
 * The plan windows in one usage body, or undefined when it isn't one. The server's
 * limits[] rows come first when there are any: session → five_hour,
 * weekly_all → seven_day, weekly_scoped for a model → seven_day_<model>, and
 * any other kind passes through with no length. Without rows, the top-level
 * windows are used. A row or window with no percent isn't shown, as in Claude
 * Code's panel. extra_usage (credit spend) is not a quota and never becomes a
 * window. A body with neither is "checked, nothing reported" ([]) when it is
 * an object that names any of them, and not a usage body otherwise. Pure.
 */
export function oauthUsageWindows(body: unknown): UsageWindow[] | undefined {
  if (!isObj(body)) return undefined;
  const out: UsageWindow[] = [];
  const seen = new Set<string>();
  const add = (kind: string, usedPercent: number | null, windowMinutes: number | null, resetsAt: number | null) => {
    if (usedPercent === null || seen.has(kind) || out.length >= MAX_WINDOWS) return;
    seen.add(kind);
    out.push({ name: "plan", kind, usedPercent, windowMinutes, resetsAt, ...(usedPercent >= 100 ? { limitReached: true as const } : {}) });
  };
  const rows = Array.isArray(body.limits) ? body.limits.filter(isObj) : [];
  for (const row of rows) {
    if (typeof row.kind !== "string" || !row.kind) continue;
    const model = isObj(row.scope) && isObj(row.scope.model) && typeof row.scope.model.display_name === "string" ? slug(row.scope.model.display_name) : "";
    const [kind, minutes]: [string, number | null] = row.kind === "session" ? ["five_hour", 300]
      : row.kind === "weekly_all" ? ["seven_day", 10080]
      : row.kind === "weekly_scoped" && model ? ["seven_day_" + model, 10080]
      : [slug(row.kind), null];
    if (kind) add(kind, percent(row.percent), minutes, time(row.resets_at));
  }
  if (rows.length) return out;
  let named = Array.isArray(body.limits);
  for (const [field, minutes] of TOP) {
    if (field in body) named = true;
    const w = body[field];
    if (isObj(w)) add(field, percent(w.utilization), minutes, time(w.resets_at));
  }
  return named ? out : undefined;
}

/** What one read found. ok with windows, or a typed failure; "gone" when the sign-in no longer exists. */
type Outcome = { ok: true; windows: UsageWindow[] } | { ok: false; code: CheckCode; detail?: LastCheck["detail"]; retryAfterMs?: number } | "gone";

interface UsageRecord {
  version: 1;
  id: string;
  /** The last good windows. A failed read keeps them. */
  windows: UsageWindow[] | null;
  /** ISO 8601: when `windows` were read. */
  checkedAt: string | null;
  lastCheck: LastCheck;
  /** Epoch ms of the last read, good or not. */
  polledAt: number;
  /** No read before this (rate limited). */
  retryAt?: number;
}

/** One sign-in's usage as Settings shows it. */
export type SigninUsageView = { windows: UsageWindow[] | null; checkedAt: string | null; lastCheck?: LastCheck; checking: boolean };

export interface SigninUsageOptions {
  fetch?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** The User-Agent: claude-code/<installed version>, the client the token was issued to. */
  userAgent?: () => string | Promise<string>;
  everyMs?: number;
}

let agent: string | undefined;
/** Loaded on the first read: claude.ts imports accounts.ts, which imports this module's store. */
export async function defaultUserAgent() {
  if (agent) return agent;
  const [{ claudeCodeVersion }, { hostClaudeBinary }] = await Promise.all([import("../claude"), import("../claudeUsage")]);
  return agent = "claude-code/" + (claudeCodeVersion(hostClaudeBinary())?.join(".") ?? "unknown");
}

export class SigninUsage {
  private inflight = new Map<string, Promise<void>>();
  constructor(private store: ClaudeSignins, private o: SigninUsageOptions = {}) {}
  private now() { return (this.o.now ?? Date.now)(); }
  private get every() { return this.o.everyMs ?? SIGNIN_USAGE_EVERY_MS; }
  private file(id: string) { return join(this.store.root, id + ".usage.json"); }
  private lockFile(id: string) { return join(this.store.root, id + ".usage.lock"); }

  private record(id: string): UsageRecord | undefined {
    if (!SIGNIN_ACCOUNT.test(id)) return undefined;
    let r: UsageRecord;
    try { r = JSON.parse(readFileSync(this.file(id), "utf8")); } catch { return undefined; }
    if (!r || r.version !== 1 || r.id !== id || typeof r.polledAt !== "number" || !isObj(r.lastCheck) || (r.windows !== null && !Array.isArray(r.windows)))
      return undefined;
    return r;
  }
  private write(r: UsageRecord) {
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

  /** The row's usage. A window whose reset has passed no longer describes its period and is left out, as
   *  for a run-observed window (hostAccounts observed()). checking: a read is running in this process, or a
   *  usable sign-in has had none yet. */
  view(id: string): SigninUsageView {
    const r = this.record(id);
    const now = this.now();
    const checking = this.inflight.has(id) || (!r && this.store.usable(id));
    const windows = r?.windows ? r.windows.filter((w) => w.resetsAt === null || w.resetsAt > now) : null;
    return { windows, checkedAt: r?.checkedAt ?? null, ...(r ? { lastCheck: r.lastCheck } : {}), checking };
  }

  /**
   * Reads one sign-in's usage when its record is older than `maxAgeMs` (default
   * the poll interval; 0 right after a sign-in) and no rate limit holds it back.
   * Single-flight in this process; across processes, the try-lock and the
   * record's age decide. Never throws.
   */
  poll(id: string, o: { maxAgeMs?: number } = {}): Promise<void> {
    if (!SIGNIN_ACCOUNT.test(id) || !this.store.get(id)) return Promise.resolve();
    // A read after a sign-in must use the new login, so it runs again after one already under way.
    const running = this.inflight.get(id);
    if (running) return o.maxAgeMs === 0 ? running.then(() => this.poll(id, o)) : running;
    const run = (async () => {
      try {
        await withLock(this.lockFile(id), async () => {
          const prior = this.record(id);
          const now = this.now();
          if (prior && now - prior.polledAt < (o.maxAgeMs ?? this.every)) return;
          if (prior?.retryAt && now < prior.retryAt) return;
          const outcome = await this.read(id);
          if (outcome === "gone" || !this.store.get(id)) return;
          const at = this.now();
          const lastCheck: LastCheck = outcome.ok ? { at: new Date(at).toISOString(), ok: true }
            : { at: new Date(at).toISOString(), ok: false, code: outcome.code, ...(outcome.detail ? { detail: outcome.detail } : {}) };
          this.write({
            version: 1, id, lastCheck, polledAt: at,
            windows: outcome.ok ? outcome.windows : prior?.windows ?? null,
            checkedAt: outcome.ok ? lastCheck.at : prior?.checkedAt ?? null,
            ...(!outcome.ok && outcome.code === "rate_limited" ? { retryAt: at + (outcome.retryAfterMs ?? 2 * this.every) } : {}),
          });
        }, { timeoutMs: 0 });
      } catch {
        // LockUnavailable: another host is reading it now. Anything else: the next tick tries again. Never logged.
      }
    })().finally(() => this.inflight.delete(id));
    this.inflight.set(id, run);
    return run;
  }

  /** The refresher's step: every sign-in whose usage is due. */
  async pollDue(maxAgeMs?: number): Promise<void> {
    for (const v of this.store.list()) await this.poll(v.id, maxAgeMs === undefined ? {} : { maxAgeMs });
  }

  /** Accounts was opened: read again whatever is older than SIGNIN_USAGE_OPEN_FRESH_MS. Returns at once. */
  open() {
    void this.pollDue(SIGNIN_USAGE_OPEN_FRESH_MS);
  }

  /** The sign-in was removed. */
  remove(id: string) {
    if (!SIGNIN_ACCOUNT.test(id)) return;
    rmSync(this.file(id), { force: true });
    rmSync(this.lockFile(id), { force: true });
  }

  /** One GET of the usage endpoint with a fresh access token. Classifies the answer; never keeps its text. */
  private async read(id: string): Promise<Outcome> {
    const env = this.o.env ?? process.env;
    if (PRIVACY_ENV.some((name) => env[name] !== undefined)) return { ok: false, code: "unsupported", detail: PRIVACY };
    let token: string;
    try {
      token = (await this.store.access(id)).accessToken;
    } catch (e) {
      if (e instanceof ClaudeSigninError && e.code === "not_found") return "gone";
      if (e instanceof ClaudeSigninError && e.code === "resignin") return { ok: false, code: "signed_out" };
      return { ok: false, code: "probe_failed" };
    }
    const url = this.store.oauth.usageUrl ?? CLAUDE_USAGE_URL;
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(url, {
        method: "GET",
        headers: {
          authorization: "Bearer " + token, "anthropic-beta": CLAUDE_OAUTH_BETA, accept: "application/json",
          "content-type": "application/json", "user-agent": await (this.o.userAgent ?? defaultUserAgent)(),
        },
        redirect: "error",
        signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, code: "probe_failed" };
    }
    if (res.status === 401) return { ok: false, code: "signed_out" };
    if (res.status === 403) return { ok: false, code: "permission" };
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after"));
      return { ok: false, code: "rate_limited", ...(seconds > 0 ? { retryAfterMs: Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) } : {}) };
    }
    if (!res.ok) return { ok: false, code: "probe_failed" };
    let body: unknown;
    try {
      const text = await res.text();
      if (text.length > MAX_BODY) return { ok: false, code: "probe_failed" };
      body = JSON.parse(text);
    } catch {
      return { ok: false, code: "probe_failed" };
    }
    const windows = oauthUsageWindows(body);
    return windows ? { ok: true, windows } : { ok: false, code: "probe_failed" };
  }
}
