// Task 455: a person lets their team use one of their connected Claude or Codex accounts. The real routes, team store, pool,
// engine and adapters, against fake logins and a fake `claude`. What must hold: off by default; only the holder has the
// switch; a person's own accounts come first; the shared account gives the model and nothing else; a change counts from
// the next turn; the holder sees who used it. What the real CLIs load is in sharingIsolation.test.ts.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoEngine, Ledger, hasLocalSandbox, type Account, type Adapter, type Attempt, type Pool, type Principal, type UserPrincipal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude, claudeCredential } from "../src/claude";
import { memberClaude } from "../src/memberClaude";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { Codex, codexLaunch } from "../src/codex";
import { HostAccountsSource } from "../src/hostAccounts";
import { claudeManaged } from "../src/sharing";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient, type Probe } from "../src/teamCredentials";
import { FakeClaudeOAuth, fakeClaudeAgent, memoryKeys } from "./fakeClaudeOAuth";
import { fakeChatgptLogin } from "./fixtures/fakeProviders";

const user = (id: string): UserPrincipal => ({ kind: "user", id });
const owner = user("aakash"), kabir = user("kabir"), riya = user("riya"), asha = user("asha"), outsider = user("mallory");
const agent: Principal = { kind: "agent", id: "backend-lead" };
const FACTORY = "software-factory", HOUR = 3600_000, REMOTE = { "x-loxomi-remote": "1" };
const TOKEN = "sk-" + "ant-oat01-" + "S".repeat(40), TOKEN2 = "sk-" + "ant-oat01-" + "T".repeat(40);
const EMAIL = "owner-private@example.com", KABIR_EMAIL = "kabir-private@example.com", RIYA_EMAIL = "riya-private@example.com";

