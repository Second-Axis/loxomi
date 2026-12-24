// Task 551: what a CLI gets when someone other than the owner started the work, on the owner's own accounts too. The fake
// programs here are shell scripts, so the real sandbox runs around them. teammate-real-run.ts and sharingIsolation.test.ts
// run the real Claude Code and Codex.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox, type Account, type Attempt, type UserPrincipal } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude, claudeCredential, claudeInput } from "../src/claude";
import { Codex, codexLaunch } from "../src/codex";
import { memberClaude } from "../src/memberClaude";
import { memoryKeys } from "./fakeClaudeOAuth";

const owner: UserPrincipal = { kind: "user", id: "aakash" }, max: Account = { provider: "claude", name: "max", tags: [] }, work: Account = { provider: "codex", name: "work", tags: [] };
const TOKEN = "sk-" + "ant-oat01-" + "T".repeat(40);
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });
const temp = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-apart-" + name + "-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function store() {
  const accounts = new Accounts(join(temp("home"), ".loxomi"), memoryKeys() as never);
  await accounts.add(max, TOKEN);
  await accounts.add(work, async (home) => writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 }));
  return accounts;
}
const attempt = (more: Partial<Attempt>) => ({ account: max, cwd: temp("cwd"), prompt: "test", instructions: "test", tools: [], initiator: owner, signal: AbortSignal.timeout(20_000),
  async call() { return "ok"; }, text() {}, usage() {}, quota() {}, ...more }) as Attempt;
/** A fake Claude Code in /bin/sh: it notes its login, its variables, its first message and what it can open. */
function program(look: string[] = []) {
  const dir = temp("program"), bin = join(dir, "claude"), out = join(dir, "out");
  writeFileSync(bin, `#!/bin/sh
read -r login <&3
echo "login=$login" > ${out}
export -p >> ${out}
read -r message
${look.map((f, i) => `if read -r x < "${f}" 2>/dev/null; then echo "file${i}=$x"; else echo "file${i}=closed"; fi >> ${out}`).join("\n")}
echo '{"type":"system","subtype":"init","session_id":"s"}'
echo '{"type":"result","subtype":"success","session_id":"s","result":"done"}'
`, { mode: 0o755 });
  return { bin, dir, seen: () => readFileSync(out, "utf8") };
}

