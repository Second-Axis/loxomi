// Task 343: the owner deletes any account from Settings › Accounts (DELETE /factories/:id/accounts/:id, and
// usage-signins/:id for a Claude sign-in). Each account type, on two LM hosts sharing one home and after a restart:
// gone from the list, never picked for a new turn, and addable again. An environment variable and Codex's own login
// are ignored, never stored. Everything lives in temp folders with an in-memory key store and fake tokens: no real
// account, Keychain item, provider or live host is touched.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoEngine, Ledger, candidates, type Adapter, type Principal, type Routing } from "@secondaxis/core";
import { Accounts, accountsCommand } from "../src/accounts";
import { claudeCredential } from "../src/claude";
import { Codex, codexLaunch } from "../src/codex";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { HostAccountsSource } from "../src/hostAccounts";
import { Subscriptions, runnableAccounts } from "../src/subscriptions";
import { TeamPool, TeamStore, teamSettingsApi, type AccountView, type LoginClient } from "../src/teamCredentials";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const riya: Principal = { kind: "user", id: "riya" };
const outsider: Principal = { kind: "user", id: "mallory" };
const FACTORY = "software-factory";
const TOKEN = (c: string) => "sk-" + "ant-" + "oat01-" + c.repeat(40);
const REMOTE = { "x-loxomi-remote": "1" };
const ROUTE: Routing = { preferred: "claude" };

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), "lm-delete-" + name + "-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
function memoryKeys() {
  const map = new Map<string, string>();
  const keys = {
    map, refuse: false,
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) {
      if (keys.refuse) throw new Error("User interaction is not allowed.");
      return map.delete(o.service + "/" + o.name);
    },
  };
  return keys as typeof keys & typeof Bun.secrets;
}
/** Every file under a folder, as one text. */
const everything = (dir: string): string => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile()).map((f) => f.name + "\n" + readFileSync(join(f.parentPath, f.name), "utf8")).join("\n") : "";

/** One Mac: a shared ~/.loxomi, one project folder, and as many LM hosts as a test starts. */
function mac(o: { env?: Record<string, string>; codexLogin?: boolean; route?: Routing } = {}) {
  const root = temp("home"), cwd = temp("project"), keys = memoryKeys();
  const env = o.env ?? {};
  if (o.codexLogin) {
    const bin = join(root, "runtime", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'Logged in using ChatGPT'\n");
    chmodSync(join(bin, "codex"), 0o755);
  }
  const accounts = () => new Accounts(root, keys);
  /** A host process: its own objects over the shared files. Starting one again is a restart. */
  const host = () => {
    const store = accounts();
    const personal = new Subscriptions(store, !!o.codexLogin);
    // Connect in Settings: the device sign-in finishes at once.
    const codex: LoginClient = {
      async start() { return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) }; },
      async probe() { return { type: "chatgpt", email: "owner@example.test", models: ["gpt-x"], windows: [] }; } };
    const signins = store.signins.store!;
    const team = new TeamStore(temp("team"), FACTORY, owner, { keys: memoryKeys(), codex,
      host: new HostAccountsSource(store, personal, codex, { cwd, env, nodeEnv: "development", claudeLogin: async () => false, ...(o.route ? { route: o.route } : {}) }),
      claudeSignins: { store: signins, logins: new ClaudeLogins(signins) } });
    cleanup.push(() => team.close());
    team.setMember(owner, FACTORY, "kabir", "user");
    team.setMember(owner, FACTORY, "riya", "admin");
    const api = teamSettingsApi(team);
    const call = async (who: Principal, method: string, path: string, headers: Record<string, string> = {}) => {
      const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, headers }), who, "/factories/" + FACTORY + path.split("?")[0]);
      return { status: res.status, json: await res.json() as Record<string, any> };
    };
    const rows = async (who: Principal = owner, headers: Record<string, string> = {}) =>
      (await call(who, "GET", "/team?passive=1", headers)).json.accounts as AccountView[];
    const row = async (label: string) => (await rows()).find((a) => a.label === label);
    /** The accounts a new turn of the owner's agents may run on, best first. */
    const picks = async () => candidates(await new TeamPool(team, personal).accounts(owner), personal, o.route ?? ROUTE).map((a) => a.name);
    const del = (id: string, who: Principal = owner, headers: Record<string, string> = {}) => call(who, "DELETE", "/accounts/" + id, headers);
    return { store, personal, team, call, rows, row, picks, del };
  };
  return { root, cwd, keys, env, accounts, host };
}
const claude = (m: ReturnType<typeof mac>, name: string, c: string) => m.accounts().add({ provider: "claude", name, tags: [name] }, TOKEN(c));
const codexAccount = (m: ReturnType<typeof mac>, name: string) => m.accounts().add({ provider: "codex", name, tags: [] },
  async (home) => { writeFileSync(join(home, "auth.json"), "{\"fake\":\"login\"}", { mode: 0o600 }); });

