// Settings → Accounts usage (#1147), through the projection the bridge reads
// (GET /factories/:id/team). Three Claude setup tokens and one Codex CLI login
// on the host, plus a member's own Codex subscription.
//   - Claude: stream-json rate_limit_event lines are parsed as the transport
//     does and go through the adapter's own step (claudeEventQuota), AutoEngine's
//     quota callback and the real Subscriptions pool into the per-account record
//     that Settings reads. No usage read exists for them, and Refresh is refused.
//   - Codex: a fake app-server client counts every account/rateLimits/read.
// Everything is synthetic. No provider, credential or live host is touched.
// accountsUsage.json is the contract fixture for the UI (#1124).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoEngine, Ledger, candidates, type Account, type Adapter, type Pool, type Principal } from "@secondaxis/core";
import { Accounts, atomicFile } from "../src/accounts";
import { claudeEventQuota } from "../src/claude";
import { HostAccountsSource, USAGE_TTL_MS, type OpenKind } from "../src/hostAccounts";
import { Subscriptions } from "../src/subscriptions";
import { NO_USAGE_READ, TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe, type UsageWindow } from "../src/teamCredentials";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const FACTORY = "software-factory";
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const sec = (ms: number) => Math.floor(ms / 1000);
const ANT = "sk-" + "ant-";
const TOKEN = (c: string) => ANT + "oat01-" + c.repeat(40);

let cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}

/** A Codex app-server client that counts reads and can hold one open. */
class FakeCodex implements LoginClient {
  reads = 0;
  result: Probe | (() => Probe) = {};
  finish?: (ok: boolean) => void;
  private gate: Promise<void> | undefined;
  private open: (() => void) | undefined;
  hold() { this.gate = new Promise((r) => { this.open = r; }); }
  release() { this.open?.(); this.gate = undefined; }
  async start(home: string) {
    writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: new Promise<boolean>((r) => (this.finish = r)) };
  }
  async probe(): Promise<Probe> {
    this.reads++;
    if (this.gate) await this.gate;
    const r = typeof this.result === "function" ? this.result() : this.result;
    return structuredClone(r);
  }
}

function world(dirs?: { root: string; team: string }) {
  const root = dirs?.root ?? mkdtempSync(join(tmpdir(), "loxomi-usage-host-"));
  const team = dirs?.team ?? mkdtempSync(join(tmpdir(), "loxomi-usage-team-"));
  if (!dirs) cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(team, { recursive: true, force: true }); });
  const clock = { now: T0 };
  const now = () => clock.now;
  const accounts = new Accounts(root);
  const tokens: Record<string, string> = { "claude-a": TOKEN("A"), "claude-b": TOKEN("B"), "claude-c": TOKEN("C") };
  accounts.token = async (name: string) => { const t = tokens[name]; if (!t) throw new Error("missing"); return t; };
  const list: Account[] = [
    { provider: "claude", name: "claude-a", tags: [] }, { provider: "claude", name: "claude-b", tags: [] },
    { provider: "claude", name: "claude-c", tags: [] }, { provider: "codex", name: "codex-local", local: true, tags: [] },
  ];
  const pool = new Subscriptions(accounts, false, now);
  const codex = new FakeCodex();
  const host = new HostAccountsSource(accounts, { accounts: async () => list }, codex, {
    now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => true,
  });
  // Which login codex-local holds would come from this Mac's own ~/.codex.
  host.loginOf = (key) => ({ id: key });
  const member = new FakeCodex();
  const store = new TeamStore(team, FACTORY, owner, { keys: fakeKeys(), host, now, codex: member, refreshWait: 50 });
  cleanup.push(() => store.close());

  // The handler HarnessServer mounts at /factories; the principal is what its bearer check verified.
  const api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path: string, body?: object) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), who, "/factories/" + FACTORY + path.split("?")[0]);
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  /** What the bridge reads when the viewer opens Settings → Accounts: the explicit open (#2189). */
  const open = async (who: Principal = owner) => {
    const team = (await call(who, "GET", "/team?open=1")).json;
    return { team, by: Object.fromEntries((team.accounts as AccountView[]).map((a) => [a.label, a])) as Record<string, AccountView> };
  };
  const refresh = async (id: string, who: Principal = owner) => call(who, "POST", "/accounts/" + id + "/refresh");

  /** A real run on one Claude account. Each event is a stream-json line, parsed as
   *  the transport does (protocol.ts: JSON.parse per line) and forwarded exactly as
   *  the Claude adapter does (claude.ts: claudeEventQuota → turn.quota). */
  const run = async (name: string, events: (object | string)[]) => {
    const lines = events.map((e) => typeof e === "string" ? e : JSON.stringify(e));
    const adapter: Adapter = {
      async run(turn) {
        for (const line of lines) {
          const quota = claudeEventQuota(JSON.parse(line));
          if (quota) turn.quota(quota);
        }
        turn.text("done");
        return { outcome: "end", session: "s-" + name };
      },
    };
    // Pinned to this one account, past selection, so a signal can be delivered even
    // while routing would skip it; selection itself is tested through picks() and route().
    const only = { accounts: async () => list.filter((a) => a.name === name), limits: () => undefined, record: (n: string, l: Parameters<typeof pool.record>[1]) => pool.record(n, l) };
    const engine = new AutoEngine({ owner: owner.id, cwd: tmpdir(), pool: only, route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter } });
    const l = new Ledger(":memory:");
    const sessionId = l.createSession();
    l.append(sessionId, { kind: "message.user", author: owner, payload: "work" });
    await engine.run({ sessionId, ledger: l, author: owner, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
      instructions: [], tools: [], call: async () => "", steering: () => [] });
    l.close();
  };
  /** Account selection as AutoEngine does it, over the same pool record. */
  const picks = () => {
    const routing: Pool = { accounts: async () => list, limits: (n) => pool.limits(n), record: () => {} };
    return candidates(list.filter((a) => a.provider === "claude"), routing, { preferred: "claude" }, undefined, clock.now).map((a) => a.name);
  };
  /** One real AutoEngine turn over every Claude account: the account it ran on, or the error. */
  const route = async () => {
    let used: string | undefined;
    const adapter: Adapter = { async run(turn) { used = turn.account.name; turn.text("done"); return { outcome: "end", session: "s" }; } };
    const claude = { accounts: async () => list.filter((a) => a.provider === "claude"), limits: (n: string) => pool.limits(n), record: (n: string, l: Parameters<typeof pool.record>[1]) => pool.record(n, l) };
    const engine = new AutoEngine({ owner: owner.id, cwd: tmpdir(), pool: claude, route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter } });
    const l = new Ledger(":memory:");
    const sessionId = l.createSession();
    l.append(sessionId, { kind: "message.user", author: owner, payload: "work" });
    const realNow = Date.now;
    Date.now = () => clock.now; // candidates() defaults to Date.now
    try {
      await engine.run({ sessionId, ledger: l, author: owner, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
        instructions: [], tools: [], call: async () => "", steering: () => [] });
    } finally { Date.now = realNow; l.close(); }
    return used;
  };
  return { root, team, clock, accounts, pool, host, store, codex, member, open, refresh, call, run, picks, route };
}

const limit = (info: object) => ({ type: "rate_limit_event", rate_limit_info: info });

