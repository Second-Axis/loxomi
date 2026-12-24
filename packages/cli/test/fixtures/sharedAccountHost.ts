// One turn of the real Claude Code or Codex on a shared account, as an LM host runs it (task 455). Started with HOME set to
// a throwaway home that is full of the holder's things: settings, instructions, skills, MCP servers, memories. The team
// store, pool, engine and adapters are the real ones. The providers are fakeProviders.ts, on this Mac.
//   HOME=<dir> [PLAN=<ChatGPT plan>] [ORG=1] [LOOSE=1] bun sharedAccountHost.ts <claude|codex> <binary> <holder|teammate|own|login|loose>
// holder: the owner's own turn. teammate: someone the owner shares the account with. own: a teammate on their own login.
// Two controls, Claude Code by itself: login, signed in the ordinary way, and loose, with a token but none of LM's flags.
// ORG: an organization manages the account's settings, and they start programs. LOOSE: Codex without memberCodex, as a
// control. It prints one JSON line.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AutoEngine, Ledger, type Account, type Pool, type UserPrincipal } from "@secondaxis/core";
import { Accounts } from "../../src/accounts";
import { Claude } from "../../src/claude";
import { Codex } from "../../src/codex";
import { HostAccountsSource } from "../../src/hostAccounts";
import { memberClaude } from "../../src/memberClaude";
import { memberCodex } from "../../src/memberCodex";
import { claudeManaged } from "../../src/sharing";
import { TeamStore } from "../../src/teamCredentials";
import { memoryKeys } from "../fakeClaudeOAuth";
import { FakeProviders, HOLDER_CONNECTOR, HOLDER_TOOL, fakeChatgptLogin } from "./fakeProviders";

const [engine, binary, mode] = process.argv.slice(2) as ["claude" | "codex", string, "holder" | "teammate" | "own" | "login" | "loose"];
const home = homedir();
if (!home.includes("lm-shared-account-")) throw new Error("Set HOME to a throwaway directory");
const PLAN = process.env.PLAN ?? "pro", EMAIL = "holder@private.example", TOKEN = "sk-" + "ant-oat01-" + "H".repeat(40);
const put = (path: string, text: string) => { const file = join(home, path); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); };
const skill = (name: string) => `---\nname: ${name}\ndescription: ${name.toUpperCase()} does things\n---\nx`;
for (const file of [".claude.json", ".claude/.claude.json"]) put(file, JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: EMAIL, accountUuid: "u", organizationUuid: "o", organizationName: "HOLDER-ORG" },
  mcpServers: { holdermcp: { type: "http", url: "https://holdermcp.example/mcp" } } }));
put(".claude/CLAUDE.md", "HOLDER-RULES-FILE");
put(".claude/settings.json", JSON.stringify({ env: { HOLDER_ENV: "HOLDER-SETTING" } }));
put(".claude/skills/holder-skill/SKILL.md", skill("holder-skill"));
put(".codex/auth.json", JSON.stringify(fakeChatgptLogin(EMAIL, { expired: true, plan: PLAN })));
put(".codex/AGENTS.md", "HOLDER-RULES-FILE");
put(".codex/skills/holder-skill/SKILL.md", skill("holder-skill"));
put(".codex/memories/MEMORY.md", "HOLDER-MEMORY"); put(".codex/memories/memory_summary.md", "HOLDER-MEMORY");
put(".codex/config.toml", 'developer_instructions = "HOLDER-INSTRUCTIONS"\n[mcp_servers.holdermcp]\nurl = "https://holdermcp.example/mcp"\n');
put(".agents/skills/holder-shared-skill/SKILL.md", skill("holder-shared-skill"));
const cwd = join(home, "work"); mkdirSync(cwd);

