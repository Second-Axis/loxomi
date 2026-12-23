// Usage sign-ins (#2137): named Claude sign-ins the local owner adds only to
// read plan usage, each in its own Claude Code configuration directory, read
// through the gated Agent SDK session (usageSigninRead.ts). Everything runs a
// FAKE `claude` (fakeClaudeCli.ts) in temp directories: no real binary,
// sign-in, browser, credential or provider call. The fake keeps a synthetic
// "sign-in" as {email} in <CLAUDE_CONFIG_DIR>/.credentials.json, reports that
// account through the SDK's initialize answer (accountInfo()), and answers
// /usage with the figures recorded for that email, so a row can only show what
// its own directory is signed in to.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Account, Attempt, Principal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { HostAccountsSource } from "../src/hostAccounts";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe, type UsageWindow } from "../src/teamCredentials";
import { usageSigninReader } from "../src/usageSigninRead";
import { USAGE_SIGNIN_NEEDS_UPDATE, USAGE_SIGNIN_SINCE, UsageSignins, signinPage } from "../src/usageSignins";
import { isSettingsOp, settingsDispatch, settingsRoute } from "../../remote/src/settings";
import { fakeClaude, tempDir, usage } from "./fakeClaudeCli";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const stranger: Principal = { kind: "user", id: "stranger" };
const FACTORY = "software-factory";
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const R7 = "2026-12-18T09:00:00.000Z";
/** The fake's two pages for one login (fakeClaudeCli.ts): the printed one shows a code; BROWSER gets the loopback one. */
const CODE_PAGE = "https://claude.ai/oauth/authorize?code=true&client_id=synthetic&state=s1";
const LOOPBACK_PAGE = /^https:\/\/claude\.ai\/oauth\/authorize\?client_id=synthetic&state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A\d+%2Fcallback$/;
const CREDENTIAL_NAMES = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_API_KEY_HELPER|CLAUDE_CODE_USE_)/;

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });
const tmp = (prefix: string) => tempDir(prefix, cleanup);
const until = async (ok: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(10);
  }
};

const weekly = (percent: number) => [{ kind: "weekly_all", group: "weekly", percent, resets_at: R7, severity: "normal", is_active: true }];
const plan = (percent: number): UsageWindow[] => [{ name: "plan", kind: "seven_day", usedPercent: percent, windowMinutes: 10080, resetsAt: Date.parse(R7) }];

// ---- a host with usage sign-ins -----------------------------------------------
class FakeCodex implements LoginClient {
  async start(): Promise<never> { throw new Error("not used"); }
  async probe(): Promise<Probe> { return { type: "chatgpt", windows: [] }; }
}
function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}
/** The owner's own environment, with every kind of credential variable and a default config dir. */
const OWNER_ENV = { CLAUDE_CONFIG_DIR: "/owner/default-claude", ANTHROPIC_API_KEY: "x", CLAUDE_CODE_OAUTH_TOKEN: "y", ANTHROPIC_AUTH_TOKEN: "z" };

function world(o: { version?: string; ttlMs?: number; ids?: string[]; signins?: false; claude?: ReturnType<typeof fakeClaude>;
  home?: string; resolveSdk?: () => string; sdk?: () => Promise<never> } = {}) {
  const home = o.home ?? tmp("lm-usage-signins-home-");
  const team = tmp("lm-usage-signins-team-");
  const claude = o.claude ?? fakeClaude(home, o.version);
  // ~/.loxomi/claude-usage in main.ts; this sandbox denies any ".loxomi" path.
  const usageRoot = join(home, "lm-root", "claude-usage");
  const clock = { now: T0 };
  const now = () => clock.now;
  const ids = [...(o.ids ?? [])];
  const signins = new UsageSignins(usageRoot, usageSigninReader({ binary: claude.bin, env: OWNER_ENV,
    ...(o.resolveSdk ? { resolveSdk: o.resolveSdk } : {}), ...(o.sdk ? { sdk: o.sdk } : {}) }),
    { urlWaitMs: 4000, now, ...(o.ttlMs ? { ttlMs: o.ttlMs } : {}), ...(ids.length ? { newId: () => ids.shift()! } : {}) });
  // The owner's other accounts: one Claude setup token and Claude Code's own sign-in (no reader, as main.ts wires it).
  const list: Account[] = [{ provider: "claude", name: "claude-agent", tags: [] }];
  const host = new HostAccountsSource(new Accounts(join(home, "lm-root")), { accounts: async () => list }, new FakeCodex(), {
    now, hasSecret: async () => true, cwd: home, env: {}, claudeLogin: async () => true,
  });
  const store = new TeamStore(team, FACTORY, owner, { keys: fakeKeys(), host, now, refreshWait: 6000,
    ...(o.signins === false ? {} : { usageSignins: signins }) });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  const api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
      who, "/factories/" + FACTORY + path.split("?")[0]);
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const remote = { "x-loxomi-remote": "1" };
  const rows = (t: Record<string, any>) => (t.accounts as AccountView[]).filter((a) => a.kind === "usage_signin");
  /** The page open: the explicit ?open=1 (#2189). */
  const open = async (who: Principal = owner) => rows((await call(who, "GET", "/team?open=1")).json);
  /** An older client's plain read: never a usage sign-in read. */
  const plain = async (who: Principal = owner) => rows((await call(who, "GET", "/team")).json);
  /** The page's polls. */
  const poll = async (who: Principal = owner) => rows((await call(who, "GET", "/team?passive=1")).json);
  const settle = () => until(() => !signins.rows().some((r) => signins.checks.checking(r.id)));
  /** Adds a sign-in through the owner's ops; the browser either returns to localhost or shows a code. */
  const add = async (label: string, email: string, via: "callback" | "code" = "callback") => {
    const started = await call(owner, "POST", "/usage-signins", { label });
    expect(started.status).toBe(202);
    const id = started.json.signin.id as string;
    if (via === "callback") claude.callback(email);
    else expect((await call(owner, "POST", "/usage-signins/" + id + "/code", { code: "code-" + email })).status).toBe(200);
    await until(() => signins.rows().some((r) => r.id === id));
    expect((await call(owner, "GET", "/usage-signins/" + id)).json.signin).toEqual({ id, label, state: "signed_in" });
    return id;
  };
  return { home, usageRoot, claude, signins, host, store, clock, call, remote, open, plain, poll, settle, add };
}
const byLabel = (rows: AccountView[]) => Object.fromEntries(rows.map((r) => [r.label, r]));
const usageRunsIn = (w: ReturnType<typeof world>, id: string) => w.claude.usageRuns().filter((r) => r.dir === id).length;