test("Claude setup tokens: run signals reach only their own row, one window per kind, reported values only", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  let { by } = await w.open();
  for (const name of ["claude-a", "claude-b", "claude-c"])
    expect(by[name]).toMatchObject({ source: "setup-token", state: "connected", usage: "not_reported", windows: null, checkedAt: null, canRefresh: false });
  expect(by["claude-a"]!.lastCheck).toBeUndefined();
  expect(by["claude-a"]!.stale).toBeUndefined();
  // Claude Code's own sign-in: no usage source on this host.
  expect(by["Claude Code sign-in on this host"]).toMatchObject({ source: "claude-code-login", usage: "unsupported", canRefresh: false, windows: null });

  // A: a rejected per-model weekly window with no utilization (a reached limit of unreported size), a true 0% 5-hour window, a 37% weekly window.
  await w.run("claude-a", [
    limit({ status: "rejected", rateLimitType: "seven_day_opus", resetsAt: sec(T0 + 30 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0, resetsAt: sec(T0 + 2 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "seven_day", utilization: 0.37, resetsAt: sec(T0 + 72 * HOUR) }),
  ]);
  ({ by } = await w.open());
  const a = by["claude-a"]!;
  expect(a).toMatchObject({ usage: "reported", checkedAt: new Date(T0).toISOString(), canRefresh: false });
  expect(a.windows).toEqual([
    { name: "observed", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: sec(T0 + 2 * HOUR) * 1000, runStatus: "ok" },
    { name: "observed", kind: "seven_day", usedPercent: 37, windowMinutes: 10080, resetsAt: sec(T0 + 72 * HOUR) * 1000, runStatus: "ok" },
    { name: "observed", kind: "seven_day_opus", usedPercent: null, windowMinutes: 10080, resetsAt: sec(T0 + 30 * HOUR) * 1000, limitReached: true, runStatus: "limited" },
  ]);
  expect(by["claude-b"]).toMatchObject({ usage: "not_reported", windows: null, checkedAt: null });

  // B runs later: a reset-only signal shows its reset with usedPercent null, never 0. A is untouched.
  w.clock.now = T0 + 5 * MIN;
  await w.run("claude-b", [limit({ status: "allowed", rateLimitType: "five_hour", resetsAt: sec(T0 + HOUR) })]);
  ({ by } = await w.open());
  expect(by["claude-a"]!.windows).toEqual(a.windows);
  expect(by["claude-a"]!.checkedAt).toBe(a.checkedAt);
  expect(by["claude-b"]).toMatchObject({ usage: "reported", checkedAt: new Date(T0 + 5 * MIN).toISOString(),
    windows: [{ name: "observed", kind: "five_hour", usedPercent: null, windowMinutes: 300, resetsAt: sec(T0 + HOUR) * 1000, runStatus: "ok" }] });

  // C: a silent run (no rate_limit_event) records nothing.
  await w.run("claude-c", []);
  ({ by } = await w.open());
  expect(by["claude-c"]).toMatchObject({ usage: "not_reported", windows: null, checkedAt: null });

  // Past A's 5-hour reset: only that window goes. The rest stay, now stale.
  w.clock.now = T0 + 2 * HOUR + MIN;
  ({ by } = await w.open());
  expect(by["claude-a"]!.windows!.map((x) => x.kind)).toEqual(["seven_day", "seven_day_opus"]);
  expect(by["claude-a"]).toMatchObject({ checkedAt: new Date(T0).toISOString(), stale: true });
  // B's only window has reset: nothing left to show.
  expect(by["claude-b"]).toMatchObject({ usage: "not_reported", windows: null, checkedAt: null });

  // A silent run, and an inferred limit (AutoEngine's "limit" outcome), never make old data look fresh.
  await w.run("claude-a", []);
  w.pool.record("claude-a", { used: 100, resetsAt: w.clock.now + 5 * MIN });
  ({ by } = await w.open());
  expect(by["claude-a"]).toMatchObject({ checkedAt: new Date(T0).toISOString(), stale: true });
  expect(by["claude-a"]!.windows!.map((x) => [x.kind, x.usedPercent, x.limitReached])).toEqual([["seven_day", 37, undefined], ["seven_day_opus", null, true]]);

  // Opening Accounts never reads a setup token's usage from a provider: there is no such read.
  // The only reads are the Codex row's own: the opens at T0, T0+5 min and T0+2 h each fall
  // outside the 120 s freshness bound of an explicit open (#1828, #2189; a plain read keeps the 10-minute TTL).
  expect(w.codex.reads).toBe(3);
});

test("Claude observations survive a reload and a host restart with their observation time", async () => {
  const w = world();
  await w.run("claude-a", [limit({ status: "allowed", rateLimitType: "seven_day", utilization: 0.5, resetsAt: sec(T0 + 48 * HOUR) })]);
  const before = (await w.open()).by["claude-a"]!;
  // Restart: new host source, team store and server over the same directories.
  const again = world({ root: w.root, team: w.team });
  again.clock.now = T0 + 20 * MIN;
  const after = (await again.open()).by["claude-a"]!;
  expect(after.windows).toEqual(before.windows);
  expect(after).toMatchObject({ usage: "reported", checkedAt: new Date(T0).toISOString(), stale: true });
  expect(after.id).toBe(before.id);
});

test("legacy records keep their meaning: no exact flag reads as unknown, never 0", async () => {
  const w = world();
  // Written by the pool before per-window entries existed.
  mkdirSync(join(w.root, "quotas"), { recursive: true });
  atomicFile(join(w.root, "quotas", "claude-c.json"), { used: 0, resetsAt: T0 + HOUR, observedAt: T0 - MIN });
  const { by } = await w.open();
  expect(by["claude-c"]).toMatchObject({ usage: "reported", windows: [{ name: "observed", usedPercent: null, windowMinutes: null, resetsAt: T0 + HOUR }] });
});

test("Codex: an open makes at most one bounded, cached read per account; Refresh skips the TTL but not backoff or concurrency", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", email: "owner@example.test", plan: "pro", windows: [
    { name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: T0 + 3 * HOUR },
    { name: "secondary", usedPercent: 100, windowMinutes: 10080, resetsAt: T0 + 96 * HOUR },
  ] };
  w.codex.hold();
  let { by } = await w.open();
  // Never checked before; the check this open started is in flight.
  expect(by["codex-local"]).toMatchObject({ source: "codex-login", state: "connected", reason: "not_checked", usage: "not_reported",
    windows: null, checkedAt: null, checking: true, canRefresh: true });
  expect(by["codex-local"]!.lastCheck).toBeUndefined();
  ({ by } = await w.open()); // a second open joins it
  expect(w.codex.reads).toBe(1);
  w.codex.release();
  await Bun.sleep(5);

  ({ by } = await w.open());
  const ok = by["codex-local"]!;
  expect(ok).toMatchObject({ usage: "reported", checkedAt: new Date(T0).toISOString(), lastCheck: { at: new Date(T0).toISOString(), ok: true } });
  expect(ok.reason).toBeUndefined();
  expect(ok.checking).toBeUndefined();
  // 0 and 100 are real values.
  expect(ok.windows!.map((x) => [x.name, x.usedPercent, x.windowMinutes])).toEqual([["primary", 0, 300], ["secondary", 100, 10080]]);
  for (let i = 0; i < 5; i++) { w.clock.now += 20_000; await w.open(); }
  expect(w.codex.reads).toBe(1); // reopened within the 120 s open freshness bound (#1828)
  // A member opening Accounts never starts a check of the owner's accounts, and cannot refresh them.
  w.store.setMember(owner, FACTORY, "kabir", "user");
  w.clock.now += 20 * MIN;
  const seen = (await w.open(kabir)).by["codex-local"]!;
  expect(w.codex.reads).toBe(1);
  expect(seen).toMatchObject({ mine: false, canRefresh: false, canDisconnect: false, stale: true });
  expect((await w.refresh(ok.id, kabir)).status).toBe(403);
  expect(w.codex.reads).toBe(1);

  // Refresh skips the TTL and answers with the updated account.
  w.clock.now += MIN;
  const refreshed = await w.refresh(ok.id);
  expect(refreshed.status).toBe(200);
  expect(refreshed.json.account).toMatchObject({ lastCheck: { ok: true, at: new Date(w.clock.now).toISOString() }, checkedAt: new Date(w.clock.now).toISOString() });
  expect(w.codex.reads).toBe(2);
  // Two Refreshes at once share one read.
  w.codex.hold();
  const both = Promise.all([w.refresh(ok.id), w.refresh(ok.id)]);
  await Bun.sleep(5);
  expect(w.codex.reads).toBe(3);
  w.codex.release();
  await both;
  expect(w.codex.reads).toBe(3);

  // A rate-limited read keeps the last good data and backs off.
  const good = (await w.open()).by["codex-local"]!;
  w.clock.now += MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", failure: "rate_limited" };
  const limited = (await w.refresh(ok.id)).json.account as AccountView;
  expect(limited).toMatchObject({ state: "connected", lastCheck: { ok: false, code: "rate_limited" }, windows: good.windows, checkedAt: good.checkedAt, usage: "reported" });
  expect(w.codex.reads).toBe(4);
  await w.refresh(ok.id); // within backoff: no read
  expect(w.codex.reads).toBe(4);
  w.clock.now += 11 * MIN; // past the TTL, still inside the 15-minute rate-limit backoff
  ({ by } = await w.open());
  expect(w.codex.reads).toBe(4);
  expect(by["codex-local"]).toMatchObject({ stale: true, lastCheck: { code: "rate_limited" } });
  w.clock.now += 5 * MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: T0 + 5 * HOUR }] };
  await w.open();
  await Bun.sleep(5);
  expect(w.codex.reads).toBe(5);
  ({ by } = await w.open());
  expect(by["codex-local"]).toMatchObject({ lastCheck: { ok: true }, windows: [{ name: "primary", usedPercent: 12 }] });
  expect(by["codex-local"]!.stale).toBeUndefined();
});