let fake: FakeClaudeOAuth;
const clock = { skew: 0 };
const now = () => Date.now() + clock.skew;
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: 1000 * HOUR, now }); });
afterAll(() => fake.stop());
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); clock.skew = 0; });
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
class FakeLogin implements LoginClient {
  finish?: (ok: boolean) => void;
  next: Probe = {};
  constructor(private email: () => string) {}
  async start(home: string) {
    writeFileSync(join(home, "auth.json"), JSON.stringify(fakeChatgptLogin(this.email(), { user: "user-" + this.email() })), { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: new Promise<boolean>((r) => (this.finish = r)) };
  }
  async probe() { return this.next; }
}

/** An owner with a Claude sign-in, a setup token ("max") and a Codex account ("work"); teammates kabir, riya and asha
 *  (an admin); capacity "team". Nobody shares anything yet. */
async function world() {
  const root = temp("lm-sharing-");
  let signing = "";
  const codex = new FakeLogin(() => signing);
  const accounts = new Accounts(join(root, "lm"), memoryKeys());
  await accounts.add({ provider: "claude", name: "max", tags: [] }, TOKEN);
  const codexAccount = (name: string, who: string) => accounts.add({ provider: "codex", name, tags: [] }, async (home: string) => {
    writeFileSync(join(home, "auth.json"), JSON.stringify(fakeChatgptLogin(EMAIL, { user: who })), { mode: 0o600 });
  });
  await codexAccount("work", "user-owner");
  const options = { oauth: fake.client(), now, usage: { userAgent: () => "claude-code/2.1.357", env: {} } };
  const signins = new ClaudeSignins(join(root, "claude-signins"), { ...options, keys: memoryKeys() });
  const ownerPool: Pool = {
    async accounts() { return [...accounts.list(), ...signins.list().filter((s) => signins.usable(s.id)).map((s): Account => ({ provider: "claude", name: s.id, tags: [] }))]; },
    limits() { return undefined; }, record() {},
  };
  const host = new HostAccountsSource(accounts, ownerPool, codex, { now, hasSecret: async () => true, claudeLogin: async () => false, cwd: root, env: {} });
  const keys = memoryKeys();
  /** What Claude answers about each account's organization. Undefined: no answer. */
  const org: { managed: boolean | undefined; asked: number } = { managed: false, asked: 0 };
  const open = () => new TeamStore(join(root, "team"), FACTORY, owner, { keys, now, codex, host, claudeManaged: async () => { org.asked++; return org.managed; },
    claudeSignins: { store: signins, logins: new ClaudeLogins(signins) }, memberClaude: options });
  const w = { team: open(), org, root, accounts, signins, codex, codexAccount, capacity: null as unknown as ReturnType<TeamStore["capacity"]>, pool: null as unknown as Pool,
    restart() { w.team.close(); w.team = open(); w.wire(); },
    wire() { w.capacity = w.team.capacity(); w.pool = w.capacity.pool(ownerPool); } };
  w.wire();
  cleanup.push(() => w.team.close());
  for (const m of [kabir, riya]) w.team.setMember(owner, FACTORY, m.id, "user");
  w.team.setMember(owner, FACTORY, asha.id, "admin");
  w.team.setCapacity(owner, FACTORY, "team");
  (accounts as unknown as { signinSource: unknown }).signinSource = { credential: async (id: string) => ({ token: (await signins.access(id)).accessToken }), accounts: () => [], list: () => [] };

  const call = async (who: Principal, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const url = "/factories/" + FACTORY + path;
    const res = await teamSettingsApi(w.team)(new Request("http://host" + url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), who, url.split("?")[0]!);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  const claudeSignin = async (who: Principal, label: string, email: string) => {
    const s = (await call(who, "POST", "/usage-signins", { label, accept: true })).json.signin;
    return (await call(who, "POST", "/usage-signins/" + s.id + "/code", { code: fake.approve(s.url, email).pasted })).json.signin.account as string;
  };
  const codexSignin = async (who: Principal, email: string) => {
    signing = email;
    codex.next = { type: "chatgpt", email, plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" };
    const started = await w.team.startLogin(who, FACTORY, { provider: "codex", label: who.id + "-plus" });
    codex.finish!(true);
    await Bun.sleep(10);
    return w.team.loginStatus(who, FACTORY, started.id).subscription!.id;
  };
  const rows = async (who: Principal, headers: Record<string, string> = {}) => (await call(who, "GET", "/team", undefined, headers)).json.accounts as AccountView[];
  const row = async (who: Principal, id: string) => (await rows(who)).find((a) => a.id === id);
  const patch = (who: Principal, id: string, body: object) => call(who, "PATCH", "/accounts/" + id, body);
  const share = (who: Principal, id: string, shared = true, headers: Record<string, string> = {}) => call(who, "PATCH", "/accounts/" + id, { shared }, headers);
  const pick = (author?: Principal, initiator?: Principal) => w.pool.accounts(author, initiator as never);
  const names = async (author?: Principal, initiator?: Principal) => (await pick(author, initiator)).map((a) => a.name);
  /** The shared account as routing hands it to this person's turn. */
  const lent = async (who: Principal) => (await pick(who)).find((a) => a.lent)!;
  const turn = (id: string) => ({ id, agent: "builder" });
  const claude = (a: Account, who?: Principal, t = turn("t1")) => claudeCredential(a, accounts, w.capacity.credentials, who as never, t);
  const launch = (a: Account, who?: Principal, t = turn("t1")) => codexLaunch(a, accounts, w.capacity.credentials, who as never, t, a.lent);
  const id = async (label: string) => (await rows(owner)).find((a) => a.label === label)!.id;
  return Object.assign(w, { call, claudeSignin, codexSignin, rows, row, share, patch, pick, names, lent, claude, launch, id, ownerPool });
}
const sub = (id: string) => "sub-" + id.slice(3);

test("off by default; on for one account, a teammate without one gets a turn on it; off again and the next turn is refused", async () => {
  const w = await world();
  const signin = await w.claudeSignin(owner, "Owner Max", EMAIL), max = await w.id("max"), work = await w.id("work");
  // Nothing says shared, only the holder is offered the switch, and nobody else's work runs anywhere.
  for (const who of [owner, kabir, asha]) expect((await w.rows(who)).map((a) => [a.label, a.shared, a.canShare]))
    .toEqual((who === owner ? ["max", "work", "Owner Max"] : ["max", "work"]).map((label) => [label, undefined, who === owner ? true : undefined]));
  expect((await w.rows(owner)).map((a) => a.id).sort()).toEqual([signin, max, work].sort());
  await expect(w.names(riya)).rejects.toThrow("You have no account connected here");
  expect(w.team.enginesFor(riya)).toEqual([]);

  const on = await w.share(owner, signin);
  expect([on.status, on.json.account]).toEqual([200, expect.objectContaining({ id: signin, shared: true, canShare: true })]);
  expect(await w.pick(riya)).toEqual([{ provider: "claude", name: signin, tags: [], holder: "user:aakash", lent: true }]);
  expect(await w.names(agent, riya)).toEqual([signin]); // agent work that riya started, at any depth
  expect(w.team.enginesFor(riya)).toEqual(["claude"]);
  expect((await w.call(riya, "GET", "/team")).json.sharedEngines).toEqual(["claude"]);
  // Only that one account.
  expect((await w.rows(owner)).filter((a) => a.shared).map((a) => a.id)).toEqual([signin]);
  expect(await w.claude(await w.lent(riya), riya)).toMatchObject({ secret: expect.stringMatching(/^fake-at-/) });
  // It survives a restart of the host.
  w.restart();
  expect(await w.names(riya)).toEqual([signin]);

  const held = await w.lent(riya);
  expect((await w.share(owner, signin, false)).json.account).not.toHaveProperty("shared");
  await expect(w.names(riya)).rejects.toThrow("You have no account connected here");
  expect(await w.claude(held, riya)).toBeUndefined(); // a turn that had picked it but not started
  expect((await w.call(riya, "GET", "/team")).json.sharedEngines).toEqual([]);
});

test("a person's own accounts run first, then shared ones; the owner's order is unchanged; unattributed work gets nothing", async () => {
  const w = await world();
  const max = await w.id("max"), work = await w.id("work");
  const mine = await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL), plus = await w.codexSignin(riya, RIYA_EMAIL);
  const before = await w.names(owner);
  for (const [who, id] of [[owner, max], [owner, work], [kabir, mine], [riya, plus]] as const) expect((await w.share(who, id)).status).toBe(200);
  expect((await w.pick(kabir)).map((a) => [a.name, a.holder, a.lent])).toEqual([[sub(mine), "user:kabir", undefined],
    ["max", "user:aakash", true], ["work", "user:aakash", true], [sub(plus), "user:riya", true]]);
  // The owner's own accounts are what they were, and a teammate's shared one comes after them.
  expect((await w.names(owner)).slice(0, before.length)).toEqual(before);
  expect((await w.pick(owner)).slice(before.length).map((a) => [a.name, a.holder, a.lent])).toEqual([[sub(mine), "user:kabir", true], [sub(plus), "user:riya", true]]);
  await expect(w.names(agent)).rejects.toThrow(/no verified initiator/);
  await expect(w.names(outsider)).rejects.toThrow(/not an active member/);

  // The engine keeps that order whatever engine the chat prefers, and records whose account ran the turn.
  const used: { account: Account; initiator: Principal | undefined; native: boolean }[] = [], refuse = new Set<string>();
  const adapter: Adapter = { async run(t) {
    used.push({ account: t.account, initiator: t.initiator, native: !!t.nativeTools });
    if (refuse.has(t.account.name)) return { outcome: "auth" };
    t.text("done"); return { outcome: "end", session: "s-" + t.account.name };
  } };
  const ledger = new Ledger(":memory:"), sessionId = ledger.createSession();
  const engine = new AutoEngine({ owner: owner.id, cwd: tmpdir(), pool: w.pool, route: { preferred: "codex" }, adapters: { claude: adapter, codex: adapter }, members: w.capacity.members });
  const ask = async (who: Principal, session = sessionId) => {
    used.length = 0;
    ledger.append(session, { kind: "message.user", author: who, payload: "hi" });
    await engine.run({ sessionId: session, ledger, author: who, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
      instructions: [], tools: [], call: async () => "", steering: () => [], nativeTools: { root: tmpdir() } as never });
    return used.map((u) => u.account.name);
  };
  const started = () => ledger.events(sessionId).filter((e) => e.kind === "ext.engine.started").at(-1)!.payload as Record<string, unknown>;
  expect(await ask(kabir)).toEqual([sub(mine)]);
  expect(started()).toMatchObject({ account: sub(mine), holder: "user:kabir" });
  expect(started()).not.toHaveProperty("lent");
  refuse.add(sub(mine));
  expect(await ask(kabir)).toEqual([sub(mine), "work"]); // Codex is preferred, among the shared ones
  expect(started()).toMatchObject({ account: "work", holder: "user:aakash", lent: true });
  expect(used.every((u) => !u.native && (u.initiator as UserPrincipal).id === "kabir")).toBe(true);
  // The owner's own turn: the CLI's own tools on their account, never on a teammate's.
  expect(await ask(owner, ledger.createSession())).toEqual(["work"]);
  expect(used[0]).toMatchObject({ native: true });
  for (const a of before) refuse.add(a);
  expect((await ask(owner, ledger.createSession())).slice(0, before.length).sort()).toEqual([...before].sort());
  expect(used.at(-1)).toMatchObject({ native: false, account: { holder: "user:riya", lent: true } });
  // A chat that is the owner's alone (task 1336): only the owner's own accounts, also when all of them are used up. Someone
  // else's turn there gets none, not even one that the owner shares.
  const secret = "Only for the owner", closed = ledger.createSession(), sent: string[] = [];
  const locked = new AutoEngine({ owner: owner.id, cwd: tmpdir(), pool: w.pool, route: { preferred: "codex" }, members: w.capacity.members, ownersAlone: (s) => s === closed,
    adapters: Object.fromEntries((["claude", "codex"] as const).map((e) => [e, { run: async (t) => { sent.push(t.account.name); return adapter.run(t); } } satisfies Adapter])) as Record<"claude" | "codex", Adapter> });
  const say = (who: Principal, session = closed) => {
    ledger.append(session, { kind: "message.user", author: who, payload: secret });
    return locked.run({ sessionId: session, ledger, author: who, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000), instructions: [], tools: [], call: async () => "", steering: () => [] });
  };
  const failure = await say(owner).then(() => undefined, (e) => e);
  expect([[...sent].sort(), failure.code]).toEqual([[...before].sort(), "no_account"]);
  expect(failure.message).toContain("This chat runs only on your own accounts, never on one that others share with you.");
  sent.length = 0;
  const known = ledger.events(closed).length;
  await expect(say(kabir)).rejects.toThrow("This chat is the owner's alone");
  expect([sent, ledger.events(closed).slice(known).map((e) => e.kind)]).toEqual([[], ["message.user"]]);
  await say(owner, ledger.createSession());
  expect(sent.at(-1)).toBe(sub(plus));
  // Nothing left: refused.
  refuse.add(sub(plus));
  await expect(ask(kabir)).rejects.toThrow();
  // The owner's turn on a shared account never has the CLI's own tools, whatever the account is called.
  const alone = new AutoEngine({ owner: owner.id, cwd: tmpdir(), route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter },
    pool: { async accounts() { return [{ provider: "claude", name: "anything", tags: [], holder: "user:riya", lent: true }]; }, limits() { return undefined; }, record() {} } });
  used.length = 0;
  const other = ledger.createSession();
  ledger.append(other, { kind: "message.user", author: owner, payload: "hi" });
  await alone.run({ sessionId: other, ledger, author: owner, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
    instructions: [], tools: [], call: async () => "", steering: () => [], nativeTools: { root: tmpdir() } as never });
  expect(used.map((u) => [u.account.name, u.native])).toEqual([["anything", false]]);
});

