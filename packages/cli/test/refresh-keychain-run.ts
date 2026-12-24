// The proof run for task 590: a real host refreshes a Claude sign-in whose key is in a real macOS keychain. A temporary
// keychain in a temporary HOME, where its name makes it the default one without any setting, the real Bun.secrets,
// FakeClaudeOAuth. The Mac's own keychains are never opened: each
// process ends at once unless its default keychain is the temporary one (fakeProviderPreload.ts), and a prompt can't
// appear: what would need one fails.
//   bun packages/cli/test/refresh-keychain-run.ts terminal     the host has a terminal and this shell's environment
//   bun packages/cli/test/refresh-keychain-run.ts service      no terminal, and only what launchd gives LM's login service
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { service } from "../src/agentService";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { factoryCommand } from "../src/factoryInit";
import { FakeClaudeOAuth } from "./fakeClaudeOAuth";

const [mode, inner] = process.argv.slice(2);
if (mode !== "terminal" && mode !== "service") throw new Error("terminal or service?");
const run = (cmd: string[], env: Record<string, string | undefined> = process.env) => {
  const p = Bun.spawnSync(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, text: (p.stdout.toString() + p.stderr.toString()).trim() };
};
const PRELOAD = { BUN_OPTIONS: "--preload " + join(import.meta.dir, "fixtures/fakeProviderPreload.ts") };