test("Codex failures stay distinguishable and keep the last good data; a slow Refresh answers checking:true", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [{ name: "primary", usedPercent: 40, windowMinutes: 300, resetsAt: T0 + HOUR }] };
  const id = (await w.open()).by["codex-local"]!.id;
  await Bun.sleep(5);
  const good = (await w.open()).by["codex-local"]!;
  const outcomes: [Probe | (() => Probe), object][] = [
    // The account itself could not be read (e.g. 401/403): state unchanged.
    [{ failure: "permission" }, { state: "connected", lastCheck: { ok: false, code: "permission" } }],
    // The app-server could not be started or did not answer.
    [() => { throw new Error("spawn failed"); }, { state: "connected", lastCheck: { ok: false, code: "probe_failed" } }],
    // Signed out: an account state, and a check code.
    [{ type: "apikey" }, { state: "unavailable", reason: "signed_out", lastCheck: { ok: false, code: "signed_out" } }],
  ];
  for (const [result, expected] of outcomes) {
    w.clock.now += 31 * MIN; // past any backoff
    w.codex.result = result;
    const account = (await w.refresh(id)).json.account as AccountView;
    expect(account).toMatchObject({ ...expected, windows: good.windows, checkedAt: good.checkedAt });
    // No Codex failure carries a detail sentence (#2189): those are the sign-in gate's only.
    expect(Object.keys(account.lastCheck!)).toEqual(["at", "ok", "code"]);
  }
  // Read, nothing reported: [] with usage "not_reported", distinct from never checked (null).
  w.clock.now += 31 * MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [] };
  expect((await w.refresh(id)).json.account).toMatchObject({ state: "connected", windows: [], usage: "not_reported", lastCheck: { ok: true } });
  // Slower than refreshWait: the answer says checking, and the result lands later.
  w.clock.now += 31 * MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [{ name: "primary", usedPercent: 55, windowMinutes: 300, resetsAt: w.clock.now + HOUR }] };
  w.codex.hold();
  const slow = (await w.refresh(id)).json.account as AccountView;
  expect(slow).toMatchObject({ checking: true, windows: [] });
  w.codex.release();
  await Bun.sleep(5);
  expect((await w.open()).by["codex-local"]).toMatchObject({ windows: [{ usedPercent: 55 }], lastCheck: { ok: true } });
});

test("a member's own subscription: a plain read (older client) checks it at the 10-minute bound, ?open=1 at 120 s; a failure carries no detail", async () => {
  const w = world();
  w.store.setMember(owner, FACTORY, "kabir", "user");
  w.member.result = { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x",
    windows: [{ name: "primary", usedPercent: 63, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }] };
  const login = await w.store.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus" });
  w.member.finish!(true);
  await Bun.sleep(10);
  expect(w.store.loginStatus(kabir, FACTORY, login.id).status).toBe("completed");
  const plain = async () => { await w.call(kabir, "GET", "/team"); await Bun.sleep(5); };
  const base = w.member.reads;
  const ownerReads = w.codex.reads;
  await plain();
  expect(w.member.reads).toBe(base + 1);
  for (let i = 0; i < 10; i++) { w.clock.now += 15_000; await plain(); }
  expect(w.member.reads).toBe(base + 1); // 150 s of 15 s polls: inside 10 minutes
  await w.open(kabir); await Bun.sleep(5);
  expect(w.member.reads).toBe(base + 2); // the explicit open's 120 s bound
  w.clock.now += USAGE_TTL_MS;
  w.member.result = { type: "chatgpt", email: "kabir@example.test", failure: "rate_limited" };
  await plain();
  expect(w.member.reads).toBe(base + 3);
  const row = (await w.open(kabir)).by["kabir-plus"]!;
  expect(row.lastCheck).toEqual({ at: new Date(w.clock.now).toISOString(), ok: false, code: "rate_limited" });
  expect(w.codex.reads).toBe(ownerReads); // a member never starts the owner's checks
});

/** The rows a viewer sees, with random subscription ids made stable. */
function snapshot(team: Record<string, any>) {
  const ids = new Map<string, string>();
  return {
    canAdd: team.canAdd,
    accounts: (team.accounts as AccountView[]).map((a) => {
      const id = a.id.startsWith("ms_") ? (ids.get(a.id) ?? ids.set(a.id, "ms_" + String(ids.size + 1).padStart(12, "0")).get(a.id)!) : a.id;
      return { ...a, id };
    }),
  };
}

