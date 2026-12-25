// Task 453: a teammate signs in with their own Claude in the owner's LM. The real routes, team store, sealed sign-in
// store, pool and Claude adapter, against FakeClaudeOAuth and a fake `claude`. What must hold: only the teammate starts
// it, after confirming the notice; it runs only turns they started; nobody can read the token or the account's email;
// removing the account or the teammate deletes the login. No real sign-in, credential, Keychain item or endpoint is used.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox, type Account, type Attempt, type Pool, type Principal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude, claudeCredential } from "../src/claude";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { TeamStore, teamSettingsApi, type AccountView, type LoginClient } from "../src/teamCredentials";
import { FakeClaudeOAuth, fakeClaudeAgent, fileKeys, memoryKeys } from "./fakeClaudeOAuth";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" }, riya: Principal = { kind: "user", id: "riya" };
const agent: Principal = { kind: "agent", id: "backend-lead" };
const FACTORY = "software-factory", HOUR = 3600_000;
const REMOTE = { "x-loxomi-remote": "1" };
const EMAIL = "kabir-private@example.com";

let fake: FakeClaudeOAuth;
const clock = { skew: 0 };
const now = () => Date.now() + clock.skew;
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: HOUR, now }); });
afterAll(() => fake.stop());
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); fake.refreshDelayMs = 0; });
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), name));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

class NoCodex implements LoginClient {
  probes = 0;
  async start(): Promise<never> { throw new Error("unused"); }
  async probe() { this.probes++; return { type: "chatgpt" }; }
}
const ownerPool: Pool = { async accounts() { return [{ provider: "claude", name: "signin-owner", tags: [] }]; }, limits() { return undefined; }, record() {} };

function world(o: { fetch?: typeof fetch } = {}) {
  const root = temp("lm-member-claude-"), keys = temp("lm-member-claude-keys-");
  const options = { oauth: fake.client(), now, usage: { userAgent: () => "claude-code/2.1.357", env: {} } };
  const ownerStore = new ClaudeSignins(join(root, "claude-signins"), { ...options, keys: memoryKeys() });
  const codex = new NoCodex();
  const team = new TeamStore(join(root, "team"), FACTORY, owner, { keys: fileKeys(keys), now, codex,
    claudeSignins: { store: ownerStore, logins: new ClaudeLogins(ownerStore) },
    memberClaude: { ...options, ...(o.fetch ? { fetch: o.fetch } : {}) } });
  cleanup.push(() => team.close());
  for (const m of ["kabir", "riya"]) team.setMember(owner, FACTORY, m, "user");
  team.setCapacity(owner, FACTORY, "team");
  const api = teamSettingsApi(team);
  const call = async (who: Principal, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
      who, "/factories/" + FACTORY + path.split("?")[0]);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  const start = (who: Principal, label: string, more: object = {}, headers: Record<string, string> = {}) =>
    call(who, "POST", "/usage-signins", { label, accept: true, ...more }, headers);
  const finish = async (who: Principal, signin: { id: string; url: string }, email: string) =>
    (await call(who, "POST", "/usage-signins/" + signin.id + "/code", { code: fake.approve(signin.url, email).pasted })).json.signin;
  const signIn = async (who: Principal, label: string, email: string, more: object = {}) => {
    const done = await finish(who, (await start(who, label, more)).json.signin, email);
    expect(done).toMatchObject({ label, state: "signed_in" });
    return done.account as string;
  };
  const row = async (who: Principal, id: string, headers: Record<string, string> = {}) =>
    ((await call(who, "GET", "/team", undefined, headers)).json.accounts as AccountView[]).find((a) => a.id === id);
  const capacity = team.capacity(), pool = capacity.pool(ownerPool);
  const names = async (author?: Principal, initiator?: Principal) => (await pool.accounts(author, initiator as never)).map((a) => a.name);
  const accounts = new Accounts(join(root, "lm"), memoryKeys());
  const account = (id: string): Account => ({ provider: "claude", name: "sub-" + id.slice(3), tags: [] });
  const credential = (id: string, initiator?: Principal) => claudeCredential(account(id), accounts, capacity.credentials, initiator as never);
  /** Every file under the team directory, and the stored keys. */
  const files = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
  const stored = (id: string) => [...files().filter((f) => f.includes(id.slice(3))), ...readdirSync(root, { recursive: true }).map(String).filter((f) => f.includes("home-signin-" + id.slice(3))),
    ...readdirSync(keys).filter((f) => f.includes(id.slice(3)))];
  return { root, team, codex, ownerStore, call, start, finish, signIn, row, pool, names, accounts, account, credential, capacity, files, stored };
}