if (!inner) {
  const mine = () => run(["/usr/bin/security", "default-keychain"]).text + "\n" + run(["/usr/bin/security", "list-keychains"]).text;
  const before = mine(), home = realpathSync(mkdtempSync("/private/tmp/lm-keychain-")), keychain = join(home, "Library/Keychains/login.keychain-db");
  for (const d of ["Library/Keychains", ".loxomi"]) mkdirSync(join(home, d), { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home };
  let code = 1;
  try {
    assert.equal(run(["/usr/bin/security", "create-keychain", "-p", "lm-test", keychain], env).code, 0);
    assert.equal(run(["/usr/bin/security", "default-keychain"], env).text, `"${keychain}"`);
    code = await Bun.spawn([process.execPath, "--no-env-file", import.meta.path, mode, keychain],
      { env: { ...env, ...PRELOAD, LM_TEST_PROVIDER: JSON.stringify({ provider: "http://127.0.0.1:9", keychain }) }, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
  } finally {
    console.log("temporary keychain deleted: " + (run(["/usr/bin/security", "delete-keychain", keychain], env).code === 0 && !existsSync(keychain)));
    rmSync(home, { recursive: true, force: true });
    const same = mine() === before;
    console.log((same ? "PASS" : "FAIL") + " this Mac's default keychain and search list are as before");
    if (!same) code = 1;
  }
  process.exit(code);
}

// ---- from here on, HOME is the temporary one ---------------------------------------------------------------------------
const home = homedir(), root = join(home, ".loxomi"), cwd = join(home, "project"), log = join(root, "logs/claude-refresh.log");
assert.ok(home.startsWith("/private/tmp/lm-keychain-") && inner === join(home, "Library/Keychains/login.keychain-db"));
const pass = (text: string) => console.log("PASS " + mode + ": " + text);
async function until(what: string, check: () => unknown, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await check()) return;
  throw new Error("Timed out: " + what);
}

mkdirSync(join(cwd, ".secondaxis"), { recursive: true });
run(["/usr/bin/git", "init", "-q", cwd]);
await factoryCommand(["init", "--defaults", "--template", join(import.meta.dir, "../../core/test/fixtures/lead-team")], undefined, () => {}, { root, cwd });
const fake = new FakeClaudeOAuth({ lifetimeMs: 3600_000 }), signinRoot = join(root, "claude-signins");
// Signed in as Settings does it, with Bun.secrets. Due for a refresh when a host starts.
const store = new ClaudeSignins(signinRoot, { oauth: fake.client(), now: () => Date.now() - 7200_000 }), logins = new ClaudeLogins(store);
const started = await logins.start({ label: "Test" }), id = (await logins.code(started.id, fake.approve(started.url!, "owner@example.com").pasted)).account!;
const refreshedAt = () => Date.parse(store.get(id)!.refreshedAt), state = () => store.get(id)!.state;
fake.lifetimeMs = 8_000; // the next token is due again after 4 s

const provider = JSON.stringify({ provider: fake.base, keychain: inner });
const environment = mode === "terminal" ? { ...process.env, LM_TEST_PROVIDER: provider } : (() => {
  const plist = service(cwd, ["--local-only"], home).text, dict = plist.slice(plist.indexOf("<key>EnvironmentVariables</key>"));
  const set = Object.fromEntries([...dict.matchAll(/<key>([A-Z_]+)<\/key><string>([^<]*)<\/string>/g)].map((m) => [m[1]!, m[2]!]));
  // The plist's own, and what launchd adds for a user's service.
  return { ...set, USER: process.env.USER!, LOGNAME: process.env.USER!, SHELL: "/bin/zsh", TMPDIR: process.env.TMPDIR!, XPC_SERVICE_NAME: service(cwd, [], home).id, XPC_FLAGS: "0x0",
    ...PRELOAD, LM_TEST_PROVIDER: provider };
})();
const children = (pid: number) => run(["/usr/bin/pgrep", "-P", String(pid)]).text.split("\n").filter(Boolean).map(Number);
const hosts = new Set<number>();
async function host() {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = s.port!; s.stop(true);
  const cmd = [process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "serve", "--agents", "--local-only", "--port", String(port)];
  const proc = Bun.spawn(mode === "terminal" ? ["/usr/bin/script", "-q", "/dev/null", ...cmd] : cmd,
    { cwd, env: environment, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  await until("the host", () => fetch("http://127.0.0.1:" + port + "/").then(() => true, () => { assert.equal(proc.exitCode, null); return false; }), 20_000);
  const pid = mode === "terminal" ? children(proc.pid)[0]! : proc.pid;
  hosts.add(pid);
  return { pid, async stop() { process.kill(pid, "SIGTERM"); await proc.exited; hosts.delete(pid); } };
}
const program = (pid: number) => run(["/bin/ps", "-o", "comm=", "-p", String(pid)]).text, tty = (pid: number) => run(["/bin/ps", "-o", "tty=", "-p", String(pid)]).text;

let code = 1;
try {
  const item = run(["/usr/bin/security", "dump-keychain", "-a", inner]).text; // attributes and access rules, no secret
  console.log("     item: " + [...item.matchAll(/"(?:svce|acct)"<blob>="([^"]*)"/g)].map((m) => m[1]).join(" ").replace(id, "<sign-in id>") +
    " · may read it: " + [...new Set([...item.matchAll(/^\s+\d+: (\/.*?)(?: \(|$)/gm)].map((m) => m[1]!.replace(process.execPath, "the Bun that runs LM")))].join(", "));
  // Another program must not get the key without a prompt, or this run would prove nothing. Prompts are off, so it fails.
  const other = join(home, "other");
  run(["/bin/cp", process.execPath, other]); assert.equal(run(["/usr/bin/codesign", "-f", "-s", "-", other]).code, 0);
  const read = (bin: string) => run([bin, "--no-env-file", "-e", `console.log("got:" + await Bun.secrets.get({ service: "dev.loxomi.claude-signins", name: ${JSON.stringify(id)} }).then(v => v ? "a key" : "nothing", () => "refused"))`],
    { ...environment as Record<string, string> }).text.split("\n").find((l) => l.startsWith("got:"));
  assert.equal(read(process.execPath), "got:a key"); assert.notEqual(read(other), "got:a key");
  pass("the key opens for LM's Bun without a prompt, and not for another program");

  // 1. A fresh host, its refresh held open to look at both processes.
  const { promise, resolve } = Promise.withResolvers<void>();
  fake.holdAnswer = promise;
  const one = await host();
  await until("the first refresh", () => fake.refreshRequests === 1, 15_000);
  const child = children(one.pid).find((p) => run(["/bin/ps", "-o", "command=", "-p", String(p)]).text.includes("refreshChild.ts"));
  assert.ok(child, "the refresh runs in its own process");
  assert.equal(program(child), program(one.pid));
  assert.equal(/^\?+$/.test(tty(one.pid)), mode === "service");
  console.log("     host: " + (mode === "service" ? "no terminal" : "terminal") + " · the refresh process runs the same program");
  fake.holdAnswer = undefined; resolve();
  await until("the stored token", () => refreshedAt() > Date.now() - 60_000, 5_000);
  assert.equal(state(), "ok"); assert.ok(!existsSync(log), "no problem was logged");
  pass("a new host refreshed in the separate process and stored the new token");

  await one.stop();

  // 2. The next refresh, after a restart: the key comes from the keychain again.
  const due = () => Bun.sleep(Math.max(0, refreshedAt() + 5_000 - Date.now()));
  let last = refreshedAt();
  await due();
  const two = await host();
  await until("the second refresh", () => refreshedAt() > last, 10_000);
  assert.equal(state(), "ok"); assert.ok(!existsSync(log), "no problem was logged");
  pass("the next refresh works, after a restart");

  // 3. The same host, its keychain locked meanwhile, as after sleep. (macOS does not unlock a keychain of this name with
  // its password again, so the locked cases come last.)
  assert.equal(run(["/usr/bin/security", "lock-keychain", inner]).code, 0);
  assert.notEqual(read(process.execPath), "got:a key");
  last = refreshedAt();
  await until("the third refresh, with a locked keychain", () => refreshedAt() > last, 40_000);
  assert.equal(state(), "ok"); assert.ok(!existsSync(log), "no problem was logged");
  pass("the same host still refreshes when the keychain is locked");
  await two.stop();

  // 4. A new host that can't have the key: it says so, and sends nothing.
  await due();
  const three = await host();
  await until("the log", () => existsSync(log), 10_000);
  assert.match(readFileSync(log, "utf8"), /could not read the sign-in's key from the Keychain/);
  await three.stop();
  assert.equal(state(), "ok");
  assert.deepEqual([fake.refreshRequests, fake.stats.refreshes, fake.stats.reuseRevokes, fake.familyOf("owner@example.com")!.revoked], [3, 3, 0, false]);
  pass("a new host with a locked keychain logs that, sends nothing and loses nothing");
  code = 0;
} catch (e) {
  console.log("FAIL " + mode + ": " + (e as Error).message + (existsSync(log) ? "\n     log: " + readFileSync(log, "utf8").replaceAll(id, "<sign-in id>").trim() : ""));
} finally {
  for (const pid of hosts) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  fake.stop();
}
process.exit(code);