test("contract fixture: 3 Claude + 1 Codex for the owner and for a member (accountsUsage.json)", async () => {
  const w = world();
  // A member with a connected subscription of their own, through the real device-login path.
  w.store.setMember(owner, FACTORY, "kabir", "user");
  w.clock.now = T0 - 30 * MIN;
  w.member.result = { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x",
    windows: [{ name: "primary", usedPercent: 63, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }] };
  const login = await w.store.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus" });
  w.member.finish!(true);
  await Bun.sleep(10);
  expect(w.store.loginStatus(kabir, FACTORY, login.id).status).toBe("completed");
  w.clock.now = T0;

  await w.run("claude-a", [
    limit({ status: "rejected", rateLimitType: "seven_day_opus", resetsAt: sec(T0 + 30 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0, resetsAt: sec(T0 + 2 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "seven_day", utilization: 0.37, resetsAt: sec(T0 + 72 * HOUR) }),
  ]);
  w.clock.now = T0 - 20 * MIN;
  await w.run("claude-b", [limit({ status: "allowed", rateLimitType: "five_hour", resetsAt: sec(T0 + HOUR) })]);
  w.clock.now = T0;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [
    { name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: T0 + 3 * HOUR },
    { name: "secondary", usedPercent: 100, windowMinutes: 10080, resetsAt: T0 + 96 * HOUR },
  ] };
  w.codex.hold();
  const checking = snapshot((await w.open()).team);
  w.codex.release();
  await Bun.sleep(5);
  const ownerView = snapshot((await w.open()).team);
  // A failed later check keeps the last good data.
  w.clock.now = T0 + MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", failure: "rate_limited" };
  const failedId = ownerView.accounts.find((a) => a.label === "codex-local")!.id;
  await w.refresh(failedId);
  const failed = snapshot((await w.open()).team).accounts.find((a) => a.label === "codex-local");

  // The member's own view: other holders' usage is visible (the shipped contract), with no capabilities on rows that are not theirs.
  // Their own subscription was read 30 minutes ago, so this open checks it again (and only it).
  w.member.result = { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x",
    windows: [{ name: "primary", usedPercent: 64, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }] };
  const reads = { owner: w.codex.reads, member: w.member.reads };
  await w.open(kabir);
  await Bun.sleep(5);
  expect({ owner: w.codex.reads, member: w.member.reads }).toEqual({ owner: reads.owner, member: reads.member + 1 });
  const memberView = snapshot((await w.open(kabir)).team);

  const actual = { checking: checking.accounts.find((a) => a.label === "codex-local"), owner: ownerView, failed, member: memberView };
  if (process.env.WRITE_USAGE_FIXTURE) writeFileSync(process.env.WRITE_USAGE_FIXTURE, JSON.stringify(actual, null, 2) + "\n");
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "accountsUsage.json"), "utf8"));
  expect(actual).toEqual({ checking: fixture.checking, owner: fixture.owner, failed: fixture.failed, member: fixture.member });

  // Both sides of member visibility, and nothing private anywhere.
  for (const row of memberView.accounts.filter((a) => a.holder !== "user:kabir")) expect(row).toMatchObject({ mine: false, canRefresh: false, canDisconnect: false });
  expect(memberView.accounts.find((a) => a.label === "claude-a")!.windows!.length).toBe(3);
  expect(memberView.accounts.some((a) => a.source === "env" || a.source === "claude-code-login")).toBe(false);
  expect(memberView.canAdd).toEqual({ codex: { method: "device" } });
  const text = JSON.stringify(fixture);
  for (const secret of ["example.test", "oat01", "claude:claude", "codex:codex", w.root, w.team]) expect(text).not.toContain(secret);
  expect(USAGE_TTL_MS).toBe(10 * MIN);
});

const FIXTURE = () => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "accountsUsage.json"), "utf8"));

test("rate_limit_event parser fixture (synthetic lines): reported values only, limitReached only on a rejection, selection unchanged", async () => {
  const { rateLimitEvents } = FIXTURE();
  expect(rateLimitEvents.synthetic).toContain("Not captured from a provider");
  const cases = rateLimitEvents.cases as { case: string; line: string; window: UsageWindow; routingUsed: number; picked: boolean }[];
  expect(cases.length).toBe(9);
  for (const c of cases) {
    const run = world();
    run.codex.result = { type: "chatgpt", windows: [] };
    await run.run("claude-a", [c.line]);
    // Read back after a reload: a new pool, host source and team store over the same files.
    const w = world({ root: run.root, team: run.team });
    w.codex.result = { type: "chatgpt", windows: [] };
    const row = (await w.open()).by["claude-a"]!;
    expect({ case: c.case, windows: row.windows, usage: row.usage }).toEqual({ case: c.case, windows: [c.window], usage: "reported" });
    // Routing reads only the top-level record, with the same value as before #1294.
    expect({ case: c.case, used: w.pool.limits("claude-a")?.used, picked: w.picks().includes("claude-a") })
      .toEqual({ case: c.case, used: c.routingUsed, picked: c.picked });
  }
});