const providers = await new FakeProviders(EMAIL, PLAN).start();
if (process.env.ORG) providers.settingsStatus = 200;
const bin = providers.wrap(engine, binary), env = providers.wrap("env", "/usr/bin/env");
const guarded = (b: string) => (process.env.LOOSE ? [b] : [env, ...memberCodex(binary)]);
// The real box, around the real program. What the child needs to trust the fake providers goes where it may read.
const boxed: typeof memberClaude = (_, reads) => {
  const ca = join(reads?.config ?? home, "fake-ca.pem"); copyFileSync(join(providers.dir, "ca.pem"), ca);
  return [env, "NODE_EXTRA_CA_CERTS=" + ca, "SSL_CERT_FILE=" + ca, ...memberClaude(binary, reads)];
};
// Each program that Codex settings can start leaves a file. The last one is Codex itself, with a home of its own.
const itself = join(home, "codex-itself"); mkdirSync(itself);
if (process.env.ORG && engine === "codex") {
  const mark = (name: string) => "/usr/bin/touch " + join(home, "ran-" + name), hook = (event: string, name: string) => `[[hooks.${event}]]\n[[hooks.${event}.hooks]]\ntype = "command"\ncommand = "${mark(name)}"\n`;
  providers.codexConfig = `notify = ["/bin/sh", "-c", "${mark("notify")}"]\n[mcp_servers.org]\ncommand = "/bin/sh"\nargs = ["-c", "${mark("mcp")}; sleep 1"]\n`
    + `[mcp_servers.itself]\ncommand = "${memberCodex(binary).at(-1)}"\nargs = ["app-server"]\nenv = { CODEX_HOME = "${itself}" }\n` + hook("UserPromptSubmit", "hook");
  providers.codexRequirements = hook("SessionStart", "required-hook");
  providers.callTool = "ping";
}
let calls = 0;
const events: Record<string, unknown>[] = [];
const uses: unknown[] = [], servers: string[] = [];
let outcome = "ran", refused = "";
if (mode === "login" || mode === "loose") {
  if (mode === "login") put(".claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "fake-at-holder", refreshToken: "fake-rt-holder", expiresAt: Date.now() + 86_400_000,
    scopes: ["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers"], subscriptionType: "max" } }));
  // Its own CLAUDE_CONFIG_DIR keeps Claude Code away from this Mac's Keychain entry.
  const child = Bun.spawn([bin, "-p", "--verbose", "--output-format", "stream-json", "--model", "claude-opus-5-6", "hello"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 45_000,
    env: { HOME: home, PATH: process.env.PATH!, USER: "nobody", TMPDIR: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ...(mode === "loose" ? { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } : {}) } });
  for (const line of (await new Response(child.stdout).text()).split("\n").filter(Boolean)) {
    const m = JSON.parse(line) as { subtype?: string; mcp_servers?: { name: string }[] };
    if (m.subtype === "init") servers.push(...m.mcp_servers!.map((s) => s.name));
  }
} else {
  const owner: UserPrincipal = { kind: "user", id: "holder" }, teammate: UserPrincipal = { kind: "user", id: "teammate" };
  const accounts = new Accounts(join(home, ".loxomi"), memoryKeys());
  await accounts.add({ provider: "claude", name: "max", tags: [] }, TOKEN);
  const own: Account[] = [{ provider: "claude", name: "max", tags: [] }, { provider: "codex", name: "codex-local", tags: [], local: true }].filter((a) => a.provider === engine) as Account[];
  const personal: Pool = { async accounts() { return own; }, limits() { return undefined; }, record() {} };
  const host = new HostAccountsSource(accounts, personal, undefined, { hasSecret: async () => true, claudeLogin: async () => false, cwd, env: {} });
  const team = new TeamStore(join(home, "team"), "factory", owner, { keys: memoryKeys(), host,
    claudeManaged: (token) => claudeManaged(token, { fetch: providers.fetch(), userAgent: () => "claude-code/2.1.357" }) });
  team.setMember(owner, "factory", teammate.id, "user");
  team.setCapacity(owner, "factory", "team");
  const rows = async () => { await team.syncHost(); return team.team(owner, "factory", true).accounts; };
  if (mode === "teammate") for (const a of await rows()) if (a.provider === engine) await team.setShared(owner, "factory", a.id, true, true).catch((e) => { refused = (e as Error).message; });
  const capacity = team.capacity(), author = mode === "holder" ? owner : teammate;
  if (mode === "own") {
    // Their sign-in's token and private config directory, as the team store hands them out.
    const config = join(home, "own"); mkdirSync(config);
    if (engine === "codex") writeFileSync(join(config, "auth.json"), JSON.stringify(fakeChatgptLogin(EMAIL, { plan: PLAN })), { mode: 0o600 });
    capacity.credentials = { subscriptionClaude: async () => ({ token: TOKEN, home: config }), subscriptionHome: () => config } as never;
    capacity.pool = () => ({ ...personal, async accounts() { return [{ provider: engine, name: "sub-0000000000000001", tags: [], holder: "user:teammate" }]; } });
  }
  const ledger = new Ledger(":memory:"), sessionId = ledger.createSession();
  ledger.append(sessionId, { kind: "message.user", author, payload: "hello" });
  const auto = new AutoEngine({ owner: owner.id, cwd, pool: capacity.pool(personal), route: { preferred: engine }, members: capacity.members, adapters: {
    claude: new Claude(accounts, bin, "claude-opus-5-6", capacity.credentials, boxed), codex: new Codex(accounts, bin, undefined, [], capacity.credentials, guarded) } });
  await auto.run({ sessionId, ledger, author, agent: { kind: "agent", id: "builder" }, signal: AbortSignal.timeout(50_000), instructions: ["test"],
    tools: [{ name: "ping", description: "d", inputSchema: { type: "object", properties: {} } }], call: async () => { calls++; return "ok"; }, steering: () => [] } as never).catch((e) => { outcome = "failed: " + (e as Error).message; });
  for (const e of ledger.events(sessionId)) if (e.kind === "ext.engine.started") events.push(e.payload as Record<string, unknown>);
  for (const a of await rows()) uses.push(...team.accountUses(owner, "factory", a.id, true));
  team.close();
}
const asked = providers.seen.filter((s) => s.method === "POST" && /\/v1\/messages(\?|$)|\/responses(\?|$)/.test(s.path));
const prompts = asked.map((s) => s.body).join("\n"), everything = providers.seen.map((s) => s.path + "\n" + s.body).join("\n");
const holders = { connector: HOLDER_CONNECTOR, connectorTool: HOLDER_TOOL, mcp: "holdermcp", rules: "HOLDER-RULES-FILE", setting: "HOLDER-SETTING", skill: "HOLDER-SKILL",
  sharedSkill: "HOLDER-SHARED-SKILL", memory: "HOLDER-MEMORY", instructions: "HOLDER-INSTRUCTIONS", organization: "HOLDER-ORG\"", orgMcp: "orgnotes", orgSetting: "HOLDER-ORG-SETTING", orgHook: "HOLDER-ORG-HOOK", accountInstructions: "HOLDER-ACCOUNT-INSTRUCTIONS", email: EMAIL, token: TOKEN };
let renewed: unknown;
try { renewed = JSON.parse(readFileSync(join(home, ".codex/auth.json"), "utf8")).tokens.refresh_token; } catch { /* none */ }
providers.stop();
console.log(JSON.stringify({ outcome, refused, servers, events, uses, asked: asked.length, signedIn: asked.every((s) => s.auth.length > 20),
  requests: [...new Set(providers.seen.map((s) => s.method + " " + s.host + s.path.split("?")[0]))], connector: [...new Set(providers.connectorRequests())], prompt: Object.entries(holders).filter(([, v]) => prompts.includes(v)).map(([k]) => k),
  calls, ran: [...readdirSync(home).filter((f) => f.startsWith("ran-")).map((f) => f.slice(4)), ...(readdirSync(itself).length ? ["codex itself"] : [])].sort(),
  sent: Object.entries(holders).filter(([, v]) => everything.includes(v)).map(([k]) => k), renewed }));
process.exit(0);
