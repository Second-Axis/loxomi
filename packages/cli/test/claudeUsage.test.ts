// Claude Code's own sign-in on this host (#1828, #2189). The host has NO usage
// read for it: the ungated `claude -p "/usage"` spawn is gone and main.ts wires
// no reader, so the row is not live and nothing is spawned for it. What stays,
// and is tested here with an IN-PROCESS fake reader (no process, binary,
// sign-in, provider call or /usage run, no credential read):
//   - the production wiring: nothing started on any read or Refresh, canRefresh
//     false, and the reader sources never spawn claude or pass -p or /usage;
//   - the shared parser of a /usage session's messages: the structured report
//     only, the circuit breaker's model-activity check;
//   - the login_claude row through GET /factories/:id/team given a reader: version
//     gate, live, canRefresh, windows mapping, clear-on-failure, open generations
//     (a read that an open overtook never publishes), passive polls that never
//     read, member isolation, and lastCheck.detail from a reader's reason.
//     The open is the explicit ?open=1 (#2189); usageOpen.test.ts covers plain reads.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account, Principal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { CLAUDE_USAGE_SINCE, claudeUsageEnv, parseClaudeUsage, type ClaudeUsageReader, type ClaudeUsageResult } from "../src/claudeUsage";
import { CHECK_DETAILS, HostAccountsSource } from "../src/hostAccounts";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe, type UsageWindow } from "../src/teamCredentials";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const FACTORY = "software-factory";
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const MIN = 60_000;
const LOGIN = "Claude Code sign-in on this host";

let cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---- the fake reader -------------------------------------------------------
/**
 * An in-process ClaudeUsageReader: `version` as `claude --version` would print it,
 * and each read n returns the parse of out.<n> (or out), or result.<n> as given,
 * after waiting while `hold` (any read) or `hold.<n>` (read n) is set. Spawns nothing.
 */
function fakeReader(version = "2.1.277 (Claude Code)") {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  const parsed = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  let runs = 0;
  const outs = new Map<number | "all", ClaudeUsageResult>();
  const holds = new Set<number | "all">();
  const reader: ClaudeUsageReader = {
    version: () => parsed,
    read: async () => {
      const n = ++runs;
      while (holds.has("all") || holds.has(n)) await Bun.sleep(5);
      return outs.get(n) ?? outs.get("all") ?? { ok: false, code: "probe_failed" };
    },
  };
  return {
    reader,
    /** Reads so far. */
    runs: () => runs,
    out: (lines: object[], n?: number) => outs.set(n ?? "all", parseClaudeUsage(lines)),
    /** A reader's outcome as given, e.g. with a reason. */
    result: (r: ClaudeUsageResult, n?: number) => outs.set(n ?? "all", r),
    hold: () => holds.add("all"),
    release: (n?: number) => holds.delete(n ?? "all"),
    /** Hold only read n, so a fixture can look at the row between two reads. */
    holdRun: (n: number) => holds.add(n),
  };
}