test("Refresh is enforced where canRefresh is decided: refused before any host, probe, token or provider action", async () => {
  const w = world();
  const riya: Principal = { kind: "user", id: "riya" };
  w.store.setMember(owner, FACTORY, "kabir", "user");
  w.store.setMember(owner, FACTORY, "riya", "admin");
  w.member.result = { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x",
    windows: [{ name: "primary", usedPercent: 63, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }] };
  const login = await w.store.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus" });
  w.member.finish!(true);
  await Bun.sleep(10);
  const sub = w.store.loginStatus(kabir, FACTORY, login.id).subscription!.id;
  const lines = [
    limit({ status: "rejected", rateLimitType: "seven_day_opus", resetsAt: sec(T0 + 30 * HOUR) }),
    limit({ status: "rejected", rateLimitType: "seven_day_sonnet", utilization: 1.0, resetsAt: sec(T0 + 40 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: sec(T0 + 2 * HOUR) }),
  ].map((e) => JSON.stringify(e));
  await w.run("claude-a", lines);
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [{ name: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }] };
  const { by } = await w.open();
  await Bun.sleep(5);
  const claudeA = by["claude-a"]!;
  const codexId = by["codex-local"]!.id;
  const signIn = by["Claude Code sign-in on this host"]!;

  // Everything a refused Refresh must never reach.
  const n = { hostRefresh: 0, hostOpen: 0, tokens: 0 };
  const hostRefresh = w.host.refresh.bind(w.host);
  w.host.refresh = (key: string) => { n.hostRefresh++; return hostRefresh(key); };
  const hostOpen = w.host.open.bind(w.host);
  w.host.open = (keys: string[], kind: OpenKind) => { n.hostOpen++; return hostOpen(keys, kind); };
  const token = w.accounts.token;
  w.accounts.token = async (name: string) => { n.tokens++; return token(name); };
  const counters = () => ({ ...n, codexReads: w.codex.reads, memberReads: w.member.reads });
  const post = (who: Principal, path: string) => w.call(who, "POST", path);
  const untouched = async (who: Principal, path: string) => {
    const before = counters();
    const r = await post(who, path);
    expect({ path, counters: counters() }).toEqual({ path, counters: before });
    return r;
  };
  const refused = { status: 409, json: { error: NO_USAGE_READ, code: "refresh_unsupported" } };
  const holderOnly = { status: 403, json: { error: "Only the account holder can refresh it", code: "forbidden" } };

  // Setup tokens and the host sign-in: canRefresh false, and the route agrees, every time (a stale UI never gets 200).
  expect(claudeA.canRefresh).toBe(false);
  for (let i = 0; i < 3; i++) expect(await untouched(owner, "/accounts/" + claudeA.id + "/refresh")).toEqual(refused);
  expect(await untouched(owner, "/accounts/" + signIn.id + "/refresh")).toEqual(refused);
  expect(await untouched(kabir, "/accounts/" + claudeA.id + "/refresh")).toEqual(refused);
  expect(await untouched(riya, "/accounts/" + claudeA.id + "/refresh")).toEqual(refused);
  // Holder-only: a member or an Admin on the owner's Codex, an Admin or the owner on a member's subscription.
  expect(await untouched(kabir, "/accounts/" + codexId + "/refresh")).toEqual(holderOnly);
  for (const who of [riya, owner]) {
    expect(await untouched(who, "/accounts/" + sub + "/refresh")).toEqual(holderOnly);
    expect(await untouched(who, "/subscriptions/" + sub + "/refresh")).toEqual(holderOnly);
  }
  // Unknown or invisible ids: 404, nothing touched.
  expect((await untouched(owner, "/accounts/acc_0000000000000000/refresh")).status).toBe(404);
  expect((await untouched(owner, "/accounts/ms_000000000000/refresh")).status).toBe(404);
  expect((await untouched(kabir, "/accounts/" + signIn.id + "/refresh")).status).toBe(404);
  // The holder's own subscription, turned off: refused until it is on again.
  expect((await w.call(kabir, "PATCH", "/subscriptions/" + sub, { enabled: false })).status).toBe(200);
  const off = (await w.open(kabir)).by["kabir-plus"]!;
  expect(off.canRefresh).toBe(false);
  expect((await untouched(kabir, "/accounts/" + sub + "/refresh")).json).toMatchObject({ code: "not_connected" });
  expect((await w.call(kabir, "PATCH", "/subscriptions/" + sub, { enabled: true })).status).toBe(200);

  // Allowed: exactly the rows whose canRefresh is true.
  expect((await w.open(kabir)).by["kabir-plus"]!.canRefresh).toBe(true);
  await Bun.sleep(5); // the check that open started
  let before = counters();
  w.clock.now += MIN;
  w.member.result = { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x",
    windows: [{ name: "primary", usedPercent: 70, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }] };
  const own = await post(kabir, "/accounts/" + sub + "/refresh");
  expect(own.status).toBe(200);
  expect(own.json.account).toMatchObject({ id: sub, canRefresh: true, windows: [{ usedPercent: 70 }], lastCheck: { ok: true } });
  expect(counters()).toEqual({ ...before, memberReads: before.memberReads + 1 });
  expect((await post(kabir, "/subscriptions/" + sub + "/refresh")).status).toBe(200);

  before = counters();
  w.clock.now += MIN;
  w.codex.result = { type: "chatgpt", email: "owner@example.test", windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }] };
  const codexRequest = { method: "POST", path: "/factories/" + FACTORY + "/accounts/" + codexId + "/refresh", as: "owner" };
  const codex = await post(owner, "/accounts/" + codexId + "/refresh");
  expect(codex.status).toBe(200);
  expect(counters()).toEqual({ ...before, hostRefresh: before.hostRefresh + 1, codexReads: before.codexReads + 1 });

  // The #1283 fixture: (a) refused setup token, (b) a Claude row after one observed run, (c) the owner's Codex Refresh, (d) a member.
  const actual = {
    a: { request: { method: "POST", path: "/factories/" + FACTORY + "/accounts/" + claudeA.id + "/refresh", as: "owner" }, status: refused.status, body: refused.json },
    b: { lines, row: claudeA },
    c: { request: codexRequest, status: codex.status, body: codex.json, codexReads: 1 },
    d: { request: { method: "POST", path: "/factories/" + FACTORY + "/accounts/" + codexId + "/refresh", as: "member (role user)" }, status: holderOnly.status, body: holderOnly.json },
  };
  expect(actual).toEqual(FIXTURE().refresh);
  expect(JSON.stringify(actual)).not.toContain("example.test");
});

test("a rejection with a partial measurement shows that measurement and limitReached; routing still skips the account (#1368)", async () => {
  const { partialUtilization: p } = FIXTURE();
  const run = world();
  run.codex.result = { type: "chatgpt", windows: [] };
  await run.run("claude-a", [p.line]);
  const w = world({ root: run.root, team: run.team }); // reload
  w.codex.result = { type: "chatgpt", windows: [] };
  const res = await w.call(owner, p.request.method, p.request.path.replace("/factories/" + FACTORY, ""));
  const row = (res.json.accounts as AccountView[]).find((a) => a.label === "claude-a")!;
  const actual = { line: p.line, request: p.request, status: res.status, row };
  if (process.env.WRITE_PARTIAL_FIXTURE) writeFileSync(process.env.WRITE_PARTIAL_FIXTURE, JSON.stringify(actual, null, 2));
  expect(actual).toEqual(p);
  expect(row.windows).toEqual([{ name: "observed", kind: "seven_day", usedPercent: 42, windowMinutes: 10080, resetsAt: 1797498000 * 1000, limitReached: true, runStatus: "limited" }]);
  // Routing reads the top-level record, as before: 100 until the provider's reset, so the account is skipped.
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 100, resetsAt: 1797498000 * 1000 });
  expect(w.picks()).toEqual(["claude-b", "claude-c"]);
});

test("routing: a rejected window keeps the account skipped until that kind's reset, whatever a later signal for another kind says (#1361)", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  // One run: the weekly window is rejected, then the 5-hour window is allowed at 42%.
  await w.run("claude-a", [
    limit({ status: "rejected", rateLimitType: "seven_day", resetsAt: sec(T0 + 72 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: sec(T0 + 2 * HOUR) }),
  ]);
  // The latest signal alone (what routing read before) would offer the account at 42.
  expect(JSON.parse(readFileSync(join(w.root, "quotas", "claude-a.json"), "utf8"))).toMatchObject({ used: 42, resetsAt: sec(T0 + 2 * HOUR) * 1000 });
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 100, resetsAt: sec(T0 + 72 * HOUR) * 1000 });
  expect(w.picks()).not.toContain("claude-a");
  expect(await w.route()).not.toBe("claude-a");
  // Past the 5-hour reset: still exhausted by the weekly window.
  w.clock.now = T0 + 3 * HOUR;
  expect(w.picks()).not.toContain("claude-a");
  // Past the weekly reset: selectable again.
  w.clock.now = sec(T0 + 72 * HOUR) * 1000 + 1;
  expect(w.pool.limits("claude-a")).toBeUndefined();
  expect(w.picks()).toContain("claude-a");
  // Display is #1294's, unchanged.
  w.clock.now = T0;
  expect((await w.open()).by["claude-a"]!.windows).toEqual([
    { name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: sec(T0 + 2 * HOUR) * 1000, runStatus: "ok" },
    { name: "observed", kind: "seven_day", usedPercent: null, windowMinutes: 10080, resetsAt: sec(T0 + 72 * HOUR) * 1000, limitReached: true, runStatus: "limited" },
  ]);
  // A later allowed signal for the rejected kind itself lifts it.
  await w.run("claude-a", [limit({ status: "allowed", rateLimitType: "seven_day", utilization: 0.5, resetsAt: sec(T0 + 72 * HOUR) })]);
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 50 });
  expect(w.picks()).toContain("claude-a");
});

