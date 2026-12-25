// Claude sign-in (task 38): one LM-held login per account, refreshed on this Mac
// only, serving every host. Everything runs against FakeClaudeOAuth, which
// rotates refresh tokens and revokes a login whose refresh token is used twice,
// as Anthropic documents. No real credential, browser or endpoint is involved.
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager, type Adapter, type Attempt } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { ClaudeSigninError } from "../src/claudeSignin/contract";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins, startRefresher } from "../src/claudeSignin/store";
import { Subscriptions } from "../src/subscriptions";
import { FakeClaudeOAuth, fakeClaudeAgent, fileKeys, memoryKeys } from "./fakeClaudeOAuth";

const HOST = new URL("./fixtures/claudeSigninHost.ts", import.meta.url).pathname;
let fake: FakeClaudeOAuth;
/** Tokens live an hour on a clock that a test moves ahead itself, so a busy Mac can't expire one in the middle of a step (task 1239). */
const LIFE = 3_600_000;
let ahead = 0;
const now = () => Date.now() + ahead, pass = (lives: number) => { ahead += lives * LIFE; };
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: LIFE, now }); });
beforeEach(() => { ahead = 0; });
afterAll(() => fake.stop());

/** Only a real hang reaches it. */
setDefaultTimeout(60_000);

const temp = (p: string) => mkdtempSync(join(tmpdir(), p));
const lines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** Signs in through the real login flow (code-paste page), approved by the fake "browser". */
async function signIn(signins: ClaudeSignins, label: string, email: string, replace?: string, server = fake) {
  const logins = new ClaudeLogins(signins);
  const started = await logins.start({ label, ...(replace ? { replace } : {}) });
  const view = await logins.code(started.id, server.approve(started.url!, email).pasted);
  expect(view.state).toBe("signed_in");
  return view.account!;
}
function attempt(account: string, cwd: string): Attempt {
  return {
    account: { provider: "claude", name: account, tags: [] }, cwd, prompt: "test", instructions: "test", tools: [],
    signal: AbortSignal.timeout(60_000), async call() { return "ok"; }, text() {}, usage() {}, quota() {},
  };
}