test("a teammate signs in with their own Claude, after the notice; everyone sees that it exists, its status and its usage", async () => {
  const w = world();
  expect((await w.call(kabir, "GET", "/team")).json.canAdd).toEqual({ codex: { method: "device" }, claudeSignin: { method: "signin" } });
  expect((await w.call(owner, "GET", "/team")).json.canAdd.claudeSignin).toBeUndefined();

  const grants = fake.stats.grants;
  for (const accept of [undefined, false, "yes", 1])
    expect(await w.call(kabir, "POST", "/usage-signins", { label: "Personal Max", accept })).toMatchObject({ status: 400, json: { code: "notice_required" } });

  const started = await w.start(kabir, "Personal Max");
  expect(started.status).toBe(202);
  // Their browser may be anywhere: Claude's code page only, never this Mac's loopback page.
  expect(started.json.signin).toEqual({ id: expect.stringMatching(/^cl_/), label: "Personal Max", state: "waiting", url: expect.any(String) });
  const done = await w.finish(kabir, started.json.signin, EMAIL);
  expect(done).toEqual({ id: started.json.signin.id, label: "Personal Max", state: "signed_in", account: expect.stringMatching(/^ms_[0-9a-f]{16}$/) });
  expect(fake.stats.grants).toBe(grants + 1);
  const id = done.account as string;

  for (let i = 0; i < 100 && !(await w.row(kabir, id))?.windows?.length; i++) await Bun.sleep(20);
  for (const who of [owner, kabir, riya]) for (const headers of [{}, REMOTE] as Record<string, string>[]) {
    const seen = await w.row(who, id, headers);
    expect(seen).toMatchObject({ provider: "claude", label: "Personal Max", holder: "user:kabir", mine: who === kabir, source: "claude-signin",
      state: "connected", pool: { eligible: true }, canRefresh: false });
    expect(seen!.windows!.map((x) => x.usedPercent)).toEqual([23, 41, 12]);
    expect(seen!.canDisconnect).toBe(who !== riya);
    expect("account" in seen!).toBe(false);
  }
  // It is not one of the owner's sign-ins.
  expect(w.ownerStore.list()).toEqual([]);
});

test("nobody can read the token or the account's email: no answer, no file, no key name", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL);
  await w.credential(id, kabir);
  const secrets = [...fake.accessTokens(), ...fake.refreshTokens(), EMAIL, "kabir-private", "uuid-" + EMAIL];
  for (const who of [owner, riya, kabir]) for (const headers of [{}, REMOTE] as Record<string, string>[])
    for (const [method, path] of [["GET", "/team"], ["GET", "/team?open=1"], ["GET", "/usage-signins/" + id], ["GET", "/accounts/" + id]] as const) {
      const text = (await w.call(who, method, path, undefined, headers)).text;
      for (const s of secrets) expect(text).not.toContain(s);
    }
  const files = w.files();
  expect(files.some((f) => f.includes("signin-" + id.slice(3)))).toBe(true);
  for (const f of files) {
    const text = readFileSync(f);
    for (const s of secrets) expect([f, text.includes(s)]).toEqual([f, false]);
    if (f.includes("claude-signins")) expect(statSync(f).mode & 0o077).toBe(0);
  }
});

test("only the teammate starts, follows, finishes or cancels their sign-in", async () => {
  const w = world();
  const s = (await w.start(kabir, "Personal Max")).json.signin;
  const code = fake.approve(s.url, EMAIL).pasted;
  for (const who of [owner, riya]) {
    expect((await w.call(who, "GET", "/usage-signins/" + s.id)).status).toBe(404);
    expect((await w.call(who, "POST", "/usage-signins/" + s.id + "/code", { code })).status).toBe(404);
    expect((await w.call(who, "POST", "/usage-signins/" + s.id + "/cancel", {})).status).toBe(404);
  }
  for (const stranger of [{ kind: "user", id: "mallory" } as Principal, agent])
    expect((await w.start(stranger, "Mine")).status).toBeGreaterThanOrEqual(403);
  const id = (await w.call(kabir, "POST", "/usage-signins/" + s.id + "/code", { code })).json.signin.account;
  // Signing in again is the holder's too, and the owner's delete route for sign-ins isn't a teammate's.
  expect((await w.start(riya, "Personal Max", { replace: id })).status).toBe(404);
  expect((await w.start(owner, "Personal Max", { replace: "signin-" + id.slice(3) })).status).toBe(404);
  expect((await w.call(kabir, "DELETE", "/usage-signins/" + id)).status).toBe(403);
  expect((await w.call(riya, "DELETE", "/subscriptions/" + id)).status).toBe(403);
  expect((await w.row(kabir, id))!.state).toBe("connected");
});

