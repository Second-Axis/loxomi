// Task 590: a host that stops, is killed or crashes while the provider answers a refresh never loses the login. The
// real host (`serve --agents`) in a throwaway HOME, against FakeClaudeOAuth, which revokes a login whose refresh token
// is sent twice. fakeProviderPreload.ts replaces the Keychain and the provider's address.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, type Principal, type UserPrincipal } from "@secondaxis/core";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { factoryCommand } from "../src/factoryInit";
import { Roles } from "../src/roles";
import { TeamStore } from "../src/teamCredentials";
import { FakeClaudeOAuth, fileKeys } from "./fakeClaudeOAuth";

const MAIN = join(import.meta.dir, "../src/main.ts"), PRELOAD = join(import.meta.dir, "fixtures/fakeProviderPreload.ts");
const TEMPLATE = join(import.meta.dir, "../../core/test/fixtures/lead-team");
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" }, kabir: UserPrincipal = { kind: "user", id: "kabir" };
const HOUR = 3600_000;
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });
async function until(what: string, check: () => unknown, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await check()) return;
  throw new Error("Timed out: " + what);
}

async function mac(child?: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-refresh-stop-"))), root = join(home, ".loxomi"), keyDir = join(home, "keys");
  mkdirSync(root, { mode: 0o700 }); mkdirSync(keyDir);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const fake = new FakeClaudeOAuth({ lifetimeMs: HOUR });
  cleanup.push(() => fake.stop());
  const keys = fileKeys(keyDir), oauth = fake.client();
  const env = { HOME: home, PATH: "/usr/bin:/bin", USER: "aakash", BUN_OPTIONS: "--preload " + PRELOAD, LM_TEST_PROVIDER: JSON.stringify({ keys: keyDir, provider: fake.base, ...(child ? { child } : {}) }) };
  // Signed in two hours ago with a token that has one hour left: each sign-in is due for a refresh when a host starts.
  const signedIn = { keys, oauth, now: () => Date.now() - 2 * HOUR };
  const ownerRoot = join(root, "claude-signins");
  const signIn = async (email: string) => {
    const store = new ClaudeSignins(ownerRoot, signedIn), logins = new ClaudeLogins(store);
    const s = await logins.start({ label: email });
    return { root: ownerRoot, email, id: (await logins.code(s.id, fake.approve(s.url!, email).pasted)).account! };
  };
  const project = async (name: string) => {
    const cwd = join(home, name);
    mkdirSync(join(cwd, ".secondaxis"), { recursive: true });
    for (const a of [["init", "-q", "-b", "main"], ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "base"]])
      expect(Bun.spawnSync(["git", ...a], { cwd }).exitCode).toBe(0);
    await factoryCommand(["init", "--defaults", "--template", TEMPLATE], undefined, () => {}, { root, cwd });
    return cwd;
  };
  /** A teammate's own sign-in, in the project's team directory. */
  const memberSignIn = async (cwd: string, email: string) => {
    const roles = new Roles(new Ledger(":memory:"), cwd, root), scope = roles.teamScope()!;
    roles.stop();
    const team = new TeamStore(scope.dir, scope.factory, owner, { keys, memberClaude: signedIn });
    team.setMember(owner, scope.factory, "kabir", "user");
    const s = await team.startUsageSignin(kabir, scope.factory, true, { label: "Personal Max", accept: true });
    const { account } = await team.usageSigninCode(kabir, scope.factory, true, s.id, { code: fake.approve(s.url!, email).pasted }) as { account: string };
    team.close();
    const signins = join(scope.dir, "claude-signins");
    return { root: join(signins, readdirSync(signins).find((d) => d.startsWith("m-"))!), email, id: "signin-" + account.slice(3) };
  };
  const lm = (cwd: string, args: string[]) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit", detached: true });
    cleanup.push(async () => { if (proc.exitCode === null) proc.kill("SIGKILL"); await proc.exited; });
    return proc;
  };
  /** A started host: it listens, and its signal handlers are set. */
  const host = async (cwd: string) => {
    const port = (() => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), p = s.port!; s.stop(true); return p; })();
    const proc = lm(cwd, ["serve", "--agents", "--local-only", "--port", String(port)]);
    let out = "";
    void (async () => { const text = new TextDecoder(); for await (const chunk of proc.stdout) out += text.decode(chunk); })();
    await until("the host to start: " + out, () => proc.exitCode !== null || out.includes("Loxomi agents"));
    expect(proc.exitCode).toBeNull();
    /** It has begun to stop: it answers nobody any more. */
    const stopping = () => fetch("http://127.0.0.1:" + port + "/").then(() => false, () => true);
    return Object.assign(proc, { stopping });
  };
  /** The provider uses up each refresh token at once, and answers when released. */
  const hold = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    fake.holdAnswer = promise;
    cleanup.push(resolve);
    return () => { fake.holdAnswer = undefined; resolve(); };
  };
  type Signin = { root: string; id: string; email: string };
  const stored = (s: Signin) => new ClaudeSignins(s.root, { keys, oauth }).get(s.id);
  const refreshed = (s: Signin) => Date.parse(stored(s)!.refreshedAt) > Date.now() - HOUR;
  /** LM holds the login's current refresh token: the next refresh works, and no token was ever sent twice. */
  const works = async (s: Signin) => {
    expect(await new ClaudeSignins(s.root, { keys, oauth, now: () => Date.now() + 0.9 * HOUR }).refresh(s.id).then(() => "ok", (e) => e.code)).toBe("ok");
    expect(fake.familyOf(s.email)!.revoked).toBe(false);
    expect(fake.stats).toMatchObject({ reuseRevokes: 0, rejected: 0 });
  };
  const log = join(root, "logs", "claude-refresh.log");
  return { log, fake, signIn, project, memberSignIn, lm, host, hold, stored, refreshed, works };
}
const member = process.platform === "darwin"; // the only place a teammate's sign-in is offered