// ---- tests -------------------------------------------------------------------
test("three usage sign-ins: each its own directory, account and windows on the explicit open; plain and passive reads never read", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(12)));
  w.claude.figures("b@example.test", usage(weekly(55)));
  w.claude.figures("c@example.test", usage(weekly(91)));
  w.claude.accountOf("b@example.test", { subscriptionType: "pro" });
  const a = await w.add("Work", "a@example.test");
  const b = await w.add("Personal", "b@example.test", "code");
  const c = await w.add("Team seat", "c@example.test");
  // Storage: 0700 root and directories, a 0600 index of {id, label, createdAt, email}; no settings file is written.
  expect(statSync(w.usageRoot).mode & 0o777).toBe(0o700);
  for (const id of [a, b, c]) {
    expect(statSync(join(w.usageRoot, id)).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(w.usageRoot, id))).toEqual([".credentials.json"]); // the fake's synthetic sign-in only
  }
  expect(statSync(join(w.usageRoot, "index.json")).mode & 0o777).toBe(0o600);
  const index = JSON.parse(readFileSync(join(w.usageRoot, "index.json"), "utf8"));
  expect(index.version).toBe(1);
  expect(index.rows.map((r: Record<string, unknown>) => Object.keys(r).sort())).toEqual(Array(3).fill(["createdAt", "email", "id", "label"]));
  expect(index.rows.map((r: { id: string; label: string; email: string }) => [r.id, r.label, r.email]))
    .toEqual([[a, "Work", "a@example.test"], [b, "Personal", "b@example.test"], [c, "Team seat", "c@example.test"]]);

  expect((await w.poll()).map((r) => r.windows)).toEqual([null, null, null]);
  expect((await w.plain()).map((r) => r.windows)).toEqual([null, null, null]);
  await Bun.sleep(100);
  expect(w.claude.usageRuns()).toEqual([]); // passive and plain: nothing read
  await w.open();
  await w.settle();
  const rows = byLabel(await w.poll());
  expect(rows["Work"]).toMatchObject({ id: a, kind: "usage_signin", source: "usage-signin", provider: "claude", live: true, canRefresh: true,
    mine: true, state: "connected", pool: { eligible: false, reason: "usage_only" }, canDisconnect: false,
    account: { email: "a@example.test", plan: "max" }, windows: plan(12), usage: "reported", checkedAt: new Date(T0).toISOString(), lastCheck: { ok: true } });
  expect(rows["Personal"]).toMatchObject({ id: b, account: { email: "b@example.test", plan: "pro" }, windows: plan(55) });
  expect(rows["Team seat"]).toMatchObject({ id: c, account: { email: "c@example.test", plan: "max" }, windows: plan(91) });
  // Every Claude Code command ran in a sign-in's own directory, never the owner's, with no credential variable and an empty cwd.
  const calls = w.claude.calls();
  for (const call of calls) {
    expect([a, b, c]).toContain(call.dir!);
    expect(call.env.filter((n) => CREDENTIAL_NAMES.test(n))).toEqual([]);
    expect(call.cwdEntries).toBe(0);
  }
  expect(w.claude.usageRuns().map((r) => [r.dir, r.email]).sort()).toEqual([[a, "a@example.test"], [b, "b@example.test"], [c, "c@example.test"]].sort());
  // Per add: auth login --claudeai (never --console) with the documented full-link variable, auth status, and one
  // SDK session that sends nothing (the account check). Per read: auth status and one SDK session with one /usage.
  const kinds = (id: string) => calls.filter((x) => x.dir === id).map((x) => x.kind);
  for (const id of [a, b, c]) expect(kinds(id)).toEqual(["auth login", "auth status", "sdk", "auth status", "sdk"]);
  const logins = calls.filter((x) => x.kind === "auth login");
  expect(logins.map((x) => x.args)).toEqual(Array(3).fill(["auth", "login", "--claudeai"]));
  expect(logins.every((x) => x.fullLink === "1")).toBe(true);
  // Every SDK session loaded no filesystem settings.
  expect(calls.filter((x) => x.kind === "sdk").every((x) => x.args.includes("--setting-sources=") && x.args.includes("--strict-mcp-config"))).toBe(true);
  expect(w.claude.sessions().filter((s) => w.claude.users(s.n).length > 0).length).toBe(3);
  expect(w.claude.codes()).toEqual([{ length: "code-b@example.test".length }]);
});

test("the read's options: no filesystem settings, strict MCP with none, hooks and connectors off in the flag layer, the host's binary", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(12)));
  const a = await w.add("A", "a@example.test");
  await w.open(); await w.settle();
  const read = w.claude.sessions().find((s) => s.dir === a && w.claude.users(s.n).length > 0)!;
  expect(w.claude.args(read.n)).toEqual(["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
    "--setting-sources=", "--strict-mcp-config", "--no-session-persistence",
    "--settings", '{"disableAllHooks":true,"disableClaudeAiConnectors":true}']);
  // The binary: usageSigninReader's own (hostClaudeBinary() in main.ts; the fake here).
  expect(usageSigninReader({ binary: w.claude.bin }).binary).toBe(w.claude.bin);
  expect(usageSigninReader().binary).toMatch(/(^claude$|\/\.local\/bin\/claude$)/);
});

test("a wrong account: a directory signed in to anyone but the account it was added as is unsupported, nothing is sent, and no figures show", async () => {
  const w = world();
  w.claude.figures("work@example.test", usage(weekly(20)));
  w.claude.figures("personal@example.test", usage(weekly(80)));
  const work = await w.add("Work", "work@example.test");
  const team = await w.add("Team", "personal@example.test");
  await w.open(); await w.settle();
  let rows = byLabel(await w.poll());
  expect(rows["Team"]).toMatchObject({ id: team, account: { email: "personal@example.test", plan: "max" }, windows: plan(80) });
  expect(rows["Work"]).toMatchObject({ id: work, account: { email: "work@example.test", plan: "max" }, windows: plan(20) });
  // That directory is later signed in to another account (here, the Work row's): the next open refuses it.
  writeFileSync(join(w.usageRoot, team, ".credentials.json"), JSON.stringify({ email: "work@example.test" }));
  const before = usageRunsIn(w, team);
  w.clock.now += 5_000;
  expect(byLabel(await w.open())["Team"]).toMatchObject({ windows: null, checkedAt: null, checking: true });
  await w.settle();
  rows = byLabel(await w.poll());
  expect(rows["Team"]).toMatchObject({ live: true, state: "connected", account: { email: "personal@example.test", plan: "max" },
    windows: null, checkedAt: null, usage: "not_reported", lastCheck: { at: new Date(T0 + 5_000).toISOString(), ok: false, code: "unsupported" } });
  expect(rows["Team"]!.lastCheck!.detail).toBeUndefined();
  expect(usageRunsIn(w, team)).toBe(before); // no /usage was sent in that directory
  expect(rows["Work"]).toMatchObject({ windows: plan(20) });
});

for (const [name, override] of [
  ["wrong apiProvider", { apiProvider: "bedrock" }],
  ["an API key in play (apiKeySource)", { apiKeySource: "ANTHROPIC_API_KEY" }],
  ["no subscription (subscriptionType missing)", { subscriptionType: null }],
] as const) {
  test("account check at read time, " + name + ": unsupported, zero messages, no figures", async () => {
    const w = world();
    w.claude.figures("a@example.test", usage(weekly(20)));
    const a = await w.add("A", "a@example.test");
    w.claude.accountOf("a@example.test", override);
    await w.open(); await w.settle();
    expect((await w.poll())[0]).toMatchObject({ id: a, windows: null, lastCheck: { ok: false, code: "unsupported" } });
    expect(w.claude.usageRuns()).toEqual([]);
  });
  test("account check at add time, " + name + ": the sign-in fails (not_signed_in), its directory is signed out and deleted, no row", async () => {
    const w = world();
    w.claude.accountOf("a@example.test", override);
    const started = await w.call(owner, "POST", "/usage-signins", { label: "A" });
    const id = started.json.signin.id as string;
    w.claude.callback("a@example.test");
    await until(() => !existsSync(join(w.usageRoot, id)));
    expect((await w.call(owner, "GET", "/usage-signins/" + id)).json.signin).toEqual({ id, label: "A", state: "failed", error: "not_signed_in" });
    expect(w.signins.rows()).toEqual([]);
    expect(w.claude.logouts()).toEqual([id]);
    expect(w.claude.usageRuns()).toEqual([]);
  });
}