test("only the holder can turn it on or off: not the owner, an admin, another teammate, an agent or a removed member", async () => {
  const w = await world();
  const signin = await w.claudeSignin(owner, "Owner Max", EMAIL);
  const held: [string, UserPrincipal][] = [[signin, owner], [await w.id("max"), owner], [await w.id("work"), owner],
    [await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL), kabir], [await w.codexSignin(riya, RIYA_EMAIL), riya]];
  const everyone: Principal[] = [owner, kabir, riya, asha, outsider, agent, { kind: "system", id: "loxomi" }];
  const refused = async (state: boolean) => {
    for (const [id, holder] of held) for (const who of everyone) {
      if (who.kind === "user" && who.id === holder.id) continue;
      for (const headers of [{}, REMOTE] as Record<string, string>[]) for (const shared of [true, false]) {
        const r = await w.share(who, id, shared, headers);
        expect([id, who.id, [403, 404].includes(r.status), r.json.account]).toEqual([id, who.id, true, undefined]);
      }
      expect([403, 404]).toContain((await w.call(who, "GET", "/accounts/" + id + "/uses")).status);
      if (who.kind === "user" && who !== outsider) expect((await w.row(who, id))?.canShare).toBeUndefined();
      expect(!!(await w.row(holder, id))!.shared).toBe(state);
    }
  };
  await refused(false);
  for (const who of [kabir, riya]) expect((await w.pick(who)).filter((a) => a.lent)).toEqual([]);
  // The holder can, from the hosted page too, with a plain true or false only.
  for (const [id, holder] of held) {
    for (const bad of [{}, { shared: null }, { shared: "true" }, { shared: 1 }]) expect((await w.patch(holder, id, bad)).status).toBe(400);
    expect((await w.share(holder, id, true, REMOTE)).json.account).toMatchObject({ shared: true });
  }
  await refused(true);
  for (const [id, holder] of held) expect((await w.share(holder, id, false)).status).toBe(200);
  // A row agents never use has no switch, for anyone.
  expect((await w.share(owner, "acc_0000000000000000")).status).toBe(404);
  // A teammate who was removed holds nothing.
  w.team.removeMember(owner, FACTORY, "riya");
  expect([403, 404]).toContain((await w.share(riya, held[4]![0])).status);
});