for (const [how, stop] of [
  ["SIGTERM", (m, _cwd, host) => { host.kill("SIGTERM"); }],
  ["lm agents stop", async (m, cwd) => { expect(await m.lm(cwd, ["agents", "stop"]).exited).toBe(0); }],
] as [string, (m: Awaited<ReturnType<typeof mac>>, cwd: string, host: Bun.Subprocess) => unknown][])
  test(`${how}: the host stores the refresh under way before it exits, and starts no other`, async () => {
    const m = await mac(), cwd = await m.project("one");
    const first = await m.signIn("first@example.com"), second = await m.signIn("second@example.com");
    const mate = member ? await m.memberSignIn(cwd, "kabir@example.com") : undefined;
    const running = mate ? 2 : 1, release = m.hold(); // the owner's sign-ins one after the other, beside the teammates'
    const host = await m.host(cwd);
    await until("the refreshes", () => m.fake.refreshRequests === running);
    const stopping = stop(m, cwd, host);
    await until("the host to begin to stop", host.stopping);
    await Bun.sleep(500);
    release();
    await stopping;
    expect(await host.exited).toBe(0);
    expect(existsSync(m.log)).toBe(false); // no refresh had a problem
    // Read at once: the host waited for the answer.
    const [done, waiting] = m.refreshed(first) ? [first, second] : [second, first];
    expect([m.refreshed(done), m.refreshed(waiting), mate ? m.refreshed(mate) : true]).toEqual([true, false, true]);
    expect(m.fake.refreshRequests).toBe(running);
    for (const s of [done, waiting, ...(mate ? [mate] : [])]) await m.works(s);
  }, 120_000);

test("a killed host: its refresh is still stored, and a second host with the same login waits for it", async () => {
  const m = await mac(), one = await m.project("one"), two = await m.project("two");
  const mine = await m.signIn("first@example.com"), mate = member ? await m.memberSignIn(one, "kabir@example.com") : undefined;
  const running = mate ? 2 : 1, release = m.hold();
  const first = await m.host(one);
  await until("the refreshes", () => m.fake.refreshRequests === running);
  const second = await m.host(two);
  // As a crash, or a kill of everything the host's terminal started.
  process.kill(-first.pid, "SIGKILL");
  await first.exited;
  const again = await m.host(one); // the restart, while the answer is still on its way
  await Bun.sleep(1_000);
  expect(m.fake.refreshRequests).toBe(running);
  release();
  for (const s of [mine, ...(mate ? [mate] : [])]) await until("the stored refresh", () => m.refreshed(s));
  await Bun.sleep(500);
  expect(m.fake.refreshRequests).toBe(running); // both hosts found it fresh
  expect([second.exitCode, again.exitCode]).toEqual([null, null]);
  for (const s of [mine, ...(mate ? [mate] : [])]) await m.works(s);
}, 120_000);

test("a provider that never answers delays the stop by no more than the limit", async () => {
  const m = await mac(), cwd = await m.project("one");
  await m.signIn("first@example.com");
  m.hold();
  const host = await m.host(cwd);
  await until("the refresh", () => m.fake.refreshRequests === 1);
  const began = performance.now();
  host.kill("SIGTERM");
  expect(await host.exited).toBe(0);
  const ms = performance.now() - began;
  console.log("stop with a provider that never answers: " + Math.round(ms) + " ms");
  expect(ms).toBeGreaterThan(3_500);
  expect(ms).toBeLessThan(5_000); // when launchd kills
}, 120_000);

for (const [child, why] of [
  ["does not start", "did not start (ENOENT)"],
  ["ends early", "failed (exit 7)"],
  ["hangs", "was ended (SIGKILL)"],
  ["has no key", "could not open the sign-in with its key"],
] as const)
  test(`the separate refresh process ${child}: the host logs it and refreshes in its own`, async () => {
    const m = await mac(child), cwd = await m.project("one");
    const mine = await m.signIn("first@example.com"), mate = member ? await m.memberSignIn(cwd, "kabir@example.com") : undefined;
    await m.host(cwd);
    for (const s of [mine, ...(mate ? [mate] : [])]) {
      await until("the stored refresh", () => m.refreshed(s));
      expect(m.stored(s)!.state).toBe("ok");
      expect(readFileSync(m.log, "utf8")).toContain(`${s.id} the separate refresh process ${why}. This host refreshes the sign-in itself.\n`);
      await m.works(s);
    }
    expect(statSync(m.log).mode & 0o077).toBe(0);
    expect(readFileSync(m.log, "utf8")).not.toMatch(/fake-|@example/);
  }, 120_000);