test("a stored setup token: its entry, tags, Keychain item, token and usage go; no host lists or picks it, also after a restart; it can be added again", async () => {
  const m = mac();
  await claude(m, "work", "A"); await claude(m, "spare", "B");
  const [one, two] = [m.host(), m.host()];
  one.personal.record("work", { used: 100, resetsAt: Date.now() + 3_600_000, exact: true, kind: "five_hour", limited: true });
  one.personal.record("spare", { used: 10, resetsAt: Date.now() + 3_600_000 });
  // The second host has just listed both, so its snapshot is fresh for a minute.
  expect((await two.rows()).map((a) => a.label)).toEqual(["work", "spare"]);
  const row = (await one.row("work"))!;
  expect(row).toMatchObject({ source: "setup-token", canDelete: true });
  expect(row.id).toMatch(/^acc_/);

  const reply = await one.del(row.id);
  expect(reply).toMatchObject({ status: 200, json: { account: { id: row.id, label: "work", state: "unavailable", reason: "disconnected", pool: { eligible: false } } } });
  expect(reply.json.account.canDelete).toBeUndefined();
  expect([...m.keys.map.keys()]).toEqual(["dev.loxomi.accounts/spare"]);
  expect(readdirSync(join(m.root, "accounts")).sort()).toEqual(["spare.enc", "spare.json"]);
  expect(readdirSync(join(m.root, "quotas"))).toEqual(["spare.json"]);

  // This host, the other one within its minute, and both after a restart.
  for (const h of [one, two, m.host(), m.host()]) {
    expect((await h.rows()).map((a) => a.label)).toEqual(["spare"]);
    expect(await h.picks()).toEqual(["spare"]);
  }
  // Deleting it again is a 404 and touches nothing.
  expect(await one.del(row.id)).toMatchObject({ status: 404 });
  expect((await one.rows()).map((a) => a.label)).toEqual(["spare"]);

  // The normal add flow takes the same name and token again, with no leftover limit from before.
  await claude(m, "work", "A");
  for (const h of [one, m.host()]) expect((await h.picks()).sort()).toEqual(["spare", "work"]);
  expect(await m.accounts().token("work")).toBe(TOKEN("A"));
  expect((await m.host().row("work"))!).toMatchObject({ id: row.id, state: "connected", canDelete: true, windows: null });
});

test("a turn already running finishes; the next one runs on another account, though the deleted one was the last used", async () => {
  const m = mac();
  await claude(m, "work", "A"); await claude(m, "spare", "B");
  const h = m.host();
  h.personal.record("spare", { used: 50, resetsAt: Date.now() + 3_600_000 });
  const ran: string[] = [];
  let during: (() => Promise<unknown>) | undefined;
  const adapter: Adapter = { async run(turn) {
    const auth = await claudeCredential(turn.account, h.store);
    if (!auth) return { outcome: "auth" };
    await during?.(); during = undefined;
    ran.push(turn.account.name + ":" + (auth.secret === TOKEN("A") ? "A" : "B"));
    turn.text("ok");
    return { outcome: "end", session: "s-" + turn.account.name };
  } };
  const engine = new AutoEngine({ owner: owner.id, cwd: m.cwd, route: ROUTE, pool: new TeamPool(h.team, h.personal), adapters: { claude: adapter, codex: adapter } });
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const turn = async (text: string) => {
    ledger.append(sessionId, { kind: "message.user", author: owner, payload: text });
    return engine.run({ sessionId, ledger, author: owner, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
      instructions: [], tools: [], call: async () => "", steering: () => [] });
  };
  const id = (await h.row("work"))!.id;
  during = () => h.del(id);
  expect((await turn("one")).stopReason).toBe("end");
  expect(ran).toEqual(["work:A"]);
  expect((await turn("two")).stopReason).toBe("end");
  expect(ran).toEqual(["work:A", "spare:B"]);
});