test("expiry: signed_out, windows cleared, and no session at all; other rows unaffected", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(30)));
  w.claude.figures("b@example.test", usage(weekly(40)));
  const a = await w.add("A", "a@example.test");
  await w.add("B", "b@example.test");
  await w.open(); await w.settle();
  expect(byLabel(await w.poll())["A"]!.windows).toEqual(plan(30));
  writeFileSync(join(w.usageRoot, a, ".expired"), "");
  const sessions = w.claude.sessions().filter((s) => s.dir === a).length;
  w.clock.now += 5_000;
  await w.open(); await w.settle();
  const rows = byLabel(await w.poll());
  expect(rows["A"]).toMatchObject({ state: "unavailable", reason: "signed_out", account: { email: "a@example.test" }, windows: null, checkedAt: null,
    usage: "not_reported", lastCheck: { ok: false, code: "signed_out" }, canRefresh: true });
  expect(w.claude.sessions().filter((s) => s.dir === a).length).toBe(sessions);
  expect(rows["B"]).toMatchObject({ state: "connected", windows: plan(40) });
});

test("remove: claude auth logout in that directory, then the directory and the row are gone; a failed sign-out removes nothing", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(30)));
  const a = await w.add("A", "a@example.test");
  const b = await w.add("B", "b@example.test");
  w.claude.file("logout.fails", "");
  const refused = await w.call(owner, "DELETE", "/usage-signins/" + a);
  expect(refused).toMatchObject({ status: 502, json: { code: "sign_out_failed" } });
  expect(existsSync(join(w.usageRoot, a))).toBe(true);
  expect(w.signins.rows().map((r) => r.id)).toEqual([a, b]);
  // Sign-out fails but the directory is already signed out: nothing left to sign out, so it goes.
  writeFileSync(join(w.usageRoot, b, ".expired"), "");
  expect((await w.call(owner, "DELETE", "/usage-signins/" + b)).status).toBe(200);
  w.claude.unfile("logout.fails");
  expect(await w.call(owner, "DELETE", "/usage-signins/" + a)).toEqual({ status: 200, json: { id: a, removed: true } });
  expect(w.claude.logouts()).toEqual([a, b, a]);
  expect(existsSync(join(w.usageRoot, a))).toBe(false);
  expect(existsSync(join(w.usageRoot, b))).toBe(false);
  expect(w.signins.rows()).toEqual([]);
  expect(await w.open()).toEqual([]);
  expect((await w.call(owner, "DELETE", "/usage-signins/" + a)).status).toBe(404);
});

test("cancel mid-login: the login is stopped, its directory signed out and deleted, and a late completion adds nothing", async () => {
  const w = world();
  const started = await w.call(owner, "POST", "/usage-signins", { label: "Later" });
  expect(started.status).toBe(202);
  const s = started.json.signin;
  expect(s).toEqual({ id: s.id, label: "Later", state: "waiting", url: CODE_PAGE, localUrl: expect.stringMatching(LOOPBACK_PAGE) });
  expect(existsSync(join(w.usageRoot, s.id))).toBe(true);
  expect((await w.call(owner, "POST", "/usage-signins", { label: "Another" })).json).toMatchObject({ code: "conflict" });
  const cancelled = await w.call(owner, "POST", "/usage-signins/" + s.id + "/cancel");
  expect(cancelled).toEqual({ status: 200, json: { signin: { id: s.id, label: "Later", state: "cancelled" } } });
  await until(() => !existsSync(join(w.usageRoot, s.id)));
  expect(w.claude.logouts()).toEqual([s.id]);
  // If the login process outlived the cancel (the kill may not land; this sandbox denies it), its completion adds
  // nothing, and the sign-in it wrote is signed out and deleted again.
  w.claude.callback("late@example.test");
  await until(() => !existsSync(join(w.claude.dir, "callback")), 400).catch(() => {}); // consumed only by a live login
  await Bun.sleep(50);
  await until(() => !existsSync(join(w.usageRoot, s.id)));
  expect(w.signins.rows()).toEqual([]);
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id)).json.signin.state).toBe("cancelled");
  expect((await w.call(owner, "POST", "/usage-signins/" + s.id + "/cancel")).status).toBe(409);
  // A wrong code: the login fails, and nothing is kept.
  w.claude.unfile("callback");
  const again = (await w.call(owner, "POST", "/usage-signins", { label: "Again" })).json.signin;
  expect((await w.call(owner, "POST", "/usage-signins/" + again.id + "/code", { code: "not-a-code" })).status).toBe(200);
  await until(() => !existsSync(join(w.usageRoot, again.id)));
  expect((await w.call(owner, "GET", "/usage-signins/" + again.id)).json.signin).toEqual({ id: again.id, label: "Again", state: "failed", error: "login_failed" });
  expect(w.signins.rows()).toEqual([]);
  // Codes are checked before they reach the login, and are never echoed.
  const third = (await w.call(owner, "POST", "/usage-signins", { label: "Third" })).json.signin;
  expect((await w.call(owner, "POST", "/usage-signins/" + third.id + "/code", { code: "two words" })).status).toBe(400);
  expect((await w.call(owner, "POST", "/usage-signins/" + third.id + "/cancel")).status).toBe(200);
});

// ---- task 33: "Sign in with Claude" sent the browser to a random localhost URL ----------------------------------
// Claude Code's `auth login` opens, by itself, a tab on the HOST at the page that returns to its listener on
// 127.0.0.1:<random port>. LM never showed or controlled that tab: from any other device it isn't even on the screen
// in use, and on this Mac its return fails as soon as the login ends. LM now hands Claude Code a BROWSER that only
// records the page, relays the code page (any browser) as url, and the loopback page as localUrl to local requests only.

test("task 33: nothing opens on the host; the code page is url, the loopback page is localUrl, both for one login", async () => {
  const w = world();
  const s = (await w.call(owner, "POST", "/usage-signins", { label: "Here" })).json.signin;
  expect(s).toEqual({ id: s.id, label: "Here", state: "waiting", url: CODE_PAGE, localUrl: expect.stringMatching(LOOPBACK_PAGE) });
  // Claude Code was given LM's BROWSER and never fell back to the system opener: no tab on the host.
  expect(w.claude.systemOpens()).toEqual([]);
  const login = w.claude.calls().find((c) => c.kind === "auth login")!;
  expect(login.env).toContain("BROWSER");
  // Both pages are the same login (state s1); only where they return differs.
  expect(signinPage(s.url)).toEqual({ url: s.url, returns: "code" });
  expect(signinPage(s.localUrl)).toEqual({ url: s.localUrl, returns: "loopback" });
  expect(new URL(s.localUrl).searchParams.get("state")).toBe(new URL(s.url).searchParams.get("state"));
  // Progress keeps both while it waits; once it ends, neither.
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id)).json.signin).toEqual(s);
  expect((await w.call(owner, "POST", "/usage-signins/" + s.id + "/cancel")).json.signin).toEqual({ id: s.id, label: "Here", state: "cancelled" });
});

