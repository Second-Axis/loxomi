// Page open vs polls (#1828, #1841, #2189). GET /factories/:id/team?open=1 is
// the explicit page open: it starts the due usage checks, fresh for 120 s, and
// the read of Claude Code's own sign-in. ?passive=1 (the page's polls) starts
// none and returns rows as they are. A plain GET is an older client's 15 s
// poll: Codex checks at the pre-#1878 10-minute bound, never the sign-in. Every
// open queues each due account behind a concurrency limit of 2 and never
// duplicates a check that is running or queued. Fakes only: a Codex client that
// counts reads and how many run at once, and a sign-in reader that counts
// reads. No provider, credential, binary or live host.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account, Principal } from "@secondaxis/core";
import { Accounts, atomicFile } from "../src/accounts";
import type { ClaudeUsageReader } from "../src/claudeUsage";
import { CHECK_DETAILS, HostAccountsSource, OPEN_CONCURRENCY, OPEN_FRESH_MS, USAGE_TTL_MS, UsageChecks } from "../src/hostAccounts";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe } from "../src/teamCredentials";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const FACTORY = "software-factory";
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const MIN = 60_000;
const CODEX = ["codex-1", "codex-2", "codex-3", "codex-4"];
const LOGIN = "Claude Code sign-in on this host";

let cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

/** Counts reads per account home and the most that ran at once; can hold every read open. */
class FakeCodex implements LoginClient {
  reads = new Map<string, number>();
  active = 0;
  peak = 0;
  private gate: Promise<void> | undefined;
  private open: (() => void) | undefined;
  hold() { this.gate = new Promise((r) => { this.open = r; }); }
  release() { this.open?.(); this.gate = undefined; }
  total() { return [...this.reads.values()].reduce((a, b) => a + b, 0); }
  async start(): Promise<never> { throw new Error("not used"); }
  async probe(home: string): Promise<Probe> {
    this.reads.set(home, (this.reads.get(home) ?? 0) + 1);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      while (this.gate) await this.gate;
      return { type: "chatgpt", windows: [{ name: "primary", usedPercent: 20, windowMinutes: 300, resetsAt: T0 + 3 * 60 * MIN }] };
    } finally { this.active--; }
  }
}
function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}

/** Claude Code's sign-in reader: counts reads, can hold them open, and never spawns anything. */
class FakeLoginReader {
  reads = 0;
  private gate: Promise<void> | undefined;
  private open: (() => void) | undefined;
  hold() { this.gate = new Promise((r) => { this.open = r; }); }
  release() { this.open?.(); this.gate = undefined; }
  version() { return [2, 1, 277]; }
  async read() {
    this.reads++;
    while (this.gate) await this.gate;
    return { ok: true as const, windows: [{ name: "plan" as const, kind: "five_hour", usedPercent: 7, windowMinutes: 300, resetsAt: T0 + 60 * MIN }] };
  }
}

function world(o: { claudeUsage?: boolean; signedIn?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lm-usage-open-host-"));
  const team = mkdtempSync(join(tmpdir(), "lm-usage-open-team-"));
  cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(team, { recursive: true, force: true }); });
  const clock = { now: T0 };
  const now = () => clock.now;
  const accounts = new Accounts(root);
  // Codex homes are per account; the fake keys its counts by home.
  const list: Account[] = [{ provider: "claude", name: "claude-a", tags: [] },
    ...CODEX.map((name) => ({ provider: "codex" as const, name, tags: [] }))];
  const codex = new FakeCodex();
  // Signed out unless asked: then the reader is never reached. Signed in: it counts every read.
  const login = new FakeLoginReader();
  const host = new HostAccountsSource(accounts, { accounts: async () => list }, codex, {
    now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => o.signedIn === true,
    ...(o.claudeUsage ? { claudeUsage: login as ClaudeUsageReader } : {}),
  });
  const store = new TeamStore(team, FACTORY, owner, { keys: fakeKeys(), host, now, refreshWait: 50 });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  const api = teamSettingsApi(store);
  const get = async (who: Principal, query = "") => {
    const path = "/factories/" + FACTORY + "/team";
    const res = await api(new Request("http://host" + path + query), who, path);
    const team = await res.json() as { accounts: AccountView[] };
    return Object.fromEntries(team.accounts.map((a) => [a.label, a])) as Record<string, AccountView>;
  };
  const reads = () => CODEX.map((name) => [...codex.reads.entries()].find(([home]) => home.endsWith(name))?.[1] ?? 0);
  const settle = async () => {
    for (let i = 0; i < 100 && [...CODEX.map((n) => "codex:" + n), "login:claude"].some((k) => host.checks.checking(k)); i++) await Bun.sleep(5);
  };
  return { clock, root, codex, login, host, store, get, reads, settle,
    /** The explicit page open. */
    open: (who: Principal = owner) => get(who, "?open=1"),
    /** The page's polls. */
    poll: (who: Principal = owner) => get(who, "?passive=1"),
    /** An older client's 15 s poll: a plain read. */
    plain: (who: Principal = owner) => get(who) };
}