// Recorded-shape stream-json (Agent SDK TS reference: SDKSystemMessage init,
// SDKAssistantMessage with usage_report, SDKResultMessage with local_command).
const init = { type: "system", subtype: "init", session_id: "synthetic", model: "synthetic-model" };
const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const assistant = (extra: object = {}) => ({
  type: "assistant", uuid: "u1", session_id: "synthetic", parent_tool_use_id: null,
  message: { id: "m1", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Usage report (synthetic)" }], usage: zero },
  ...extra,
});
const result = (extra: object = {}) => ({
  type: "result", subtype: "success", is_error: false, num_turns: 0, result: "Usage report (synthetic)", stop_reason: null,
  total_cost_usd: 0, usage: zero, modelUsage: {}, permission_denials: [], local_command: "usage", session_id: "synthetic", ...extra,
});
const R5 = "2026-12-14T14:00:00.000Z";
const R7 = "2026-12-18T09:00:00.000Z";
/** The plan rows (SDKUsageReport.rate_limits.limits), every documented and one unknown kind, plus spend that must be ignored. */
const FULL_LIMITS = [
  { kind: "session", group: "session", percent: 0, resets_at: R5, severity: "normal", is_active: true },
  { kind: "weekly_all", group: "weekly", percent: 37, resets_at: R7, severity: "normal", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 100, resets_at: R7, scope: { model: { display_name: "Opus" } }, severity: "critical", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 12.5, resets_at: null, scope: { model: { display_name: "Sonnet" } }, severity: "normal", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 140, resets_at: R7, scope: { surface: { display_name: "Design" } }, severity: "critical", is_active: false },
  { kind: "monthly_new", group: "other", percent: 3, severity: "normal", is_active: false },
];
const FULL_WINDOWS: UsageWindow[] = [
  { name: "plan", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: Date.parse(R5) },
  { name: "plan", kind: "seven_day", usedPercent: 37, windowMinutes: 10080, resetsAt: Date.parse(R7) },
  { name: "plan", kind: "seven_day_opus", usedPercent: 100, windowMinutes: 10080, resetsAt: Date.parse(R7), limitReached: true },
  { name: "plan", kind: "seven_day_sonnet", usedPercent: 12.5, windowMinutes: 10080, resetsAt: null },
  { name: "plan", kind: "weekly_scoped", usedPercent: 100, windowMinutes: null, resetsAt: Date.parse(R7), limitReached: true },
  { name: "plan", kind: "monthly_new", usedPercent: 3, windowMinutes: null, resetsAt: null },
];
const report = (limits: unknown, extra: object = {}) => ({
  usage_report: {
    session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 1, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
    rate_limits: limits === null ? null : { limits, extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: "USD" }, ...extra },
  },
});
const usage = (limits: unknown) => [init, assistant(report(limits)), result()];

// ---- a host with one Codex login and Claude Code's sign-in -----------------
class FakeCodex implements LoginClient {
  reads = 0;
  async start(): Promise<never> { throw new Error("not used"); }
  async probe(): Promise<Probe> { this.reads++; return { type: "chatgpt", windows: [{ name: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: T0 + 60 * MIN }] }; }
}
function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}

function world(o: { claude?: ReturnType<typeof fakeReader>; reader?: boolean } = {}) {
  const root = tmp("lm-claude-usage-host-");
  const team = tmp("lm-claude-usage-team-");
  const clock = { now: T0 };
  const now = () => clock.now;
  const claude = o.claude ?? fakeReader();
  const signed = { in: true };
  const list: Account[] = [{ provider: "claude", name: "claude-a", tags: [] }, { provider: "codex", name: "codex-local", local: true, tags: [] }];
  const accounts = new Accounts(root);
  const codex = new FakeCodex();
  const make = () => new HostAccountsSource(accounts, { accounts: async () => list }, codex, {
    now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => signed.in,
    // reader: false is the host as main.ts wires it today: no usage reader for the sign-in.
    ...(o.reader === false ? {} : { claudeUsage: claude.reader }),
  });
  let host = make();
  let store = new TeamStore(team, FACTORY, owner, { keys: fakeKeys(), host, now, refreshWait: 2000 });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  let api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path: string) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method }), who, "/factories/" + FACTORY + path.split("?")[0]);
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const rows = (team: Record<string, any>) => Object.fromEntries((team.accounts as AccountView[]).map((a) => [a.label, a])) as Record<string, AccountView>;
  /** The page open: the explicit ?open=1 (#2189). */
  const open = async (who: Principal = owner) => rows((await call(who, "GET", "/team?open=1")).json);
  /** The page's polls: ?passive=1. */
  const poll = async (who: Principal = owner) => rows((await call(who, "GET", "/team?passive=1")).json);
  const settle = async () => { for (let i = 0; i < 200 && host.checks.checking("login:claude"); i++) await Bun.sleep(10); };
  /** A host restart: a fresh source and store over the same directories. */
  const restart = () => {
    store.close();
    host = make();
    store = new TeamStore(team, FACTORY, owner, { keys: fakeKeys(), host, now, refreshWait: 2000 });
    api = teamSettingsApi(store);
  };
  return { clock, claude, signed, codex, open, poll, call, settle, restart, host: () => host };
}