test("task 33, local browser: the loopback page's return reaches the login on 127.0.0.1 and adds the sign-in, no code", async () => {
  const w = world();
  const s = (await w.call(owner, "POST", "/usage-signins", { label: "Local" })).json.signin;
  const back = new URL(new URL(s.localUrl).searchParams.get("redirect_uri")!);
  expect(back.hostname).toBe("localhost");
  // The browser on this machine comes back from Claude's page (what claude.ai's redirect does).
  const res = await fetch("http://127.0.0.1:" + back.port + back.pathname + "?code=code-local@example.test&state=s1");
  expect(res.status).toBe(200);
  await until(() => w.signins.rows().length === 1);
  expect(w.signins.rows()[0]).toMatchObject({ id: s.id, label: "Local", email: "local@example.test" });
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id)).json.signin).toEqual({ id: s.id, label: "Local", state: "signed_in" });
  expect(w.claude.callbacks()).toEqual([{ path: "/callback", state: "s1" }]);
  expect(w.claude.codes()).toEqual([]);
  expect(w.claude.systemOpens()).toEqual([]);
});

test("task 33, remote browser: no loopback page at all; the code page and a pasted code finish the sign-in", async () => {
  const w = world();
  // A start, progress and code for a browser that isn't on this machine (the relay, another device, the iOS app).
  const s = await w.signins.start("Phone", { local: false });
  expect(s).toEqual({ id: s.id, label: "Phone", state: "waiting", url: CODE_PAGE });
  expect(signinPage(s.url!)!.returns).toBe("code");
  expect(w.signins.progress(s.id, { local: false })).toEqual(s);
  expect(await w.signins.code(s.id, "code-phone@example.test", { local: false })).toEqual(s);
  await until(() => w.signins.rows().length === 1);
  expect(w.signins.progress(s.id, { local: false })).toEqual({ id: s.id, label: "Phone", state: "signed_in" });
  expect(w.signins.rows()[0]).toMatchObject({ id: s.id, email: "phone@example.test" });
  expect(w.claude.systemOpens()).toEqual([]);
  expect(w.claude.callbacks()).toEqual([]);
});

test("task 33: real-shaped pages from Claude Code 2.1.346 are told apart by redirect_uri", async () => {
  const w = world();
  const code = "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic&response_type=code&redirect_uri=" +
    encodeURIComponent("https://platform.claude.com/oauth/code/callback") + "&state=s1";
  w.claude.file("login.url", code);
  // {port}: the fake's listener port, filled in by the fake.
  w.claude.file("login.loopback", "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic&response_type=code" +
    "&redirect_uri=http%3A%2F%2Flocalhost%3A{port}%2Fcallback&state=s1");
  const s = (await w.call(owner, "POST", "/usage-signins", { label: "Real" })).json.signin;
  expect(s.url).toBe(code);
  expect(new URL(new URL(s.localUrl).searchParams.get("redirect_uri")!).origin).toMatch(/^http:\/\/localhost:\d+$/);
  await w.call(owner, "POST", "/usage-signins/" + s.id + "/cancel");
});

test("task 33: a printed page that returns to localhost is never relayed as url, so no browser is sent there", async () => {
  const w = world();
  w.claude.file("login.url", "https://claude.ai/oauth/authorize?client_id=synthetic&state=s1&redirect_uri=" + encodeURIComponent("http://localhost:1/callback"));
  const s = new UsageSignins(w.usageRoot, usageSigninReader({ binary: w.claude.bin }), { urlWaitMs: 400, loopbackWaitMs: 50 });
  await expect(s.start("Odd")).rejects.toMatchObject({ status: 502, code: "probe_failed" });
  expect(s.rows()).toEqual([]);
});

test("task 33: signinPage: https on a Claude or Anthropic host, returning to Claude's code page or this machine's loopback only", () => {
  const page = (redirect?: string, base = "https://claude.com/cai/oauth/authorize?code=true&state=s") =>
    redirect === undefined ? base : base + "&redirect_uri=" + encodeURIComponent(redirect);
  expect(signinPage(page())?.returns).toBe("code");
  expect(signinPage(page("https://platform.claude.com/oauth/code/callback"))?.returns).toBe("code");
  expect(signinPage(page("https://console.anthropic.com/oauth/code/callback"))?.returns).toBe("code");
  for (const back of ["http://localhost:54545/callback", "http://127.0.0.1:1/callback", "http://[::1]:8080/callback"])
    expect(signinPage(page(back))?.returns).toBe("loopback");
  for (const bad of [
    page("https://evil.example/cb"), page("http://platform.claude.com/oauth/code/callback"), page("https://platform.claude.com:8443/cb"),
    page("http://localhost/callback"), page("http://evil.example:80/callback"), page("https://u:p@platform.claude.com/cb"), page("not a url"),
    page("http://192.168.1.2:5000/callback"), page(undefined, "https://evil.example/oauth/authorize?state=s"),
    page(undefined, "http://claude.ai/oauth/authorize"), page(undefined, "https://claude.ai:444/oauth/authorize"),
    page(undefined, "https://user@claude.ai/oauth/authorize"), "not a url",
  ]) expect(signinPage(bad)).toBeUndefined();
});

test("only a login page on a Claude host is relayed; anything else fails to start and leaves nothing behind", async () => {
  const w = world();
  w.claude.file("login.url", "https://evil.example/claude.ai/oauth");
  const s = new UsageSignins(w.usageRoot, usageSigninReader({ binary: w.claude.bin }), { urlWaitMs: 400 });
  await expect(s.start("Odd")).rejects.toMatchObject({ status: 502, code: "probe_failed" });
  await until(() => !existsSync(w.usageRoot) || readdirSync(w.usageRoot).filter((x) => x.startsWith("us_")).length === 0);
  expect(s.rows()).toEqual([]);
});

test("concurrent opens: single-flight per sign-in, at most two reads at once, and overlapping opens coalesce into one more read", async () => {
  const w = world();
  for (const e of ["a", "b", "c"]) w.claude.figures(e + "@example.test", usage(weekly(10)));
  const [a, b, c] = [await w.add("A", "a@example.test"), await w.add("B", "b@example.test"), await w.add("C", "c@example.test")];
  w.claude.hold();
  await Promise.all([w.open(), w.open(), w.open()]);
  await until(() => w.claude.usageRuns().length === 2);
  await Bun.sleep(150);
  // Two reads run (one per sign-in, never two of the same); the third is queued behind the limit.
  expect(w.claude.usageRuns().map((r) => r.dir).sort()).toEqual([a, b].sort());
  expect((await w.poll()).every((r) => r.checking === true)).toBe(true);
  w.claude.release();
  await w.settle();
  // An open that lands during a read gets exactly one more read of that row, however many opens
  // overlapped it. C was still queued, so it is read once.
  expect({ a: usageRunsIn(w, a), b: usageRunsIn(w, b), c: usageRunsIn(w, c) }).toEqual({ a: 2, b: 2, c: 1 });
});