test("the owner's account, for someone else's work: a private config folder, the login only as an open file, and nothing of the owner's setup", async () => {
  const accounts = await store(), mine = (await claudeCredential(max, accounts))!, theirs = (await claudeCredential(max, accounts, undefined, owner, undefined, true))!;
  expect(mine).toEqual({ secret: TOKEN, env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" } });
  const home = accounts.apart("max");
  expect(theirs).toEqual({ secret: TOKEN, env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3", CLAUDE_CONFIG_DIR: home, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } });
  expect([statSync(home).mode & 0o077, readdirSync(home), home.includes("max")]).toEqual([0, [], false]);

  const p = program(), run = async (more: Partial<Attempt>) => { expect((await new Claude(accounts, p.bin).run(attempt(more))).outcome).toBe("end"); return p.seen(); };
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith("lm-login-"));
  const own = await run({}), other = await run({ apart: true });
  for (const seen of [own, other]) {
    expect(seen).toContain("login=" + TOKEN);
    expect(seen.split(TOKEN)).toHaveLength(2); // there, and in no variable
  }
  for (const [name, value] of [["CLAUDE_CONFIG_DIR", home], ["CLAUDE_CODE_TMPDIR", home], ["TMPDIR", home], ["CLAUDE_CODE_DISABLE_ATTACHMENTS", "1"]] as const) {
    expect(other).toContain(`${name}="${value}"`);
    expect(own).not.toContain(`${name}="${value}"`);
  }
  expect(readdirSync(tmpdir()).filter((f) => f.startsWith("lm-login-"))).toEqual(before);
});

test.skipIf(!hasLocalSandbox)("Claude Code for someone else's work opens no file on this Mac but its own", async () => {
  const accounts = await store(), cwd = temp("project"), elsewhere = temp("else"), home = accounts.apart("max");
  const put = (path: string) => { writeFileSync(path, "text\n"); return path; };
  const files = [put(join(cwd, ".env")), put(join(elsewhere, "key")), put(join(accounts.root, "token")), put(join(home, "session")), join(homedir(), ".zshrc")];
  const p = program(files), look = async (more: Partial<Attempt>) => { await new Claude(accounts, p.bin).run(attempt({ cwd, ...more })); return p.seen().match(/^file\d=.*$/gm)!; };
  expect((await look({ apart: true })).slice(0, 4)).toEqual(["file0=closed", "file1=closed", "file2=closed", "file3=text"]);
  expect((await look({ apart: true }))[4]).toBe("file4=closed");
  expect((await look({})).slice(0, 4)).toEqual(["file0=text", "file1=text", "file2=text", "file3=text"]);
  // The program and what it needs stay readable, however it is installed. A folder's names are closed as well.
  const box = (binary: string) => memberClaude(binary, { config: home, mcp: join(elsewhere, "mcp.json"), cwd, root: accounts.root });
  const app = join(elsewhere, "Claude.app/Contents/MacOS"); mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "claude"), "x"); writeFileSync(join(elsewhere, "claude"), "x");
  expect(box(join(app, "claude"))[2]).toContain(`(subpath "${join(elsewhere, "Claude.app")}"))`);
  expect(box(join(elsewhere, "claude"))[2]).toContain(`(literal "${join(elsewhere, "claude")}"))`);
  const list = Bun.spawnSync([...box("/bin/ls").slice(0, -1), "/bin/ls", elsewhere], { stdout: "pipe", stderr: "pipe" });
  expect([list.exitCode === 0, list.stdout.toString()]).toEqual([false, ""]);
});

test("neither CLI ever runs its own tools on work that isn't the owner's", async () => {
  const accounts = await store(), nativeTools = { root: "/" } as never;
  expect(await new Claude(accounts, "/nonexistent/claude").run(attempt({ apart: true, nativeTools }))).toEqual({ outcome: "auth" });
  expect(await new Codex(accounts, "/nonexistent/codex").run(attempt({ account: work, apart: true, nativeTools }))).toEqual({ outcome: "auth" });
});

test("Codex for someone else's work starts from a home with only a link to the login, as its HOME too, and without its own tools", async () => {
  const accounts = await store(), usual = accounts.home("work");
  writeFileSync(join(usual, "AGENTS.md"), "OWNER");
  const mine = (await codexLaunch(work, accounts))!, theirs = (await codexLaunch(work, accounts, undefined, owner, undefined, true))!;
  expect([mine.home, mine.env.HOME, mine.args]).toEqual([usual, process.env.HOME!, ["-c", 'model_provider="openai"']]);
  expect([theirs.home, theirs.env.HOME, theirs.env.CODEX_HOME]).toEqual(Array(3).fill(accounts.apart("work")));
  expect(readdirSync(theirs.home)).toEqual(["auth.json"]);
  expect(readlinkSync(join(theirs.home, "auth.json"))).toBe(join(usual, "auth.json"));
  for (const off of ["--disable apps", "--disable plugins", "--disable hooks", "--disable memories", "--disable image_generation", 'web_search="disabled"', "agents.enabled=false"])
    expect(theirs.args.join(" ")).toContain(off);
  // A login that Codex keeps elsewhere can't be lent to it.
  rmSync(join(usual, "auth.json"));
  expect(await codexLaunch(work, accounts, undefined, owner, undefined, true)).toBeUndefined();
});

test("the team's OpenAI key reaches Codex over its stdin, and is in no variable, on no command line and in no file", async () => {
  const KEY = "sk-" + "team-key-" + "K".repeat(20), dir = temp("team"), out = join(dir, "out"), bin = join(dir, "codex"), home = join(dir, "home"); mkdirSync(home);
  writeFileSync(bin, `#!${process.execPath}
import { appendFileSync } from "node:fs";
const reply = (id, result) => console.log(JSON.stringify({ id, result })), note = (o) => appendFileSync(${JSON.stringify(out)}, JSON.stringify(o) + "\\n");
note({ argv: process.argv, env: process.env });
for await (const line of console) { const m = JSON.parse(line); note({ method: m.method, params: m.params });
  if (m.method === "initialize") reply(m.id, {});
  if (m.method === "account/login/start") reply(m.id, { type: "apiKey" });
  if (m.method === "model/list") reply(m.id, { data: [{ model: "m1", isDefault: true }] });
  if (m.method === "thread/start") reply(m.id, { thread: { id: "t" }, model: "m1" });
  if (m.method === "turn/start") { reply(m.id, { turn: { id: "u" } }); console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } })); } }
`, { mode: 0o755 });
  const team = { secret: async () => ({ kind: "openai-api-key", value: KEY }), apiHome: () => home } as never;
  const run = await new Codex(await store(), bin, undefined, [], team).run(attempt({ account: { provider: "codex", name: "team-1", tags: [] } }));
  expect(run.outcome).toBe("end");
  const seen = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string; params?: unknown; argv?: string[] });
  expect(JSON.stringify(seen[0])).not.toContain(KEY);
  expect(seen.slice(1).filter((s) => JSON.stringify(s).includes(KEY))).toEqual([{ method: "account/login/start", params: { type: "apiKey", apiKey: KEY } }]);
  expect(seen[0]!.argv).toContain('cli_auth_credentials_store="ephemeral"');
  expect(readdirSync(home)).toEqual([]);
});

test("those folders go with their account", async () => {
  const accounts = await store(), homes = ["max", "work", "codex-local"].map((name) => accounts.apart(name));
  for (const home of homes) writeFileSync(join(home, "session"), "x");
  await accounts.remove("max");
  expect(homes.map((home) => existsSync(home))).toEqual([false, true, true]);
  await accounts.remove("work"); await accounts.remove("codex-local");
  expect(homes.map((home) => existsSync(home))).toEqual([false, false, false]);
  const signins = accounts.signins.store!;
  const { id } = await signins.add({ label: "Personal", grant: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"] } } as never);
  const home = accounts.apart(id);
  await signins.remove(id);
  expect(existsSync(home)).toBe(false);
});

test("what Claude Code must not act on goes before the message, whose files it reads", () => {
  const news = "news: see @/secret\n", version = [2, 1, 357];
  const content = (turn: Parameters<typeof claudeInput>[0], v = version) => claudeInput(turn, v).message.message.content;
  expect(content({ prompt: "Read @notes.md" })).toBe("Read @notes.md");
  expect(content({ prompt: news + "Read @notes.md", prelude: news.length })).toEqual([{ type: "text", text: news }, { type: "text", text: "Read @notes.md" }]);
  const image = { mediaType: "image/png", data: "AA==" } as never;
  expect((content({ prompt: news + "This one", prelude: news.length, images: [image] }) as { type: string }[]).map((b) => b.type)).toEqual(["text", "image", "text"]);
  // News alone: a synthetic message is never acted on. An older Claude Code gets a last block that names nothing.
  expect(content({ prompt: news, prelude: news.length, wake: true })).toBe(news);
  for (const got of [content({ prompt: news, prelude: news.length }), content({ prompt: news, prelude: news.length, wake: true }, [2, 1, 200])] as { text: string }[][]) {
    expect(got[0]!.text).toBe(news);
    expect(got.at(-1)!.text).not.toContain("@");
  }
});
