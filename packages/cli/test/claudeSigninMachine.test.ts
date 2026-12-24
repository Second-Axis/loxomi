// Task 38, proof (c): an SSH machine keeps working from the Mac's one Claude
// sign-in past several access-token expiries and a dropped connection, and never
// holds a refresh token. Runs only against the Docker sshd test machine:
//   LM_TEST_SSH_PORT=2223 LM_TEST_SSH_CONTAINER=lm-machines-test-38 scripts/machines-test/sshd.sh up /tmp/lm-task38-sshd
//   LM_CLAUDE_ACCESS_SSH_CONFIG=/tmp/lm-task38-sshd/ssh_config bun test packages/cli/test/claudeSigninMachine.test.ts
// A bare machine (LM_TEST_SSH_KIND=bare) works too once key login is set up and its host key is trusted.
// The link is task 23's real Link (setup installs this checkout's committed LM on
// the machine) with the real claudeAccessHook. The remote turns run the remote's
// own LM code: Accounts, Subscriptions, the Claude adapter, and a fake `claude`
// that checks its token at FakeClaudeOAuth through a reverse forward.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { claudeAccessHook } from "../src/claudeSignin/remote";
import { ClaudeSignins, startRefresher } from "../src/claudeSignin/store";
import { Link } from "../src/machines/link";
import { sshArgs } from "../src/machines/ssh";
import { MachineStore } from "../src/machines/store";
import { FakeClaudeOAuth, fakeClaudeAgentScript, fileKeys } from "./fakeClaudeOAuth";

const CONFIG = process.env.LM_CLAUDE_ACCESS_SSH_CONFIG;
const LIFETIME_MS = 16_000;
const RUN_MS = 75_000;
const REMOTE_PORT = 18998;
// Where setup puts Bun on the machine (task 120: ~/.loxomi/bun/bin, copied from this Mac), then an older ~/.bun.
const BUN_PATH = 'PATH="$HOME/.loxomi/bun/bin:$HOME/.bun/bin:$PATH"; ';
const cleanup: (() => unknown)[] = [];
afterAll(async () => { for (const c of cleanup.reverse()) await c(); });
const proof = (what: string, v: unknown) => console.log("PROOF " + what + " " + (typeof v === "string" ? v : JSON.stringify(v)));
const until = async (ok: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out: " + what);
    await Bun.sleep(200);
  }
};