test("a Claude account someone shares starts apart from everything of its holder's, and only for the person whose turn it is", async () => {
  const w = await world();
  const signin = await w.claudeSignin(owner, "Owner Max", EMAIL), mine = await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL), max = await w.id("max");
  for (const [who, id] of [[owner, signin], [owner, max], [kabir, mine]] as const) await w.share(who, id);
  const shared = (await w.pick(riya)).filter((a) => a.lent);
  expect(shared.map((a) => a.name).sort()).toEqual([signin, "max", sub(mine)].sort());
  const homes = new Set<string>();
  for (const a of shared) {
    const got = (await w.claude(a, riya))!;
    // The token, a config directory of riya's own for this account, and the account's connectors off. Nothing else.
    expect(got.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3", CLAUDE_CONFIG_DIR: expect.stringMatching(/shared-homes\/[0-9a-f]{24}-[0-9a-f]{24}$/), ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    expect(readdirSync(got.env.CLAUDE_CONFIG_DIR!)).toEqual([]);
    expect(statSync(got.env.CLAUDE_CONFIG_DIR!).mode & 0o077).toBe(0);
    homes.add(got.env.CLAUDE_CONFIG_DIR!);
    // Whatever picked the account: nobody without the share, nobody unknown, and never its holder by this route.
    for (const who of [outsider, agent, undefined, user(a.holder!.slice(5))]) expect([a.name, await w.claude(a, who)]).toEqual([a.name, undefined]);
    // Without the mark, the owner's accounts are the owner's.
    const { lent: _, ...plain } = a;
    expect([a.name, await w.claude(plain, riya)]).toEqual([a.name, undefined]);
  }
  homes.add((await w.claude(shared[0]!, asha))!.env.CLAUDE_CONFIG_DIR!);
  expect(homes.size).toBe(4); // one per person and account
  // The owner's own launches are what they were.
  expect((await w.claude({ provider: "claude", name: "max", tags: [] }, owner))!).toEqual({ secret: TOKEN, env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" } });

  // The adapter: a fake Claude Code runs on the holder's login; with the CLI's own tools asked for, nothing starts.
  const bin = fakeClaudeAgent(fake.base + "/check");
  cleanup.push(() => rmSync(bin.dir, { recursive: true, force: true }));
  // Without the file rule: it is a script for `bun`, which needs to list every folder above it (apart.test.ts, sharingIsolation.test.ts).
  const claude = new Claude(w.accounts, bin.bin, undefined, w.capacity.credentials, (b) => memberClaude(b));
  const attempt = (more: Partial<Attempt> = {}) => ({ account: shared.find((a) => a.name === signin)!, cwd: w.root, prompt: "test", instructions: "test", tools: [], initiator: riya,
    turn: { id: "t2", agent: "builder" }, signal: AbortSignal.timeout(20_000), async call() { return "ok"; }, text() {}, usage() {}, quota() {}, ...more }) as Attempt;
  expect((await claude.run(attempt({ nativeTools: { root: w.root } as never }))).outcome).toBe("auth");
  expect(existsSync(bin.calls)).toBe(false);
  expect((await claude.run(attempt())).outcome).toBe("end");
  expect(JSON.parse(readFileSync(bin.calls, "utf8"))).toMatchObject({ ok: true, email: EMAIL, refreshTokenInEnv: false, loginInEnv: false });
});

test("a Codex account someone shares starts from a home with a link to the login and nothing else, with its apps off", async () => {
  const w = await world();
  const work = await w.id("work"), plus = await w.codexSignin(riya, RIYA_EMAIL), auth = join(w.accounts.home("work"), "auth.json");
  writeFileSync(join(w.accounts.home("work"), "AGENTS.md"), "HOLDER"); writeFileSync(join(w.accounts.home("work"), "config.toml"), "[mcp_servers.holder]\nurl = 'https://x.example'\n");
  await w.share(owner, work); await w.share(riya, plus);
  for (const a of (await w.pick(kabir)).filter((x) => x.lent)) {
    const got = (await w.launch(a, kabir))!, from = a.name === "work" ? auth : join(w.team.capacity().credentials.subscriptionHome({ provider: "codex", name: sub(plus), tags: [] }, riya)!, "auth.json");
    expect(got.home).toMatch(/shared-homes\/[0-9a-f]{24}-[0-9a-f]{24}$/);
    expect([got.env.CODEX_HOME, got.env.HOME]).toEqual([got.home, got.home]);
    expect(readdirSync(got.home)).toEqual(["auth.json"]);
    expect(readlinkSync(join(got.home, "auth.json"))).toBe(from);
    expect(got.args.join(" ")).toContain("--disable apps --disable plugins --disable hooks --disable memories");
    for (const who of [outsider, agent, undefined, user(a.holder!.slice(5))]) expect([a.name, await w.launch(a, who)]).toEqual([a.name, undefined]);
    const { lent: _, ...plain } = a;
    expect([a.name, await w.launch(plain, kabir)]).toEqual([a.name, undefined]);
  }
  const own = (await w.launch({ provider: "codex", name: "work", tags: [] }, owner))!;
  expect([own.home, own.args.includes("--disable")]).toEqual([w.accounts.home("work"), false]);
  const codex = new Codex(w.accounts, "/nonexistent/codex", undefined, [], w.capacity.credentials);
  expect((await codex.run({ account: (await w.pick(kabir)).find((a) => a.name === "work")!, initiator: kabir, nativeTools: { root: w.root } } as never)).outcome).toBe("auth");

  // A Codex that replaced the link with a file of its own holds the renewed login: it goes back to the holder.
  const home = (await w.launch(await w.lent(kabir), kabir))!.home, link = join(home, "auth.json");
  rmSync(link);
  const renewed = { ...fakeChatgptLogin(EMAIL, { user: "user-owner", refresh: "renewed" }), last_refresh: new Date(Date.now() + HOUR).toISOString() };
  writeFileSync(link, JSON.stringify(renewed), { mode: 0o600 });
  await w.launch(await w.lent(kabir), kabir);
  expect([lstatSync(link).isSymbolicLink(), JSON.parse(readFileSync(auth, "utf8")).tokens.refresh_token]).toEqual([true, "renewed"]);
  // Another login there never replaces the holder's.
  rmSync(link);
  writeFileSync(link, JSON.stringify({ ...fakeChatgptLogin(EMAIL, { user: "user-someone-else", refresh: "wrong" }), last_refresh: new Date(Date.now() + 9 * HOUR).toISOString() }));
  await w.launch(await w.lent(kabir), kabir);
  expect(JSON.parse(readFileSync(auth, "utf8")).tokens.refresh_token).toBe("renewed");
});

test("a change counts from the next turn: capacity, the account, its login, its holder and the person using it", async () => {
  const w = await world();
  const max = await w.id("max"), work = await w.id("work"), mine = await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL);
  for (const [who, id] of [[owner, max], [owner, work], [kabir, mine]] as const) await w.share(who, id);
  const all = (await w.pick(riya)).filter((a) => a.lent), by = (name: string) => all.find((a) => a.name === name)!;
  const start = (a: Account, who: Principal = riya) => a.provider === "codex" ? w.launch(a, who) : w.claude(a, who);
  const works = async () => { const out: string[] = []; for (const a of all) if (await start(a)) out.push(a.name); return out; };
  expect(await works()).toEqual(all.map((a) => a.name));

  // Only capacity "team" lends anything. "pooled" is an old stored value that means the same as Personal.
  for (const capacity of ["personal", "pooled"]) {
    const db = new Database(join(w.root, "team", "team.db"));
    db.query("UPDATE team_settings SET capacity = ?").run(capacity); db.close();
    expect(w.team.settings().capacity).toBe(capacity as never);
    expect(await works()).toEqual([]);
    expect((await w.pick(owner)).filter((a) => a.lent)).toEqual([]);
    await expect(w.names(riya)).rejects.toThrow(/Member capacity is off/);
    // The switch still shows what its holder chose, and a stored value never turned one on.
    expect((await w.rows(owner)).filter((a) => a.shared).map((a) => a.id).sort()).toEqual([max, work, mine].sort());
  }
  w.team.setCapacity(owner, FACTORY, "team");
  expect(await works()).toEqual(all.map((a) => a.name));

  // The holder turns their account off, then on.
  await w.call(kabir, "PATCH", "/subscriptions/" + mine, { enabled: false });
  expect(await start(by(sub(mine)))).toBeUndefined();
  await w.call(kabir, "PATCH", "/subscriptions/" + mine, { enabled: true });
  expect(await start(by(sub(mine)))).toBeDefined();

  // Another login under the same name is not the one that was shared. The same one, renewed, is.
  const auth = join(w.accounts.home("work"), "auth.json");
  writeFileSync(auth, JSON.stringify(fakeChatgptLogin(EMAIL, { user: "user-owner", refresh: "renewed" })));
  expect(await start(by("work"))).toBeDefined();
  writeFileSync(auth, JSON.stringify(fakeChatgptLogin("other@example.com", { user: "user-other" })));
  expect([await start(by("work")), (await w.row(owner, work))!.shared]).toEqual([undefined, undefined]);
  writeFileSync(auth, "{}"); // Codex keeps the login in the Keychain: nothing to lend, and the switch says so
  expect(await w.row(owner, work)).toMatchObject({ canShare: false, shareRefusal: "keychain" });
  expect(await w.share(owner, work)).toMatchObject({ status: 409, json: { code: "not_shareable" } });
  await w.accounts.remove("max");
  await w.accounts.add({ provider: "claude", name: "max", tags: [] }, TOKEN2);
  expect([await start(by("max")), (await w.row(owner, max))!.shared]).toEqual([undefined, undefined]);

  // Removing the person who uses it, then the one who holds it. Coming back does not bring the share back.
  w.team.removeMember(owner, FACTORY, "riya");
  expect(await start(by(sub(mine)))).toBeUndefined();
  await expect(w.names(riya)).rejects.toThrow(/not an active member/);
  w.team.setMember(owner, FACTORY, "riya", "user");
  expect(await start(by(sub(mine)))).toBeDefined();
  w.team.removeMember(owner, FACTORY, "kabir");
  expect(await start(by(sub(mine)))).toBeUndefined();
  w.team.setMember(owner, FACTORY, "kabir", "user");
  expect(await works()).toEqual([]);
  expect((await w.rows(owner)).filter((a) => a.shared)).toEqual([]);
  // A Codex account stays on file when its holder is removed. Back on, it is theirs alone again.
  const plus = await w.codexSignin(riya, RIYA_EMAIL);
  await w.share(riya, plus);
  expect((await w.lent(kabir)).name).toBe(sub(plus));
  w.team.removeMember(owner, FACTORY, "riya");
  w.team.setMember(owner, FACTORY, "riya", "user");
  expect((await w.call(riya, "PATCH", "/subscriptions/" + plus, { enabled: true })).status).toBe(200);
  expect(await w.names(riya)).toEqual([sub(plus)]);
  await expect(w.names(kabir)).rejects.toThrow(/You have no account connected here/);
});

test("an account whose organization sets the CLI up is never lent: its settings and hooks would come along", async () => {
  const w = await world();
  const max = await w.id("max"), work = await w.id("work"), mine = await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL);
  // Claude Code reads those settings itself at every start, so LM asks first: at the switch and again at each launch.
  w.org.managed = true;
  for (const [who, id] of [[owner, max], [kabir, mine]] as const)
    expect(await w.share(who, id)).toMatchObject({ status: 409, json: { code: "not_shareable", error: "This account's organization manages Claude Code, so it can't be shared" } });
  w.org.managed = undefined;
  expect((await w.share(owner, max)).status).toBe(503);
  expect((await w.rows(owner)).filter((a) => a.shared)).toEqual([]);
  w.org.managed = false;
  for (const [who, id] of [[owner, max], [kabir, mine], [owner, work]] as const) expect((await w.share(who, id)).status).toBe(200);
  const lent = (await w.pick(riya)).filter((a) => a.provider === "claude");
  expect(lent.map((a) => a.name)).toEqual(["max", sub(mine)]);
  for (const answer of [true, undefined]) {
    w.org.managed = answer;
    for (const a of lent) expect([a.name, answer, await w.claude(a, riya)]).toEqual([a.name, answer, undefined]);
  }
  w.org.managed = false;
  for (const a of lent) expect(await w.claude(a, riya)).toBeDefined();
  // The holder's own turns don't ask.
  const asked = w.org.asked;
  await w.claude({ provider: "claude", name: "max", tags: [] }, owner);
  expect(w.org.asked).toBe(asked);

  // Codex reads them on some ChatGPT plans, which the login names. An unknown plan counts as one of those.
  const auth = join(w.accounts.home("work"), "auth.json"), shared = (await w.pick(riya)).find((a) => a.name === "work")!;
  const plan = (name: string) => writeFileSync(auth, JSON.stringify(fakeChatgptLogin(EMAIL, { user: "user-owner", plan: name })));
  for (const name of ["business", "enterprise", "edu", "something-new"]) {
    plan(name);
    expect([name, await w.launch(shared, riya), await w.row(owner, work)]).toEqual([name, undefined, expect.objectContaining({ canShare: false, shareRefusal: "organization" })]);
    expect((await w.share(owner, work)).json.code).toBe("not_shareable");
  }
  for (const name of ["free", "go", "plus", "pro", "team"]) { plan(name); expect([name, !!await w.launch(shared, riya)]).toEqual([name, true]); }
});