test("routing: a rejection with no reset skips the account for the fallback cooldown only, which is never shown (#1361)", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  await w.run("claude-a", [limit({ status: "rejected", rateLimitType: "five_hour" })]);
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 100, resetsAt: T0 + 5 * MIN });
  w.clock.now = T0 + 5 * MIN - 1;
  expect(w.picks()).not.toContain("claude-a");
  w.clock.now = T0 + 5 * MIN;
  expect(w.pool.limits("claude-a")).toBeUndefined();
  expect(w.picks()).toContain("claude-a");
  expect((await w.open()).by["claude-a"]!.windows).toEqual([
    { name: "observed", kind: "five_hour", usedPercent: null, windowMinutes: 300, resetsAt: null, limitReached: true, runStatus: "limited" },
  ]);
});

test("routing: allowed-only signals and inferred limits read as before; several kinds route on the highest (#1361)", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  const top = (name: string) => JSON.parse(readFileSync(join(w.root, "quotas", name + ".json"), "utf8"));
  // One allowed signal, with and without a measurement: the same value as the latest record.
  await w.run("claude-a", [limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: sec(T0 + 2 * HOUR) })]);
  await w.run("claude-b", [limit({ status: "allowed_warning", rateLimitType: "seven_day", resetsAt: sec(T0 + 72 * HOUR) })]);
  for (const name of ["claude-a", "claude-b"])
    expect({ used: w.pool.limits(name)!.used, resetsAt: w.pool.limits(name)!.resetsAt }).toEqual({ used: top(name).used, resetsAt: top(name).resetsAt });
  expect(w.picks()).toEqual(["claude-c", "claude-a", "claude-b"]);
  // An inferred limit (AutoEngine's "limit" outcome) still skips the account for its cooldown.
  w.pool.record("claude-a", { used: 100, resetsAt: T0 + 5 * MIN });
  expect(w.picks()).not.toContain("claude-a");
  w.clock.now = T0 + 5 * MIN;
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 42 }); // its 5-hour window still counts
  expect(w.picks()).toContain("claude-a");
  // Two allowed kinds in one run: the highest unexpired one, not just the latest.
  await w.run("claude-c", [
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.8, resetsAt: sec(T0 + 2 * HOUR) }),
    limit({ status: "allowed", rateLimitType: "seven_day", utilization: 0.3, resetsAt: sec(T0 + 72 * HOUR) }),
  ]);
  expect(top("claude-c").used).toBe(30);
  expect(w.pool.limits("claude-c")).toMatchObject({ used: 80, resetsAt: sec(T0 + 2 * HOUR) * 1000 });
  w.clock.now = sec(T0 + 2 * HOUR) * 1000;
  expect(w.pool.limits("claude-c")).toMatchObject({ used: 30, resetsAt: sec(T0 + 72 * HOUR) * 1000 });
});

test("routing: a record without per-kind windows reads exactly as before (#1361)", async () => {
  const w = world();
  mkdirSync(join(w.root, "quotas"), { recursive: true });
  const legacy = { used: 100, resetsAt: T0 + HOUR, exact: true, observedAt: T0 - MIN };
  atomicFile(join(w.root, "quotas", "claude-a.json"), legacy);
  const older = { used: 40, resetsAt: T0 + HOUR, observedAt: T0 - MIN };
  atomicFile(join(w.root, "quotas", "claude-b.json"), older);
  expect(w.pool.limits("claude-a")).toEqual(legacy);
  expect(w.pool.limits("claude-b")).toEqual(older);
  expect(w.picks()).toEqual(["claude-c", "claude-b"]);
  w.clock.now = T0 + HOUR;
  expect(w.pool.limits("claude-a")).toBeUndefined();
  expect(w.picks()).toEqual(["claude-a", "claude-b", "claude-c"]);
});

// #1577: Claude's rate_limit_event carries utilization only sometimes, so an unmeasured
// signal for the same, still open window must not erase the stored measurement.
const FALLBACK = 5 * MIN; // Subscriptions' routing cooldown when the provider gave no reset
const R = sec(T0 + 2 * HOUR) * 1000; // a five_hour reset as stored (ms)
const s = (ms: number) => ms / 1000; // as the provider sends it (seconds)
const five = (info: object) => limit({ status: "allowed", rateLimitType: "five_hour", ...info });
const week = (info: object) => limit({ status: "allowed", rateLimitType: "seven_day", ...info });
const stored = (w: { root: string }, name = "claude-a") => JSON.parse(readFileSync(join(w.root, "quotas", name + ".json"), "utf8"));

test("1. measured 42, then an allowed signal without a figure for the same window: 42, its reset and its observation time are kept (#1577)", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  await w.run("claude-a", [five({ utilization: 0.42, resetsAt: s(R) })]);
  const entry = stored(w).windows.five_hour;
  expect(entry).toEqual({ used: 42, resetsAt: R, observedAt: T0, status: "allowed" });
  w.clock.now = T0 + 10 * MIN;
  await w.run("claude-a", [five({ resetsAt: s(R) })]);
  expect(stored(w).windows.five_hour).toEqual(entry);
  // The top-level latest signal is written as today: the event's routing value and time.
  expect(stored(w)).toMatchObject({ used: 0, resetsAt: R, exact: false, observedAt: T0 + 10 * MIN });
  // Settings shows the measurement with its own time, never a fresher one.
  const row = (await w.open()).by["claude-a"]!;
  expect(row.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: R, runStatus: "ok" }]);
  expect(row.checkedAt).toBe(new Date(T0).toISOString());
  // Selection (limits() unchanged): 42 from the kept window, where it read 0 before #1577, until the window resets.
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 42, resetsAt: R });
  w.clock.now = R - 1;
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 42, resetsAt: R });
  w.clock.now = R;
  expect(w.pool.limits("claude-a")).toBeUndefined();
});

test("2. kept the same way for a signal without a reset, a 0 reading, a JSON null and allowed_warning (#1577)", async () => {
  // The kept entry takes the newer signal's own status (#1828); value, reset and time stay.
  const cases: { case: string; first: object; then: object | string; used: number; status?: string }[] = [
    { case: "2. no resetsAt: the stored reset R stays", first: five({ utilization: 0.42, resetsAt: s(R) }), then: five({}), used: 42 },
    { case: "a stored 0 is a reading like any other", first: five({ utilization: 0, resetsAt: s(R) }), then: five({ resetsAt: s(R) }), used: 0 },
    { case: '"utilization": null is no figure', first: five({ utilization: 0.42, resetsAt: s(R) }),
      then: `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":null,"resetsAt":${s(R)}}}`, used: 42 },
    { case: "allowed_warning is not a rejection", first: five({ utilization: 0.42, resetsAt: s(R) }), then: five({ status: "allowed_warning", resetsAt: s(R) }), used: 90, status: "allowed_warning" },
  ];
  for (const c of cases) {
    const w = world();
    await w.run("claude-a", [c.first]);
    const entry = stored(w).windows.five_hour;
    w.clock.now = T0 + 10 * MIN;
    await w.run("claude-a", [c.then]);
    expect({ case: c.case, entry: stored(w).windows.five_hour }).toEqual({ case: c.case, entry: { ...entry, status: c.status ?? "allowed" } });
    expect({ case: c.case, observedAt: entry.observedAt, resetsAt: entry.resetsAt }).toEqual({ case: c.case, observedAt: T0, resetsAt: R });
    // Selection: the highest of the kept window and the latest signal (allowed_warning routes at 90, as today).
    expect({ case: c.case, used: w.pool.limits("claude-a")?.used }).toEqual({ case: c.case, used: c.used });
  }
});