test("an account deleted between selection and launch is skipped, not an error", async () => {
  const m = mac({ codexLogin: true });
  await claude(m, "work", "A"); await codexAccount(m, "cx");
  const store = m.accounts();
  const all = await new Subscriptions(store).accounts();
  const by = (name: string) => all.find((a) => a.name === name)!;
  await store.remove("work"); await store.remove("cx"); await store.remove("codex-local");
  expect(await claudeCredential(by("work"), store)).toBeUndefined();
  expect(await codexLaunch(by("codex-local"), store)).toBeUndefined();
  // Codex can't start without the home that was deleted.
  const bin = join(m.root, "codex-stub");
  writeFileSync(bin, "#!/bin/sh\n[ -d \"$CODEX_HOME\" ] || exit 1\n", { mode: 0o755 });
  const attempt = { account: by("cx"), cwd: m.cwd, prompt: "go", instructions: "", tools: [], signal: AbortSignal.timeout(5000),
    call: async () => "", text() {}, usage() {}, quota() {} };
  expect(await new Codex(store, bin).run(attempt)).toEqual({ outcome: "auth" });
});

test("an environment account: ignored by name on every host, no token stored, and the variable staying set never brings it back", async () => {
  const SECRET = TOKEN("E"), KEY = "sk-" + "env-only-" + "K".repeat(30);
  const m = mac({ env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET, OPENAI_API_KEY: KEY } });
  writeFileSync(join(m.cwd, ".env"), "ANTHROPIC_API_KEY=" + KEY + "\nCLAUDE_CODE_OAUTH_TOKEN=" + SECRET + "\n");
  const dotenv = readFileSync(join(m.cwd, ".env"), "utf8"), stamp = statSync(join(m.cwd, ".env")).mtimeMs;
  const [one, two] = [m.host(), m.host()];
  const before = await one.rows();
  expect(before.map((a) => [a.id, a.label])).toEqual([["env_claude_1", "ANTHROPIC_API_KEY"], ["env_claude_3", "CLAUDE_CODE_OAUTH_TOKEN"], ["env_codex_4", "OPENAI_API_KEY"]]);
  expect(before.every((a) => a.canDelete === true && a.lastRunnable === undefined)).toBe(true);
  await two.rows();

  expect(await one.del("env_claude_1")).toMatchObject({ status: 200, json: { account: { label: "ANTHROPIC_API_KEY", reason: "disconnected" } } });
  // The other rows keep their ids, so a repeated Delete can't reach the next variable.
  expect(await one.del("env_claude_1")).toMatchObject({ status: 404 });
  expect((await one.rows()).map((a) => a.id)).toEqual(["env_claude_3", "env_codex_4"]);
  expect((await one.del("env_claude_3")).status).toBe(200);

  // Still set, in the file and in the host's environment, and LM changed neither.
  expect(m.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
  expect(readFileSync(join(m.cwd, ".env"), "utf8")).toBe(dotenv);
  expect(statSync(join(m.cwd, ".env")).mtimeMs).toBe(stamp);
  for (const h of [one, two, m.host(), m.host()]) {
    expect((await h.rows()).map((a) => a.label)).toEqual(["OPENAI_API_KEY"]);
    expect(await h.picks()).toEqual([]);
  }
  // What LM keeps is the variable's name: no value, no key, no hash of one.
  expect(readdirSync(join(m.root, "ignored-accounts")).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
  expect(everything(join(m.root, "ignored-accounts"))).toBe("ANTHROPIC_API_KEY\n\nCLAUDE_CODE_OAUTH_TOKEN\n");
  expect(everything(m.root)).not.toContain(SECRET);
  expect(everything(m.root)).not.toContain(KEY);
  expect(m.keys.map.size).toBe(0);

  // The same account through the normal add flow: a stored setup token, listed and used, while the variable stays ignored.
  await claude(m, "work", "E");
  for (const h of [one, m.host()]) expect(await h.picks()).toEqual(["work"]);
  expect((await m.host().rows()).map((a) => a.label)).toEqual(["work", "OPENAI_API_KEY"]);
});

test("a stored Codex account: its entry and home go everywhere, and it can be added again", async () => {
  const m = mac();
  await claude(m, "work", "A"); await codexAccount(m, "cx");
  const [one, two] = [m.host(), m.host()];
  await two.rows();
  const row = (await one.row("cx"))!;
  expect(row).toMatchObject({ provider: "codex", source: "device-login", canDelete: true });
  expect((await one.del(row.id)).status).toBe(200);
  expect(existsSync(join(m.root, "homes", "cx"))).toBe(false);
  for (const h of [one, two, m.host()]) {
    expect((await h.rows()).map((a) => a.label)).toEqual(["work"]);
    expect(await h.picks()).toEqual(["work"]);
  }
  await codexAccount(m, "cx");
  expect((await m.host().rows()).map((a) => a.label)).toEqual(["work", "cx"]);
  expect((await m.host().picks()).sort()).toEqual(["cx", "work"]);
});

test("Codex's own login on the Mac: ignored with its tags dropped, never signed out, and lm accounts add brings it back", async () => {
  const m = mac({ codexLogin: true });
  m.accounts().retag("codex-local", ["team"]);
  const [one, two] = [m.host(), m.host()];
  await two.rows();
  const row = (await one.row("codex-local"))!;
  expect(row).toMatchObject({ source: "codex-login", canDelete: true, lastRunnable: true });
  expect((await one.del(row.id)).status).toBe(200);
  expect(existsSync(join(m.root, "codex-local.json"))).toBe(false);
  for (const h of [one, two, m.host()]) {
    expect(await h.rows()).toEqual([]);
    expect(await h.picks()).toEqual([]);
  }
  expect(await runnableAccounts(m.accounts(), ROUTE)).toEqual([]);
  // The CLI still says it's logged in: LM ignores it rather than signing it out.
  expect(await Bun.$`${m.accounts().codexBinary} login status`.text()).toContain("Logged in using ChatGPT");
  await accountsCommand(["add", "codex", "codex-local", "work"], m.accounts());
  expect((await m.host().rows()).map((a) => a.label)).toEqual(["codex-local"]);
  expect(await new Subscriptions(m.accounts()).accounts()).toEqual([{ provider: "codex", name: "codex-local", local: true, tags: ["work"] }]);
  await expect(accountsCommand(["add", "codex", "codex-local", "work"], m.accounts())).rejects.toThrow("Reserved");
});

test("a Sign in with Claude account goes through usage-signins/:id, on every host, and can be added again", async () => {
  const m = mac();
  await claude(m, "work", "A");
  const grant = { accessToken: "fake-at-1", refreshToken: "fake-rt-1", expiresAt: Date.now() + 8 * 3_600_000, scopes: [], account: { email: "a@example.test" } };
  const add = () => m.accounts().signins.store!.add({ label: "Personal", grant } as never);
  const { id } = await add();
  const [one, two] = [m.host(), m.host()];
  expect(await two.picks()).toContain(id);
  expect(await one.row("Personal")).toMatchObject({ id, source: "claude-signin", canDelete: true });
  expect((await one.call(owner, "DELETE", "/usage-signins/" + id, REMOTE)).status).toBe(403);
  expect(await one.call(owner, "DELETE", "/usage-signins/" + id)).toEqual({ status: 200, json: { id, removed: true } });
  expect([...m.keys.map.keys()]).toEqual(["dev.loxomi.accounts/work"]);
  for (const h of [one, two, m.host()]) {
    expect((await h.rows()).map((a) => a.label)).toEqual(["work"]);
    expect(await h.picks()).toEqual(["work"]);
  }
  const again = await add();
  expect((await m.host().picks()).sort()).toEqual([again.id, "work"].sort());
});

test("only the owner on this Mac: a member's user or admin role, an outsider and a relayed request are refused and nothing is removed", async () => {
  const m = mac({ env: { ANTHROPIC_API_KEY: "sk-" + "x".repeat(20) } });
  await claude(m, "work", "A");
  const h = m.host();
  const id = (await h.row("work"))!.id;
  for (const who of [kabir, riya]) {
    // They see the owner's account, with nothing to delete it with, and never the variable.
    expect((await h.rows(who)).map((a) => [a.label, a.mine, a.canDelete])).toEqual([["work", false, undefined]]);
    expect(await h.del(id, who)).toMatchObject({ status: 404, json: { code: "not_found" } });
    expect(await h.del("env_claude_1", who)).toMatchObject({ status: 404 });
  }
  expect(await h.del(id, outsider)).toMatchObject({ status: 404, json: { code: "factory_not_found" } });
  // The website's owner: the rows offer no Delete, and the host refuses one anyway.
  expect((await h.rows(owner, REMOTE)).every((a) => a.canDelete === undefined && a.lastRunnable === undefined)).toBe(true);
  for (const target of [id, "env_claude_1"]) expect(await h.del(target, owner, REMOTE)).toMatchObject({ status: 403, json: { code: "local_only" } });
  expect(await h.del("acc_0000000000000000")).toMatchObject({ status: 404 });
  expect((await h.rows()).map((a) => a.label)).toEqual(["work", "ANTHROPIC_API_KEY"]);
  expect(await m.accounts().token("work")).toBe(TOKEN("A"));
  expect(existsSync(join(m.root, "ignored-accounts"))).toBe(false);
});

test("a Keychain that refuses, or an account being changed, leaves the account whole; a later Delete works", async () => {
  const m = mac();
  await claude(m, "work", "A");
  const h = m.host();
  const id = (await h.row("work"))!.id;
  m.keys.refuse = true;
  const locked = await h.del(id);
  expect(locked).toMatchObject({ status: 503, json: { code: "keychain_locked" } });
  expect(locked.json.error).toContain("nothing was deleted");
  m.keys.refuse = false;
  const lock = join(m.root, "accounts", "work.lock");
  writeFileSync(lock, "");
  expect(await h.del(id)).toMatchObject({ status: 409, json: { code: "conflict" } });
  rmSync(lock);
  expect(await h.picks()).toEqual(["work"]);
  expect(await m.accounts().token("work")).toBe(TOKEN("A"));
  expect((await h.del(id)).status).toBe(200);
  expect(await h.rows()).toEqual([]);
  expect(readdirSync(join(m.root, "accounts"))).toEqual([]);
});

test("lastRunnable marks the only account agents can run on, whatever its type, and follows this host's routing", async () => {
  const m = mac({ env: { OPENAI_API_KEY: "sk-" + "x".repeat(20) } });
  await claude(m, "work", "A"); await claude(m, "spare", "B");
  const h = m.host();
  const last = async (x = h) => (await x.rows()).filter((a) => a.lastRunnable).map((a) => a.label);
  expect(await last()).toEqual([]);
  // A token missing on the host can't run anything, so the other one is the last.
  rmSync(join(m.root, "accounts", "spare.enc"));
  expect(await last(m.host())).toEqual(["work"]);
  await h.del((await h.row("spare"))!.id);
  expect(await last()).toEqual(["work"]);
  // Added by another host or lm accounts: counted at once, before this host lists again.
  await codexAccount(m, "cx");
  expect(await last()).toEqual([]);
  // A host started with --mode claude can't use the Codex account.
  const only = mac({ route: { preferred: "claude", only: "claude" } });
  await claude(only, "work", "A"); await codexAccount(only, "cx");
  expect(await last(only.host())).toEqual(["work"]);
  // Deleting the last one is allowed.
  const o = only.host();
  expect((await o.del((await o.row("work"))!.id)).status).toBe(200);
  expect(await o.picks()).toEqual([]);
});

test("lastRunnable counts a Codex account the owner connected in Settings, and the setup task's check sees it (task 361)", async () => {
  const m = mac();
  await claude(m, "work", "A");
  const h = m.host();
  const last = async () => (await h.rows()).filter((a) => a.lastRunnable).map((a) => a.label);
  expect(await last()).toEqual(["work"]);
  const login = await h.team.startLogin(owner, FACTORY, { provider: "codex", label: "mine" });
  for (let i = 0; i < 100 && h.team.loginStatus(owner, FACTORY, login.id).status === "pending"; i++) await Bun.sleep(5);
  const id = h.team.loginStatus(owner, FACTORY, login.id).subscription!.id, name = "sub-" + id.slice(3);
  // Two accounts now, so neither is the last.
  expect(await last()).toEqual([]);
  expect(await h.picks()).toEqual(["work", name]);
  const seen = (route: Routing) => runnableAccounts(m.accounts(), route, false, h.team.subscriptionAccounts(owner)).then((a) => a.map((x) => x.name));
  expect(await seen(ROUTE)).toEqual(["work", name]);
  expect(await seen({ preferred: "claude", only: "claude" })).toEqual(["work"]);
  // The host's own account goes: the connected one is the last, and says so.
  expect((await h.del((await h.row("work"))!.id)).status).toBe(200);
  expect(await last()).toEqual(["mine"]);
  expect((await h.del(id)).status).toBe(200);
  expect(await h.picks()).toEqual([]);
});