test("it runs only turns its holder started: never the owner's, another teammate's, a scheduled or an unattributed one", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL), name = w.account(id).name;
  expect(await w.names(kabir)).toEqual([name]);
  expect(await w.names(agent, kabir)).toEqual([name]); // work an agent does from kabir's message
  expect(await w.names(owner)).toEqual(["signin-owner"]);
  expect(await w.names()).toEqual(["signin-owner"]); // a scheduled turn is the owner's
  expect(await w.names(agent, owner)).toEqual(["signin-owner"]);
  await expect(w.names(riya)).rejects.toThrow(/You have no account connected here/);
  await expect(w.names(agent)).rejects.toThrow(/no verified initiator/);

  // At launch too, whatever chose the account.
  const bin = fakeClaudeAgent(fake.base + "/check");
  cleanup.push(() => rmSync(bin.dir, { recursive: true, force: true }));
  const claude = new Claude(w.accounts, bin.bin, undefined, w.capacity.credentials);
  const turn = (initiator?: Principal): Attempt => ({ account: w.account(id), cwd: w.root, prompt: "test", instructions: "test", tools: [],
    signal: AbortSignal.timeout(20_000), async call() { return "ok"; }, text() {}, usage() {}, quota() {}, ...(initiator ? { initiator } : {}) }) as Attempt;
  for (const who of [owner, riya, agent, undefined]) {
    expect(await w.credential(id, who)).toBeUndefined();
    expect((await claude.run(turn(who))).outcome).toBe("auth");
  }
  expect(existsSync(bin.calls)).toBe(false); // nothing was started
  expect((await claude.run(turn(kabir))).outcome).toBe("end");
  const [ran, ...more] = readFileSync(bin.calls, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(more).toEqual([]);
  expect(ran).toMatchObject({ ok: true, email: EMAIL, refreshTokenInEnv: false });
  expect(ran.env.filter((k: string) => /TOKEN|KEY/.test(k))).toEqual(["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]);
  expect(ran.loginInEnv).toBe(false);
  // Its own config directory: never the owner's ~/.claude.
  expect(ran.configDir).toStartWith(join(w.root, "team", "claude-signins"));
});

test.skipIf(!hasLocalSandbox)("Claude Code on a teammate's login can start no other program on this Mac; on the owner's it can", async () => {
  // An organization's managed settings reach Claude Code with the login, and their hooks are shell commands.
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL), mark = join(w.root, "hook-ran"), bin = join(w.root, "claude");
  writeFileSync(bin, `#!/usr/bin/env bun
if (process.argv[2] === "--version") { console.log("2.1.357 (Claude Code)"); process.exit(0); }
for await (const line of console) {
  try { Bun.spawnSync(["/usr/bin/touch", ${JSON.stringify(mark)}]); } catch {}
  console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "done" })); break;
}
`, { mode: 0o755 });
  await w.accounts.add({ provider: "claude", name: "max", tags: [] }, "sk-" + "ant-oat01-" + "S".repeat(40));
  const claude = new Claude(w.accounts, bin, undefined, w.capacity.credentials);
  const ran = async (account: Account, initiator: Principal) => {
    rmSync(mark, { force: true });
    const { outcome } = await claude.run({ account, cwd: w.root, prompt: "test", instructions: "test", tools: [], initiator, signal: AbortSignal.timeout(20_000),
      async call() { return "ok"; }, text() {}, usage() {}, quota() {} } as unknown as Attempt);
    return [outcome, existsSync(mark)];
  };
  expect(await ran({ provider: "claude", name: "max", tags: [] }, owner)).toEqual(["end", true]);
  expect(await ran(w.account(id), kabir)).toEqual(["end", false]);
});

test("turned off it runs nothing; turned on it runs again; a usage refresh asks no Codex", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL);
  expect((await w.call(kabir, "PATCH", "/subscriptions/" + id, { enabled: false })).json.subscription).toMatchObject({ provider: "claude", enabled: false });
  expect(await w.row(kabir, id)).toMatchObject({ state: "unavailable", reason: "disabled", pool: { eligible: false } });
  expect(await w.credential(id, kabir)).toBeUndefined();
  await expect(w.names(kabir)).rejects.toThrow(/None of your accounts here can be used right now/);
  await w.call(kabir, "PATCH", "/subscriptions/" + id, { enabled: true });
  expect(await w.names(kabir)).toEqual([w.account(id).name]);
  expect((await w.call(kabir, "POST", "/subscriptions/" + id + "/refresh", {})).status).toBeGreaterThanOrEqual(400);
  await w.call(kabir, "GET", "/team?open=1");
  expect(w.codex.probes).toBe(0);
});