test("open → 1 read, plain and passive → 0, Refresh → 1; an open during a read: the earlier read never publishes", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(10)));
  const a = await w.add("A", "a@example.test");
  await w.open(); await w.settle();
  expect(usageRunsIn(w, a)).toBe(1);
  for (let i = 0; i < 4; i++) { w.clock.now += 10 * 60_000; await w.poll(); await w.plain(); }
  await Bun.sleep(100);
  expect(usageRunsIn(w, a)).toBe(1);
  const refreshed = await w.call(owner, "POST", "/accounts/" + a + "/refresh");
  expect(refreshed.status).toBe(200);
  expect(refreshed.json.account).toMatchObject({ id: a, kind: "usage_signin", windows: plan(10), lastCheck: { ok: true } });
  expect(usageRunsIn(w, a)).toBe(2);
  // An open during a read: the next two SDK sessions are the read in flight and its follow-up.
  const n = w.claude.runs() + 1;
  w.claude.holdRun(n);
  w.claude.holdRun(n + 1);
  w.claude.out(usage(weekly(33)), n); // what the overtaken read would report
  w.claude.figures("a@example.test", usage(weekly(70))); // what the account shows by the follow-up
  await w.open();
  await until(() => w.claude.users(n).length === 1);
  w.clock.now += 5_000;
  await w.open(); // overtakes read n
  w.claude.release(n);
  await until(() => w.claude.users(n + 1).length === 1); // read n has finished; the follow-up is in flight
  expect(byLabel(await w.poll())["A"]).toMatchObject({ id: a, windows: null, checkedAt: null, checking: true });
  w.claude.release(n + 1);
  await w.settle();
  expect(usageRunsIn(w, a)).toBe(4);
  expect(byLabel(await w.poll())["A"]).toMatchObject({ id: a, windows: plan(70), checkedAt: new Date(w.clock.now).toISOString() });
});

test("a plan /usage doesn't report for is unsupported: no figures", async () => {
  const w = world();
  w.claude.figures("api@example.test", usage(null));
  await w.add("Usage billing", "api@example.test");
  await w.open(); await w.settle();
  expect((await w.poll())[0]).toMatchObject({ live: true, windows: null, usage: "not_reported", lastCheck: { ok: false, code: "unsupported" } });
});

test("version gate: below " + USAGE_SIGNIN_SINCE.join(".") + " no login starts and canAdd.usageSignin is absent; an older Claude Code later: rows not live, never read", async () => {
  const old = world({ version: "2.1.329 (Claude Code)" });
  expect(await old.call(owner, "POST", "/usage-signins", { label: "X" })).toMatchObject({ status: 409, json: { code: "unsupported" } });
  expect(old.claude.calls()).toEqual([]);
  expect((await old.call(owner, "GET", "/team?passive=1")).json.canAdd.usageSignin).toBeUndefined();
  // A row added on a newer Claude Code, then the host runs an older one: not live, no read, no Refresh.
  const w = world({ version: "2.1.276 (Claude Code)" });
  mkdirSync(join(w.usageRoot, "us_00000000000000aa"), { recursive: true });
  writeFileSync(join(w.usageRoot, "index.json"), JSON.stringify({ version: 1, rows: [{ id: "us_00000000000000aa", label: "Old", createdAt: new Date(T0).toISOString(), email: "old@example.test" }] }));
  const rows = await w.open();
  await Bun.sleep(100);
  expect(rows).toEqual([expect.objectContaining({ label: "Old", live: false, canRefresh: false, usage: "unsupported", windows: null })]);
  expect(w.claude.calls()).toEqual([]);
  expect((await w.call(owner, "POST", "/accounts/us_00000000000000aa/refresh")).json).toMatchObject({ code: "refresh_unsupported" });
});

test("canAdd.usageSignin {method:\"signin\"}: the owner (locally or relayed, task 33) on a host that can run usage sign-ins only", async () => {
  const w = world();
  const ownerTeam = (await w.call(owner, "GET", "/team?passive=1")).json;
  expect(ownerTeam.canAdd.usageSignin).toEqual({ method: "signin" });
  expect(Object.keys(ownerTeam.canAdd).sort()).toEqual(["claude", "codex", "usageSignin"]);
  expect((await w.call(kabir, "GET", "/team?passive=1")).json.canAdd).toEqual({ codex: { method: "device" } });
  // Task 33: the owner can add one from any browser (Claude's code page); never a member, locally or relayed.
  expect((await w.call(owner, "GET", "/team?passive=1", undefined, w.remote)).json.canAdd.usageSignin).toEqual({ method: "signin" });
  expect((await w.call(kabir, "GET", "/team?passive=1", undefined, w.remote)).json.canAdd).toEqual({ codex: { method: "device" } });
  // Not wired on this host: absent.
  const bare = world({ signins: false });
  expect((await bare.call(owner, "GET", "/team?passive=1")).json.canAdd.usageSignin).toBeUndefined();
});

test("the agent's environment, the default Claude login row and the setup-token row are untouched", async () => {
  const w = world();
  const bare = world({ signins: false, claude: w.claude });
  const others = async (x: ReturnType<typeof world>) =>
    ((await x.call(owner, "GET", "/team?open=1")).json.accounts as AccountView[]).filter((r) => r.kind !== "usage_signin");
  const store = new Accounts(join(w.home, "lm-root"));
  store.token = async () => "fake-oauth";
  const attempt = (): Attempt => ({
    account: { name: "agent", provider: "claude", tags: [] }, cwd: w.home, prompt: "go", instructions: "", tools: [],
    signal: AbortSignal.timeout(5000), call: async () => "", text() {}, usage() {}, quota() {},
  });
  const processEnv = JSON.stringify(Object.entries(process.env).sort());
  const rowsBefore = await others(bare);
  expect((await new Claude(store, w.claude.bin).run(attempt())).outcome).toBe("end");
  w.claude.figures("a@example.test", usage(weekly(10)));
  await w.add("A", "a@example.test");
  await w.open(); await w.settle();
  // A sign-in waiting in the background, too.
  const waiting = (await w.call(owner, "POST", "/usage-signins", { label: "Waiting" })).json.signin;
  expect((await new Claude(store, w.claude.bin).run(attempt())).outcome).toBe("end");
  const [before, after] = w.claude.agentEnvs();
  expect(after).toBe(before!); // byte-identical
  expect(JSON.parse(before!).some(([k]: [string]) => k === "CLAUDE_CONFIG_DIR")).toBe(false);
  expect(JSON.stringify(Object.entries(process.env).sort())).toBe(processEnv);
  // No usage command ever ran without its own directory, and the default config was never created.
  expect(w.claude.calls().filter((c) => c.kind !== "agent").every((c) => c.dir !== null && c.dir.startsWith("us_"))).toBe(true);
  expect(existsSync(join(w.claude.dir, "default-config"))).toBe(false);
  // The setup-token row and Claude Code's own sign-in row: the same with and without usage sign-ins.
  const rowsWith = await others(w);
  expect(rowsWith.map((r) => r.source)).toEqual(["setup-token", "claude-code-login"]);
  expect(rowsWith).toEqual(rowsBefore);
  expect(rowsWith.find((r) => r.source === "claude-code-login")).toMatchObject({ live: false, canRefresh: false, usage: "unsupported", windows: null });
  await w.call(owner, "POST", "/usage-signins/" + waiting.id + "/cancel");
});

