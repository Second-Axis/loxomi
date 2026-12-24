// Task 370: Settings › Accounts away from the Mac (the phone app and the hosted page). The owner's relayed team
// read lists every account type with the usage this host already keeps, starts no usage request, and carries no
// credential, email or path. A member's read has no Claude sign-in on any path. Temp folders, in-memory keys,
// fake tokens and a fake OAuth and usage endpoint only: no provider, Keychain item or live host is touched.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { SIGNIN_USAGE_EVERY_MS } from "../src/claudeSignin/usage";
import { HostAccountsSource } from "../src/hostAccounts";
import { Subscriptions } from "../src/subscriptions";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe } from "../src/teamCredentials";
import { FakeClaudeOAuth, memoryKeys } from "./fakeClaudeOAuth";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const FACTORY = "software-factory";
const REMOTE = { "x-loxomi-remote": "1" };
const TOKEN = "sk-" + "ant-" + "oat01-" + "A".repeat(40);
const HOUR = 3600_000;

let fake: FakeClaudeOAuth;
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: 60_000 }); });
afterAll(() => fake.stop());
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });
const until = async (ok: () => boolean) => {
  const end = Date.now() + 5_000;
  while (!ok()) { if (Date.now() > end) throw new Error("timed out"); await Bun.sleep(10); }
};

class FakeCodex implements LoginClient {
  reads = 0;
  async start(): Promise<never> { throw new Error("unused"); }
  async probe(): Promise<Probe> {
    this.reads++;
    return { type: "chatgpt", email: "codex@example.com", plan: "pro",
      windows: [{ name: "primary", usedPercent: 30, windowMinutes: 300, resetsAt: Date.now() + HOUR }], used: 0.3 };
  }
}

/** One Mac with a setup token that a run reported on, Codex's own login, and one Sign in with Claude. */
async function mac() {
  const root = mkdtempSync(join(tmpdir(), "lm-relayed-accounts-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = { skew: 0 };
  // No two calls give the same time. The last test looks for each value of the sign-in record in the answer, so a
  // record's createdAt must not equal another row's date only because both fell on one millisecond (task 492).
  let last = 0;
  const now = () => (last = Math.max(last + 1, Date.now() + clock.skew));
  const accounts = new Accounts(root, memoryKeys());
  accounts.token = async () => TOKEN;
  const codex = new FakeCodex();
  const host = new HostAccountsSource(accounts, { accounts: async () => [
    { provider: "claude", name: "personal", tags: [] }, { provider: "codex", name: "codex-local", local: true, tags: [] },
  ] }, codex, { now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => false });
  new Subscriptions(accounts, false, now).record("personal",
    { used: 0.4, utilization: 40, exact: true, kind: "seven_day", status: "allowed", resetsAt: now() + 48 * HOUR });
  const signins = new ClaudeSignins(join(root, "claude-signins"), {
    keys: memoryKeys(), oauth: fake.client(), now, usage: { userAgent: () => "claude-code/2.1.357", env: {} } });
  const logins = new ClaudeLogins(signins);
  const store = new TeamStore(join(root, "team"), FACTORY, owner, { keys: memoryKeys(), host, now, codex,
    refreshWait: 50, claudeSignins: { store: signins, logins } });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  const api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path: string, headers: Record<string, string> = {}, body?: object) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
      who, "/factories/" + FACTORY + path.split("?")[0]);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  const s = await logins.start({ label: "Work" });
  const id = (await logins.code(s.id, fake.approve(s.url!, "work@example.com").pasted)).account!;
  await until(() => !signins.usage.view(id).checking);
  return { root, clock, codex, signins, call, id };
}
const rows = (r: { json: Record<string, any> }) => r.json.accounts as AccountView[];

