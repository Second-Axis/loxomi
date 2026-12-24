// The person's own Claude accounts in LM, as the study of "Bring your agents" offers and uses them (tasks 981 and 1087).
// The store, the login and the team's records are the real ones. Claude's sign-in server and the Keychain are stand-ins.
import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserPrincipal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { askEngine, engineStates } from "../src/bring/engine";
import { ownLogin, ownSignins } from "../src/bring/signins";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { HostAccountsSource } from "../src/hostAccounts";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { FakeClaudeOAuth, memoryKeys } from "./fakeClaudeOAuth";

const HOUR = 3_600_000, clock = { skew: 0 }, now = () => Date.now() + clock.skew;
const fake = new FakeClaudeOAuth({ lifetimeMs: 8 * HOUR, now }), cleanup: (() => void)[] = [];
afterAll(() => fake.stop());
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); clock.skew = 0; });
const temp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-signin-"))); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const TOKEN = "sk-" + "ant-oat01-" + "S".repeat(40);

/** One Mac: LM's own store in <root>/lm. */
function mac() {
  const root = temp(), keys = memoryKeys(), options = { oauth: fake.client(), now, usage: { userAgent: () => "claude-code/2.1.357", env: {} } };
  const accounts = new Accounts(join(root, "lm"), keys, options as never), store = accounts.signins.store!;
  const signIn = async (label: string, email: string) => {
    const logins = new ClaudeLogins(store), s = await logins.start({ label });
    return (await logins.code(s.id, fake.approve(s.url!, email).pasted)).account!;
  };
  return { root, keys, options, accounts, store, signIn };
}

test("the study offers the person's own Claude accounts by name, and never one that a teammate has or shares on this Mac", async () => {
  const m = mac(), owner: UserPrincipal = { kind: "user", id: "olivia" }, noah: UserPrincipal = { kind: "user", id: "noah" };
  await m.accounts.add({ provider: "claude", name: "claude-token", tags: [] }, TOKEN);
  await m.accounts.add({ provider: "codex", name: "work", tags: [] }, async (home: string) => { writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 }); });
  const max = await m.signIn("Olivia Max", "olivia@private.example");
  const pool = { async accounts() { return m.accounts.list(); }, limits() { return undefined; }, record() {} };
  // The project of this Mac, whose host keeps what teammates signed in to.
  const team = new TeamStore(join(m.root, "lm/projects/shop"), "software-factory", owner, { keys: memoryKeys(), now, claudeManaged: async () => false, memberClaude: m.options,
    claudeSignins: { store: m.store, logins: new ClaudeLogins(m.store) }, host: new HostAccountsSource(m.accounts, pool, undefined as never, { now, hasSecret: async () => true, claudeLogin: async () => false, cwd: m.root, env: {} }) } as never);
  cleanup.push(() => team.close());
  team.setMember(owner, "software-factory", noah.id, "user"); team.setCapacity(owner, "software-factory", "team");
  const call = async (method: string, path: string, body: object) => (await teamSettingsApi(team)(new Request("http://host/factories/software-factory" + path, { method, body: JSON.stringify(body) }), noah, "/factories/software-factory" + path)).json() as Promise<Record<string, any>>;
  const started = (await call("POST", "/usage-signins", { label: "Noah Max", accept: true })).signin;
  const theirs = (await call("POST", "/usage-signins/" + started.id + "/code", { code: fake.approve(started.url, "noah@private.example").pasted })).signin.account as string;
  expect((await call("PATCH", "/accounts/" + theirs, { shared: true })).account).toMatchObject({ shared: true });

  const own = ownSignins(m.accounts);
  expect(own).toEqual([{ id: max, name: "Olivia Max", state: "ready" }, { id: "claude-token", name: "claude-token", state: "ready" }]);
  expect(JSON.stringify(own)).not.toMatch(/fake-|private\.example|ant-oat/);
  await expect(ownLogin(m.accounts, theirs)).rejects.toThrow("isn't on this Mac any more");
  expect(await ownLogin(m.accounts, max)).toStartWith("fake-at-");
  expect(await ownLogin(m.accounts, "claude-token")).toBe(TOKEN);
});