test("a measured window without a reset is kept only until its own fallback expiry, which an unmeasured signal never extends (#1577)", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  await w.run("claude-a", [five({ utilization: 0.42 })]);
  await w.run("claude-b", [five({ utilization: 0.42 })]);
  const entry = stored(w).windows.five_hour;
  expect(entry).toEqual({ used: 42, resetsAt: null, observedAt: T0, status: "allowed" });
  // Just inside: kept, still null, still observed at T0. No reset made up, no fresher time.
  w.clock.now = T0 + FALLBACK - 1;
  await w.run("claude-a", [five({})]);
  expect(stored(w).windows.five_hour).toEqual(entry);
  // limits(): the kept 42 expires at exactly T0 + FALLBACK, then the latest-signal rule applies as today (routing 0).
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 42, resetsAt: T0 + FALLBACK });
  w.clock.now = T0 + FALLBACK;
  expect(w.pool.limits("claude-a")).toMatchObject({ used: 0, resetsAt: T0 + FALLBACK - 1 + FALLBACK });
  // Settings shows the carried entry exactly as the original: its value, no reset, its own time.
  const row = (await w.open()).by["claude-a"]!;
  expect(row.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: null, runStatus: "ok" }]);
  expect(row.checkedAt).toBe(new Date(T0).toISOString());
  // At the expiry itself, and past it: null, as today.
  await w.run("claude-b", [five({})]);
  expect(stored(w, "claude-b").windows.five_hour).toEqual({ used: null, resetsAt: null, observedAt: T0 + FALLBACK, status: "allowed" });
  w.clock.now = T0 + FALLBACK + 1;
  await w.run("claude-a", [five({})]);
  expect(stored(w).windows.five_hour).toEqual({ used: null, resetsAt: null, observedAt: T0 + FALLBACK + 1, status: "allowed" });
  expect((await w.open()).by["claude-a"]!.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: null, windowMinutes: 300, resetsAt: null, runStatus: "ok" }]);
});

test("3–6. null as today when the window rolled or expired or the stored entry has no figure; a rejection stays null + limited; a new figure replaces (#1577)", async () => {
  const measured = five({ utilization: 0.42, resetsAt: s(R) });
  const R2 = R + 5 * HOUR;
  const M55 = Math.min(100, 0.55 * 100); // claudeQuota's own value for 0.55 (55.00000000000001), unchanged by #1577
  const cases: { case: string; first?: object; now: number; then: object; entry: object; used: number | undefined }[] = [
    { case: "3. a later reset R2: the window rolled", now: T0 + MIN, then: five({ resetsAt: s(R2) }), entry: { used: null, resetsAt: R2, observedAt: T0 + MIN, status: "allowed" }, used: 0 },
    { case: "3. an earlier reset", now: T0 + MIN, then: five({ resetsAt: s(R - HOUR) }), entry: { used: null, resetsAt: R - HOUR, observedAt: T0 + MIN, status: "allowed" }, used: 0 },
    { case: "4. past the stored reset, no reset given", now: R + 1, then: five({}), entry: { used: null, resetsAt: null, observedAt: R + 1, status: "allowed" }, used: 0 },
    { case: "4. at the stored reset, the same reset given", now: R, then: five({ resetsAt: s(R) }), entry: { used: null, resetsAt: R, observedAt: R, status: "allowed" }, used: undefined },
    { case: "5. rejected without a figure", now: T0 + MIN, then: five({ status: "rejected", resetsAt: s(R) }),
      entry: { used: null, resetsAt: R, observedAt: T0 + MIN, limited: true, status: "rejected" }, used: 100 },
    { case: "5. rejected without a figure or a reset", now: T0 + MIN, then: five({ status: "rejected" }),
      entry: { used: null, resetsAt: null, observedAt: T0 + MIN, limited: true, status: "rejected" }, used: 100 },
    { case: "6. a new figure 55", now: T0 + MIN, then: five({ utilization: 0.55, resetsAt: s(R) }), entry: { used: M55, resetsAt: R, observedAt: T0 + MIN, status: "allowed" }, used: M55 },
    { case: "6. a new figure 0", now: T0 + MIN, then: five({ utilization: 0, resetsAt: s(R) }), entry: { used: 0, resetsAt: R, observedAt: T0 + MIN, status: "allowed" }, used: 0 },
    { case: "6. a new figure without a reset", now: T0 + MIN, then: five({ utilization: 0.55 }), entry: { used: M55, resetsAt: null, observedAt: T0 + MIN, status: "allowed" }, used: M55 },
    { case: "stored rejection, then allowed without a figure", first: five({ status: "rejected", resetsAt: s(R) }), now: T0 + MIN, then: five({ resetsAt: s(R) }),
      entry: { used: null, resetsAt: R, observedAt: T0 + MIN, status: "allowed" }, used: 0 },
    { case: "stored without a figure, then allowed without a figure", first: five({ resetsAt: s(R) }), now: T0 + MIN, then: five({ resetsAt: s(R) }),
      entry: { used: null, resetsAt: R, observedAt: T0 + MIN, status: "allowed" }, used: 0 },
  ];
  for (const c of cases) {
    const w = world();
    await w.run("claude-a", [c.first ?? measured]);
    w.clock.now = c.now;
    await w.run("claude-a", [c.then]);
    expect({ case: c.case, entry: stored(w).windows.five_hour }).toEqual({ case: c.case, entry: c.entry });
    expect({ case: c.case, used: w.pool.limits("claude-a")?.used }).toEqual({ case: c.case, used: c.used });
    if (c.used === 100) expect({ case: c.case, picked: w.picks().includes("claude-a") }).toEqual({ case: c.case, picked: false });
  }
});

test("7. a five_hour signal never touches seven_day, and one account's signal leaves another account's file byte-identical (#1577)", async () => {
  const w = world();
  const R7 = sec(T0 + 72 * HOUR) * 1000;
  for (const name of ["claude-a", "claude-b"])
    await w.run(name, [five({ utilization: 0.42, resetsAt: s(R) }), week({ utilization: 0.37, resetsAt: s(R7) })]);
  const { five_hour, seven_day } = stored(w).windows;
  const b = readFileSync(join(w.root, "quotas", "claude-b.json"), "utf8");
  w.clock.now = T0 + MIN;
  await w.run("claude-a", [five({ resetsAt: s(R) })]); // kept
  expect(stored(w).windows).toEqual({ five_hour, seven_day });
  await w.run("claude-a", [five({ resetsAt: s(R + 5 * HOUR) })]); // rolled: null for five_hour only
  expect(stored(w).windows).toEqual({ five_hour: { used: null, resetsAt: R + 5 * HOUR, observedAt: T0 + MIN, status: "allowed" }, seven_day });
  await w.run("claude-a", [week({ resetsAt: s(R7) })]); // kept: seven_day 37, five_hour still null
  expect(stored(w).windows).toEqual({ five_hour: { used: null, resetsAt: R + 5 * HOUR, observedAt: T0 + MIN, status: "allowed" }, seven_day });
  expect(readFileSync(join(w.root, "quotas", "claude-b.json"), "utf8")).toBe(b);
});