test("constants: an open is fresh for 120 s and runs at most 2 checks at once", () => {
  expect(OPEN_FRESH_MS).toBe(120_000);
  expect(OPEN_CONCURRENCY).toBe(2);
});

test("passive polls start nothing; an open (?open=1) starts exactly one check per due account", async () => {
  const w = world();
  for (let i = 0; i < 3; i++) await w.poll();
  await w.get(owner, "?passive=true");
  await w.settle();
  expect(w.codex.total()).toBe(0);
  const polled = await w.poll();
  expect(polled["codex-1"]).toMatchObject({ live: true, windows: null, reason: "not_checked" });
  expect(polled["codex-1"]!.checking).toBeUndefined();
  await w.open();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  for (let i = 0; i < 5; i++) await w.poll();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  expect((await w.poll())["codex-4"]).toMatchObject({ windows: [{ usedPercent: 20 }], lastCheck: { ok: true } });
});

test("one open queues all 4 due accounts behind the limit: every one is read, never more than 2 at once, queued rows say checking", async () => {
  const w = world();
  w.codex.hold();
  const first = await w.open();
  await Bun.sleep(5);
  expect(w.codex.active).toBe(2);
  expect(CODEX.map((n) => first[n]!.checking)).toEqual([true, true, true, true]);
  w.codex.release();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  expect(w.codex.peak).toBe(2);
});

test("two concurrent opens (two tabs) make one check per account", async () => {
  const w = world();
  w.codex.hold();
  await Promise.all([w.open(), w.open()]);
  w.codex.release();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
});

test("reopening inside 120 s reads nothing; after 120 s one more read per account", async () => {
  const w = world();
  await w.open();
  await w.settle();
  w.clock.now += 119_000;
  await w.open();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  w.clock.now += 1_000;
  await w.open();
  await w.settle();
  expect(w.reads()).toEqual([2, 2, 2, 2]);
});

test("a member's open starts no check of the owner's accounts and sees no host-only rows; setup-token rows are live:false with their observed path unchanged", async () => {
  const w = world();
  await w.open(kabir);
  await w.poll(kabir);
  await w.settle();
  expect(w.codex.total()).toBe(0);
  // A real run's rate-limit record for the setup token, as the pool writes it.
  mkdirSync(join(w.root, "quotas"), { recursive: true });
  atomicFile(join(w.root, "quotas", "claude-a.json"), { windows: { five_hour: { used: 41, resetsAt: T0 + 60 * MIN, observedAt: T0 - MIN } } });
  const owned = await w.poll();
  expect(owned["claude-a"]).toMatchObject({ source: "setup-token", live: false, canRefresh: false, usage: "reported",
    windows: [{ name: "observed", kind: "five_hour", usedPercent: 41, windowMinutes: 300, resetsAt: T0 + 60 * MIN }], checkedAt: new Date(T0 - MIN).toISOString() });
  expect(CODEX.map((n) => owned[n]!.live)).toEqual([true, true, true, true]);
});

test("Codex rows are byte-identical with and without the sign-in reader wired", async () => {
  const rows = async (claudeUsage: boolean) => {
    const w = world({ claudeUsage });
    await w.open();
    await w.settle();
    w.clock.now += 30_000;
    await w.open();
    const view = await w.poll();
    return JSON.stringify(CODEX.map((n) => view[n]));
  };
  expect(await rows(true)).toBe(await rows(false));
});

// ---- #2189: plain reads are polls; ?open=1 is the only automatic sign-in read ----

test("plain GET x10, 15 s apart: zero sign-in reads, and Codex as before #1878 (one read per account per 10 minutes)", async () => {
  const w = world({ claudeUsage: true, signedIn: true });
  for (let i = 0; i < 10; i++) {
    const rows = await w.plain();
    await w.settle();
    expect(rows[LOGIN]).toMatchObject({ live: true, windows: null });
    expect(rows[LOGIN]!.checking).toBeUndefined();
    w.clock.now += 15_000;
  }
  // 150 s of polls: past the 120 s open bound, inside the 10-minute one.
  expect(w.login.reads).toBe(0);
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  expect(w.host.checks.lastCheck("login:claude")).toBeUndefined();
  w.clock.now = T0 + USAGE_TTL_MS - 1;
  await w.plain(); await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  w.clock.now = T0 + USAGE_TTL_MS;
  await w.plain(); await w.settle();
  expect(w.reads()).toEqual([2, 2, 2, 2]);
  expect(w.login.reads).toBe(0);
});