// ---- a reader through the row ------------------------------------------------

test("version gate before any read: 2.1.276 and an unknown version are not live and never read; 2.1.277 reads", async () => {
  expect(CLAUDE_USAGE_SINCE).toEqual([2, 1, 277]);
  for (const version of ["2.1.276 (Claude Code)", "Claude Code (version unknown)"]) {
    const w = world({ claude: fakeReader(version) });
    w.claude.out(usage(FULL_LIMITS));
    const row = (await w.open())[LOGIN]!;
    await w.settle();
    expect(row).toMatchObject({ source: "claude-code-login", live: false, canRefresh: false, usage: "unsupported", windows: null,
      reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" } });
    expect((await w.call(owner, "POST", "/accounts/login_claude/refresh")).json).toMatchObject({ code: "refresh_unsupported" });
    expect(w.claude.runs()).toBe(0);
  }
  const w = world({ claude: fakeReader("2.1.277 (Claude Code)") });
  w.claude.out(usage(FULL_LIMITS));
  expect((await w.open())[LOGIN]).toMatchObject({ live: true, canRefresh: true, checking: true, windows: null });
  await w.settle();
  expect(w.claude.runs()).toBe(1);
});

test("one read: the mapped plan rows on the login row (extra_usage ignored)", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS));
  await w.open();
  await w.settle();
  expect(w.claude.runs()).toBe(1);
  const row = (await w.poll())[LOGIN]!;
  expect(row).toEqual({
    id: "login_claude", provider: "claude", label: LOGIN, holder: "user:aakash", mine: true, source: "claude-code-login",
    state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" },
    hint: row.hint!, canDisconnect: false, canRefresh: true, live: true,
    windows: FULL_WINDOWS, checkedAt: new Date(T0).toISOString(), usage: "reported",
    lastCheck: { at: new Date(T0).toISOString(), ok: true },
  });
  // Spend (extra_usage) and the session cost never become windows.
  expect(JSON.stringify(row)).not.toMatch(/1234|5000|24\.68|USD|cost/);
});

test("the parser: limits [] is checked-nothing-reported, no usage_report or rate_limits null is unsupported, limits null is probe_failed, text is never read", () => {
  expect(parseClaudeUsage(usage([]))).toEqual({ ok: true, windows: [] });
  expect(parseClaudeUsage([init, assistant(), result()])).toEqual({ ok: false, code: "unsupported" });
  expect(parseClaudeUsage(usage(null))).toEqual({ ok: false, code: "unsupported" });
  expect(parseClaudeUsage([init, assistant({ usage_report: { session: {}, rate_limits: { limits: null } } }), result()])).toEqual({ ok: false, code: "probe_failed" });
  // A text that looks like a report is ignored: only the structured field counts.
  const text = assistant({ message: { id: "m", role: "assistant", content: [{ type: "text", text: "Current session 99% used" }], usage: zero } });
  expect(parseClaudeUsage([init, text, result()])).toEqual({ ok: false, code: "unsupported" });
  expect(parseClaudeUsage([])).toEqual({ ok: false, code: "probe_failed" });
  expect(parseClaudeUsage([init, { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, total_cost_usd: 0, errors: ["x"] }])).toEqual({ ok: false, code: "probe_failed" });
  expect(parseClaudeUsage([init, assistant({ error: "rate_limit" }), result({ api_error_status: 429 })])).toEqual({ ok: false, code: "rate_limited" });
  expect(parseClaudeUsage([init, assistant({ error: "authentication_failed" }), result()])).toEqual({ ok: false, code: "signed_out" });
});