test("the same Claude account can't be connected twice, by anyone", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL);
  for (const who of [riya, kabir]) {
    const s = (await w.start(who, "Another")).json.signin;
    expect(await w.finish(who, s, EMAIL)).toEqual({ id: s.id, label: "Another", state: "failed", error: "duplicate" });
  }
  expect(w.files().filter((f) => /signin-[0-9a-f]{16}\.json$/.test(f)).map((f) => f.slice(-21, -5))).toEqual([id.slice(3)]);
  expect(await w.names(kabir)).toEqual([w.account(id).name]);
});

test("an ended login says so and runs nothing until its holder signs in again, as the same account", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL);
  fake.revoke(fake.familyOf(EMAIL)!.id);
  clock.skew += HOUR;
  await w.team.memberClaude!.refreshDue();
  expect(await w.row(owner, id)).toMatchObject({ state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" } });
  expect(await w.credential(id, kabir)).toBeUndefined();
  await expect(w.names(kabir)).rejects.toThrow(/Claude sign-in has ended\. Sign in again in Settings/);

  expect(await w.call(kabir, "POST", "/usage-signins", { label: "Personal Max", replace: id })).toMatchObject({ status: 400, json: { code: "notice_required" } });
  const other = (await w.start(kabir, "Personal Max", { replace: id })).json.signin;
  expect(await w.finish(kabir, other, "someone-else@example.com")).toMatchObject({ state: "failed", error: "conflict" });
  expect((await w.row(kabir, id))!.reason).toBe("sign_in_again");
  expect(await w.signIn(kabir, "Personal Max", EMAIL, { replace: id })).toBe(id);
  expect((await w.row(kabir, id))!.state).toBe("connected");
  expect((await w.credential(id, kabir))!.secret).toMatch(/^fake-at-/);
});

test("removing the account deletes the login, its key and its config directory; a turn starting meanwhile gets nothing", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL), kept = await w.signIn(riya, "Work", "riya-private@example.com");
  await w.credential(id, kabir);
  expect(w.stored(id).length).toBeGreaterThan(2);
  // A launch is refreshing the token when the account goes.
  clock.skew += 0.9 * HOUR;
  fake.refreshDelayMs = 150;
  const launching = w.credential(id, kabir);
  await Bun.sleep(40);
  expect((await w.call(kabir, "DELETE", "/subscriptions/" + id)).json.subscription).toMatchObject({ status: "revoked", enabled: false });
  expect(await launching).toBeUndefined();
  await w.team.memberClaude!.refreshDue();
  expect(w.stored(id)).toEqual([]);
  expect(await w.credential(id, kabir)).toBeUndefined();
  expect(await w.row(kabir, id)).toBeUndefined();
  await expect(w.names(kabir)).rejects.toThrow(/You have no account connected here/);
  expect((await w.credential(kept, riya))!.secret).toMatch(/^fake-at-/);
  // The account can be connected again, as a new sign-in.
  expect(await w.signIn(kabir, "Personal Max", EMAIL)).not.toBe(id);
});

test("the owner removing the teammate deletes their login for good, and one they were just finishing is never kept", async () => {
  let release = () => {}, exchanging = () => {};
  const waiting = new Promise<void>((r) => (exchanging = r));
  let hold = false;
  const slow = (async (url: string, init?: RequestInit) => {
    const res = await fetch(url, init);
    if (hold && String(init?.body).includes("authorization_code")) { exchanging(); await new Promise<void>((r) => (release = r)); }
    return res;
  }) as typeof fetch;
  const w = world({ fetch: slow });
  const id = await w.signIn(kabir, "Personal Max", EMAIL), kept = await w.signIn(riya, "Work", "riya-private@example.com");
  const s = (await w.start(kabir, "Second")).json.signin;
  hold = true;
  const finishing = w.finish(kabir, s, "kabir-second@example.com");
  await waiting;
  expect((await w.call(owner, "DELETE", "/members/kabir")).status).toBe(200);
  release();
  await finishing.catch(() => {});
  await w.team.settled();
  expect(w.stored(id)).toEqual([]);
  expect(w.files().filter((f) => /signin-[0-9a-f]{16}\.json$/.test(f)).map((f) => f.slice(-21, -5))).toEqual([kept.slice(3)]);
  expect(await w.credential(id, kabir)).toBeUndefined();
  // Added again, they start with nothing.
  w.team.setMember(owner, FACTORY, "kabir", "user");
  await expect(w.names(kabir)).rejects.toThrow(/You have no account connected here/);
  expect(await w.row(owner, id)).toBeUndefined();
});

