// Task 186: Sign in with Claude rows show the plan's live usage, read on this Mac
// from Claude Code's usage endpoint with the login's own access token, without
// any agent turn. Everything runs against FakeClaudeOAuth's token and usage
// endpoints. No real credential or Anthropic endpoint is used.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@secondaxis/core";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins, startRefresher } from "../src/claudeSignin/store";
import { oauthUsageWindows, SIGNIN_USAGE_EVERY_MS } from "../src/claudeSignin/usage";
import { TeamStore, teamSettingsApi, type AccountView, type UsageWindow } from "../src/teamCredentials";
import { FAKE_USAGE, FakeClaudeOAuth, fileKeys, memoryKeys } from "./fakeClaudeOAuth";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const FACTORY = "software-factory";
const UA = { userAgent: () => "claude-code/2.1.357" };

let fake: FakeClaudeOAuth;
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: 60_000 }); });
afterAll(() => fake.stop());
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
  fake.usage.clear();
  fake.usageFailNext = [];
  fake.usageDelayMs = 0;
});

const until = async (ok: () => boolean | Promise<boolean>, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

function world(o: { env?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lm-signin-usage-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const signins = new ClaudeSignins(join(root, "claude-signins"), {
    keys: memoryKeys(), oauth: fake.client(), now, usage: { ...UA, env: o.env ?? {} },
  });
  const logins = new ClaudeLogins(signins);
  const store = new TeamStore(join(root, "team"), FACTORY, owner, { keys: memoryKeys(), claudeSignins: { store: signins, logins } });
  cleanup.push(() => store.close());
  const api = teamSettingsApi(store);
  const call = async (method: string, path: string, body?: object) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
      owner, "/factories/" + FACTORY + path.split("?")[0]);
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const row = async (id: string) =>
    ((await call("GET", "/team")).json.accounts as AccountView[]).find((a) => a.id === id)!;
  const signIn = async (label: string, email: string, replace?: string) => {
    const s = (await call("POST", "/usage-signins", { label, ...(replace ? { replace } : {}) })).json.signin;
    const done = await call("POST", "/usage-signins/" + s.id + "/code", { code: fake.approve(s.url, email).pasted });
    expect(done.json.signin.state).toBe("signed_in");
    return done.json.signin.account as string;
  };
  return { root, dir: join(root, "claude-signins"), clock, signins, store, call, row, signIn };
}

const PLAN: UsageWindow[] = [
  { name: "plan", kind: "five_hour", usedPercent: 23, windowMinutes: 300, resetsAt: Date.parse("2099-01-01T05:00:00Z") },
  { name: "plan", kind: "seven_day", usedPercent: 41, windowMinutes: 10080, resetsAt: Date.parse("2099-01-05T17:00:00Z") },
  { name: "plan", kind: "seven_day_sonnet", usedPercent: 12, windowMinutes: 10080, resetsAt: Date.parse("2099-01-05T17:00:00Z") },
];

test("the endpoint's body becomes plan windows: limits[] first, else the top-level windows, never extra_usage", () => {
  expect(oauthUsageWindows(FAKE_USAGE)).toEqual(PLAN);
  // A body from before limits[] (as captured from Claude Code 2.0.32's request): the top-level windows, nulls skipped.
  expect(oauthUsageWindows({
    five_hour: { utilization: 6.0, resets_at: "2025-11-04T04:59:59.943648+00:00" },
    seven_day: { utilization: 35.0, resets_at: "2025-11-06T03:59:59.943679+00:00" },
    seven_day_oauth_apps: null, seven_day_opus: { utilization: 0.0, resets_at: null }, iguana_necktie: null,
  })).toEqual([
    { name: "plan", kind: "five_hour", usedPercent: 6, windowMinutes: 300, resetsAt: Date.parse("2025-11-04T04:59:59.943Z") },
    { name: "plan", kind: "seven_day", usedPercent: 35, windowMinutes: 10080, resetsAt: Date.parse("2025-11-06T03:59:59.943Z") },
    { name: "plan", kind: "seven_day_opus", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
  ]);
  // A scoped row for any model is that model's weekly window; an unknown meter passes through with no length; at 100 it's limited.
  expect(oauthUsageWindows({ limits: [
    { kind: "session", percent: 100, resets_at: null },
    { kind: "weekly_scoped", percent: 7, resets_at: null, scope: { model: { display_name: "Fable" } } },
    { kind: "daily_routines", percent: 50, resets_at: null },
    { kind: "weekly_all", percent: null, resets_at: null },
  ] })).toEqual([
    { name: "plan", kind: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: null, limitReached: true },
    { name: "plan", kind: "seven_day_fable", usedPercent: 7, windowMinutes: 10080, resetsAt: null },
    { name: "plan", kind: "daily_routines", usedPercent: 50, windowMinutes: null, resetsAt: null },
  ]);
  // Checked, nothing reported; and bodies that aren't usage at all.
  expect(oauthUsageWindows({ five_hour: null, seven_day: null, limits: [] })).toEqual([]);
  expect(oauthUsageWindows({ error: { type: "api_error" } })).toBeUndefined();
  expect(oauthUsageWindows([])).toBeUndefined();
  expect(oauthUsageWindows(null)).toBeUndefined();
});

test("a new Sign in with Claude row shows session and weekly usage within one poll, with no agent turn", async () => {
  const w = world();
  fake.usageDelayMs = 150;
  const before = fake.stats.usage;
  const id = await w.signIn("test", "test@example.com");
  // While the first read runs, the row says it is checking.
  expect(await w.row(id)).toMatchObject({ source: "claude-signin", live: true, checking: true, windows: null, usage: "not_reported" });
  await until(async () => (await w.row(id)).checking !== true);
  const r = await w.row(id);
  expect(r).toMatchObject({
    id, source: "claude-signin", state: "connected", live: true, canRefresh: false, usage: "reported",
    windows: PLAN, lastCheck: { ok: true }, account: { email: "test@example.com", plan: null },
  });
  expect(Date.parse(r.checkedAt!)).toBeGreaterThan(Date.now() - 10_000);
  expect(r.stale).toBeUndefined();
  // Exactly one read, with the login's own token, Claude Code's beta header and user agent. No agent ran.
  expect(fake.stats.usage - before).toBe(1);
  expect(fake.usageRequests.at(-1)).toEqual({ authorization: true, beta: "oauth-2025-04-20", userAgent: "claude-code/2.1.357", email: "test@example.com" });
  // The record holds windows and typed outcomes only: no token, no email; 0600 like the rest of the store.
  for (const f of readdirSync(w.dir)) {
    expect(readFileSync(join(w.dir, f), "utf8")).not.toMatch(/fake-(at|rt)-/);
    expect(statSync(join(w.dir, f)).mode & 0o077).toBe(0);
  }
  expect(readFileSync(join(w.dir, id + ".usage.json"), "utf8")).not.toMatch(/@example\.com|fake-(at|rt)-/);
});

test("the refresher reads again only when due, once across two hosts on this Mac; opening Accounts reads what is older than 2 minutes", async () => {
  const root = mkdtempSync(join(tmpdir(), "lm-signin-usage-hosts-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const keys = mkdtempSync(join(tmpdir(), "lm-signin-usage-keys-"));
  cleanup.push(() => rmSync(keys, { recursive: true, force: true }));
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  // Two hosts: separate stores (separate processes' state) over the same directory and keys.
  const host = () => new ClaudeSignins(join(root, "s"), { keys: fileKeys(keys), oauth: fake.client(), now, usage: { ...UA, env: {} } });
  const [a, b] = [host(), host()];
  const logins = new ClaudeLogins(a);
  const started = await logins.start({ label: "test" });
  const id = (await logins.code(started.id, fake.approve(started.url!, "two@example.com").pasted)).account!;
  await until(() => a.usage.view(id).checking === false);
  const reads = fake.stats.usage;
  // Both hosts' refresher steps at once, inside the interval: nothing is read.
  await Promise.all([a.usage.pollDue(), b.usage.pollDue()]);
  expect(fake.stats.usage).toBe(reads);
  expect(b.usage.view(id)).toMatchObject({ windows: PLAN, checking: false, lastCheck: { ok: true } });
  // Past the interval, both at once: exactly one read between them.
  clock.skew += SIGNIN_USAGE_EVERY_MS + 1_000;
  await Promise.all([a.usage.pollDue(), b.usage.pollDue(), a.usage.pollDue(), b.usage.pollDue()]);
  expect(fake.stats.usage).toBe(reads + 1);
  // Opening Accounts reads only what is older than two minutes.
  a.usage.open();
  await Bun.sleep(100);
  expect(fake.stats.usage).toBe(reads + 1);
  clock.skew += 121_000;
  b.usage.open();
  await until(() => fake.stats.usage === reads + 2);
  // The real refresher loop drives the same step.
  clock.skew += SIGNIN_USAGE_EVERY_MS + 1_000;
  const stop = startRefresher(a, 60_000);
  await until(() => fake.stats.usage === reads + 3);
  stop();
});

test("a revoked or failing read says so on the row and keeps the last good windows", async () => {
  const w = world();
  const id = await w.signIn("test", "test@example.com");
  await until(async () => (await w.row(id)).checking !== true);
  expect((await w.row(id)).windows).toEqual(PLAN);
  const due = () => { w.clock.skew += SIGNIN_USAGE_EVERY_MS + 1_000; return w.signins.usage.pollDue(); };

  // The endpoint fails: probe_failed, windows kept.
  fake.usageFailNext.push(500);
  await due();
  expect(await w.row(id)).toMatchObject({ windows: PLAN, usage: "reported", lastCheck: { ok: false, code: "probe_failed" } });

  // Rate limited: said, and no read again before Retry-After passes even when due.
  fake.usageFailNext.push(429);
  await due();
  expect((await w.row(id)).lastCheck).toMatchObject({ ok: false, code: "rate_limited" });
  const reads = fake.stats.usage;
  w.clock.skew += 30_000;
  await w.signins.usage.pollDue(0);
  expect(fake.stats.usage).toBe(reads);
  w.clock.skew += 31_000;
  await w.signins.usage.pollDue(0);
  expect(fake.stats.usage).toBe(reads + 1);
  expect((await w.row(id)).lastCheck).toMatchObject({ ok: true });

  // The endpoint refuses the token: signed out.
  fake.usageFailNext.push(401);
  await due();
  expect((await w.row(id)).lastCheck).toMatchObject({ ok: false, code: "signed_out" });

  // The login is revoked: the refresh learns it, the row says Sign in again, and the read says signed out without a request.
  fake.revoke(fake.familyOf("test@example.com")!.id);
  w.clock.skew += 120_000;
  await w.signins.refresh(id).catch(() => {});
  const before = fake.stats.usage;
  await due();
  expect(fake.stats.usage).toBe(before);
  expect(await w.row(id)).toMatchObject({
    state: "unavailable", reason: "sign_in_again", live: true, windows: PLAN, lastCheck: { ok: false, code: "signed_out" },
  });
  expect((await w.row(id)).checking).toBeUndefined();

  // Signing in again reads at once with the new login, whatever the record's age.
  expect(await w.signIn("test", "test@example.com", id)).toBe(id);
  await until(async () => (await w.row(id)).lastCheck?.ok === true);
  expect(await w.row(id)).toMatchObject({ state: "connected", windows: PLAN, lastCheck: { ok: true } });

  // Removing the sign-in removes its usage record and lock.
  expect((await w.call("DELETE", "/usage-signins/" + id)).status).toBe(200);
  expect(existsSync(join(w.dir, id + ".usage.json"))).toBe(false);
  expect(existsSync(join(w.dir, id + ".usage.lock"))).toBe(false);
});

test("a window whose reset has passed is no longer shown, before the next read replaces it", async () => {
  const w = world();
  const soon = new Date(Date.now() + 60_000).toISOString();
  fake.usage.set("reset@example.com", { limits: [
    { kind: "session", group: "session", percent: 80, resets_at: soon, scope: null, severity: "warning", is_active: true },
    { kind: "weekly_all", group: "weekly", percent: 41, resets_at: "2099-01-05T17:00:00Z", scope: null, severity: "normal", is_active: false },
  ] });
  const id = await w.signIn("reset", "reset@example.com");
  await until(async () => (await w.row(id)).checking !== true);
  expect((await w.row(id)).windows!.map((x) => x.kind)).toEqual(["five_hour", "seven_day"]);
  w.clock.skew += 61_000;
  expect((await w.row(id)).windows!.map((x) => x.kind)).toEqual(["seven_day"]);
});

test("the owner's nonessential-traffic switch on the host: no request, and the row says why", async () => {
  const w = world({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
  const before = fake.stats.usage;
  const id = await w.signIn("test", "test@example.com");
  await until(async () => (await w.row(id)).checking !== true);
  expect(fake.stats.usage).toBe(before);
  expect(await w.row(id)).toMatchObject({
    windows: null, usage: "not_reported", lastCheck: { ok: false, code: "unsupported", detail: "Your privacy setting turns off usage reads." },
  });
});