test("environment builder: no credential variable, CLAUDE_CONFIG_DIR kept, DISABLE_NONESSENTIAL_TRAFFIC only when the owner set it", () => {
  const owned = {
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "synthetic-refresh", ANTHROPIC_API_KEY: "synthetic-key",
    ANTHROPIC_AUTH_TOKEN: "synthetic-bearer", ANTHROPIC_BASE_URL: "http://synthetic.invalid", CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "1000",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CONFIG_DIR: "/synthetic/claude-config",
  };
  expect(Object.keys(claudeUsageEnv(owned)).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(k))).toEqual([]);
  expect(claudeUsageEnv(owned).CLAUDE_CONFIG_DIR).toBe("/synthetic/claude-config");
  expect(claudeUsageEnv(owned).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
  expect(claudeUsageEnv({ ...owned, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
});

test("circuit breaker: model activity in a /usage run records unsupported, logs one value-free line, and stops reads for that version until restart", async () => {
  for (const tripping of [result({ num_turns: 1, local_command: undefined }), result({ total_cost_usd: 0.01 }),
    result({ modelUsage: { "synthetic-model": { inputTokens: 5, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } } })]) {
    const w = world();
    w.claude.out([init, assistant(report(FULL_LIMITS)), tripping]);
    const logged: string[] = [];
    const error = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
    try {
      await w.open();
      await w.settle();
    } finally { console.error = error; }
    expect(logged).toEqual(["loxomi: Claude Code sign-in usage reads are off until restart: a /usage run reported model activity."]);
    const row = (await w.poll())[LOGIN]!;
    // The report in the same run is not published; the row is no longer live.
    expect(row).toMatchObject({ live: false, canRefresh: false, usage: "unsupported", windows: null, lastCheck: { ok: false, code: "unsupported" } });
    w.clock.now += 60 * MIN;
    await w.open();
    await w.settle();
    expect(w.claude.runs()).toBe(1);
    // A restart (fresh source) reads again.
    w.claude.out(usage([]));
    w.restart();
    expect((await w.open())[LOGIN]).toMatchObject({ live: true, checking: true });
    await w.settle();
    expect(w.claude.runs()).toBe(2);
  }
  // num_turns on a local command (local_command "usage") alone is not model activity.
  expect(parseClaudeUsage([init, assistant(report([])), result({ num_turns: 1 })])).toEqual({ ok: true, windows: [] });
});

test("429: rate_limited, figures cleared, and no automatic read inside the 15-minute backoff", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS), 1);
  w.claude.out([init, assistant({ error: "rate_limit" }), result({ is_error: true, api_error_status: 429 })], 2);
  w.claude.out(usage([FULL_LIMITS[1]!]), 3);
  await w.open();
  await w.settle();
  expect((await w.poll())[LOGIN]!.windows).toEqual(FULL_WINDOWS);
  w.clock.now += MIN;
  await w.open();
  await w.settle();
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, usage: "not_reported", checkedAt: null,
    lastCheck: { at: new Date(w.clock.now).toISOString(), ok: false, code: "rate_limited" } });
  expect(w.claude.runs()).toBe(2);
  w.clock.now += 14 * MIN;
  const during = (await w.open())[LOGIN]!;
  await w.settle();
  expect(w.claude.runs()).toBe(2);
  expect(during.checking).toBeUndefined();
  expect((await w.call(owner, "POST", "/accounts/login_claude/refresh")).status).toBe(200); // Refresh never skips backoff
  expect(w.claude.runs()).toBe(2);
  w.clock.now += 2 * MIN;
  await w.open();
  await w.settle();
  expect(w.claude.runs()).toBe(3);
  expect((await w.poll())[LOGIN]!.windows).toEqual([FULL_WINDOWS[1]!]);
});

// ---- no figure outlives its sign-in ------------------------------------------