test("plain GET keeps the concurrency queue: every due account is read, never more than 2 at once", async () => {
  const w = world();
  w.codex.hold();
  await w.plain();
  await Bun.sleep(5);
  expect(w.codex.active).toBe(2);
  w.codex.release();
  await w.settle();
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  expect(w.codex.peak).toBe(2);
});

test("?open=1: exactly one sign-in read and Codex at 120 s; ?passive=1 and ?passive=1&open=1 read nothing", async () => {
  const w = world({ claudeUsage: true, signedIn: true });
  await w.poll(); await w.get(owner, "?passive=true"); await w.get(owner, "?passive=1&open=1");
  await w.settle();
  expect(w.login.reads).toBe(0);
  expect(w.codex.total()).toBe(0);
  const opened = await w.open();
  expect(opened[LOGIN]).toMatchObject({ live: true, checking: true, windows: null });
  await w.settle();
  expect(w.login.reads).toBe(1);
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  expect((await w.poll())[LOGIN]).toMatchObject({ usage: "reported", windows: [{ kind: "five_hour", usedPercent: 7 }], lastCheck: { ok: true } });
  // ?open=true is the same open; Codex is still inside its 120 s.
  w.clock.now += 60_000;
  await w.get(owner, "?open=true"); await w.settle();
  expect(w.login.reads).toBe(2);
  expect(w.reads()).toEqual([1, 1, 1, 1]);
  w.clock.now += 60_000;
  await w.open(); await w.settle();
  expect(w.login.reads).toBe(3);
  expect(w.reads()).toEqual([2, 2, 2, 2]);
});

test("manual Refresh of the sign-in: exactly one read; plain reads around it add none", async () => {
  const w = world({ claudeUsage: true, signedIn: true });
  await w.plain(); await w.settle();
  const res = await (async () => {
    const path = "/factories/" + FACTORY + "/accounts/login_claude/refresh";
    return teamSettingsApi(w.store)(new Request("http://host" + path, { method: "POST" }), owner, path);
  })();
  expect(res.status).toBe(200);
  expect(w.login.reads).toBe(1);
  for (let i = 0; i < 3; i++) await w.plain();
  await w.settle();
  expect(w.login.reads).toBe(1);
  expect((await w.plain())[LOGIN]).toMatchObject({ usage: "reported", lastCheck: { ok: true } });
});

test("a plain read never touches the sign-in's generation: a read an open started still publishes", async () => {
  const w = world({ claudeUsage: true, signedIn: true });
  w.login.hold();
  await w.open();
  await Bun.sleep(5);
  for (let i = 0; i < 3; i++) { w.clock.now += 15_000; expect((await w.plain())[LOGIN]).toMatchObject({ checking: true, windows: null }); }
  w.login.release();
  await w.settle();
  expect(w.login.reads).toBe(1);
  expect((await w.plain())[LOGIN]).toMatchObject({ usage: "reported", windows: [{ usedPercent: 7 }] });
});

test("members: a plain read or ?open=1 starts no check of the owner's accounts or sign-in, and shows no sign-in row", async () => {
  const w = world({ claudeUsage: true, signedIn: true });
  for (const read of [w.plain, w.open, w.poll]) {
    const rows = await read(kabir);
    expect(rows[LOGIN]).toBeUndefined();
  }
  await w.settle();
  expect(w.codex.total()).toBe(0);
  expect(w.login.reads).toBe(0);
});

test("lastCheck.detail: one of the fixed host sentences, only on a failed check, stored with the check record", async () => {
  for (const d of Object.values(CHECK_DETAILS)) {
    expect(d.length).toBeLessThanOrEqual(160);
    expect(d).not.toContain("\n");
  }
  const clock = { now: T0 };
  const checks = new UsageChecks(() => clock.now);
  await checks.run("a", async () => ({ ok: false, code: "unsupported", detail: CHECK_DETAILS.customUsage }));
  await checks.run("b", async () => ({ ok: true, detail: CHECK_DETAILS.customUsage }));
  await checks.run("c", async () => ({ ok: false, code: "probe_failed" }));
  expect(checks.lastCheck("a")).toEqual({ at: new Date(T0).toISOString(), ok: false, code: "unsupported", detail: CHECK_DETAILS.customUsage });
  expect(checks.lastCheck("b")).toEqual({ at: new Date(T0).toISOString(), ok: true });
  expect(checks.lastCheck("c")).toEqual({ at: new Date(T0).toISOString(), ok: false, code: "probe_failed" });
  // A later good check replaces it; a later failure without one carries none over.
  clock.now += 31 * MIN;
  await checks.run("a", async () => ({ ok: false, code: "probe_failed" }), true);
  expect(checks.lastCheck("a")).toEqual({ at: new Date(clock.now).toISOString(), ok: false, code: "probe_failed" });
});