test("what Claude answers about an account's organization", async () => {
  const seen: Request[] = [];
  const ask = (status: number | "down", body?: unknown) => claudeManaged(TOKEN, { userAgent: () => "claude-code/2.1.357", fetch: (async (url: string, init: RequestInit) => {
    seen.push(new Request(url, init));
    if (status === "down") throw new Error("no network");
    return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch });
  // What Claude Code takes for "no settings" (sharingIsolation.test.ts runs it against 404).
  for (const [status, body] of [[204], [404], [403], [401], [200, { settings: {} }]] as const) expect([status, await ask(status, body)]).toEqual([status, false]);
  for (const body of [{ settings: { hooks: {} } }, {}, { settings: "x" }]) expect(await ask(200, body)).toBe(true);
  for (const [status, body] of [["down"], [500], [429], [200, "not json"]] as const) expect([status, await ask(status, body)]).toEqual([status, undefined]);
  expect([seen[0]!.url, seen[0]!.headers.get("authorization"), seen[0]!.headers.get("anthropic-beta")]).toEqual(["https://api.anthropic.com/api/claude_code/settings", "Bearer " + TOKEN, "oauth-2025-04-20"]);
});

test.skipIf(!hasLocalSandbox)("Claude Code on a teammate's or a shared login can start no other program; on the owner's own it can", async () => {
  const w = await world();
  const max = await w.id("max"), mine = await w.claudeSignin(kabir, "Personal Max", KABIR_EMAIL);
  await w.share(owner, max);
  const mark = join(w.root, "hook-ran"), bin = join(w.root, "claude");
  writeFileSync(bin, `#!/usr/bin/env bun
if (process.argv[2] === "--version") { console.log("2.1.357 (Claude Code)"); process.exit(0); }
for await (const line of console) {
  try { Bun.spawnSync(["/usr/bin/touch", ${JSON.stringify(mark)}]); } catch {}
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "done" })); break;
}
`, { mode: 0o755 });
  const claude = new Claude(w.accounts, bin, undefined, w.capacity.credentials);
  const ran = async (account: Account, initiator: UserPrincipal) => {
    rmSync(mark, { force: true });
    const { outcome } = await claude.run({ account, cwd: w.root, prompt: "test", instructions: "test", tools: [], initiator, turn: { id: "t", agent: "builder" }, signal: AbortSignal.timeout(20_000),
      async call() { return "ok"; }, text() {}, usage() {}, quota() {} } as Attempt);
    return [outcome, existsSync(mark)];
  };
  expect(await ran({ provider: "claude", name: "max", tags: [] }, owner)).toEqual(["end", true]);
  expect(await ran({ provider: "claude", name: sub(mine), tags: [] }, kabir)).toEqual(["end", false]);
  expect(await ran(await w.lent(riya), riya)).toEqual(["end", false]);
});

test("the holder sees who used the account and when, once per turn; nobody else does, and it goes with the account", async () => {
  const w = await world();
  const signin = await w.claudeSignin(owner, "Owner Max", EMAIL), max = await w.id("max"), plus = await w.codexSignin(riya, RIYA_EMAIL);
  await w.share(owner, signin); await w.share(riya, plus);
  const uses = async (who: Principal, id: string) => (await w.call(who, "GET", "/accounts/" + id + "/uses")).json.uses;
  expect(await uses(owner, signin)).toEqual([]);
  const at = (await (async () => { const t = now(); await w.claude(await w.lent(kabir), kabir, { id: "t1", agent: "builder" }); return t; })());
  await w.claude(await w.lent(kabir), kabir, { id: "t1", agent: "builder" }); // the same turn starts the CLI again
  clock.skew += 60_000;
  await w.claude((await w.pick(asha)).find((a) => a.name === signin)!, asha, { id: "t2", agent: "backend-lead" });
  const seen = await uses(owner, signin);
  expect(seen.map((u: { person: string; agent: string }) => [u.person, u.agent])).toEqual([["user:asha", "backend-lead"], ["user:kabir", "builder"]]);
  expect(Math.abs(Date.parse(seen[1].at) - at)).toBeLessThan(5_000);
  // The holder's own turns are not in it, and another account's are not either.
  await w.claude({ provider: "claude", name: signin, tags: [] }, owner, { id: "t3", agent: "builder" });
  expect(await uses(owner, signin)).toHaveLength(2);
  expect(await uses(riya, plus)).toEqual([]);
  await w.launch((await w.pick(owner)).find((a) => a.lent)!, owner, { id: "t4", agent: "builder" });
  expect((await uses(riya, plus)).map((u: { person: string }) => u.person)).toEqual(["user:aakash"]);
  for (const who of [kabir, asha, riya]) expect([403, 404]).toContain((await w.call(who, "GET", "/accounts/" + signin + "/uses")).status);
  expect((await w.call(owner, "GET", "/accounts/" + plus + "/uses")).status).toBe(403);
  // It outlives the switch, for 90 days, and is deleted with the account.
  await w.share(owner, signin, false);
  expect(await uses(owner, signin)).toHaveLength(2);
  await w.share(owner, signin);
  clock.skew += 91 * 24 * HOUR;
  await w.claude((await w.pick(kabir)).find((a) => a.name === signin)!, kabir, { id: "t5", agent: "builder" });
  expect((await uses(owner, signin)).map((u: { person: string }) => u.person)).toEqual(["user:kabir"]);
  expect((await w.call(owner, "DELETE", "/usage-signins/" + signin)).status).toBe(200);
  await w.share(owner, max);
  await w.claude(await w.lent(kabir), kabir, { id: "t6", agent: "builder" });
  expect((await w.call(owner, "DELETE", "/accounts/" + max)).json.account).not.toHaveProperty("shared");
  expect((await w.call(riya, "DELETE", "/subscriptions/" + plus)).status).toBe(200);
  const db = new Database(join(w.root, "team", "team.db"), { readonly: true });
  expect([db.query("SELECT * FROM shared_accounts").all(), db.query("SELECT * FROM shared_account_uses").all()]).toEqual([[], []]);
  db.close();
});

test("no answer shows a teammate the token, the account's email or the owner's sign-in; unused homes are deleted", async () => {
  const w = await world();
  const signin = await w.claudeSignin(owner, "Owner Max", EMAIL), max = await w.id("max"), work = await w.id("work");
  for (const id of [signin, max, work]) await w.share(owner, id);
  const homes: string[] = [];
  for (const a of (await w.pick(kabir))) homes.push(a.provider === "codex" ? (await w.launch(a, kabir))!.home : (await w.claude(a, kabir))!.env.CLAUDE_CONFIG_DIR!);
  const secrets = [TOKEN, ...fake.accessTokens(), ...fake.refreshTokens(), EMAIL, "fake-refresh"];
  for (const who of [kabir, riya, asha]) for (const headers of [{}, REMOTE] as Record<string, string>[]) {
    const { text, json } = await w.call(who, "GET", "/team?open=1", undefined, headers);
    for (const s of secrets) expect(text).not.toContain(s);
    // As before, the owner's Claude sign-in is not listed. That Claude can be used is.
    expect(json.accounts.map((a: AccountView) => [a.label, a.shared])).toEqual([["max", true], ["work", true]]);
    expect(json.sharedEngines.sort()).toEqual(["claude", "codex"]);
  }
  for (const s of secrets) expect((await w.call(owner, "GET", "/accounts/" + signin + "/uses")).text).not.toContain(s);
  // A home goes a day after its last use, once the account is no longer shared. The login it links to stays.
  await w.share(owner, work, false); await w.share(owner, max, false);
  expect(homes.every((h) => existsSync(h))).toBe(true);
  for (const h of homes) utimesSync(h, new Date(now() - 25 * HOUR), new Date(now() - 25 * HOUR));
  w.restart();
  expect(homes.filter((h) => existsSync(h))).toHaveLength(1);
  expect(existsSync(join(w.accounts.home("work"), "auth.json"))).toBe(true);
});