test.skipIf(!CONFIG)("an SSH machine works from the Mac's one sign-in past several expiries and a reconnect, holding only access tokens", async () => {
  process.env.LM_SSH_CONFIG = CONFIG!;
  const fake = new FakeClaudeOAuth({ lifetimeMs: LIFETIME_MS });
  cleanup.push(() => fake.stop());
  const local = mkdtempSync(join(tmpdir(), "lm-signin-machine-"));
  cleanup.push(() => rmSync(local, { recursive: true, force: true }));
  const keys = join(local, "keys");
  require("node:fs").mkdirSync(keys, { mode: 0o700 });

  // This Mac: two sign-ins, one refresher.
  const signins = new ClaudeSignins(join(local, "claude-signins"), { keys: fileKeys(keys), oauth: fake.client() });
  const logins = new ClaudeLogins(signins);
  const ids: Record<string, string> = {};
  for (const [label, email] of [["Work", "work@example.com"], ["Personal", "personal@example.com"]] as const) {
    const s = await logins.start({ label });
    const done = await logins.code(s.id, fake.approve(s.url!, email).pasted);
    ids[label] = done.account!;
  }
  const stopRefresher = startRefresher(signins, 500);
  cleanup.push(stopRefresher);

  // Task 23's link to the Docker machine, with setup and the Claude access hook every second.
  // Unix socket paths are short (104 bytes on macOS): the link's root lives in a short /tmp directory.
  const mroot = mkdtempSync("/tmp/lm38-");
  cleanup.push(() => rmSync(mroot, { recursive: true, force: true }));
  const record = new MachineStore(mroot).add("lm-test", "lm-test");
  const log: string[] = [];
  const link = new Link({ root: mroot, record, setup: true, pin: true, log: (l) => log.push(l),
    hooks: [claudeAccessHook({ signins: () => signins, everyMs: 1000 })] });
  expect(await link.start()).toBe(true);
  cleanup.push(() => link.shutdown(false));
  await until(() => link.snapshot().state === "connected" || link.snapshot().state === "error", 20 * 60_000, "link connected");
  expect(link.snapshot().state).toBe("connected");
  const exec = link.exec;
  const home = (await exec(["sh", "-c", 'printf %s "$HOME"'])).stdout;
  const proofDir = home + "/lm-proof";
  await exec(["sh", "-c", 'rm -rf "$1" && mkdir -p "$1/keys" && chmod 700 "$1" "$1/keys"', "sh", proofDir]);
  const bun = (await exec(["sh", "-c", BUN_PATH + "command -v bun"])).stdout.trim();
  expect(bun).toStartWith(home + "/");
  const agent = fakeClaudeAgentScript("http://127.0.0.1:" + REMOTE_PORT + "/check", proofDir + "/calls.jsonl", 0, bun);
  expect((await exec(["sh", "-c", 'cat > "$1" && chmod 700 "$1"', "sh", proofDir + "/claude"], { stdin: agent })).code).toBe(0);
  // Both access files arrive.
  const listing = async () => (await exec(["sh", "-c", 'cd "$HOME/.loxomi/claude-access" 2>/dev/null && ls']).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean);
  for (let i = 0; i < 50 && (await listing()).length < 2; i++) await Bun.sleep(200);
  expect((await listing()).sort()).toEqual([ids.Work + ".json", ids.Personal + ".json"].sort());

  // The fake `claude` on the machine checks its token at the fake endpoint through a reverse forward on its own
  // ssh connection. It is test plumbing only: the link and its hook never use it.
  const port = Number(new URL(fake.base).port);
  const ssh = (extra: string[], command: string[]) => Bun.spawn(["ssh", ...sshArgs(record, "none", extra), ...command], { stdout: "pipe", stderr: "pipe" });
  const forward = ssh(["-N", "-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:" + REMOTE_PORT + ":127.0.0.1:" + port], []);
  cleanup.push(() => forward.kill());
  const reach = BUN_PATH + 'bun -e \'const r = await fetch("http://127.0.0.1:' + REMOTE_PORT + '/check").catch(() => null); console.log(r ? r.status : 0)\'';
  for (let i = 0; i < 50 && (await exec(["sh", "-c", reach])).stdout.trim() !== "401"; i++) await Bun.sleep(200);
  expect((await exec(["sh", "-c", reach])).stdout.trim()).toBe("401");

  // The remote LM host's turns, one runner per account, each over its own ssh connection (not the link's master),
  // so dropping the link's connection below doesn't stop them.
  const runner = (account: string, out: string) => {
    const config = {
      root: home + "/.loxomi", keys: proofDir + "/keys", bin: proofDir + "/claude", durationMs: RUN_MS, gapMs: 300, refresherMs: 500,
      out, account, oauth: { ...fake.client(), tokenUrl: "http://127.0.0.1:1/unreachable" },
    };
    const command = BUN_PATH + 'cd "$HOME/.loxomi/lm/current" && exec bun --no-env-file packages/cli/test/fixtures/claudeSigninHost.ts ' +
      "'" + JSON.stringify(config).replaceAll("'", "'\\''") + "'";
    return ssh([], [command]);
  };
  const started = Date.now();
  const work = runner(ids.Work!, proofDir + "/work.json");
  await Bun.sleep(1500);
  const personal = runner(ids.Personal!, proofDir + "/personal.json");

  // Mid-run, the link's SSH connection drops: the link reconnects and delivery resumes.
  await Bun.sleep(30_000);
  const dropAt = Date.now();
  Bun.spawnSync(["ssh", ...sshArgs(record, link.paths.ssh, ["-O", "exit"])]);
  await until(() => link.snapshot().state !== "connected", 10_000, "link noticed the drop");
  await until(() => link.snapshot().state === "connected", 60_000, "link reconnected");
  proof("reconnect", { droppedAfterMs: dropAt - started, reconnectedInMs: Date.now() - dropAt });

  const codes = await Promise.all([work.exited, personal.exited]);
  const errs = await Promise.all([new Response(work.stderr).text(), new Response(personal.stderr).text()]);
  expect({ codes, errs: errs.map((e) => e.split("\n").filter((l) => l && !/Warning: Permanently added/.test(l)).slice(-3)) })
    .toEqual({ codes: [0, 0], errs: [[], []] });

  // Every remote turn finished, for both accounts, across several expiries and the reconnect.
  const read = async (path: string) => JSON.parse((await exec(["cat", path])).stdout) as { outcome: string; at: number; account: string | null }[];
  const results = { work: await read(proofDir + "/work.json"), personal: await read(proofDir + "/personal.json") };
  const calls = (await exec(["cat", proofDir + "/calls.jsonl"])).stdout.trim().split("\n").map((l) => JSON.parse(l));
  for (const [name, r] of Object.entries(results)) {
    const outcomes = Object.fromEntries([...new Set(r.map((x) => x.outcome))].map((o) => [o, r.filter((x) => x.outcome === o).length]));
    proof("turns " + name, { turns: r.length, outcomes, spanMs: r.at(-1)!.at - r[0]!.at, accessLifetimeMs: LIFETIME_MS });
    expect(outcomes).toEqual({ end: r.length });
    expect(r.at(-1)!.at - r[0]!.at).toBeGreaterThan(4 * LIFETIME_MS - 5_000);
  }
  expect(results.work.every((x) => x.account === ids.Work)).toBe(true);
  expect(results.personal.every((x) => x.account === ids.Personal)).toBe(true);
  // The fake `claude` on the machine: every token check passed, only the access token in its environment.
  expect(calls.every((c) => c.ok)).toBe(true);
  expect([...new Set(calls.map((c) => c.email))].sort()).toEqual(["personal@example.com", "work@example.com"]);
  expect(calls.some((c) => c.refreshTokenInEnv)).toBe(false);
  expect([...new Set(calls.map((c) => JSON.stringify(c.env)))]).toEqual([JSON.stringify(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"])]);
  const stats = fake.stats;
  proof("token endpoint", stats);
  expect(stats.reuseRevokes).toBe(0);
  expect(stats.refreshes).toBeGreaterThanOrEqual(2 * Math.floor(RUN_MS / LIFETIME_MS));

  // Revoke Personal: the machine gets its sign-in-again state, with no token, and Work keeps its token.
  fake.revoke(fake.familyOf("personal@example.com")!.id);
  await until(() => signins.get(ids.Personal!)?.state === "resignin", 2 * LIFETIME_MS, "local resignin");
  const stateOf = async (id: string) => JSON.parse((await exec(["cat", home + "/.loxomi/claude-access/" + id + ".json"])).stdout);
  for (let i = 0; i < 50 && (await stateOf(ids.Personal!)).state !== "resignin"; i++) await Bun.sleep(200);
  const personalFile = await stateOf(ids.Personal!), workFile = await stateOf(ids.Work!);
  expect(personalFile).toEqual({ version: 1, account: ids.Personal, label: "Personal", state: "resignin", deliveredAt: expect.any(Number) });
  expect(workFile).toMatchObject({ version: 1, account: ids.Work, state: "ok", accessToken: expect.stringMatching(/^fake-at-/) });

  // What the machine holds: only access-token files, 0600 in 0700 directories, and no refresh token anywhere.
  const files = (await exec(["sh", "-c", 'cd "$HOME" && ls -la .loxomi .loxomi/claude-access && find .loxomi -maxdepth 1']))
    .stdout.trim();
  proof("remote files", "\n" + files);
  const keysOf = Object.keys(workFile).sort();
  proof("remote file fields", keysOf);
  expect(keysOf).toEqual(["accessToken", "account", "deliveredAt", "expiresAt", "label", "state", "version"]);
  const perms = (await exec(["sh", "-c", 'cd "$HOME/.loxomi" && stat -c "%a %n" . claude-access claude-access/*'])).stdout.trim().split("\n");
  expect(perms.every((l) => /^(700 \.|700 claude-access|600 claude-access\/signin-[0-9a-f]{16}\.json)$/.test(l))).toBe(true);
  // Searched by value: every refresh token the endpoint ever issued, against every file in the machine's home and /tmp.
  // The control search, for the access tokens it issued, finds the delivered files, so the search itself works.
  const found = async (tokens: string[]) => (await exec(["sh", "-c", 'grep -rlF -f /dev/stdin "$HOME" /tmp 2>/dev/null; true'],
    { stdin: tokens.join("\n") + "\n" })).stdout.trim().split("\n").filter(Boolean);
  const refreshTokens = fake.refreshTokens(), accessTokens = fake.accessTokens();
  const leaked = await found(refreshTokens), control = await found(accessTokens);
  proof("refresh tokens issued / files on the machine holding one", { issued: refreshTokens.length, files: leaked });
  proof("access tokens issued / files on the machine holding one", { issued: accessTokens.length, files: control.map((f) => f.replace(home, "~")) });
  expect(leaked).toEqual([]);
  expect(control).toEqual([home + "/.loxomi/claude-access/" + ids.Work + ".json"]);
  const signinStore = (await exec(["sh", "-c", 'ls "$HOME/.loxomi/claude-signins" 2>/dev/null | wc -l'])).stdout.trim();
  expect(signinStore).toBe("0");
  proof("link log", log.filter((l) => /hook|reconnect|master/.test(l)).slice(-6));
  await exec(["rm", "-rf", proofDir]);
}, 30 * 60_000);