test("the owner's relayed read lists every account type with the usage the host keeps, and starts no usage request", async () => {
  const w = await mac();
  // Someone opened Accounts on the Mac once, so Codex has figures.
  await w.call(owner, "GET", "/team?open=1");
  await Bun.sleep(50);
  const claude = fake.stats.usage, codex = w.codex.reads;
  expect(codex).toBe(1);
  // Long after every figure is due again: a relayed read still starts nothing.
  w.clock.skew += 3 * SIGNIN_USAGE_EVERY_MS;
  const relayed = await w.call(owner, "GET", "/team?passive=1", REMOTE);
  await Bun.sleep(100);
  expect({ claude: fake.stats.usage, codex: w.codex.reads }).toEqual({ claude, codex });

  const by = Object.fromEntries(rows(relayed).map((a) => [a.source, a]));
  expect(Object.keys(by).sort()).toEqual(["claude-signin", "codex-login", "setup-token"]);
  expect(by["setup-token"]).toMatchObject({ provider: "claude", label: "personal", state: "connected", live: false, usage: "reported",
    windows: [{ name: "observed", kind: "seven_day", usedPercent: 40, runStatus: "ok" }] });
  expect(by["codex-login"]).toMatchObject({ provider: "codex", label: "codex-local", state: "connected", live: true, usage: "reported",
    windows: [{ name: "primary", usedPercent: 30, windowMinutes: 300 }] });
  expect(by["claude-signin"]).toMatchObject({ id: w.id, provider: "claude", label: "Work", state: "connected", live: true, usage: "reported",
    lastCheck: { ok: true }, stale: true, canRefresh: false, canDisconnect: false,
    windows: [{ kind: "five_hour", usedPercent: 23 }, { kind: "seven_day", usedPercent: 41 }, { kind: "seven_day_sonnet", usedPercent: 12 }] });
  // The same figures as on the Mac. Only the email stays there, and nothing can be deleted from away.
  const local = rows(await w.call(owner, "GET", "/team?passive=1")).find((a) => a.id === w.id)!;
  const { canDelete, ...row } = local;
  expect(canDelete).toBe(true);
  expect(by["claude-signin"]).toEqual({ ...row, account: null });
  expect(rows(relayed).some((a) => "canDelete" in a)).toBe(false);
});

test("no relayed read of any kind reads a Claude sign-in's usage; the Mac's own open still does", async () => {
  const w = await mac();
  w.clock.skew += 3 * SIGNIN_USAGE_EVERY_MS;
  const before = fake.stats.usage;
  for (const q of ["", "?open=1", "?passive=1", "?passive=1&open=1"]) await w.call(owner, "GET", "/team" + q, REMOTE);
  // Refresh isn't offered for these rows, and asking for it anyway starts nothing.
  expect((await w.call(owner, "POST", "/accounts/" + w.id + "/refresh", REMOTE)).status).toBeGreaterThanOrEqual(400);
  await Bun.sleep(100);
  expect(fake.stats.usage).toBe(before);
  await w.call(owner, "GET", "/team?open=1");
  await until(() => fake.stats.usage === before + 1);
});

test("a sign-in with no usage record yet, or a revoked one, says so on a relayed read", async () => {
  const w = await mac();
  rmSync(join(w.root, "claude-signins", w.id + ".usage.json"));
  const read = async () => rows(await w.call(owner, "GET", "/team?passive=1", REMOTE)).find((a) => a.id === w.id)!;
  expect(await read()).toMatchObject({ state: "connected", windows: null, checkedAt: null, usage: "not_reported", checking: true });
  expect(existsSync(join(w.root, "claude-signins", w.id + ".usage.json"))).toBe(false);
  fake.revoke(fake.familyOf("work@example.com")!.id);
  w.clock.skew += 120_000;
  await w.signins.refresh(w.id).catch(() => {});
  expect(await read()).toMatchObject({ state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" } });
});

test("no token, refresh token, email or path is in a relayed answer; a member's read has no Claude sign-in on any path", async () => {
  const w = await mac();
  await w.call(owner, "GET", "/team?open=1");
  const relayed = await w.call(owner, "GET", "/team?passive=1", REMOTE);
  expect(relayed.text).toContain('"Work"');
  expect(relayed.text).not.toMatch(/fake-(at|rt)-|sk-ant-|@example\.com|accessToken|refreshToken/i);
  expect(relayed.text).not.toContain(w.root);
  // The sealed record exists on disk; nothing from it but the label, id and state left.
  const record = JSON.parse(readFileSync(join(w.root, "claude-signins", w.id + ".json"), "utf8")) as Record<string, unknown>;
  for (const [k, v] of Object.entries(record))
    if (typeof v === "string" && v.length > 8 && !["id", "label", "state"].includes(k)) expect(relayed.text).not.toContain(v);

  for (const headers of [{}, REMOTE] as Record<string, string>[]) for (const q of ["", "?open=1", "?passive=1"]) {
    const r = await w.call(kabir, "GET", "/team" + q, headers);
    expect(r.status).toBe(200);
    expect(rows(r).filter((a) => a.source === "claude-signin")).toEqual([]);
    expect(r.text).not.toContain(w.id);
    expect(r.text).not.toContain('"Work"');
  }
});