test("members: no rows and no ops (403), outsiders 404, a member's us_ refresh refused; no spawn for any of it", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(10)));
  const a = await w.add("A", "a@example.test");
  await w.open(); await w.settle();
  const calls = w.claude.calls().length;
  const spawned: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...x: unknown[]) => { spawned.push(x[0]); throw new Error("no spawn here"); }) as never);
  try {
    for (const q of ["", "?open=1", "?passive=1"]) {
      const memberTeam = (await w.call(kabir, "GET", "/team" + q)).json;
      expect((memberTeam.accounts as AccountView[]).some((r) => r.kind === "usage_signin" || r.source === "usage-signin")).toBe(false);
      expect(JSON.stringify(memberTeam)).not.toContain("a@example.test");
      expect(memberTeam.canAdd.usageSignin).toBeUndefined();
    }
    for (const [method, path, body] of [
      ["POST", "/usage-signins", { label: "Mine" }], ["GET", "/usage-signins/" + a, undefined], ["DELETE", "/usage-signins/" + a, undefined],
      ["POST", "/usage-signins/" + a + "/code", { code: "code-x@example.test" }], ["POST", "/usage-signins/" + a + "/cancel", undefined],
    ] as const) {
      expect({ path, method, ...(await w.call(kabir, method, path, body)) }).toMatchObject({ path, method, status: 403, json: { code: "forbidden" } });
      expect({ path, method, status: (await w.call(stranger, method, path, body)).status }).toEqual({ path, method, status: 404 });
    }
    expect((await w.call(kabir, "POST", "/accounts/" + a + "/refresh")).status).toBe(404);
  } finally { spawn.mockRestore(); }
  expect(spawned).toEqual([]);
  expect(w.claude.calls().length).toBe(calls);
  expect(w.signins.rows().map((r) => r.id)).toEqual([a]);
});

test("a relayed request (x-loxomi-remote): no rows and no read on any team read; us_ refresh and remove 403 local_only; members 403 on every op", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(10)));
  const a = await w.add("A", "a@example.test");
  const calls = w.claude.calls().length;
  const spawned: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...x: unknown[]) => { spawned.push(x[0]); throw new Error("no spawn here"); }) as never);
  try {
    for (const q of ["", "?open=1", "?open=true", "?passive=1"]) {
      const t = (await w.call(owner, "GET", "/team" + q, undefined, w.remote)).json;
      expect((t.accounts as AccountView[]).some((r) => r.kind === "usage_signin" || r.source === "usage-signin")).toBe(false);
      expect(JSON.stringify(t)).not.toContain("a@example.test");
      expect(t.canAdd.usageSignin).toEqual({ method: "signin" }); // task 33: the owner may add one remotely
    }
    await Bun.sleep(100);
    expect(await w.call(owner, "POST", "/accounts/" + a + "/refresh", undefined, w.remote)).toMatchObject({ status: 403, json: { code: "local_only" } });
    // Decided from the row, not the id's shape: an id that only looks like one is simply not found.
    expect(await w.call(owner, "POST", "/accounts/us_00000000000000ff/refresh", undefined, w.remote)).toMatchObject({ status: 404, json: { code: "not_found" } });
    // Removing one stays on this Mac. The steps of a sign-in are task 33's remote path (next test); a member is refused all.
    expect(await w.call(owner, "DELETE", "/usage-signins/" + a, undefined, w.remote)).toMatchObject({ status: 403, json: { code: "local_only" } });
    for (const [method, path, body] of [
      ["POST", "/usage-signins", { label: "Mine" }], ["GET", "/usage-signins/" + a, undefined], ["DELETE", "/usage-signins/" + a, undefined],
      ["POST", "/usage-signins/" + a + "/code", { code: "code-x@example.test" }], ["POST", "/usage-signins/" + a + "/cancel", undefined],
    ] as const) expect({ path, method, status: (await w.call(kabir, method, path, body, w.remote)).status }).toEqual({ path, method, status: 403 });
  } finally { spawn.mockRestore(); }
  expect(spawned).toEqual([]);
  expect(w.claude.calls().length).toBe(calls);
  expect(w.claude.usageRuns()).toEqual([]);
  expect(w.signins.rows().map((r) => r.id)).toEqual([a]);
  // The same owner, locally: open → 1 read, Refresh → 1 read, rows and canAdd present.
  const t = (await w.call(owner, "GET", "/team?open=1")).json;
  expect(t.canAdd.usageSignin).toEqual({ method: "signin" });
  await w.settle();
  expect(usageRunsIn(w, a)).toBe(1);
  expect((await w.call(owner, "POST", "/accounts/" + a + "/refresh")).status).toBe(200);
  expect(usageRunsIn(w, a)).toBe(2);
});

test("task 33, relayed owner: start, progress, code and cancel work with the code page only; the new row stays local", async () => {
  const w = world();
  const s = (await w.call(owner, "POST", "/usage-signins", { label: "From phone" }, w.remote)).json.signin;
  expect(s).toEqual({ id: s.id, label: "From phone", state: "waiting", url: CODE_PAGE });
  expect(w.claude.systemOpens()).toEqual([]); // nothing opened on the Mac for a browser that isn't there
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id, undefined, w.remote)).json.signin).toEqual(s);
  // The same login, asked locally, has its loopback page (a relayed start doesn't wait for it): only the relayed answer
  // leaves it out.
  let local: Record<string, any> = {};
  for (const end = Date.now() + 4000; !local.localUrl && Date.now() < end; await Bun.sleep(25))
    local = (await w.call(owner, "GET", "/usage-signins/" + s.id)).json.signin;
  expect(local.localUrl).toMatch(LOOPBACK_PAGE);
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id, undefined, w.remote)).json.signin).toEqual(s);
  expect((await w.call(owner, "POST", "/usage-signins/" + s.id + "/code", { code: "code-phone@example.test" }, w.remote)).json.signin).toEqual(s);
  await until(() => w.signins.rows().length === 1);
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id, undefined, w.remote)).json.signin).toEqual({ id: s.id, label: "From phone", state: "signed_in" });
  const relayed = (await w.call(owner, "GET", "/team?passive=1", undefined, w.remote)).json;
  expect(JSON.stringify(relayed)).not.toContain("phone@example.test");
  expect((await w.poll()).map((r) => r.label)).toEqual(["From phone"]);
  const again = (await w.call(owner, "POST", "/usage-signins", { label: "Later" }, w.remote)).json.signin;
  expect((await w.call(owner, "POST", "/usage-signins/" + again.id + "/cancel", undefined, w.remote)).json.signin)
    .toEqual({ id: again.id, label: "Later", state: "cancelled" });
});