test("a login is renewed before a study, and one that ended or can't be read says so by its name", async () => {
  const m = mac(), max = await m.signIn("Greta Max", "greta@private.example"), first = await ownLogin(m.accounts, max);
  clock.skew = 9 * HOUR;
  const next = await ownLogin(m.accounts, max);
  expect([next === first, fake.valid(next)]).toEqual([false, true]);
  clock.skew = 18 * HOUR;
  fake.failNext.push(500, 500, 500);
  await expect(ownLogin(m.accounts, max)).rejects.toThrow("LM couldn't renew your Claude sign-in “Greta Max”. Check your connection, then start again.");
  fake.failNext.length = 0;
  clock.skew = 40 * HOUR;
  fake.revoke(fake.familyOf("greta@private.example")!.id);
  await expect(ownLogin(m.accounts, max)).rejects.toThrow("Your Claude sign-in “Greta Max” has run out or was ended. Sign in again, then start here.");
  expect(ownSignins(m.accounts)).toEqual([{ id: max, name: "Greta Max", state: "signed-out" }]);
});

/** A `claude` and a `codex` that only answer what LM asks before a study. */
function programs(o: { claude?: "in" | "out"; script?: string }) {
  const bin = join(temp(), "bin"); mkdirSync(bin);
  if (o.claude) writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1" = auth ] && { echo '{"loggedIn":${o.claude === "in"}${o.claude === "in" ? ',"email":"terminal@private.example"' : ""}}'; exit 0; }\n[ "$1" = --help ] && { echo "--json-schema --no-session-persistence --restricted"; exit 0; }\n${o.script ?? "exit 1"}\n`);
  if (o.claude) chmodSync(join(bin, "claude"), 0o755);
  return { bin, env: { PATH: bin + ":/usr/bin:/bin", HOME: bin } };
}
const OWN = [{ id: "signin-0123456789abcdef", name: "Greta Max", state: "ready" as const }, { id: "signin-fedcba9876543210", name: "Greta Pro", state: "signed-out" as const }];

test("what can be chosen: the Terminal login first, then each account in LM; nothing of Claude without Claude Code", async () => {
  const claude = async (o: Parameters<typeof programs>[0], own = OWN) => (await engineStates(programs(o).env, own)).filter((e) => e.id === "claude").map(({ state, account, signin }) => [state, account, signin]);
  const mine = [["ready", "Greta Max", OWN[0]!.id], ["signed-out", "Greta Pro", OWN[1]!.id]];
  expect(await claude({ claude: "in" })).toEqual([["ready", "terminal@private.example", undefined], ...mine]);
  expect(await claude({ claude: "out" })).toEqual(mine);
  expect(await claude({ claude: "out" }, [])).toEqual([["signed-out", undefined, undefined]]);
  expect(await claude({})).toEqual([["missing", undefined, undefined]]);
});

test("Claude Code gets the login through an open file without a name, and nothing it prints can carry it on", async () => {
  const folder = temp(), aside = join(temp(), "aside");
  // It writes down what anybody on this Mac could see of it, then prints its login as an error.
  const p = programs({ claude: "in", script: `echo "$@" > '${folder}/seen'; env >> '${folder}/seen'; ls -R '${folder}' "$CLAUDE_CONFIG_DIR" >> '${folder}/seen'\nlogin=$(cat <&3); [ -n "$login" ] && echo got >> '${folder}/seen'\necho "it broke with $login" >&2; exit 1` });
  const failed = await askEngine("claude", { folder, aside, prompt: "x", schema: {}, env: p.env, login: TOKEN }).then(() => "", (e: Error) => e.message);
  const seen = readFileSync(join(folder, "seen"), "utf8");
  expect(failed).toContain("Claude Code couldn't finish. It said: it broke with");
  for (const text of [failed, seen]) expect(text).not.toContain(TOKEN);
  expect([seen.trimEnd().endsWith("got"), seen.includes("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3"), seen.includes("CLAUDE_CONFIG_DIR=" + aside + "/claude"), existsSync(aside), readdirSync(folder)]).toEqual([true, true, true, false, ["seen"]]);
  // On the Terminal login it starts as before.
  await askEngine("claude", { folder, aside, prompt: "x", schema: {}, env: p.env }).catch(() => {});
  expect(readFileSync(join(folder, "seen"), "utf8")).not.toMatch(/FILE_DESCRIPTOR|CLAUDE_CONFIG_DIR=|got/);
});
