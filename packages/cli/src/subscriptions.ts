import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { candidates, type Account, type Limits, type Pool, type Routing } from "@secondaxis/core";
import { Accounts, CODEX_LOCAL, atomicFile, childEnv, label, privateDir } from "./accounts";
import { signinNeededMessage } from "./claudeSignin/source";

/** Routing cooldown when the provider gave no reset time. Never shown. */
const FALLBACK_MS = 300_000;
/** How long a warning or refusal without a reset time counts as a sign that a limit is near: the plans' short window. */
const NEAR_MS = 5 * 3600_000;
/** One plan window of an account. used: percent. minutes: how long the window is, when somebody said so. at: when this was
 *  measured. live: LM measures it again every few minutes, also when nobody works. */
export type PlanWindow = { used: number; resetsAt?: number; minutes?: number; at?: number; live?: true };
/** When the windows that are full have all reset, by the usage LM reads for a sign-in. Undefined: none is full, or nobody said. */
export function fullUntil(windows: readonly { usedPercent: number | null; resetsAt: number | null }[] | null | undefined) {
  const full = (windows ?? []).filter((w) => (w.usedPercent ?? 0) >= 100);
  return full.length && full.every((w) => w.resetsAt) ? Math.max(...full.map((w) => w.resetsAt!)) : undefined;
}
/** Window length for a Claude rate-limit kind, when the kind says it. */
export function kindMinutes(kind: string | undefined) {
  if (kind === "five_hour") return 300;
  if (kind?.startsWith("seven_day")) return 10080;
  return null;
}
/** From this many percent on a limit is near. A warning without a figure is recorded as this much (claude.ts). */
const NEAR = 90;

/**
 * Whether an unmeasured signal leaves the stored entry for its kind exactly as
 * it is (#1577). Claude's rate_limit_event carries `utilization` only sometimes
 * and fires on status change, so an allowed event without a figure must not
 * erase a measurement of the same, still open window. The entry keeps its value,
 * reset (null included) and observation time: no later reset, no fresher time,
 * no fallback reset made up. It applies only to an allowed signal without a
 * figure, over a measured, not limited, unexpired entry (limits()'s own expiry
 * rule) whose reset the signal repeats or leaves out.
 */
function keepsMeasurement(prior: unknown, limits: Limits, now: number) {
  if (typeof limits.utilization === "number" || limits.limited) return false;
  if (!prior || typeof prior !== "object") return false;
  const p = prior as { used?: unknown; resetsAt?: unknown; observedAt?: unknown; limited?: unknown };
  if (typeof p.used !== "number" || p.limited === true || typeof p.observedAt !== "number") return false;
  const until = typeof p.resetsAt === "number" ? p.resetsAt : p.observedAt + FALLBACK_MS;
  if (until <= now) return false;
  return limits.resetsAt === undefined || limits.resetsAt === p.resetsAt;
}

/** Every connected account a host with this routing can run turns on: setup tokens, Codex accounts, Claude
 *  sign-ins and the existing Codex login, kept by --mode, --account and --tags as turns are. Quota does not count.
 *  `more` is what the owner connected in Settings for one Factory (TeamStore.subscriptionAccounts). */
export async function runnableAccounts(store: Accounts, route: Routing, includeLocal = true, more: readonly Account[] = []): Promise<Account[]> {
  const list = [...await new Subscriptions(store, includeLocal).accounts(), ...more];
  return candidates(list, { accounts: async () => list, limits: () => undefined, record() {} }, route);
}