test("the relay forwards none of it: no usage-signin op exists, and a relayed member team carries no rows or canAdd.usageSignin", async () => {
  const w = world();
  w.claude.figures("a@example.test", usage(weekly(10)));
  const a = await w.add("A", "a@example.test");
  for (const op of ["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel", "usage-signin-remove"]) {
    expect(isSettingsOp(op)).toBe(false);
    expect(() => settingsRoute({ op, factory: FACTORY, id: a })).toThrow("Unknown operation.");
  }
  // Defence in depth: even a host that sent the owner's rows and offer would have them dropped here.
  const ownerTeam = (await w.call(owner, "GET", "/team?passive=1")).json;
  expect((ownerTeam.accounts as AccountView[]).some((r) => r.kind === "usage_signin")).toBe(true);
  expect(ownerTeam.canAdd.usageSignin).toEqual({ method: "signin" });
  const relayed = await settingsDispatch({ op: "team", factory: FACTORY }, { base: "http://127.0.0.1:3999", token: "relay-bearer-QX7" }, AbortSignal.timeout(2000),
    (async () => new Response(JSON.stringify(ownerTeam), { status: 200 })) as unknown as typeof fetch);
  const body = relayed.body as { accounts: AccountView[]; canAdd: Record<string, unknown> };
  expect(JSON.stringify(body)).not.toContain("a@example.test");
  expect(body.accounts.some((r) => r.kind === "usage_signin" || r.source === "usage-signin")).toBe(false);
  expect(body.canAdd.usageSignin).toBeUndefined();
  expect(Object.keys(body.canAdd).sort()).toEqual(["claude", "codex"]);
});

// ---- a tree without the Agent SDK installed (#2137 r29/r33) ----------------------------------------------
/** A resolver for a tree that hasn't run `bun install` since the SDK was added: counts its calls, finds nothing. */
const missingSdk = () => {
  const calls = { resolve: 0, load: 0 };
  return { calls,
    resolveSdk: () => { calls.resolve++; throw new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'"); },
    sdk: async (): Promise<never> => { calls.load++; throw new Error("never loaded"); } };
};
/** A sign-in an earlier add left behind: its directory signed in to `email`, its index row. */
function seed(w: ReturnType<typeof world>, id: string, label: string, email: string) {
  mkdirSync(join(w.usageRoot, id), { recursive: true, mode: 0o700 });
  writeFileSync(join(w.usageRoot, id, ".credentials.json"), JSON.stringify({ email }));
  const rows = existsSync(join(w.usageRoot, "index.json")) ? JSON.parse(readFileSync(join(w.usageRoot, "index.json"), "utf8")).rows : [];
  writeFileSync(join(w.usageRoot, "index.json"), JSON.stringify({ version: 1, rows: [...rows, { id, label, createdAt: new Date(T0).toISOString(), email }] }));
}
const ROUTES = (id: string) => [
  ["POST", "/usage-signins", { label: "Mine" }], ["POST", "/usage-signins/" + id + "/code", { code: "code-x@example.test" }],
  ["GET", "/usage-signins/" + id, undefined], ["POST", "/usage-signins/" + id + "/cancel", undefined], ["DELETE", "/usage-signins/" + id, undefined],
] as const;

test("no Agent SDK: authorization first (relayed remove 403 local_only, member 403 forbidden, outsider 404); only the owner sees 409 unsupported, on start and code, with nothing spawned or loaded", async () => {
  const sdk = missingSdk();
  const w = world({ resolveSdk: sdk.resolveSdk, sdk: sdk.sdk });
  seed(w, "us_00000000000000a1", "Work", "a@example.test");
  const spawned: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...x: unknown[]) => { spawned.push(x[0]); throw new Error("no spawn here"); }) as never);
  try {
    for (const [method, path, body] of ROUTES("us_00000000000000a1")) {
      const seen = { path, method };
      // Task 33: the steps of a sign-in answer a relayed owner as they answer a local one; remove stays local_only.
      const relayedOwner = method === "DELETE" ? { status: 403, json: { code: "local_only" } }
        : method === "POST" && !path.endsWith("/cancel") ? { status: 409, json: { code: "unsupported", error: USAGE_SIGNIN_NEEDS_UPDATE } }
        : { status: 404, json: { code: "not_found" } };
      expect({ ...seen, ...(await w.call(owner, method, path, body, w.remote)) }).toMatchObject({ ...seen, ...relayedOwner });
      expect({ ...seen, ...(await w.call(kabir, method, path, body)) }).toMatchObject({ ...seen, status: 403, json: { code: "forbidden" } });
      expect({ ...seen, ...(await w.call(kabir, method, path, body, w.remote)) })
        .toMatchObject({ ...seen, status: 403, json: { code: method === "DELETE" ? "local_only" : "forbidden" } });
      expect({ ...seen, status: (await w.call(stranger, method, path, body)).status }).toEqual({ ...seen, status: 404 });
    }
    // The local owner: start and code are refused with the fixed host sentence; no login starts.
    const refused = { status: 409, json: { code: "unsupported", error: USAGE_SIGNIN_NEEDS_UPDATE } };
    expect(await w.call(owner, "POST", "/usage-signins", { label: "Mine" })).toEqual(refused);
    expect(await w.call(owner, "POST", "/usage-signins", { label: "" })).toEqual(refused); // before anything else is looked at
    expect(await w.call(owner, "POST", "/usage-signins/us_00000000000000a1/code", { code: "code-x@example.test" })).toEqual(refused);
    // Status and cancel still answer as they always do (no sign-in was started here since the host started).
    expect((await w.call(owner, "GET", "/usage-signins/us_00000000000000a1")).json).toMatchObject({ code: "not_found" });
    expect((await w.call(owner, "POST", "/usage-signins/us_00000000000000a1/cancel")).json).toMatchObject({ code: "not_found" });
    expect((await w.call(owner, "GET", "/team?passive=1")).json.canAdd.usageSignin).toBeUndefined();
  } finally { spawn.mockRestore(); }
  expect(spawned).toEqual([]);
  expect(w.claude.calls()).toEqual([]);
  expect(w.claude.versions()).toBe(0);
  expect(sdk.calls).toEqual({ resolve: 1, load: 0 }); // resolve-only, once for the reader's lifetime
});

test("no Agent SDK: existing rows stay, inert (live false, canRefresh false, unsupported), on every team read and Refresh, with no spawn; nothing is deleted", async () => {
  const sdk = missingSdk();
  const w = world({ resolveSdk: sdk.resolveSdk, sdk: sdk.sdk });
  seed(w, "us_00000000000000a1", "Work", "a@example.test");
  seed(w, "us_00000000000000b2", "Personal", "b@example.test");
  const index = readFileSync(join(w.usageRoot, "index.json"), "utf8");
  const spawned: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockImplementation(((...x: unknown[]) => { spawned.push(x[0]); throw new Error("no spawn here"); }) as never);
  try {
    for (const q of ["?open=1", "", "?passive=1"]) {
      const t = (await w.call(owner, "GET", "/team" + q)).json;
      expect(t.canAdd.usageSignin).toBeUndefined();
      expect((t.accounts as AccountView[]).filter((r) => r.kind === "usage_signin")).toEqual(["Work", "Personal"].map((label) => expect.objectContaining({
        label, live: false, canRefresh: false, usage: "unsupported", windows: null, checkedAt: null, state: "connected" })));
    }
    expect(await w.call(owner, "POST", "/accounts/us_00000000000000a1/refresh")).toMatchObject({ status: 409, json: { code: "refresh_unsupported" } });
    await Bun.sleep(100);
  } finally { spawn.mockRestore(); }
  expect(spawned).toEqual([]);
  expect(w.claude.calls()).toEqual([]);
  expect(w.claude.versions()).toBe(0);
  expect(sdk.calls.load).toBe(0);
  // Nothing removed: the index, both directories and their sign-ins are as they were.
  expect(readFileSync(join(w.usageRoot, "index.json"), "utf8")).toBe(index);
  for (const id of ["us_00000000000000a1", "us_00000000000000b2"]) expect(existsSync(join(w.usageRoot, id, ".credentials.json"))).toBe(true);
  expect(w.signins.rows().map((r) => r.id)).toEqual(["us_00000000000000a1", "us_00000000000000b2"]);
});