test("success then failure clears the windows; success then success with other rows carries nothing over", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS), 1);
  w.claude.out([init, assistant(), result()], 2); // text only: unsupported
  w.claude.out(usage([FULL_LIMITS[0]!]), 3);
  w.claude.out(usage([FULL_LIMITS[1]!]), 4);
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: FULL_WINDOWS, usage: "reported" });
  w.clock.now += 3 * MIN;
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, checkedAt: null, usage: "not_reported", lastCheck: { ok: false, code: "unsupported" } });
  w.clock.now += 10 * MIN; // past the first backoff
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]!.windows).toEqual([FULL_WINDOWS[0]!]);
  w.clock.now += 3 * MIN;
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: [FULL_WINDOWS[1]!], checkedAt: new Date(w.clock.now).toISOString() });
  expect(w.claude.runs()).toBe(4);
});

test("every open clears the figures and reads again, even inside 120 s; passive polls never read and never bring figures back", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS));
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]!.windows).toEqual(FULL_WINDOWS);
  w.clock.now += 10_000;
  w.claude.hold();
  const reopened = (await w.open())[LOGIN]!;
  expect(reopened).toMatchObject({ windows: null, checkedAt: null, checking: true });
  for (let i = 0; i < 5; i++) expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, checking: true });
  w.claude.release();
  await w.settle();
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: FULL_WINDOWS, checkedAt: new Date(w.clock.now).toISOString() });
  for (let i = 0; i < 5; i++) { w.clock.now += 10 * MIN; await w.poll(); }
  expect(w.claude.runs()).toBe(2);
});

test("A→B switch with a reopen while A's read is in flight: A's late result is discarded, one more read publishes B", async () => {
  const w = world();
  const A = [{ kind: "weekly_all", group: "weekly", percent: 81, resets_at: R7, severity: "warning", is_active: true }];
  const B = [{ kind: "weekly_all", group: "weekly", percent: 4, resets_at: R7, severity: "normal", is_active: true }];
  w.claude.out(usage(A), 1);
  w.claude.out(usage(B), 2);
  w.claude.hold();
  await w.open();
  while (w.claude.runs() < 1) await Bun.sleep(5); // A's read has started
  // The owner switches sign-in and opens the page again.
  w.clock.now += 5_000;
  expect((await w.open())[LOGIN]).toMatchObject({ windows: null, checking: true });
  w.claude.holdRun(2);
  w.claude.release();
  // Run 2 starts only after A's check has returned (single flight), so A's result
  // was already handled here: it must not show while B's read is running.
  while (w.claude.runs() < 2) await Bun.sleep(5);
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, checkedAt: null, checking: true });
  w.claude.release(2);
  await w.settle();
  const row = (await w.poll())[LOGIN]!;
  expect(w.claude.runs()).toBe(2);
  expect(row.windows!.map((x) => x.usedPercent)).toEqual([4]);
  expect(row.checkedAt).toBe(new Date(w.clock.now).toISOString());
});

test("a delayed success that an open overtook is discarded, even when the newer read fails", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS), 1);
  w.claude.out([init, assistant(), result()], 2); // the newer read: unsupported
  w.claude.hold();
  await w.open();
  while (w.claude.runs() < 1) await Bun.sleep(5);
  await w.open();
  w.claude.holdRun(2);
  w.claude.release();
  while (w.claude.runs() < 2) await Bun.sleep(5); // the first read has returned
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, checkedAt: null, checking: true });
  w.claude.release(2);
  await w.settle();
  expect(w.claude.runs()).toBe(2);
  expect((await w.poll())[LOGIN]).toMatchObject({ windows: null, usage: "not_reported", lastCheck: { ok: false, code: "unsupported" } });
});