describe("login flow", () => {
  test("code-paste page: PKCE grant, stored sealed, no token on disk or in views", async () => {
    const root = temp("lm-signin-");
    const signins = new ClaudeSignins(join(root, "claude-signins"), { keys: memoryKeys(), oauth: fake.client(), now });
    const logins = new ClaudeLogins(signins);
    const started = await logins.start({ label: "Work" });
    expect(started.localUrl).toBeUndefined();
    const u = new URL(started.url!);
    expect([...u.searchParams.keys()]).toEqual(["code", "client_id", "response_type", "redirect_uri", "scope", "code_challenge", "code_challenge_method", "state"]);
    expect(u.searchParams.get("redirect_uri")).toBe(fake.client().codeRedirectUri);
    const pasted = fake.approve(started.url!, "work@example.com").pasted;
    const done = await logins.code(started.id, pasted);
    expect(done).toEqual({ id: started.id, label: "Work", state: "signed_in", account: done.account! });
    const [view] = signins.list();
    expect(view).toMatchObject({ id: done.account, label: "Work", email: "work@example.com", state: "ok" });
    expect(JSON.stringify(view)).not.toMatch(/fake-(at|rt)-/);
    const dir = join(root, "claude-signins");
    for (const f of readdirSync(dir)) {
      expect(readFileSync(join(dir, f), "utf8")).not.toMatch(/fake-(at|rt)-/);
      expect(statSync(join(dir, f)).mode & 0o077).toBe(0);
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    // The code is single-use: pasting again is refused.
    await expect(logins.code(started.id, pasted)).rejects.toThrow(ClaudeSigninError);
  });

  test("loopback page only for a local request; the callback finishes the login", async () => {
    const signins = new ClaudeSignins(join(temp("lm-signin-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    const logins = new ClaudeLogins(signins);
    const started = await logins.start({ label: "Local", local: true });
    expect(new URL(started.localUrl!).searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    expect(logins.progress(started.id, false).localUrl).toBeUndefined();
    const { code, state, redirect } = fake.approve(started.localUrl!, "local@example.com");
    const back = await fetch(redirect.replace("localhost", "127.0.0.1") + "?code=" + code + "&state=" + encodeURIComponent(state));
    expect(back.status).toBe(200);
    expect(logins.progress(started.id).state).toBe("signed_in");
    expect(signins.list()[0]!.email).toBe("local@example.com");
  });

  test("a code from another login's state is refused; sign in again keeps the id and refuses another account", async () => {
    const signins = new ClaudeSignins(join(temp("lm-signin-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    const logins = new ClaudeLogins(signins);
    const a = await logins.start({ label: "A" });
    const wrong = fake.approve(a.url!, "a@example.com").code + "#not-this-login";
    expect((await logins.code(a.id, wrong)).error).toBe("invalid_code");
    const id = await signIn(signins, "A", "a@example.com");
    expect(await signIn(signins, "ignored", "a@example.com", id)).toBe(id);
    expect(signins.list().map((v) => [v.id, v.label])).toEqual([[id, "A"]]);
    const other = await logins.start({ label: "x", replace: id });
    expect((await logins.code(other.id, fake.approve(other.url!, "b@example.com").pasted)).error).toBe("conflict");
  });
});

describe("broker", () => {
  test("(a) access tokens refresh before expiry and no agent turn fails", async () => {
    const root = temp("lm-signin-a-");
    const store = new Accounts(root, memoryKeys(), { oauth: fake.client(), now });
    const id = await signIn(store.signins.store!, "Work", "work@example.com");
    // Each turn takes 0.3 of a token's life: the clock moves while the agent is at work with the token it was given. So the
    // token is due for a refresh, with under half its life left, after every second turn.
    const work = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      pass(0.3);
      return fetch(fake.base + "/check", { headers: { authorization: req.headers.get("authorization")! } });
    } });
    const agent = fakeClaudeAgent("http://127.0.0.1:" + work.port);
    const claude = new Claude(store, agent.bin);
    const before = { ...fake.stats }, leads = fake.refreshLeads.length;
    const stop = startRefresher(store.signins.store!, 20);
    const outcomes: string[] = [];
    try {
      for (let turn = 1; turn <= 12; turn++) {
        outcomes.push((await claude.run(attempt(id, root))).outcome);
        // The refresher does it by itself, before another turn asks for the token.
        while (fake.stats.refreshes - before.refreshes < Math.floor(turn / 2)) await Bun.sleep(10);
      }
    } finally { stop(); work.stop(true); }
    expect(outcomes).toEqual(Array(12).fill("end"));
    expect(fake.stats.refreshes - before.refreshes).toBe(6);
    expect(fake.stats.checksRejected - before.checksRejected).toBe(0);
    // Every refresh happened while the previous access token was still valid.
    expect(fake.refreshLeads.slice(leads).every((ms) => ms > 0)).toBe(true);
    // The agent got only the access token: no refresh token, no variable that would let Claude Code refresh.
    for (const call of lines(agent.calls)) {
      expect(call.env).toEqual(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]);
      expect(call.refreshTokenInEnv).toBe(false);
      expect(call.email).toBe("work@example.com");
    }
  });

  test("a second would-be refresher cannot cause a rotation revoke", async () => {
    // Control: the fake really does revoke a login whose refresh token is sent twice.
    const control = new ClaudeSignins(join(temp("lm-signin-ctl-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    await signIn(control, "Ctl", "ctl@example.com");
    const family = fake.familyOf("ctl@example.com")!;
    const send = (rt: string) => fetch(fake.client().tokenUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: rt, client_id: fake.client().clientId }) });
    const rt = family.current;
    expect((await send(rt)).status).toBe(200);
    expect((await send(rt)).status).toBe(400);
    expect(family.revoked).toBe(true);

    // Under test: 12 brokers on one store (separate instances, as separate hosts would be), all due at once,
    // with a slow token endpoint to widen the race. Exactly one refresh, nobody reuses a token.
    const dir = join(temp("lm-signin-race-"), "s"), keys = memoryKeys();
    const first = new ClaudeSignins(dir, { keys, oauth: fake.client(), now });
    const id = await signIn(first, "Race", "race@example.com");
    pass(0.6); // past half its life: every broker wants a refresh
    const before = { ...fake.stats };
    fake.refreshDelayMs = 300;
    try {
      const brokers = Array.from({ length: 12 }, () => new ClaudeSignins(dir, { keys, oauth: fake.client(), now }));
      const got = await Promise.all(brokers.map((b) => b.access(id)));
      expect(new Set(got.map((g) => g.accessToken)).size).toBe(1);
    } finally { fake.refreshDelayMs = 0; }
    expect(fake.stats.refreshes - before.refreshes).toBe(1);
    expect(fake.stats.reuseRevokes - before.reuseRevokes).toBe(0);
    expect(fake.familyOf("race@example.com")!.revoked).toBe(false);
  });

  test("(b) two host processes on this Mac stay working across rotating refreshes", async () => {
    // Both hosts and the token endpoint run on one clock that only this test moves, so a slow machine cannot
    // expire a token. A step is 0.3 of a token's life. A token is due for refresh with half its life left, which
    // is every second step. The clock moves once each host has finished a turn that began at the current time, so
    // a turn sees at most one step, and a token handed out with over half its life left must still work at its end.
    const STEP = 0.3 * LIFE, STEPS = 13;
    const root = temp("lm-signin-b-"), keys = temp("lm-signin-keys-"), clock = join(root, "clock");
    let time = Date.now();
    const move = (to: number) => {
      time = to;
      writeFileSync(clock + ".next", String(to));
      renameSync(clock + ".next", clock); // a host never reads half a number
    };
    move(time);
    const fake = new FakeClaudeOAuth({ lifetimeMs: LIFE, now: () => time });
    const procs: ReturnType<typeof Bun.spawn>[] = [];
    try {
      const store = new Accounts(root, fileKeys(keys), { oauth: fake.client(), now: () => time });
      const id = await signIn(store.signins.store!, "Shared", "shared@example.com", undefined, fake);
      const agent = fakeClaudeAgent(fake.base + "/check", { workMs: 100 });
      fake.refreshDelayMs = 150;
      const finished = new Set<number>();
      const run = async (n: number) => {
        const out = join(root, "host" + n + ".json");
        const proc = Bun.spawn([process.execPath, HOST, JSON.stringify({
          root, keys, clock, oauth: fake.client(), bin: agent.bin, durationMs: STEPS * STEP, gapMs: 60, refresherMs: 50, out,
        })], {
          stdout: "inherit", stderr: "inherit",
          ipc(turn: { started: number }) {
            if (turn.started !== time) return;
            finished.add(n);
            if (finished.size < 2) return;
            finished.clear();
            move(time + STEP);
          },
        });
        procs.push(proc);
        expect(await proc.exited).toBe(0);
        return JSON.parse(readFileSync(out, "utf8")) as { outcome: string; account: string }[];
      };
      for (const results of await Promise.all([run(1), run(2)])) {
        expect(results.length).toBeGreaterThan(10);
        expect(results.filter((r) => r.outcome !== "end" || r.account !== id)).toEqual([]);
      }
      // One refresh per due period, not one per host: 13 steps, due at every second one.
      expect(fake.stats.refreshes).toBe(6);
      expect(fake.stats.reuseRevokes).toBe(0);
      expect(fake.stats.checksRejected).toBe(0);
      expect(fake.familyOf("shared@example.com")!.revoked).toBe(false);
    } finally {
      for (const p of procs) p.kill();
      fake.stop();
    }
  }, 240_000); // only for a host that hangs

  test("(d) a revoked login shows the sign-in-again state, leaves routing, and the turn says so", async () => {
    const root = temp("lm-signin-d-");
    const store = new Accounts(root, memoryKeys(), { oauth: fake.client(), now });
    const signins = store.signins.store!;
    const id = await signIn(signins, "Personal", "revoked@example.com");
    const pool = new Subscriptions(store, false);
    expect((await pool.accounts()).map((a) => a.name)).toEqual([id]);
    fake.revoke(fake.familyOf("revoked@example.com")!.id);
    pass(0.6);
    await expect(signins.access(id)).rejects.toMatchObject({ code: "resignin" });
    expect(signins.get(id)).toMatchObject({ state: "resignin", accessExpiresAt: null });
    expect(readFileSync(join(root, "claude-signins", id + ".json"), "utf8")).not.toContain("sealed");
    expect(await pool.accounts()).toEqual([]);
    expect(pool.unavailable()).toBe("Claude sign-in \"Personal\" needs you to sign in again: Settings → Accounts → Sign in again.");
    // A turn reports that sentence; nothing is started on the dead login.
    const ledger = new Ledger();
    const sessionId = ledger.createSession();
    const never: Adapter = { async run() { throw new Error("must not run"); } };
    const engine = new AutoEngine({ owner: "owner", cwd: root, pool, route: { preferred: "claude" }, adapters: { claude: never, codex: never } });
    const loop = new AgentLoop({ provider: engine, ledger, sessionId, tools: [], agent: { kind: "agent", id: "a" },
      broker: new CapabilityBroker(), workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(root)) });
    await expect(loop.runTurn({ kind: "user", id: "owner" }, "hi")).rejects.toThrow("needs you to sign in again");
    // Signing in again restores it under the same id.
    expect(await signIn(signins, "x", "revoked@example.com", id)).toBe(id);
    expect((await pool.accounts()).map((a) => a.name)).toEqual([id]);
  });

  test("transient refresh failures keep the current token and retry", async () => {
    const signins = new ClaudeSignins(join(temp("lm-signin-t-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    const id = await signIn(signins, "Flaky", "flaky@example.com");
    pass(0.6);
    fake.failNext.push(503);
    const kept = await signins.access(id);
    expect(signins.get(id)!.state).toBe("refresh_failing");
    expect(fake.valid(kept.accessToken)).toBe(true);
    pass(1); // past the first backoff; the old token has expired meanwhile
    const next = await signins.access(id);
    expect(next.accessToken).not.toBe(kept.accessToken);
    expect(signins.get(id)!.state).toBe("ok");
  });

  test("(e) two accounts stay independent", async () => {
    // Its own clock and one-hour tokens, as in (b): a slow turn cannot outlive its token.
    let time = Date.now();
    const fake = new FakeClaudeOAuth({ lifetimeMs: 3_600_000, now: () => time });
    const root = temp("lm-signin-e-");
    const store = new Accounts(root, memoryKeys(), { oauth: fake.client(), now: () => time });
    const signins = store.signins.store!;
    const one = await signIn(signins, "One", "one@example.com", undefined, fake);
    const two = await signIn(signins, "Two", "two@example.com", undefined, fake);
    const agent = fakeClaudeAgent(fake.base + "/check");
    const claude = new Claude(store, agent.bin);
    expect((await claude.run(attempt(one, root))).outcome).toBe("end");
    expect((await claude.run(attempt(two, root))).outcome).toBe("end");
    expect(lines(agent.calls).map((c) => c.email)).toEqual(["one@example.com", "two@example.com"]);
    // Revoking one leaves the other refreshing and serving turns.
    fake.revoke(fake.familyOf("one@example.com")!.id);
    time += 0.6 * 3_600_000; // both are due for a refresh
    expect((await claude.run(attempt(one, root))).outcome).toBe("auth");
    expect((await claude.run(attempt(two, root))).outcome).toBe("end");
    expect(signins.get(one)!.state).toBe("resignin");
    expect(signins.get(two)!.state).toBe("ok");
    expect((await new Subscriptions(store, false).accounts()).map((a) => a.name)).toEqual([two]);
    // Removing one deletes only its record and key.
    await signins.remove(one);
    expect(signins.list().map((v) => v.id)).toEqual([two]);
    expect((await claude.run(attempt(two, root))).outcome).toBe("end");
    fake.stop();
  });

  test("(f) the setup-token fallback still serves turns beside a sign-in", async () => {
    const root = temp("lm-signin-f-");
    const store = new Accounts(root, memoryKeys(), { oauth: fake.client(), now });
    await store.add({ provider: "claude", name: "claude-work", tags: ["work"] }, "sk-ant-oat01-" + "x".repeat(40));
    const id = await signIn(store.signins.store!, "Signed", "f@example.com");
    expect((await new Subscriptions(store, false).accounts()).map((a) => a.name)).toEqual(["claude-work", id]);
    const agent = fakeClaudeAgent("http://127.0.0.1:9/unused");
    // The setup-token account gets its own token, the same way.
    const seen: string[] = [];
    const claude = new Claude(store, agent.bin);
    await claude.run({ ...attempt("claude-work", root), account: { provider: "claude", name: "claude-work", tags: ["work"] },
      text: (t) => seen.push(t) }).catch(() => {});
    const call = lines(agent.calls)[0];
    expect(call.env).toEqual(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]);
    expect(await store.token("claude-work")).toBe("sk-ant-oat01-" + "x".repeat(40));
    expect(() => store.add({ provider: "claude", name: "signin-0000000000000000", tags: [] }, "sk-ant-oat01-" + "y".repeat(40)))
      .toThrow();
  });
});

describe("delivery to SSH machines", () => {
  /** A stand-in for the link's exec: the same argv and stdin, run by a local sh with HOME set to `home`. */
  const localExec = (home: string) => async (argv: string[], o: { stdin?: string | Uint8Array } = {}) => {
    const p = Bun.spawn(argv, { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdin: o.stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
    if (o.stdin !== undefined) { (p.stdin as import("bun").FileSink).write(o.stdin); await (p.stdin as import("bun").FileSink).end(); }
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };

  test("the hook writes only access tokens, 0600 in a 0700 dir, marks dead logins and drops removed ones", async () => {
    const { claudeAccessHook } = await import("../src/claudeSignin/remote");
    const { ClaudeSigninSource } = await import("../src/claudeSignin/source");
    const signins = new ClaudeSignins(join(temp("lm-signin-mac-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    const a = await signIn(signins, "Alpha", "alpha@example.com");
    const b = await signIn(signins, "Beta", "beta@example.com");
    const home = temp("lm-remote-home-");
    const hook = claudeAccessHook({ signins: () => signins, everyMs: 1_000 });
    const exec = localExec(home);
    await hook.run({ machine: {} as never, exec, signal: AbortSignal.timeout(60_000) });
    const dir = join(home, ".loxomi", "claude-access");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual([a + ".json", b + ".json"].sort());
    for (const f of readdirSync(dir)) {
      expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      const text = readFileSync(join(dir, f), "utf8");
      expect(text).toMatch(/fake-at-/);
      expect(text).not.toMatch(/fake-rt-|refresh/i);
      expect(Object.keys(JSON.parse(text)).sort()).toEqual(["accessToken", "account", "deliveredAt", "expiresAt", "label", "state", "version"]);
    }
    // The remote host's view: both accounts usable, each with its own token.
    const remote = new ClaudeSigninSource(undefined, dir, now);
    expect(remote.accounts().map((x) => x.name).sort()).toEqual([a, b].sort());
    const tokenA = (await remote.credential(a))!.token;
    expect(fake.valid(tokenA)).toBe(true);
    // A revoked login is delivered as "resignin" (no token); a removed one is deleted.
    fake.revoke(fake.familyOf("alpha@example.com")!.id);
    pass(0.6);
    await signins.remove(b);
    await hook.run({ machine: {} as never, exec, signal: AbortSignal.timeout(60_000) });
    expect(readdirSync(dir)).toEqual([a + ".json"]);
    expect(JSON.parse(readFileSync(join(dir, a + ".json"), "utf8"))).toMatchObject({ state: "resignin" });
    expect(readFileSync(join(dir, a + ".json"), "utf8")).not.toMatch(/fake-at-/);
    expect(remote.accounts()).toEqual([]);
    expect(remote.needed()).toEqual([{ account: a, label: "Alpha", reason: "resignin" }]);
  });

  test("a remote host drops a delivered token before it expires when the Mac stops delivering", async () => {
    const { deliver } = await import("../src/claudeSignin/remote");
    const { ClaudeSigninSource } = await import("../src/claudeSignin/source");
    const signins = new ClaudeSignins(join(temp("lm-signin-mac-"), "s"), { keys: memoryKeys(), oauth: fake.client(), now });
    fake.lifetimeMs = LIFE / 6; // ten minutes: too short for the usual margin of five, so a quarter of its life counts
    const id = await signIn(signins, "Gone", "gone@example.com").finally(() => { fake.lifetimeMs = LIFE; });
    const home = temp("lm-remote-home-");
    await deliver(signins, localExec(home));
    const remote = new ClaudeSigninSource(undefined, join(home, ".loxomi", "claude-access"), now);
    expect(remote.accounts().map((x) => x.name)).toEqual([id]);
    pass(0.7 / 6);
    expect(remote.accounts().map((x) => x.name)).toEqual([id]);
    pass(0.1 / 6); // within the last quarter of its life
    expect(remote.accounts()).toEqual([]);
    expect(await remote.credential(id)).toBeUndefined();
    expect(remote.needed()).toEqual([{ account: id, label: "Gone", reason: "not_delivered" }]);
  });
});