export function codexHome(store: Accounts, account: Account) {
  return account.local ? join(homedir(), ".codex") : store.home(account.name);
}
export class Subscriptions implements Pool {
  constructor(
    readonly store: Accounts,
    private includeLocal = true,
    private now: () => number = Date.now,
    /** Reads what a Codex account has used, without a model. */
    private probe?: (account: Account) => Promise<Limits | undefined>,
  ) {}
  private static looking = new Map<string, Promise<void>>();
  /** Pool.look. A Claude sign-in's figures are read every few minutes anyway (limits). One that LM can't ask is tried. */
  async look(accounts: Account[]) {
    const { probe } = this;
    if (!probe) return;
    await Promise.all(accounts.filter((a) => a.provider === "codex" && this.paused(a.name)).map((a) => {
      const path = this.path(a.name), running = Subscriptions.looking.get(path);
      if (running) return running;
      const look = probe(a).then((limits) => { if (limits) this.record(a.name, { ...limits, ...(limits.used >= 100 && !limits.resetsAt ? { guess: true as const } : {}) }); }, () => undefined)
        .finally(() => Subscriptions.looking.delete(path));
      Subscriptions.looking.set(path, look);
      return look;
    }));
  }
  /** Whether it refused a turn without saying until when, and the pause after that is over. */
  private paused(name: string) {
    try {
      const s = JSON.parse(readFileSync(this.path(name), "utf8")) as { guess?: unknown; used?: unknown; resetsAt?: unknown };
      return !!s.guess && Number(s.used) >= 100 && Number(s.resetsAt) <= this.now();
    } catch { return false; }
  }
  async accounts(): Promise<Account[]> {
    // Claude sign-ins (task 38) come right after setup tokens, before Codex's own login.
    const accounts = [...this.store.list(), ...this.store.signins.accounts()];
    const binary = this.store.codexBinary;
    if (this.includeLocal && this.store.has(CODEX_LOCAL) && Bun.which(binary) && !accounts.some((a) => a.name === CODEX_LOCAL)) {
      const check = Bun.spawn([binary, "login", "status"], {
        env: childEnv(),
        cwd: homedir(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8000,
      });
      const [out, err, code] = await Promise.all([
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
        check.exited,
      ]);
      if (code === 0 && /logged in using chatgpt/i.test(out + err))
        accounts.push({ provider: "codex", name: CODEX_LOCAL, local: true, tags: this.store.localTags });
    }
    return accounts;
  }
  /** Why there may be no capacity: a Claude sign-in that needs the owner (task 38). The turn reports it. */
  unavailable(): string | undefined {
    try { return signinNeededMessage(this.store.signins.needed()); } catch { return undefined; }
  }
  private path(name: string) {
    return join(this.store.root, "quotas", label(name) + ".json");
  }
  /**
   * What selection reads (#1361). An account is exhausted while any unexpired
   * per-kind window is limited, until that kind's own reset (or the fallback
   * cooldown when the provider gave none), whatever a later signal for another
   * kind said. Otherwise it is the highest unexpired value among the latest
   * signal and the per-kind windows. A record without per-kind windows reads
   * as before: the latest signal only.
   */
  limits(name: string): Limits | undefined {
    if (!existsSync(this.path(name))) return;
    const state = JSON.parse(readFileSync(this.path(name), "utf8"));
    const now = this.now();
    const latest = state.resetsAt > now ? state : undefined;
    const windows = state.windows && typeof state.windows === "object" && !Array.isArray(state.windows) ? state.windows : {};
    let used: number | undefined = latest?.used, resetsAt: number = latest?.resetsAt ?? 0, guess = !!latest?.guess;
    for (const w of Object.values(windows as Record<string, { used?: unknown; resetsAt?: unknown; observedAt?: unknown; limited?: unknown }>)) {
      if (!w || typeof w !== "object" || typeof w.observedAt !== "number") continue;
      const until = typeof w.resetsAt === "number" ? w.resetsAt : w.observedAt + FALLBACK_MS;
      const value = w.limited === true ? 100 : typeof w.used === "number" ? w.used : undefined;
      if (value === undefined || until <= now) continue;
      // The highest value wins; at equal values, the later reset (exhausted until every limit has reset).
      if (used === undefined || value > used || (value === used && until > resetsAt)) {
        used = value;
        resetsAt = until;
        guess = typeof w.resetsAt !== "number";
      }
    }
    // It refused a turn and didn't say until when. The usage that LM reads for a sign-in may. While that shows a full window,
    // the refusal stands, also after the pause.
    const refused = guess ? used !== undefined && used >= 100 : used === undefined && state.guess && state.used >= 100;
    const read = refused ? fullUntil(this.store.signins.store?.usage.view(name).windows) : undefined;
    if (used === undefined) {
      if (read === undefined || read <= now) return;
      used = 100;
    }
    const { guess: _, ...rest } = state;
    return { ...rest, used, resetsAt: read ?? resetsAt, ...(guess && read === undefined ? { guess: true } : {}) };
  }
  /** The open plan windows of this account whose use somebody measured. None: nobody did.
   *  Unlike limits(), which reads "allowed" as room for one more turn, this never turns a missing figure into a 0. */
  windows(account: Account, limits = this.limits(account.name)): PlanWindow[] {
    const now = this.now(), out: PlanWindow[] = [];
    const add = (used: unknown, resetsAt: unknown, minutes?: number | null, at?: unknown, live = false) => {
      if (typeof used !== "number" || (typeof resetsAt === "number" && resetsAt <= now)) return;
      out.push({ used, ...(typeof resetsAt === "number" ? { resetsAt } : {}), ...(minutes ? { minutes } : {}), ...(typeof at === "number" && at > 0 ? { at } : {}), ...(live ? { live } : {}) });
    };
    const read = account.provider === "claude" ? this.store.signins.store?.usage.view(account.name) : undefined;
    for (const w of read?.windows ?? []) add(w.usedPercent, w.resetsAt, w.windowMinutes, Date.parse(read!.checkedAt ?? ""), true);
    type Window = { used?: unknown; resetsAt?: unknown; observedAt?: unknown };
    const state = limits as (Limits & { observedAt?: number; windows?: Record<string, Window | null> }) | undefined;
    // Codex reports a figure with every signal. Claude Code often says only that a turn may go on.
    if (state && account.provider === "codex") {
      if (state.plan) for (const w of state.plan) add(w.used, w.resetsAt, w.minutes, state.observedAt);
      else add(state.used, state.resetsAt);
    }
    for (const [kind, w] of Object.entries(state?.windows ?? {})) if (w) add(w.used, w.resetsAt ?? now, kindMinutes(kind), w.observedAt);
    // It refused a turn, whatever was measured before.
    if (state && out.length && state.used > Math.max(...out.map((w) => w.used))) add(state.used, state.resetsAt);
    return out;
  }
  /** Whether this account refused a turn or warned about a limit that has not reset yet. For an account that nobody measured
   *  that is all LM knows. `elsewhere`: the record of an account that is not kept here. */
  near(name: string, elsewhere?: Limits): "refused" | "warned" | undefined {
    const now = this.now(), state = existsSync(this.path(name)) ? JSON.parse(readFileSync(this.path(name), "utf8")) : undefined;
    type Signal = { used?: unknown; resetsAt?: unknown; observedAt?: unknown; limited?: unknown; status?: unknown };
    // Each window on its own: routing drops a warning without a figure once another window reports.
    const open = ((state ? [state, ...Object.values(state.windows ?? {})] : [elsewhere]) as (Signal | null | undefined)[]).filter((s): s is Signal => {
      if (!s || typeof s !== "object") return false;
      const at = typeof s.observedAt === "number" ? s.observedAt : undefined, reset = typeof s.resetsAt === "number" ? s.resetsAt : undefined;
      // A reset time that is only the routing cooldown says nothing about the limit.
      const until = at !== undefined && (reset === undefined || reset - at <= FALLBACK_MS) ? at + NEAR_MS : reset;
      return until !== undefined && until > now;
    });
    const used = (s: Signal) => typeof s.used === "number" ? s.used : 0;
    if (open.some((s) => s.limited === true || s.status === "rejected" || used(s) >= 100)) return "refused";
    return open.some((s) => s.status === "allowed_warning" || used(s) >= NEAR) ? "warned" : undefined;
  }
  /**
   * The top-level fields hold the latest signal, with a 5-minute cooldown when
   * the provider gave no reset time; limits() routes on them and the windows.
   * `windows` is what Settings shows: one entry per provider window kind, kept
   * until that window's own reported reset. Only a provider's own signal
   * (`exact` set) adds an entry, with null for a value it did not report. An
   * inferred limit never does, and no reset time is ever made up for display.
   * A provider rejection marks its entry `limited`, whatever was reported. An
   * entry's value is the provider's own measurement (`utilization`), never the
   * routing value `used`. An entry's `status` is the provider's own status for
   * that window, present only when the signal carried one (older files have none).
   */
  record(name: string, limits: Limits) {
    privateDir(join(privateDir(this.store.root), "quotas"));
    const at = this.now();
    let windows: Record<string, unknown> = {};
    try {
      const prior = JSON.parse(readFileSync(this.path(name), "utf8")).windows;
      if (prior && typeof prior === "object" && !Array.isArray(prior)) windows = { ...prior };
    } catch { /* first record, or an unreadable one: start over */ }
    const kind = limits.kind ?? "unknown";
    const status = limits.status ? { status: limits.status } : {};
    if (limits.exact !== undefined) {
      if (!keepsMeasurement(windows[kind], limits, at))
        windows[kind] = { used: typeof limits.utilization === "number" ? limits.utilization : null, resetsAt: limits.resetsAt ?? null, observedAt: at,
          ...(limits.limited ? { limited: true } : {}), ...status };
      // A kept measurement still takes the provider's newer status for the same window (#1828);
      // its value, reset and observation time stay as they are (#1577).
      else if (limits.status) windows[kind] = { ...(windows[kind] as object), ...status };
    }
    atomicFile(this.path(name), {
      used: limits.used, resetsAt: limits.resetsAt ?? at + FALLBACK_MS, ...(limits.guess || limits.resetsAt === undefined ? { guess: true } : {}),
      ...(limits.exact !== undefined ? { exact: limits.exact } : {}), ...(limits.plan ? { plan: limits.plan } : {}), observedAt: at, windows,
    });
  }
}