test("a sign-out seen by a passive poll clears the figures; signing in again shows none until the next open reads", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS));
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]!.windows).toEqual(FULL_WINDOWS);
  w.signed.in = false;
  expect((await w.poll())[LOGIN]).toBeUndefined(); // no sign-in, no row
  w.signed.in = true;
  expect((await w.poll())[LOGIN]).toMatchObject({ live: true, windows: null, checkedAt: null, usage: "not_reported" });
  expect(w.claude.runs()).toBe(1);
  // Signed out at the moment of a read: signed_out, without running /usage.
  w.clock.now += 3 * MIN;
  const host = w.host();
  w.signed.in = false;
  host.open(["login:claude"], "open");
  await w.settle();
  expect(w.claude.runs()).toBe(1);
  expect(host.checks.lastCheck("login:claude")).toMatchObject({ ok: false, code: "signed_out" });
});

test("no failure without a reader's reason carries lastCheck.detail", async () => {
  const w = world();
  const cases: [object[] | null, string][] = [
    [[init, assistant({ error: "rate_limit" }), result({ api_error_status: 429 })], "rate_limited"],
    [[init, assistant({ error: "authentication_failed" }), result({ api_error_status: 401 })], "signed_out"],
    [[init, assistant(), result()], "unsupported"],
    [[init, assistant(report(null)), result()], "unsupported"],
    [[init, assistant(report([], { limits: null })), result()], "probe_failed"],
    [[], "probe_failed"],
    [null, "signed_out"], // signed out at the moment of the read: nothing is spawned
    [[init, assistant(), result({ num_turns: 1, local_command: undefined, total_cost_usd: 0.01 })], "unsupported"], // the breaker, last
  ];
  for (const [out, code] of cases) {
    w.clock.now += 31 * MIN; // past any backoff
    if (out) { w.claude.out(out); await w.open(); }
    else { w.signed.in = false; w.host().open(["login:claude"], "open"); }
    await w.settle();
    w.signed.in = true;
    const row = (await w.poll())[LOGIN]!;
    expect(row.lastCheck).toEqual({ at: new Date(w.clock.now).toISOString(), ok: false, code: code as never });
    expect(JSON.stringify(row)).not.toContain("detail");
  }
});

test("a restart starts with no figures until a read", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS));
  await w.open(); await w.settle();
  w.restart();
  expect((await w.poll())[LOGIN]).toMatchObject({ live: true, windows: null, checkedAt: null, usage: "not_reported" });
  expect((await w.poll())[LOGIN]!.lastCheck).toBeUndefined();
  expect(w.claude.runs()).toBe(1);
});

test("isolation: a member gets no login row, starts no read, and can't refresh it; the owner's Refresh answers with the read row", async () => {
  const w = world();
  w.claude.out(usage(FULL_LIMITS));
  const member = await w.open(kabir);
  await w.poll(kabir);
  await w.settle();
  expect(member[LOGIN]).toBeUndefined();
  expect(Object.values(member).some((a) => a.source === "claude-code-login" || a.source === "env")).toBe(false);
  expect(w.claude.runs()).toBe(0);
  expect(w.codex.reads).toBe(0);
  expect((await w.call(kabir, "POST", "/accounts/login_claude/refresh")).status).toBe(404);
  expect(w.claude.runs()).toBe(0);
  const refreshed = await w.call(owner, "POST", "/accounts/login_claude/refresh");
  expect(refreshed.status).toBe(200);
  expect(refreshed.json.account).toMatchObject({ id: "login_claude", live: true, windows: FULL_WINDOWS, lastCheck: { ok: true } });
  expect(w.claude.runs()).toBe(1);
});