test("a login left behind by a crash is deleted by the next refresh pass", async () => {
  const w = world();
  const id = await w.signIn(kabir, "Personal Max", EMAIL), kept = await w.signIn(riya, "Work", "riya-private@example.com");
  // The host stopped between recording the removal and deleting the files.
  (w.team as unknown as { db: { run(q: string, p: unknown[]): void } }).db.run("UPDATE member_subscriptions SET status = 'revoked', account_hash = NULL WHERE id = ?", [id]);
  expect(w.stored(id).length).toBeGreaterThan(0);
  await w.team.memberClaude!.refreshDue();
  expect(w.stored(id)).toEqual([]);
  expect(w.stored(kept).length).toBeGreaterThan(0);
});

test("restart and token refresh with two host processes: one refresh per due period, every turn on the holder's account", async () => {
  // As claudeSignin.test.ts (b): both processes and the token endpoint run on one clock that only this test moves. A
  // refresh is due at every second step. The hosts stop at a step where none is, so the count is exact. A stop while
  // one is due or under way: claudeRefreshStop.test.ts.
  const STEP = 0.3 * HOUR, STEPS = 9, DUE = 4, root = temp("lm-member-claude-hosts-"), keys = temp("lm-member-claude-hosts-keys-"), file = join(root, "clock");
  let time = Date.now();
  const move = (to: number) => { time = to; writeFileSync(file + ".next", String(to)); renameSync(file + ".next", file); };
  move(time);
  const endpoint = new FakeClaudeOAuth({ lifetimeMs: HOUR, now: () => time });
  const bin = fakeClaudeAgent(endpoint.base + "/check", { workMs: 60 });
  const procs: ReturnType<typeof Bun.spawn>[] = [];
  try {
    const first = new TeamStore(join(root, "team"), FACTORY, owner, { keys: fileKeys(keys), now: () => time, memberClaude: { oauth: endpoint.client(), now: () => time } });
    first.setMember(owner, FACTORY, "kabir", "user");
    first.setCapacity(owner, FACTORY, "team");
    const s = await first.startUsageSignin(kabir, FACTORY, true, { label: "Personal Max", accept: true });
    const id = ((await first.usageSigninCode(kabir, FACTORY, true, s.id, { code: endpoint.approve(s.url!, EMAIL).pasted })) as { account: string }).account;
    first.close(); // the host that signed in is gone: both below are restarts
    endpoint.refreshDelayMs = 100;
    const finished = new Set<number>();
    const run = async (n: number) => {
      const out = join(root, "host" + n + ".json");
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "memberClaudeHost.ts"), JSON.stringify({
        dir: join(root, "team"), lm: join(root, "lm"), keys, clock: file, factory: FACTORY, oauth: endpoint.client(), bin: bin.bin, durationMs: STEPS * STEP, out })],
        { stdout: "inherit", stderr: "inherit", ipc(turn: { started: number }) {
          if (turn.started !== time) return;
          finished.add(n);
          if (finished.size < 2) return;
          finished.clear();
          move(time + STEP);
        } });
      procs.push(proc);
      expect(await proc.exited).toBe(0);
      return JSON.parse(readFileSync(out, "utf8")) as { outcome: string; account: string | null; owner: string[] }[];
    };
    for (const results of await Promise.all([run(1), run(2)])) {
      expect(results.length).toBeGreaterThanOrEqual(STEPS);
      expect(results.filter((r) => r.outcome !== "end" || r.account !== "sub-" + id.slice(3) || r.owner.length)).toEqual([]);
    }
    expect(endpoint.stats).toMatchObject({ refreshes: DUE, reuseRevokes: 0, checksRejected: 0 });
    expect(endpoint.familyOf(EMAIL)!.revoked).toBe(false);
    // Neither host left with a token that it had not stored: the next host's refresh works.
    move(time + STEP);
    const next = new TeamStore(join(root, "team"), FACTORY, owner, { keys: fileKeys(keys), now: () => time, memberClaude: { oauth: endpoint.client(), now: () => time } });
    await next.memberClaude!.refreshDue();
    expect(next.memberClaude!.store("user:kabir").list().map((v) => v.state)).toEqual(["ok"]);
    next.close();
    expect(endpoint.stats).toMatchObject({ refreshes: DUE + 1, reuseRevokes: 0, rejected: 0 });
  } finally {
    for (const p of procs) p.kill();
    endpoint.stop();
    rmSync(bin.dir, { recursive: true, force: true });
  }
}, 120_000); // only for a host that hangs