test("no Agent SDK: the local owner can still remove a sign-in (claude auth logout in that directory, then the directory and row go); no SDK involved", async () => {
  const sdk = missingSdk();
  const w = world({ resolveSdk: sdk.resolveSdk, sdk: sdk.sdk });
  seed(w, "us_00000000000000a1", "Work", "a@example.test");
  seed(w, "us_00000000000000b2", "Personal", "b@example.test");
  expect(await w.call(owner, "DELETE", "/usage-signins/us_00000000000000a1")).toEqual({ status: 200, json: { id: "us_00000000000000a1", removed: true } });
  expect(w.claude.logouts()).toEqual(["us_00000000000000a1"]);
  expect(w.claude.calls().map((c) => [c.kind, c.dir])).toEqual([["auth logout", "us_00000000000000a1"]]);
  expect(existsSync(join(w.usageRoot, "us_00000000000000a1"))).toBe(false);
  expect(w.signins.rows().map((r) => r.id)).toEqual(["us_00000000000000b2"]);
  expect(existsSync(join(w.usageRoot, "us_00000000000000b2", ".credentials.json"))).toBe(true);
  expect(sdk.calls.load).toBe(0);
});

test("after an install and a restart (the resolver finds the SDK): the same rows come back live, the open reads them, canAdd returns, and a sign-in can start", async () => {
  const sdk = missingSdk();
  const before = world({ resolveSdk: sdk.resolveSdk, sdk: sdk.sdk });
  seed(before, "us_00000000000000a1", "Work", "a@example.test");
  before.claude.figures("a@example.test", usage(weekly(31)));
  await before.open();
  expect(before.claude.calls()).toEqual([]);
  // The SDK is installed and the host restarts: a new reader resolves it (here: a stand-in path; the module is never imported for this).
  let resolved = 0;
  const after = world({ home: before.home, claude: before.claude, resolveSdk: () => { resolved++; return "/resolved/sdk.mjs"; } });
  expect((await after.call(owner, "GET", "/team?passive=1")).json.canAdd.usageSignin).toEqual({ method: "signin" });
  await after.open(); await after.settle();
  expect(byLabel(await after.poll())["Work"]).toMatchObject({ id: "us_00000000000000a1", live: true, canRefresh: true, windows: plan(31), account: { email: "a@example.test", plan: "max" } });
  expect(usageRunsIn(after, "us_00000000000000a1")).toBe(1);
  expect(resolved).toBe(1);
  const started = await after.call(owner, "POST", "/usage-signins", { label: "Personal" });
  expect(started).toMatchObject({ status: 202, json: { signin: { state: "waiting" } } });
  await after.call(owner, "POST", "/usage-signins/" + started.json.signin.id + "/cancel");
});

test("UI contract fixture (fixtures/usageSignins.json): rows, canAdd.usageSignin, and the start, code, status, cancel and remove replies and errors", async () => {
  const ids = ["us_00000000000000a1", "us_00000000000000b2", "us_00000000000000c3"];
  const w = world({ ids });
  w.claude.figures("work@example.test", usage(weekly(42)));
  const live: Record<string, unknown> = {};
  // start → 202 {signin: waiting + url}; code → 200 {signin}; status → 200 {signin: signed_in}.
  live.start = await w.call(owner, "POST", "/usage-signins", { label: "Work" });
  live.code = await w.call(owner, "POST", "/usage-signins/" + ids[0] + "/code", { code: "code-work@example.test" });
  await until(() => w.signins.rows().length === 1);
  live.status = await w.call(owner, "GET", "/usage-signins/" + ids[0]);
  live.canAdd = { usageSignin: (await w.call(owner, "GET", "/team?passive=1")).json.canAdd.usageSignin };
  // The row: before any read, after the open's read, and after a read the account check refused.
  live.rowBeforeRead = (await w.poll())[0];
  await w.open(); await w.settle();
  live.row = (await w.poll())[0];
  w.claude.accountOf("work@example.test", { email: "someone-else@example.test" });
  w.clock.now += 5_000;
  await w.open(); await w.settle();
  live.rowRefused = (await w.poll())[0];
  // cancel → 200 {signin: cancelled}.
  await w.call(owner, "POST", "/usage-signins", { label: "Later" });
  live.cancel = await w.call(owner, "POST", "/usage-signins/" + ids[1] + "/cancel");
  // Errors.
  await w.call(owner, "POST", "/usage-signins", { label: "Third" });
  live.errors = {
    secondStart: await w.call(owner, "POST", "/usage-signins", { label: "Fourth" }),
    invalidCode: await w.call(owner, "POST", "/usage-signins/" + ids[2] + "/code", { code: "two words" }),
    notWaiting: await w.call(owner, "POST", "/usage-signins/" + ids[1] + "/code", { code: "code-x@example.test" }),
    notFound: await w.call(owner, "GET", "/usage-signins/us_00000000000000ff"),
    member: await w.call(kabir, "POST", "/usage-signins", { label: "Mine" }),
    // Task 33: a relayed owner may run the sign-in itself; removing one stays on this Mac.
    remote: await w.call(owner, "DELETE", "/usage-signins/" + ids[0], undefined, w.remote),
    remoteRefresh: await w.call(owner, "POST", "/accounts/" + ids[0] + "/refresh", undefined, w.remote),
    // A host whose tree doesn't have the Agent SDK installed (#2137 r29/r33): the local owner's start and code.
    sdkMissing: await (async () => {
      const bare = world({ resolveSdk: () => { throw new Error("not installed"); } });
      return bare.call(owner, "POST", "/usage-signins", { label: "Mine" });
    })(),
  };
  await w.call(owner, "POST", "/usage-signins/" + ids[2] + "/cancel");
  // remove → 200 {id, removed}.
  live.remove = await w.call(owner, "DELETE", "/usage-signins/" + ids[0]);
  const path = join(import.meta.dir, "fixtures", "usageSignins.json");
  // The loopback listener's port is random: the fixture names it as 54545.
  const fixed = JSON.parse(JSON.stringify(live).replace(/localhost%3A\d+%2F/g, "localhost%3A54545%2F"));
  // Regenerate on purpose only: delete the file, run once (it is written and this test fails), review, commit.
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify(fixed, null, 2) + "\n");
    throw new Error("wrote " + path + ": review it, then run again");
  }
  expect(fixed).toEqual(JSON.parse(readFileSync(path, "utf8")));
});