test("this host (no reader, as main.ts wires it): nothing is started on a plain read, ?open=1, ?passive=1 or Refresh; the row is the fixture's owner/accounts[4], canRefresh false", async () => {
  const w = world({ reader: false });
  w.claude.out(usage(FULL_LIMITS));
  const spawned: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...a: unknown[]) => { spawned.push(a[0]); throw new Error("no spawn here"); }) as never);
  const spawnSync = spyOn(Bun, "spawnSync").mockImplementation(((...a: unknown[]) => { spawned.push(a[0]); throw new Error("no spawn here"); }) as never);
  let refreshed: { status: number; json: Record<string, any> };
  try {
    for (const query of ["", "?open=1", "?open=true", "?passive=1", "?passive=1&open=1", "?open=1"]) {
      await w.call(owner, "GET", "/team" + query);
      w.clock.now += 3 * MIN;
    }
    refreshed = await w.call(owner, "POST", "/accounts/login_claude/refresh");
    await w.settle();
  } finally { spawn.mockRestore(); spawnSync.mockRestore(); }
  expect(spawned).toEqual([]);
  expect(w.claude.runs()).toBe(0);
  expect(refreshed.json).toMatchObject({ code: "refresh_unsupported" });
  const row = (await w.poll())[LOGIN]!;
  expect(row).toMatchObject({ live: false, canRefresh: false, usage: "unsupported", windows: null, checkedAt: null });
  expect(row.lastCheck).toBeUndefined();
  expect(row.checking).toBeUndefined();
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "accountsUsage.json"), "utf8"));
  expect(row).toEqual(fixture.owner.accounts[4]);
  expect(fixture.owner.accounts[4].canRefresh).toBe(false);
  // The production construction passes no sign-in reader.
  const main = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
  expect(main).toMatch(/new HostAccountsSource\(accounts, new Subscriptions\(accounts\), codexClient\(accounts\.codexBinary, \(codex\) => \[codex\]\),\s+\{ route: [^{}]+ \}\),/);
  expect(main).not.toMatch(/claudeUsage/);
});

test("source: the sign-in reader never spawns claude and never passes -p or /usage (claudeUsage.ts and hostAccounts.ts only)", () => {
  const src = (f: string) => readFileSync(join(import.meta.dir, "..", "src", f), "utf8");
  /** Code only: line comments and block comments removed. */
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1")).join("\n");
  const argLiteral = /(["'`])(-p|\/usage)\1/;
  const usage = code(src("claudeUsage.ts"));
  expect(usage).not.toMatch(argLiteral);
  expect(usage).not.toMatch(/\bspawn(Sync)?\b|child_process|\bBun\.\$|\bexecFile|\bexecSync|claudeCodeVersion|from "\.\/claude"/);
  const host = code(src("hostAccounts.ts"));
  expect(host).not.toMatch(argLiteral);
  expect(host).not.toMatch(/child_process|\bBun\.\$|\bexecFile|\bexecSync|claudeCodeVersion|hostClaudeBinary|from "\.\/claude"/);
  // Its only process is the Keychain metadata probe for the sign-in's presence, never claude.
  expect([...host.matchAll(/\bspawn(Sync)?\(\s*\[[^\]]*/g)].map((m) => m[0])).toEqual([
    'spawn(["/usr/bin/security", "find-generic-password", "-s", "Claude Code-credentials"',
  ]);
});

test("contract fixture: the sign-in row with a reader's custom-usage reason carries the fixed sentence (accountsUsage.json detail); the failed Codex row has none", async () => {
  const w = world();
  w.claude.result({ ok: false, code: "unsupported", reason: "custom_usage" });
  await w.open();
  await w.settle();
  const row = (await w.poll())[LOGIN]!;
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "accountsUsage.json"), "utf8"));
  expect(row).toEqual(fixture.detail);
  expect(fixture.detail.lastCheck).toEqual({ at: new Date(T0).toISOString(), ok: false, code: "unsupported", detail: CHECK_DETAILS.customUsage });
  expect(Object.keys(fixture.failed.lastCheck)).toEqual(["at", "ok", "code"]);
  // The privacy reason maps to its own sentence; a good read never carries one.
  w.clock.now += 31 * MIN;
  w.claude.result({ ok: false, code: "unsupported", reason: "privacy" });
  await w.open(); await w.settle();
  expect((await w.poll())[LOGIN]!.lastCheck).toEqual({ at: new Date(w.clock.now).toISOString(), ok: false, code: "unsupported", detail: CHECK_DETAILS.privacy });
});