test("8. reload: a fresh pool on the same store carries the measurement forward, and Settings still shows 42 (#1577)", async () => {
  const first = world();
  await first.run("claude-a", [five({ utilization: 0.42, resetsAt: s(R) })]);
  const second = world({ root: first.root, team: first.team }); // a fresh Subscriptions instance on the same store
  second.clock.now = T0 + 10 * MIN;
  await second.run("claude-a", [five({ resetsAt: s(R) })]);
  const third = world({ root: first.root, team: first.team });
  third.clock.now = T0 + 15 * MIN;
  third.codex.result = { type: "chatgpt", windows: [] };
  const row = (await third.open()).by["claude-a"]!;
  expect(row.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: R, runStatus: "ok" }]);
  expect(row).toMatchObject({ usage: "reported", checkedAt: new Date(T0).toISOString() });
  expect(third.pool.limits("claude-a")).toMatchObject({ used: 42, resetsAt: R });
});

test("stored files from before still load: a top-level-only record (b91aa5a) carries nothing; a dev record carries its window (#1577)", async () => {
  const w = world();
  mkdirSync(join(w.root, "quotas"), { recursive: true });
  // b91aa5a: top-level fields only. Its `used` is a routing value, never a window measurement.
  atomicFile(join(w.root, "quotas", "claude-a.json"), { used: 40, resetsAt: R, exact: true, observedAt: T0 - MIN });
  // dev 1331da8: top-level plus per-kind windows.
  const dev = { used: 42, resetsAt: R, exact: true, observedAt: T0 - MIN, windows: { five_hour: { used: 42, resetsAt: R, observedAt: T0 - MIN } } };
  atomicFile(join(w.root, "quotas", "claude-b.json"), dev);
  // A window without an observation time is not shown or routed on, so it is not carried either.
  atomicFile(join(w.root, "quotas", "claude-c.json"), { ...dev, windows: { five_hour: { used: 42, resetsAt: R } } });
  for (const name of ["claude-a", "claude-b", "claude-c"]) await w.run(name, [five({ resetsAt: s(R) })]);
  expect(stored(w, "claude-a").windows).toEqual({ five_hour: { used: null, resetsAt: R, observedAt: T0, status: "allowed" } });
  // The dev entry (no status) keeps its measurement and takes the newer signal's status (#1828).
  expect(stored(w, "claude-b").windows).toEqual({ five_hour: { ...dev.windows.five_hour, status: "allowed" } });
  expect(stored(w, "claude-c").windows).toEqual({ five_hour: { used: null, resetsAt: R, observedAt: T0, status: "allowed" } });
});

// #1828: setup-token rows carry the provider's own status per observed window as
// runStatus, only when the run's rate_limit_event sent a documented one
// (SDKRateLimitEvent.rate_limit_info.status). It is never derived from a figure.
test("runStatus: allowed → ok, allowed_warning → warning, rejected → limited, and absent whenever the provider sent no status (old and new files); a measured 0 with and without a status stay distinct", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [{ name: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: T0 + HOUR }] };
  const R5 = sec(T0 + 2 * HOUR), R7 = sec(T0 + 72 * HOUR), R7o = sec(T0 + 30 * HOUR);
  // A: a measured 0 with status allowed, a warning, a rejection.
  await w.run("claude-a", [
    limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0, resetsAt: R5 }),
    limit({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.81, resetsAt: R7 }),
    limit({ status: "rejected", rateLimitType: "seven_day_opus", resetsAt: R7o }),
  ]);
  // B (new file): a measured 0 with no status at all, and a figure with an undocumented status.
  await w.run("claude-b", [
    `{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0,"resetsAt":${R5}}}`,
    limit({ status: "nearly_there", rateLimitType: "seven_day", utilization: 0.37, resetsAt: R7 }),
  ]);
  // C (a quota file written before #1828): its entries have no status.
  mkdirSync(join(w.root, "quotas"), { recursive: true });
  atomicFile(join(w.root, "quotas", "claude-c.json"), { used: 37, resetsAt: R7 * 1000, exact: true, observedAt: T0,
    windows: { five_hour: { used: 0, resetsAt: R5 * 1000, observedAt: T0 }, seven_day: { used: 37, resetsAt: R7 * 1000, observedAt: T0 } } });
  await w.open(); // the open reads Codex
  await Bun.sleep(5);
  const { by } = await w.open();
  const okZero = { name: "observed", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: R5 * 1000, runStatus: "ok" };
  const warning = { name: "observed", kind: "seven_day", usedPercent: 81, windowMinutes: 10080, resetsAt: R7 * 1000, runStatus: "warning" };
  const limited = { name: "observed", kind: "seven_day_opus", usedPercent: null, windowMinutes: 10080, resetsAt: R7o * 1000, limitReached: true, runStatus: "limited" };
  const bareZero = { name: "observed", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: R5 * 1000 };
  const bare37 = { name: "observed", kind: "seven_day", usedPercent: 37, windowMinutes: 10080, resetsAt: R7 * 1000 };
  expect(by["claude-a"]!.windows).toEqual([okZero, warning, limited] as UsageWindow[]);
  expect(by["claude-b"]!.windows).toEqual([bareZero, bare37] as UsageWindow[]); // new file, no documented status
  expect(by["claude-c"]!.windows).toEqual([bareZero, bare37] as UsageWindow[]); // old file
  for (const name of ["claude-b", "claude-c"])
    expect({ name, keys: by[name]!.windows!.some((x) => "runStatus" in x) }).toEqual({ name, keys: false });
  // Distinct on the row: a measured 0 with status ok, a measured 0 without, a warning, a limit, no status.
  expect(new Set([okZero, bareZero, warning, limited, bare37].map((x) => JSON.stringify(x))).size).toBe(5);
  // Codex rows are unchanged: the probe's windows exactly, with no runStatus.
  expect(by["codex-local"]!.windows).toEqual([{ name: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: T0 + HOUR }]);
});

test("runStatus on a kept measurement (#1577): a warning without a figure keeps 42, its reset and time, and shows warning; a later allowed shows ok", async () => {
  const w = world();
  w.codex.result = { type: "chatgpt", windows: [] };
  const R5 = sec(T0 + 2 * HOUR);
  await w.run("claude-a", [limit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: R5 })]);
  w.clock.now = T0 + 10 * MIN;
  await w.run("claude-a", [limit({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: R5 })]);
  const stored = JSON.parse(readFileSync(join(w.root, "quotas", "claude-a.json"), "utf8")).windows.five_hour;
  expect(stored).toEqual({ used: 42, resetsAt: R5 * 1000, observedAt: T0, status: "allowed_warning" });
  let row = (await w.open()).by["claude-a"]!;
  expect(row.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: R5 * 1000, runStatus: "warning" }]);
  expect(row.checkedAt).toBe(new Date(T0).toISOString());
  w.clock.now = T0 + 20 * MIN;
  await w.run("claude-a", [limit({ status: "allowed", rateLimitType: "five_hour", resetsAt: R5 })]);
  row = (await w.open()).by["claude-a"]!;
  expect(row.windows).toEqual([{ name: "observed", kind: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: R5 * 1000, runStatus: "ok" }]);
  // An undocumented status on a kept measurement changes nothing.
  w.clock.now = T0 + 30 * MIN;
  const before = readFileSync(join(w.root, "quotas", "claude-a.json"), "utf8");
  await w.run("claude-a", [limit({ status: "something_else", rateLimitType: "five_hour", resetsAt: R5 })]);
  expect(JSON.parse(readFileSync(join(w.root, "quotas", "claude-a.json"), "utf8")).windows).toEqual(JSON.parse(before).windows);
});
