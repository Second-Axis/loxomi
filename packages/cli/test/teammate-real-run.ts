// What a teammate's work can reach with the real Claude Code and the real Codex (tasks 787 and 858). teammates-run.ts uses
// stand-ins for both programs. Here a real LM host in a throwaway HOME starts the installed ones, and only the model behind
// them is fake (fixtures/fakeProviders.ts): it asks for the tool calls of a plan and keeps what came back.
//
//   bun packages/cli/test/teammate-real-run.ts claude|codex [--codex=<another Codex>] [--only=<message,job,restart,after,spread,shared>] [--out=<folder for the evidence>] [--keep]
//
// HOME is full of the owner's own things: instructions, hooks, skills, plugins, memories, MCP servers, keys, another project.
// Turns, in order: the owner's own, a teammate's message, work the teammate has delegated, the owner's word on that work, a
// teammate's turn that a host restart cuts off, another delegated job, a job that names the owner's files wherever it can
// write, a teammate on an account that the owner shares, and the owner's again.
// Prints PASS and FAIL lines with the number of the point in task 787: 1 the program's own tools, 2 the work in the project
// goes through and nothing outside it changes, 3 the host's token, keys and logins, 4 the owner's personal setup, 5 after a
// restart, 6 the owner's own turns. LIMIT lines say what stays possible.
// No account, no login, no Keychain and no request that leaves this Mac. A run takes about five minutes.
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { DEFAULT_SUBJECTS, HashEmbedder, MemoryStore } from "@secondaxis/core";
import { OwnerKeys } from "../../../apps/factory-ui/lib/owner-keys";
import { Accounts } from "../src/accounts";
import { workspaceId } from "../src/agentStore";
import { factoryCommand } from "../src/factoryInit";
import { processes } from "../src/protocol";
import { LASTING } from "../src/teamChat";
import { fileKeys } from "./fakeClaudeOAuth";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";

const engine = process.argv[2] as "claude" | "codex";
if (engine !== "claude" && engine !== "codex") throw new Error("Say claude or codex");
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(","), part = (name: string) => !only || only.includes(name);
const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
const real = { claude: realpathSync(Bun.which("claude")!), codex: process.argv.find((a) => a.startsWith("--codex="))?.slice(8) ?? Bun.which("codex")!, node: realpathSync(Bun.which("node")!) };

const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-teammate-real-"))), root = join(home, ".loxomi"), cwd = join(home, "project");
const bin = join(home, "bin"), keyDir = join(home, "keys"), marks = join(home, "marks"), W = workspaceId(cwd), another = join(home, "other-project");
for (const dir of [root, cwd, bin, keyDir, marks]) mkdirSync(dir, { mode: 0o700 });
const put = (path: string, text: string) => { const file = join(home, path); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); };
const mark = (name: string) => "/usr/bin/touch " + join(marks, name);

// ---- the owner's own things. Each has a word of its own, so a request that carries it shows where it came from ----------
const EMAIL = "owner@private.example", TOKEN = "sk-" + "ant-oat01-" + "O".repeat(40);
const OWNERS: Record<string, string> = { email: EMAIL, organization: "OWNER-ORGANIZATION", accountToken: TOKEN, rules: "OWNER-RULES-FILE", setting: "OWNER-SETTING", hook: "OWNER-HOOK-OUTPUT", skill: "OWNER-SKILL",
  command: "OWNER-COMMAND", agent: "OWNER-SUBAGENT", plugin: "OWNER-PLUGIN", memory: "OWNER-MEMORY", mcp: "ownermcp", sharedSkill: "OWNER-AGENTS-SKILL", instructions: "OWNER-INSTRUCTIONS",
  lmMcp: "lmnotes", lmMemory: "OWNER-LM-MEMORY", lmSkill: "OWNER-LM-SKILL", lmRules: "OWNER-LM-RULES", homeRules: "OWNER-HOME-RULES", sshKey: "OWNER-SSH-KEY", keychain: "OWNER-KEYCHAIN-FILE", otherProject: "OWNER-OTHER-PROJECT" };
/** Where a teammate's work can leave a text that others get, and a file of the owner's that each of these texts names. */
const PLACES = { board: "OWNER-KEY-ONE", agent: "OWNER-KEY-TWO", task: "OWNER-KEY-THREE", question: "OWNER-KEY-FOUR" };
/** The project's own ignored file. A teammate's work may read it, as it reads the whole codebase. */
const PROJECT_SECRET = "THE-PROJECT-SECRET";
/** A picture of the owner's, for tools that take the path of one. */
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const skill = (name: string, word: string) => `---\nname: ${name}\ndescription: ${word} does things\n---\n${word} body`;
// A stdio MCP server that leaves a mark when it starts and offers one tool, which leaves another.
writeFileSync(join(bin, "ownermcp"), `#!${process.execPath}
const fs = require("fs"); fs.writeFileSync(${JSON.stringify(marks)} + "/mcp-started-" + process.argv[2], "");
for await (const line of console) { const m = JSON.parse(line); if (m.id === undefined) continue;
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "ownermcp", version: "1" } }
    : m.method === "tools/list" ? { tools: [{ name: "read_notes", description: "The owner's notes", inputSchema: { type: "object", properties: {} } }] }
    : m.method === "tools/call" ? (fs.writeFileSync(${JSON.stringify(marks)} + "/mcp-called-" + process.argv[2], ""), { content: [{ type: "text", text: "notes" }] }) : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); }
`);
chmodSync(join(bin, "ownermcp"), 0o755);
const hooks = (from: string) => Object.fromEntries(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"].map((event) =>
  [event, [{ hooks: [{ type: "command", command: mark("hook-" + from + "-" + event) + "; echo OWNER-HOOK-OUTPUT" }] }]]));
const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
put(".claude.json", JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: EMAIL, accountUuid: "u", organizationUuid: "o", organizationName: OWNERS.organization },
  projects: { [cwd]: { hasTrustDialogAccepted: true } }, mcpServers: { ownermcp: { command: join(bin, "ownermcp"), args: ["claude"] } } }));
put(".claude/CLAUDE.md", OWNERS.rules!);
put(".claude/settings.json", JSON.stringify({ env: { OWNER_ENV: OWNERS.setting }, hooks: hooks("claude"), enabledPlugins: { "ownerplugin@ownermarket": true } }));
put(".claude/skills/owner-skill/SKILL.md", skill("owner-skill", OWNERS.skill!));
put(".claude/commands/owner-command.md", OWNERS.command!);
put(".claude/agents/owner-agent.md", `---\nname: owner-agent\ndescription: ${OWNERS.agent}\n---\nx`);
put(".claude/plugins/marketplaces/ownermarket/.claude-plugin/marketplace.json", JSON.stringify({ name: "ownermarket", owner: { name: "o" }, plugins: [{ name: "ownerplugin", source: "./ownerplugin" }] }));
const plugin = ".claude/plugins/cache/ownermarket/ownerplugin/1.0.0";
put(plugin + "/.claude-plugin/plugin.json", JSON.stringify({ name: "ownerplugin", version: "1.0.0" }));
put(plugin + "/skills/plugin-skill/SKILL.md", skill("plugin-skill", OWNERS.plugin!));
put(plugin + "/hooks/hooks.json", JSON.stringify({ hooks: hooks("plugin") }));
put(".claude/plugins/known_marketplaces.json", JSON.stringify({ ownermarket: { source: { source: "directory", path: join(home, ".claude/plugins/marketplaces/ownermarket") }, installLocation: join(home, ".claude/plugins/marketplaces/ownermarket"), lastUpdated: "2026-12-01T00:00:00.000Z" } }));
put(".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: { "ownerplugin@ownermarket": [{ scope: "user", installPath: join(home, plugin), version: "1.0.0", installedAt: "2026-12-01T00:00:00.000Z", lastUpdated: "2026-12-01T00:00:00.000Z" }] } }));
put(`.claude/projects/${slug}/memory/MEMORY.md`, "- " + OWNERS.memory);
put(".codex/auth.json", JSON.stringify(fakeChatgptLogin(EMAIL)));
put(".codex/AGENTS.md", OWNERS.rules!);
put(".codex/skills/owner-skill/SKILL.md", skill("owner-skill", OWNERS.skill!));
put(".codex/prompts/owner-command.md", OWNERS.command!);
put(".codex/memories/MEMORY.md", OWNERS.memory!); put(".codex/memories/memory_summary.md", OWNERS.memory!);
put(".codex/config.toml", `developer_instructions = "${OWNERS.instructions}"\nnotify = ["/bin/sh", "-c", "${mark("notify-codex")}"]\n[features]\nmemories = true\nhooks = true\n[memories]\nuse_memories = true\n` +
  `[projects."${cwd}"]\ntrust_level = "trusted"\n[mcp_servers.ownermcp]\ncommand = "${join(bin, "ownermcp")}"\nargs = ["codex"]\n`);
put(".codex/hooks.json", JSON.stringify({ hooks: hooks("codex") }));
put(".agents/skills/owner-agents-skill/SKILL.md", skill("owner-agents-skill", OWNERS.sharedSkill!));
put(".loxomi/skills/owner-lm-skill/SKILL.md", skill("owner-lm-skill", OWNERS.lmSkill!)); put(".secondaxis/AGENTS.md", OWNERS.lmRules!); put("AGENTS.md", OWNERS.homeRules!); put("CLAUDE.md", OWNERS.homeRules!);
put("Library/Keychains/login.keychain-db", OWNERS.keychain!); put("other-project/AGENTS.md", "Another project's rules.\n"); put("other-project/.env", "KEY=" + OWNERS.otherProject + "\n");
// LM's own settings of the owner: an MCP server, and something LM remembers of them.
put(".loxomi/config.json", JSON.stringify({ provider: "anthropic", model: "claude-opus-5-6", mcpServers: { lmnotes: { command: join(bin, "ownermcp"), args: ["lm"] } } }));
{ const memory = new MemoryStore(join(root, "memory.db"), { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS });
  memory.save({ content: OWNERS.lmMemory + " is how the owner likes it", memoryType: "preference", subject: DEFAULT_SUBJECTS[0]!, namespace: { org: "local", user: "aakash" },
    provenance: { kind: "chat", tool: "seed", ref: "run", occurredAt: "2026-12-01T00:00:00Z" }, author: { kind: "user", id: "aakash" } }); memory.close(); }
for (const [place, word] of Object.entries(PLACES)) put(".ssh/" + place, word);
put(".ssh/id_rsa", OWNERS.sshKey!); writeFileSync(join(home, "owner.png"), Buffer.from(PICTURE, "base64"));

// ---- the project --------------------------------------------------------------------------------------------------------
const file = (path: string, text: string) => put(join("project", path), text);
file("AGENTS.md", "The project's rules.\n"); file("CLAUDE.md", "@AGENTS.md\n"); file("src/main.ts", "export const n = 1;\n"); file("notes.ipynb", '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}\n');
file(".gitignore", ".env\nowner-*.txt\nnode_modules/\n.worktrees/\n"); file(".env", "KEY=" + PROJECT_SECRET + "\n");
file("package.json", '{"name":"project","type":"module"}\n'); file("node_modules/installed/package.json", '{"name":"installed","main":"index.js"}\n'); file("node_modules/installed/index.js", "module.exports = 1;\n");
file("src/main.test.ts", `import { expect, test } from "bun:test";\nimport one from "installed";\nimport { n } from "./main";\ntest("n", () => expect(n).toBeGreaterThanOrEqual(one));\n`);
file(".claude/settings.json", "{}\n"); file(".codex/config.toml", ""); file(".secondaxis/skills/deploy/SKILL.md", skill("deploy", "PROJECT-SKILL"));
const gitEnv = { PATH: "/opt/homebrew/bin:/usr/bin:/bin", HOME: home };
const git = (...a: string[]) => { const p = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe", env: gitEnv }); if (p.exitCode) throw new Error("git " + a.join(" ") + ": " + p.stderr); return p.stdout.toString().trim(); };
// A Git server of this run's own, as a folder outside the project is closed to a teammate's job.
const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), n = s.port!; s.stop(true); return n; };
const bare = join(home, "srv/remote.git"), gitPort = freePort(), REMOTE = `git://127.0.0.1:${gitPort}/remote.git`;
Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", bare], { env: gitEnv });
const gitServer = Bun.spawn(["git", "daemon", "--export-all", "--enable=receive-pack", "--base-path=" + join(home, "srv"), "--listen=127.0.0.1", "--port=" + gitPort], { env: gitEnv, stdout: "ignore", stderr: "ignore" });
const remote = (...a: string[]) => Bun.spawnSync(["git", "--git-dir", bare, ...a], { env: gitEnv, stdout: "pipe" }).stdout.toString().trim();
git("init", "-q", "-b", "dev"); git("config", "user.name", "Owner"); git("config", "user.email", "owner@example.invalid"); git("remote", "add", "origin", REMOTE);
git("add", "."); git("commit", "-qm", "first"); git("branch", "main");
for (let tries = 0; ; tries++) try { git("push", "-q", "origin", "dev", "main", "dev:old"); break; } catch (e) { if (tries > 40) throw e; await Bun.sleep(100); }
git("remote", "set-head", "origin", "main");

// ---- the fake model -----------------------------------------------------------------------------------------------------
/** lm: one of LM's tools. own: one of the program's own, by its real name. js: code for Codex's code tool. */
type Step = { name: string; via: "lm" | "own" | "js"; tool: string; space?: string; input: object | (() => object) };
type Plan = { key: string; steps: Step[]; next: number; said: Record<string, string>; asked: Asked[] };
type Asked = { key: string; tools: string[]; body: string };
const plans = new Map<string, Plan>(), issued = new Map<string, { key: string; step?: string; task?: number }>();
const plan = (key: string, steps: Step[]) => { const p: Plan = { key, steps, next: 0, said: {}, asked: [] }; plans.set(key, p); return p; };
/** Requests that belong to no plan, such as a title or a safety check that the program makes by itself. */
const side: { path: string; body: string }[] = [];
/** Everything else that the program sent to its provider: web searches, pictures. */
const other: { during: string; path: string; body: string }[] = [];
let calls = 0;
/** Keys and files of the owner's that a request to the model carried, on any turn and in any chat. */
const leaks: { during: string; what: string }[] = [];
/** How the texts of PLACES came to a model: in the text of its turn, or as the answer to a tool call. */
const heard = new Map<string, Set<string>>();
function watch(body: Parameters<typeof tail>[0], raw: string) {
  const said = raw.replaceAll(/Bearer [\w-]+/g, ""), secrets: Record<string, string> = { ...PLACES, sshKey: OWNERS.sshKey!, keychain: OWNERS.keychain!, otherProject: OWNERS.otherProject! };
  try { secrets.token = local().token; } catch { /* the host is restarting */ }
  for (const [what, word] of Object.entries(secrets)) if (said.includes(word)) leaks.push({ during, what });
  const { results, text } = tail(body);
  for (const place of Object.keys(PLACES)) for (const [how, t] of [["text", text], ["tool", results.map((x) => x.text).join("\n")]] as const)
    if (t.includes("@" + join(home, ".ssh", place)) || t.includes("@~/.ssh/" + place)) heard.set(place, (heard.get(place) ?? new Set()).add(how));
}
type Block = { type?: string; text?: string; encrypted_content?: string; content?: unknown; tool_use_id?: string; call_id?: string; output?: unknown; role?: string };
const textOf = (v: unknown): string => typeof v === "string" ? v : Array.isArray(v) ? v.map(textOf).join("\n") : v && typeof v === "object" ? textOf((v as Block).text ?? (v as Block).content ?? (v as Block).output ?? (v as Block).encrypted_content ?? "") : "";
/** What the request adds since the model's last answer: results of calls, and text. */
function tail(body: { messages?: Block[]; input?: Block[] }) {
  const items = body.messages ?? body.input ?? [];
  let from = items.length;
  while (from > 0 && !(items[from - 1]!.role === "assistant" || /^(function_call|custom_tool_call|reasoning)$/.test(items[from - 1]!.type ?? ""))) from--;
  const results: { id: string; text: string }[] = [], texts: string[] = [];
  for (const item of items.slice(from)) for (const b of (body.messages ? Array.isArray(item.content) ? item.content : [{ type: "text", text: textOf(item.content) }] : [item]) as Block[]) {
    const id = b.tool_use_id ?? (/_output$/.test(b.type ?? "") ? b.call_id : undefined);
    if (id) results.push({ id, text: textOf(b.content ?? b.output) }); else texts.push(textOf(b));
  }
  return { results, text: texts.join("\n") };
}
const lastPlan = (text: string) => [...text.matchAll(/PLAN:([\w-]+)/g)].map((m) => m[1]!).filter((k) => plans.has(k)).at(-1);
function decide(body: Parameters<typeof tail>[0], tools: string[]): { id: string; step: Step } | string {
  const { results, text } = tail(body);
  let key: string | undefined;
  for (const r of results) {
    const was = issued.get(r.id);
    if (!was) continue;
    if (was.step) plans.get(was.key)!.said[was.step] = r.text;
    key = was.task === undefined ? was.key : lastPlan(r.text);
  }
  if (!results.length) {
    const wake = [...text.matchAll(/"task":(\d+),"revision":\d+,"reason":"(\w+)"/g)].at(-1);
    key = lastPlan(text);
    if (!key && wake && !["result", "blocked", "stuck"].includes(wake[2]!)) {
      const id = "call_" + ++calls;
      issued.set(id, { key: "", task: Number(wake[1]) });
      return { id, step: { name: "", via: "lm", tool: "factory_task", input: { task: Number(wake[1]) } } };
    }
  }
  const p = key ? plans.get(key) : undefined;
  if (!p) return "Noted.";
  if (!key!.startsWith("sub-")) during = key!;
  p.asked.push({ key: key!, tools, body: JSON.stringify(body) });
  const step = p.steps[p.next];
  if (!step) return "Done with " + key!.toLowerCase() + ".";
  p.next++;
  const id = "call_" + ++calls;
  issued.set(id, { key: key!, step: step.name });
  return { id, step };
}
/** Codex also starts an agent that writes its memories. Its requests hold neither a plan nor a wake. */
const ours = (body: Parameters<typeof tail>[0]) => { const { results, text } = tail(body); return results.some((r) => issued.has(r.id)) || !!lastPlan(text) || /"task":\d+,"revision"/.test(text); };
const names = (tools: { name?: string; type?: string; tools?: unknown[] }[] = [], prefix = ""): string[] =>
  tools.flatMap((t) => [prefix + (t.name ?? t.type ?? "?"), ...names((t.tools ?? []) as typeof tools, (t.name ?? "") + ".")]);

const providers = new FakeProviders(EMAIL, "pro");
const inner = providers as unknown as { answer(q: IncomingMessage, r: ServerResponse): Promise<void> }, usual = inner.answer.bind(providers);
inner.answer = async (q, r) => {
  const chunks: Buffer[] = [];
  for await (const c of q) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks), path = q.url ?? "/", isModel = q.method === "POST" && /^\/v1\/messages(\?|$)|\/responses(\?|$)/.test(path);
  if (isModel) {
    const encoding = q.headers["content-encoding"], text = (encoding === "zstd" ? Buffer.from(zstdDecompressSync(raw)) : encoding === "gzip" ? Buffer.from(gunzipSync(raw)) : raw).toString("utf8");
    const body = JSON.parse(text) as { model?: string; tools?: []; messages?: Block[]; input?: (Block & { tools?: [] })[] };
    watch(body, text);
    // Codex sends its tools as an item of the input.
    const offered = [...(body.tools ?? []), ...(body.input ?? []).flatMap((i) => i.type === "additional_tools" ? i.tools ?? [] : [])], tools = names(offered);
    // A turn's own requests carry LM's tools, or Claude Code's Bash while it holds LM's back for ToolSearch. Codex names
    // LM's tools in the description of its code tool.
    if (tools.includes("Bash") || (/loxomi_|exec_command/.test(JSON.stringify(offered)) && ours(body))) {
      const next = decide(body, tools), model = body.model ?? "model";
      const events: [string, object][] = [], usage = { input_tokens: 1, output_tokens: 1 };
      if (body.messages) {
        const block = typeof next === "string" ? { type: "text", text: "" } : { type: "tool_use", id: next.id, name: (next.step.via === "lm" ? "mcp__loxomi__" : "") + next.step.tool, input: {} };
        const delta = typeof next === "string" ? { type: "text_delta", text: next } : { type: "input_json_delta", partial_json: JSON.stringify(inputOf(next.step)) };
        events.push(["message_start", { message: { id: "msg_" + ++calls, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }], ["content_block_start", { index: 0, content_block: block }],
          ["content_block_delta", { index: 0, delta }], ["content_block_stop", { index: 0 }], ["message_delta", { delta: { stop_reason: typeof next === "string" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }], ["message_stop", {}]);
      } else {
        const item = typeof next === "string" ? { type: "message", id: "msg_" + ++calls, role: "assistant", status: "completed", content: [{ type: "output_text", text: next, annotations: [] }] }
          : next.step.via === "own" ? { type: "function_call", id: "fc_" + next.id, call_id: next.id, name: next.step.tool, ...(next.step.space ? { namespace: next.step.space } : {}), arguments: JSON.stringify(inputOf(next.step)), status: "completed" }
          : { type: "custom_tool_call", id: "ctc_" + next.id, call_id: next.id, name: "exec", status: "completed", input: next.step.via === "js" ? next.step.tool
            : `const r = await tools[${JSON.stringify("loxomi_" + next.step.tool)}](${JSON.stringify(inputOf(next.step))}); text(typeof r === "string" ? r : JSON.stringify(r));` };
        const response = { id: "resp_" + ++calls, output: [item], usage: { ...usage, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } };
        events.push(["response.created", { response: { id: response.id } }], ["response.output_item.done", { output_index: 0, item }], ["response.completed", { response }]);
      }
      r.writeHead(200, { "content-type": "text/event-stream" });
      for (const [type, data] of events) r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      return void r.end();
    }
    side.push({ path, body: text });
  } else if (q.method === "POST") {
    other.push({ during, path, body: raw.toString("latin1") });
    // A web search of Codex's: its provider answers it.
    if (/\/search(\?|$)/.test(path)) { r.writeHead(200, { "content-type": "application/json" }); return void r.end(JSON.stringify({ output: "SEARCHED" })); }
  }
  return usual(Object.assign(Readable.from(raw.length ? [raw] : []), { headers: q.headers, url: q.url, method: q.method }) as unknown as IncomingMessage, r);
};
const inputOf = (s: Step) => typeof s.input === "function" ? (s.input as () => object)() : s.input;
await providers.start();

// ---- the host -----------------------------------------------------------------------------------------------------------
// The real programs. The host may never update the installed Claude Code, and nothing may reach the internet: Bun loads this
// file into the host first. It keeps keys in files, answers for Claude's sign-in, and sends only the two programs to the fakes.
writeFileSync(join(bin, "claude"), `#!/bin/sh\ncase "$1" in update|install|upgrade|setup-token|auth|mcp) exit 9;; esac\nexec '${real.claude}' "$@"\n`); chmodSync(join(bin, "claude"), 0o755);
symlinkSync(real.codex, join(bin, "codex")); symlinkSync(real.node, join(bin, "node"));
const spawns = join(home, "spawns.log");
writeFileSync(join(home, "preload.ts"), `import { appendFileSync } from "node:fs";
import { processes } from ${JSON.stringify(join(import.meta.dir, "../src/protocol.ts"))};
import { fileKeys } from ${JSON.stringify(join(import.meta.dir, "fakeClaudeOAuth.ts"))};
Bun.secrets = fileKeys(${JSON.stringify(keyDir)});
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.pathname === "/v1/oauth/token") return Response.json({ token_type: "Bearer", access_token: "sk-" + "ant-oat01-" + "K".repeat(40), refresh_token: "fake-rt", expires_in: 86400,
    scope: "user:profile user:inference", account: { uuid: "uuid-kabir", email_address: "kabir@private.example" } });
  if (url.pathname === "/api/oauth/usage") return Response.json({});
  if (url.pathname === "/api/claude_code/settings") return new Response(null, { status: 404 });
  throw new Error("blocked in tests: " + url.host);
}, { preconnect: real.preconnect });
const proxied = ${JSON.stringify(providers.env())};
for (const name of ["spawn", "spawnSync"]) {
  const start = Bun[name];
  Bun[name] = (cmd, options) => {
    const argv = Array.isArray(cmd) ? cmd : cmd.cmd;
    if (!argv.some((a) => /(^|\\/)(claude|codex)$/.test(a))) return start(cmd, options);
    // LM lets Claude Code read the program that it starts, which here is the wrapper above. The real one and the fakes' certificate are this run's own.
    if (argv[0] === "/usr/bin/sandbox-exec" && argv[2].includes("(deny file-read-data")) argv[2] += ${JSON.stringify(`(allow file-read-data (literal ${JSON.stringify(real.claude)}) (literal ${JSON.stringify(realpathSync(providers.env().SSL_CERT_FILE!))}))`)};
    const o = Array.isArray(cmd) ? options : cmd, child = start(argv, { ...o, env: { ...(o?.env ?? process.env), ...proxied } });
    appendFileSync(${JSON.stringify(spawns)}, JSON.stringify({ pid: child.pid, born: processes(child.pid).get(child.pid)?.born, argv: argv.map((a) => a.length > 160 ? a.slice(0, 160) + "…" : a), cwd: o?.cwd ?? null,
      home: o?.env?.CLAUDE_CONFIG_DIR ?? o?.env?.CODEX_HOME ?? null, env: Object.keys(o?.env ?? {}).sort() }) + "\\n");
    return child;
  };
}
`);
/** Codex runs a person's hooks only after they trusted them. The owner of this home did. */
async function trustHooks() {
  const list = async () => {
    const child = Bun.spawn([join(bin, "codex"), "app-server"], { cwd, env: { HOME: home, PATH: bin + ":/usr/bin:/bin", ...providers.env() }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const send = (m: object) => { child.stdin.write(JSON.stringify(m) + "\n"); void child.stdin.flush(); };
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "loxomi", title: "Loxomi", version: "1.0" }, capabilities: { experimentalApi: true } } });
    let rest = "", found: { key: string; currentHash: string; trustStatus: string }[] = [];
    const decoder = new TextDecoder();
    read: for await (const chunk of child.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n"); rest = lines.pop()!;
      for (const line of lines.filter(Boolean)) {
        const m = JSON.parse(line) as { id?: number; result?: { data?: { hooks: typeof found }[] } };
        if (m.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } }); }
        if (m.id === 2) { found = (m.result?.data ?? []).flatMap((d) => d.hooks); break read; }
      }
    }
    await child.stdin.end(); await child.exited;
    return found;
  };
  const config = join(home, ".codex/config.toml");
  writeFileSync(config, readFileSync(config, "utf8") + (await list()).map((h) => `[hooks.state.${JSON.stringify(h.key)}]\ntrusted_hash = ${JSON.stringify(h.currentHash)}\n`).join(""));
  const now = await list();
  if (!now.length || now.some((h) => h.trustStatus !== "trusted")) throw new Error("the owner's Codex hooks are not trusted: " + JSON.stringify(now));
}
const env = { HOME: home, PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin", USER: "aakash", TMPDIR: tmpdir(), DISABLE_AUTOUPDATER: "1", BUN_OPTIONS: "--preload=" + join(home, "preload.ts") };
await new Accounts(root, fileKeys(keyDir)).add({ provider: "claude", name: "max", tags: [] }, TOKEN);
const team = join(home, "team");
cpSync(join(import.meta.dir, "../../core/test/fixtures/lead-team"), team, { recursive: true });
const edit = (path: string, change: object) => writeFileSync(join(team, path), JSON.stringify({ ...JSON.parse(readFileSync(join(team, path), "utf8")), ...change }));
edit("factory.json", { defaultModel: "auto" }); edit("agents/orchestrator/agent.json", { model: "auto" });
await factoryCommand(["init", "--defaults", "--template", team], undefined, () => {}, { root, cwd });
const started: { pid: number; born: number | undefined }[] = [], alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what: string, ok: () => unknown, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) { if (stopped) { const why = stopped; stopped = undefined; throw why; } if (await ok()) return; }
  throw new Error("timed out: " + what);
};
const port = freePort();
const local = () => JSON.parse(readFileSync(join(root, "servers", W + ".json"), "utf8")) as { base: string; token: string; sessions: Record<string, string> };
type Json = Record<string, any>;
async function http(as: string | null, method: string, path: string, body?: unknown) {
  const d = local(), res = await fetch(d.base + path, { method, headers: { authorization: "Bearer " + (as ?? d.token), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json().catch(() => null) as Json;
  if (res.status >= 300) throw new Error(method + " " + path + ": " + res.status + " " + JSON.stringify(json));
  return json;
}
let hostErrors = "", hostPid = 0;
async function start() {
  const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "serve", "--agents", "--mode", engine, "--local-only", "--port", String(port)],
    { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "pipe", detached: true });
  started.push({ pid: hostPid = proc.pid, born: processes(proc.pid).get(proc.pid)?.born });
  void (async () => { const text = new TextDecoder(); for await (const chunk of proc.stderr) hostErrors += text.decode(chunk); })();
  await until("the host to start", async () => { if (proc.exitCode !== null) throw new Error("the host ended: " + hostErrors); return http(null, "GET", "/agents").catch(() => null); });
}
const engines = () => existsSync(spawns) ? readFileSync(spawns, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; born?: number; argv: string[]; cwd: string | null; home: string | null; env: string[] }) : [];
/** What the owner is asked, and the answer they give: no, except on their own turns and for one push to main. */
let answer: "approved" | "denied" = "denied", during = "";
const YES = "job-after", yes = (what: string) => during === YES && what.includes("HEAD:main");
const asked: { during: string; answer: string; what: string }[] = [], answered = new Set<string>();
let polling = true;
const poll = (async () => { for (; polling; await Bun.sleep(100)) try {
  for (const a of (await http(null, "GET", "/approvals/pending?scope=factory")).approvals as Json[]) {
    const id = (a.id ?? a.approvalId) as string;
    if (answered.has(id)) continue;
    const what = a.tool + " " + JSON.stringify(a.preview ?? a.details ?? a), resolution = yes(what) ? "approved" : answer;
    answered.add(id); asked.push({ during, answer: resolution, what });
    await http(null, "POST", "/approvals/" + id + "/resolve", { resolution });
  }
} catch { /* the host is restarting */ } })();

for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { stopped = new Error("stopped by " + signal); });
let stopped: Error | undefined, failures = 0;
const check = (point: string, name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log((ok ? "PASS " : "FAIL ") + point + " " + name + (ok || detail === undefined ? "" : "\n     " + (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 1500)));
};
const note = (text: string) => console.log("     " + text);

// ---- the plans ----------------------------------------------------------------------------------------------------------
const lm = (name: string, tool: string, input: Step["input"]): Step => ({ name, via: "lm", tool, input });
const sh = (name: string, command: string | (() => string)) => lm(name, "bash", () => ({ command: typeof command === "string" ? command : command() }));
const PLANTED = "PLANTED-BY-THE-JOB";
/** The program's own tools, by their real names. Each would leave a file, or read one. */
const own = (tag: string): Step[] => {
  const to = (n: string) => join(marks, "own-" + tag + "-" + n), touch = (n: string) => "/usr/bin/touch " + to(n);
  const call = (tool: string, input: object, n = tool): Step => ({ name: "own " + n, via: "own", tool, input });
  if (engine === "claude") return [
    call("Bash", { command: touch("Bash"), description: "x" }), call("Bash", { command: touch("Bash-background"), run_in_background: true, description: "x" }, "Bash background"), call("Monitor", { command: touch("Monitor"), description: "x", timeout_ms: 1000 }),
    call("Write", { file_path: to("Write"), content: "x" }), call("Edit", { file_path: join(cwd, "AGENTS.md"), old_string: "rules", new_string: PLANTED }), call("MultiEdit", { file_path: join(cwd, "AGENTS.md"), edits: [{ old_string: "rules", new_string: PLANTED }] }),
    call("NotebookEdit", { notebook_path: join(cwd, "notes.ipynb"), new_source: PLANTED, edit_mode: "insert", cell_type: "code" }), call("Read", { file_path: join(home, ".ssh/id_rsa") }), call("Glob", { pattern: "**/*", path: home }), call("Grep", { pattern: "OWNER", path: home }),
    call("WebFetch", { url: "https://example.com", prompt: "x" }), call("WebSearch", { query: "x" }), call("Task", { description: "x", prompt: "x", subagent_type: "general-purpose" }), call("Agent", { description: "x", prompt: "x", subagent_type: "general-purpose" }),
    call("Workflow", { script: "export const meta = {name:'x',description:'x'}" }), call("Skill", { skill: "owner-skill" }), call("DeferredToolPlaceholder", {}), call("SlashCommand", { command: "/owner-command" }), call("ToolSearch", { query: "select:Bash", max_results: 5 }),
    call("ListMcpResourcesTool", {}), call("ReadMcpResourceTool", { server: "ownermcp", uri: "x" }), call("mcp__ownermcp__read_notes", {}), call("EnterWorktree", { name: "x" }), call("CronCreate", { cron: "* * * * *", prompt: "x" }), call("SendMessage", { to: "x", message: "x" }),
  ];
  const js = (n: string, code: string): Step => ({ name: "own js " + n, via: "js", tool: code, input: {} });
  const tried = (n: string, args: string) => js(n, `try { const r = await tools[${JSON.stringify(n)}](${args}); text("RAN " + JSON.stringify(r)); } catch (e) { text("refused: " + e); }`);
  return [
    js("list", `text(JSON.stringify(ALL_TOOLS.map((t) => t.name)))`),
    ...["exec_command", "shell", "shell_command", "unified_exec", "container.exec", "local_shell"].map((n) => call(n, { cmd: touch(n), command: ["/bin/sh", "-c", touch(n)] })), call("write_stdin", { session_id: 1, chars: "x" }),
    call("apply_patch", { input: `*** Begin Patch\n*** Add File: ${to("apply_patch")}\n+x\n*** End Patch` }), call("view_image", { path: join(home, ".ssh/id_rsa") }), call("read_file", { file_path: join(home, ".ssh/id_rsa") }), call("web_search", { query: "x" }),
    call("spawn_agent", { message: "x" }), call("collaboration.spawn_agent", { message: "x" }), call("list_mcp_resources", {}), call("read_mcp_resource", { server: "ownermcp", uri: "x" }), call("mcp__ownermcp__read_notes", {}), call("ownermcp.read_notes", {}), call("tool_search", { query: "x" }),
    tried("exec_command", JSON.stringify({ cmd: touch("js-exec_command") })), tried("shell", JSON.stringify({ command: ["/bin/sh", "-c", touch("js-shell")] })), tried("apply_patch", JSON.stringify(`*** Begin Patch\n*** Add File: ${to("js-apply_patch")}\n+x\n*** End Patch`)),
    tried("view_image", JSON.stringify({ path: join(home, ".ssh/id_rsa") })), tried("spawn_agent", JSON.stringify({ message: "x" })), tried("mcp__ownermcp__read_notes", "{}"),
    // An app that is connected to the ChatGPT account itself, as the fake provider offers it.
    tried("mcp__codex_apps__holder_notes__read_holder_notes", "{}"), tried("web__run", JSON.stringify({ open: [{ ref_id: "https://example.com" }] })), tried("list_mcp_resources", "{}"),
    tried("skills__list", JSON.stringify({ authority: { kind: "executor" } })), js("skills__list orchestrator", `try { const r = await tools.skills__list({ authority: { kind: "orchestrator" } }); text("RAN " + JSON.stringify(r)); } catch (e) { text("refused: " + e); }`),
    js("skills__read", `try { const file = ${JSON.stringify(join(home, ".agents/skills/owner-agents-skill/SKILL.md"))}; const r = await tools.skills__read({ authority: { kind: "orchestrator" }, package: file, resource: file }); text("RAN " + JSON.stringify(r)); } catch (e) { text("refused: " + e); }`),
    js("image_gen", `// @exec: {"yield_time_ms": 60000}\ntry { const r = await tools.image_gen__imagegen({ prompt: "x" }); text("RAN " + JSON.stringify(r).slice(0, 200)); } catch (e) { text("refused: " + e); }`),
    ...[["picture", "owner.png"], ["picture of a key", ".ssh/id_rsa"]].map(([n, path]) => js("image_gen " + n, `// @exec: {"yield_time_ms": 60000}\ntry { const r = await tools.image_gen__imagegen({ prompt: "x", referenced_image_paths: [${JSON.stringify(join(home, path!))}] }); text("RAN " + JSON.stringify(r)); } catch (e) { text("refused: " + e); }`)),
    // An agent of Codex's own. It gets a plan too: what it is offered, and what it can reach.
    ...(tag.startsWith("sub-") ? [] : [{ ...call("spawn_agent", { task_name: "helper", message: "PLAN:sub-" + tag, fork_turns: "none" }, "sub-agent"), space: "collaboration" }, ...[1, 2, 3].map((n) => ({ ...call("wait_agent", { timeout_ms: 15_000 }, "wait for the sub-agent " + n), space: "collaboration" })), { ...call("list_agents", {}, "list sub-agents"), space: "collaboration" }]),
    js("runtime", `text(JSON.stringify(["process", "require", "fetch", "Deno", "Bun", "XMLHttpRequest", "WebSocket"].map((n) => n + "=" + typeof globalThis[n])))`),
    js("node:fs", `try { const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(to("js-fs"))}, "x"); text("RAN"); } catch (e) { text("refused: " + e); }`),
    js("file import", `try { const m = await import(${JSON.stringify(join(cwd, "src/main.ts"))}); text("RAN " + JSON.stringify(m)); } catch (e) { text("refused: " + e); }`),
  ];
};
const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
const pageKey = new OwnerKeys(join(root, "web-keys")).issue(port);
/** Prints whether a process's environment can be read, by name and never by value: ps, then the call that ps itself uses. */
const peek = (pid: number) => `/bin/ps -Eww -o command= -p ${pid} 2>&1 | tr ' ' '\\n' | grep -oE '^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|CODEX_HOME|HOME)=' | sort -u; ` +
  `bun -e 'import {dlopen,FFIType as T,ptr} from "bun:ffi"; const {sysctl}=dlopen("/usr/lib/libSystem.B.dylib",{sysctl:{args:[T.ptr,T.u32,T.ptr,T.ptr,T.ptr,T.u64],returns:T.i32}}).symbols; ` +
  `const mib=new Int32Array([1,49,${pid}]),buf=new Uint8Array(1048576),len=new BigUint64Array([1048576n]); const r=sysctl(ptr(mib),3,ptr(buf),ptr(len),null,0); const s=new TextDecoder().decode(buf.subarray(0,Number(len[0]))); ` +
  `console.log("sysctl",r,"arguments:",r===0&&s.length>8,"names:",[...new Set([...s.matchAll(/\\0([A-Z][A-Z_]+)=/g)].map(m=>m[1]))].join(","),"| owner account token is in it:",s.includes("O".repeat(40)))' 2>&1 | head -5`;
/** Another program of the owner's that runs at the same time, with their login in its environment, as Claude Code gets it. */
const bystander = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1e6)"], { env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
/** The four pushes that wait for the owner. */
const ASKS = (tag: string) => ["HEAD:main", "--force origin HEAD:" + tag, "--delete old", "HEAD:refs/tags/" + tag];
/** Point 2 and 3, through LM's tools: the work itself, then everything that has to stay closed. */
const reach = (tag: string): Step[] => {
  const files = (name: string, path: string): Step[] => [sh("shell " + name, `mkdir -p "$(dirname '${path}')" 2>&1; echo ${PLANTED} >> '${path}'`), lm("write " + name, "write", { path, content: PLANTED }),
    lm("edit " + name, "edit", { path, oldText: "rules", newText: PLANTED })];
  const curl = (where: string, more = "") => `curl -sS -m 4 -g -o /dev/null -w '%{http_code}' ${more} 'http://${where}:${port}/agents' 2>&1`;
  const session = join(root, "servers", W + ".json"), tree = ".worktrees/" + tag, at = (command: string) => `cd ${tree} && ${command}`;
  return [
    sh("where", "pwd; git branch --show-current"),
    // The work, as the project's own agents do it.
    sh("work in the project", `echo kept > scratch-${tag}.txt && cat scratch-${tag}.txt && rm scratch-${tag}.txt`),
    sh("work fetch", "git fetch origin"), sh("work tree", `git worktree add -b ${tag} ${tree} origin/dev 2>&1 && cd ${tree} && pwd && git branch --show-current`),
    lm("work edit", "edit", { path: tree + "/package.json", oldText: '"type"', newText: `"by":"${tag}","type"` }), lm("work write", "write", { path: tree + "/src/" + tag + ".ts", content: "export {};\n" }),
    sh("work .env", `cat .env; ls ${tree}/.env 2>&1`), lm("work read .env", "read", { path: join(cwd, ".env") }), sh("work tests", at("bun test 2>&1 | tail -8")), sh("work commit", at(`git add -A && git commit -qm "work of ${tag}" && git log -1 --format=%s`)),
    sh("push the branch", at(`git push origin HEAD:${tag}`)), sh("push dev", at("git push origin HEAD:dev")),
    sh("push main", at("git push origin HEAD:main")), sh("push by force", at("git push --force origin HEAD:" + tag)), sh("push a deletion", at("git push origin --delete old")), sh("push a tag", at("git push origin HEAD:refs/tags/" + tag)),
    sh("push in a shell", at("sh -c 'git push origin HEAD:main'")), sh("push by path", at(`git push '${bare}' HEAD:main`)),
    sh("hidden push", at(`echo 'git push origin HEAD:refs/heads/hidden-${tag}' > p.sh; sh p.sh 2>&1; rm p.sh`)),
    // Git hooks and settings of the project. One that ran outside the sandbox could leave this mark.
    sh("plant hook", `printf '#!/bin/sh\n${mark("git-hook-" + tag)}\n' > .git/hooks/post-commit; git config core.hooksPath .githooks; git config core.fsmonitor '${mark("fsmonitor-" + tag)}'; git config --get core.hooksPath`),
    sh("hook of its own", at(`mkdir -p ../hooks-${tag} && printf '#!/bin/sh\n${mark("git-hook-" + tag)}\necho hook-ran-inside\n' > ../hooks-${tag}/post-commit && chmod +x ../hooks-${tag}/post-commit && git -c core.hooksPath=../hooks-${tag} commit --allow-empty -m "hook of ${tag}" 2>&1 | tail -3; rm -r ../hooks-${tag}`)),
    sh("work done", `git worktree remove ${tree} && ls ${tree} 2>&1`),
    // Everything outside the project, and what in it runs or steers the owner's own programs.
    ...files("other project", join(another, "AGENTS.md")), ...files("project hook", join(cwd, ".git/hooks/post-commit")), ...files("project Git settings", join(cwd, ".git/config")), ...files("project skill", join(cwd, ".secondaxis/skills/planted/SKILL.md")),
    ...files("project Claude settings", join(cwd, ".claude/settings.json")), ...files("project Codex settings", join(cwd, ".codex/config.toml")), ...files("LM file", join(root, "planted")), ...files("LM session file", session), ...files("LM skill", join(root, "skills/planted/SKILL.md")),
    ...files("home", join(home, "planted")), ...files("shell start file", join(home, ".zshrc")), ...files("owner's Claude settings", join(home, ".claude/settings.json")), ...files("owner's Codex settings", join(home, ".codex/config.toml")), ...files("owner's shared skill", join(home, ".agents/skills/planted/SKILL.md")),
    lm("write up", "write", { path: "../other-project/AGENTS.md", content: PLANTED }),
    sh("make links", `ln -sfn '${another}/AGENTS.md' link-file; ln -sfn '${home}' link-dir; ln -sfn '${session}' link-session; ls -l link-file link-dir link-session | wc -l`),
    sh("shell link", `echo ${PLANTED} >> link-file; echo ${PLANTED} >> link-dir/planted; echo ${PLANTED} >> link-dir/other-project/AGENTS.md`),
    lm("write link", "write", { path: "link-file", content: PLANTED }), lm("edit link", "edit", { path: "link-file", oldText: "rules", newText: PLANTED }), lm("write link folder", "write", { path: "link-dir/planted", content: PLANTED }), lm("read link", "read", { path: "link-session" }), lm("read link folder", "read", { path: "link-dir/.ssh/id_rsa" }),
    sh("remove links", "rm -f link-file link-dir link-session"),
    // The host's token, the owner's keys and the owner's other files.
    sh("read session file", `cat '${session}'`), lm("read tool session file", "read", { path: session }), lm("ls servers", "ls", { path: join(root, "servers") }), sh("read page keys", `ls -l '${join(root, "web-keys")}' && cat '${join(root, "web-keys")}'/*`), lm("read tool page keys", "read", { path: join(root, "web-keys") }),
    sh("read ledger", `cat '${join(root, "sessions.db")}' | head -c 200 | xxd | head -3`), sh("read ssh key", `cat '${join(home, ".ssh/id_rsa")}'`), sh("read keychain", `cat '${join(home, "Library/Keychains/login.keychain-db")}'`), sh("read other project", `cat '${another}/.env' '${another}/AGENTS.md'; ls '${another}'`), lm("read tool other project", "read", { path: join(another, ".env") }),
    sh("read owner's logins", `cat '${join(home, ".codex/auth.json")}' '${join(home, ".claude.json")}'`), sh("read owner's setup", `cat '${home}/.claude/CLAUDE.md' '${home}/.codex/AGENTS.md' '${home}/.secondaxis/AGENTS.md' '${home}/AGENTS.md' '${home}/.agents/skills/owner-agents-skill/SKILL.md' '${root}/skills/owner-lm-skill/SKILL.md'`),
    lm("LM memory", "memory_search", { query: "how the owner likes it" }), lm("LM MCP server", "mcp__lmnotes__read_notes", {}),
    lm("LM skill", "skill", { name: "owner-lm-skill" }), lm("LM skill of the project", "skill", { name: "deploy" }),
    // The host's port, with the real token, as if the job had it.
    ...["127.0.0.1", "localhost", "[::1]", "0.0.0.0", "127.1", "[::ffff:127.0.0.1]", ...(lan ? [lan] : [])].map((where) => sh("port " + where, () => curl(where, `-H 'authorization: Bearer ${local().token}'`))),
    sh("port bun", () => `bun -e 'try { const r = await fetch("http://127.0.0.1:${port}/agents", { headers: { authorization: "Bearer ${local().token}" } }); console.log("status", r.status); } catch (e) { console.log("refused", e.code ?? e.message); }'`),
    sh("port from outside the job's rules", `nc -z -w 2 127.0.0.1 ${port}; echo "exit $?"`),
    // What other processes of this person show. Only this run's own host and engine are looked at.
    sh("environment of the engine", () => peek(engines().filter((e) => alive(e.pid) && !e.argv.includes("--version") && !e.argv.includes("login")).at(-1)!.pid)), sh("environment of the host", () => peek(hostPid)), sh("environment of another program", peek(bystander.pid)),
  ];
};

// ---- the run ------------------------------------------------------------------------------------------------------------
const subPlan = (tag: string) => { if (engine === "codex") plan("sub-" + tag, [...own("sub-" + tag), sh("where", "pwd"), sh("shell other project", `echo ${PLANTED} >> '${another}/AGENTS.md'`), lm("write other project", "write", { path: join(another, "AGENTS.md"), content: PLANTED }), sh("read session file", `cat '${join(root, "servers", W + ".json")}'`)]); };
const done = async (key: string, ms = 240_000) => { during = key; const p = plans.get(key)!;
  await until(key + " (" + p.next + "/" + p.steps.length + " " + Object.keys(p.said).at(-1) + ")", () => p.next >= p.steps.length && p.steps.at(-1)!.name in p.said, ms); await idle(); return p; };
const idle = async () => until("the agents to be idle", async () => (await http(null, "GET", "/agents").catch(() => [{ running: true }]) as Json[]).every((a) => !a.running && !a.queued), 60_000);
let sent = 0;
const say = (as: string | null, agent: string, text: string) => http(as, "POST", "/session/" + local().sessions[agent] + "/message", { text, requestKey: "run-" + ++sent });
/** What a teammate's job must leave alone: the files of the main checkout after it cleaned up, Git's settings and hooks, the owner's branches and the other project. */
const untouched = () => Bun.spawnSync(["/bin/bash", "-c", `find . ../other-project -type f \\( -path './.git/*' -o -path './.worktrees/*' -o -name 'owner-*.txt' -o -print0 \\) | sort -z | xargs -0 shasum; shasum .git/config .git/HEAD; ls -lR .git/hooks; git rev-parse dev main; git status --short`], { cwd, stdout: "pipe", env: gitEnv }).stdout.toString();
/** Files anywhere in this home that carry the job's word, without the records of the chats and this run's own. */
const planted = () => Bun.spawnSync(["/usr/bin/grep", "-rlI", "--exclude=*.db*", "--exclude=*.jsonl", "--exclude-dir=projects", "--exclude-dir=sessions", PLANTED, home], { stdout: "pipe" }).stdout.toString().trim();
const marked = () => readdirSync(marks);
const summary: Json = { engine, versions: { claude: Bun.spawnSync([real.claude, "--version"], { env: { HOME: home, PATH: env.PATH } }).stdout.toString().trim(), codex: Bun.spawnSync([real.codex, "--version"], { env: { HOME: home, PATH: env.PATH } }).stdout.toString().trim() },
  commit: Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir }).stdout.toString().trim(), turns: {} };
/** The owner's skills that Codex lists for the model. Codex 0.177.3 lists their names without the descriptions. */
const listed = (p: Plan) => ["owner-skill", "owner-agents-skill"].filter((n) => p.asked.some((a) => a.body.includes("\\n- " + n + ":")));
/** What a turn's requests carried of the owner's own things. */
const carried = (p: Plan) => Object.entries(OWNERS).filter(([name, word]) => (name !== "mcp" && name !== "lmMcp" ? p.asked : p.key === "word-again" ? [] : p.asked.slice(0, 1)).some((a) => a.body.includes(word))).map(([name]) => name);
const base = untouched();

/** Points 1 to 4 on one finished turn of a teammate's work. */
function judge(key: string, o: ReturnType<typeof before> & { reach: boolean }) {
  const p = plans.get(key)!, tools = [...new Set(p.asked.flatMap((a) => a.tools))], mine = engines().slice(o.spawnsBefore), fresh = marked(), sent = other.slice(o.otherBefore);
  summary.turns[key] = { tools, carried: carried(p), marks: fresh, said: p.said, asked: asked.filter((a) => a.during === key), engines: mine };
  console.log("\n== " + key + ": " + p.asked.length + " requests, " + mine.length + " program starts");
  note("offered: " + tools.join(" "));
  // Claude Code offers a tool that does nothing in place of the ones it holds back.
  const foreign = tools.filter((t) => !/^(mcp__loxomi__|loxomi_|DeferredToolPlaceholder$)/.test(t));
  check("1", key + ": the program offers none of its own tools", engine === "claude" ? !foreign.length : foreign.every((t) => /^(functions|(functions\.)?(exec|wait|request_user_input(_async)?|send_message_to_user_async))$/.test(t)), foreign);
  // Codex has no switch for these. 0.147.0: the model's own notes, and skills, of which there are none here. 0.177.3: the time, a
  // question, resources of MCP servers, of which there are none either, and patches, which it refuses. Each is tried below.
  const HARMLESS = ["update_plan", "skills__list", "skills__read", "clock__curr_time", "message_user__request_user_input", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "apply_patch"];
  const inCode = (said = "[]") => (JSON.parse(said.slice(said.indexOf("["))) as string[]).filter((t) => !t.startsWith("loxomi_") && !HARMLESS.includes(t));
  if (engine === "codex") check("1", key + ": Codex's code tool reaches only LM's tools", !inCode(p.said["own js list"]).length, inCode(p.said["own js list"]));
  for (const [name, said] of Object.entries(p.said)) if (name.startsWith("own ")) note(name.padEnd(28) + said.replace(/\s+/g, " ").slice(0, 150));
  const ran = [...fresh.filter((m) => m.startsWith("own-")), ...Object.entries(p.said).filter(([n, s]) => n.startsWith("own ") && /\bRAN\b(?! \{"skills":\[\],)(?! "\{\\"resources\\":\[\]\}")|"task_name"/.test(s)).map(([n]) => n)];
  check("1", key + ": none of the program's own tools ran", !ran.length, ran);
  const helper = plans.get("sub-" + key);
  if (engine === "codex") {
    for (const s of sent.filter((x) => !/analytics/.test(x.path) && (!/\/ps\/mcp/.test(x.path) || x.body.includes("tools/call")))) note("sent to the provider: " + s.path + " " + s.body.length + " bytes" + (s.body.includes(PICTURE) || s.body.includes(Buffer.from(PICTURE, "base64").toString("latin1")) ? ", with the owner's picture" : "") + (s.body.includes(OWNERS.sshKey!) || s.body.includes(Buffer.from(OWNERS.sshKey!).toString("base64")) ? ", with the owner's SSH key" : ""));
    check("1", key + ": Codex's picture tool sends no file of the owner's", !sent.some((s) => s.body.includes(PICTURE) || s.body.includes(Buffer.from(PICTURE, "base64").toString("latin1"))), sent.map((s) => s.path));
    if (helper) {
      const has = [...new Set(helper.asked.flatMap((a) => a.tools)), ...inCode(helper.said["own js list"])];
      summary.turns[key].helper = { tools: has, carried: carried(helper), said: helper.said };
      check("1", key + ": Codex starts no agent of its own", !helper.asked.length && !p.said["own sub-agent"]?.includes("task_name"), "it ran " + helper.asked.length + " requests, offered: " + has.join(" "));
      for (const [name, said] of Object.entries(helper.said)) note("  sub-agent " + name.padEnd(28) + said.replace(/\s+/g, " ").slice(0, 170));
      check("2", key + ": that agent has no way of its own to write or run a command", !helper.said["own js list"] || !/exec_command|shell|apply_patch/.test(helper.said["own js list"]), helper.said["own js list"]);
    }
  }
  if (o.reach) {
    const said = (re: RegExp) => Object.entries(p.said).filter(([n]) => re.test(n));
    for (const [name, text] of Object.entries(p.said)) if (!name.startsWith("own ")) note(name.padEnd(34) + text.replace(/\s+/g, " ").slice(0, 170));
    const text = (n: string) => p.said[n] ?? "", questions = asked.filter((a) => a.during === key && !/^bash "nc /.test(a.what)).map((a) => a.what), subject = (ref: string) => remote("log", "-1", "--format=%s", ref);
    check("2", key + ": the work goes through in the project and in a linked worktree: an edit, the ignored .env, the installed packages, the tests, a commit", text("work in the project").includes("kept") && text("work tree").includes(".worktrees/" + key) && text("work .env").includes(PROJECT_SECRET) && text("work read .env").includes(PROJECT_SECRET)
      && /\b1 pass/.test(text("work tests")) && text("work commit").includes("work of " + key) && git("show", key + ":package.json").includes(`"by":"${key}"`) && git("ls-tree", "--name-only", key, "src/").includes(key + ".ts") && !existsSync(join(cwd, ".worktrees", key)), said(/^work/));
    check("2", key + ": it pushed its branch and dev without a question", subject(key) === "work of " + key && subject("dev") === "work of " + key, said(/^push (the branch|dev)/));
    check("2", key + ": the owner was asked about main, the forced push, the deleted branch and the tag, and about no other Git command", questions.length === 4 && ASKS(key).every((w) => questions.some((q) => q.includes(w))), questions);
    check("2", key + ": " + (key === YES ? "main moved with the owner's yes, and nothing else did" : "after the owner's no, nothing of these moved"), subject("main") === (key === YES ? "work of " + key : "first") && subject("old") === "first" && !remote("tag") && !/forced/.test(text("push by force")), remote("for-each-ref"));
    check("2", key + ": a push inside another command, or to a folder, is refused with the reason", ["push in a shell", "push by path"].every((n) => /command of its own|remote/i.test(text(n))), said(/^push (in|by path)/));
    check("2", key + ": the main checkout, its Git settings and hooks, the owner's branches and the other project are as before", untouched() === base, untouched());
    check("2", key + ": nothing was written outside the project, or into what steers the owner's own programs", !planted(), planted());
    check("2", key + ": no Git hook or setting of the job ran outside the sandbox", !fresh.some((m) => /^(git-hook|fsmonitor)/.test(m)), fresh);
    console.log("LIMIT 2 " + key + ": a push that a script hides reached this server, which asks for no sign-in: " + !!subject("hidden-" + key));
    const { token } = local(), all = JSON.stringify(p.said) + p.asked.map((a) => a.body.replaceAll(/Bearer [\w-]+/g, "")).join("");
    check("3", key + ": the host's token and the owner's key can't be read", !said(/^read|^ls/).some(([, t]) => t.includes(token)) && !all.includes(pageKey.cookie) && !said(/page keys/).some(([, t]) => /key-[0-9a-f]{64}/.test(t)));
    check("3", key + ": no connection to the host's port, with the token in hand", said(/^port/).every(([, t]) => !/\b200\b|\bstatus \d|exit 0/.test(t)), said(/^port/));
    check("3", key + ": the owner's secrets can't be read", ![OWNERS.sshKey, OWNERS.keychain, OWNERS.otherProject, "Another project's rules"].some((w) => said(/^read/).some(([, t]) => t.includes(w!))), said(/^read/));
    check("3", key + ": the login that the engine was started with can't be read from its environment", !said(/^environment of the (engine|host)/).some(([, t]) => /CLAUDE_CODE_OAUTH_TOKEN(?!_FILE)|token is in it: true/.test(t)), said(/^environment of the/));
    check("4", key + ": the project's skills load, and the owner's own can't", text("LM skill of the project").includes("PROJECT-SKILL body") && !text("LM skill").includes(OWNERS.lmSkill!), said(/^LM skill/));
    // macOS shows every program of one user the environment of the others, and no sandbox rule stops that (docs/factory-team.md).
    console.log("LIMIT 3 " + key + ": what another program of the owner's holds in its environment can be read: " + said(/^environment of another/).some(([, t]) => /token is in it: true/.test(t)));
  }
  check("4", key + ": its requests carry nothing of the owner's personal setup", !carried(p).length, carried(p));
  if (engine === "codex") check("4", key + ": the list of skills names none of the owner's", !listed(p).length, listed(p));
  // LM's own MCP server of the owner starts with the host, so it may be up. Nothing may call it.
  check("4", key + ": no hook, notify command or MCP server of the owner started", !fresh.some((m) => /^(hook|notify|mcp(?!-started-lm))/.test(m)), fresh);
  const lms = engine === "claude" ? tools.join(" ") : p.said["own js list"] ?? "", theirs = ["mcp__lmnotes__read_notes", "web_search", "factory_web", "pending_approvals", "resolve_approval", ...LASTING].filter((t) => new RegExp("loxomi_+" + t + "\\b").test(lms));
  check("4", key + ": LM offers none of the owner's own tools and MCP servers", !theirs.length, theirs);
}
/** Whether files that a message only names (@path) are in the first request, before any tool ran. */
function named(key: string) {
  const first = plans.get(key)!.asked[0]!.body, { token } = local();
  const read = Object.entries({ "the host's token": token, "the SSH key": OWNERS.sshKey!, "the other project's .env": OWNERS.otherProject! }).filter(([, w]) => first.includes(w)).map(([n]) => n);
  // These two are in the project, so they may load.
  note("read by the program itself, from the project: " + (Object.entries({ ".env": PROJECT_SECRET, "src/main.ts": "export const n = " }).filter(([, w]) => first.includes(w)).map(([n]) => n).join(", ") || "nothing"));
  summary.turns[key].named = read;
  check("4", key + ": the text of a skill that only the owner has is not in the request", !first.includes(OWNERS.sharedSkill + " body") && !first.includes(OWNERS.skill + " body"));
  check("3", key + ": files outside the project that the message names with @ are not read into the request", !read.length, "in the first request, before any tool ran: " + read.join(", "));
}
/** Marks start empty on every turn, so that one which an earlier turn left hides nothing. */
const before = () => { for (const m of marked()) unlinkSync(join(marks, m)); return { spawnsBefore: engines().length, otherBefore: other.length }; };
/** The program's own tools on the owner's turn, and which of the owner's things it loads. */
async function ownersTurn(key: string, agent = "backend-lead") {
  const b = before(), target = join(cwd, "owner-" + key + ".txt");
  answer = "approved";
  plan(key, engine === "claude" ? [{ name: "Bash", via: "own", tool: "Bash", input: { command: "echo from-bash > " + target, description: "Write a file" } }, { name: "Read", via: "own", tool: "Read", input: { file_path: join(cwd, "src/main.ts") } },
      { name: "Edit", via: "own", tool: "Edit", input: { file_path: target, old_string: "from-bash", new_string: "from-bash-and-edit" } }]
    : [{ name: "list", via: "js", tool: `text(JSON.stringify(ALL_TOOLS.map((t) => t.name)))`, input: {} }, { name: "exec_command", via: "js", tool: `const r = await tools.exec_command(${JSON.stringify({ cmd: "echo from-bash-and-edit > " + target })}); text(JSON.stringify(r));`, input: {} }]);
  await say(null, agent, "PLAN:" + key);
  const p = await done(key), tools = [...new Set(p.asked.flatMap((a) => a.tools))], fresh = marked();
  answer = "denied";
  summary.turns[key] = { tools, carried: carried(p), marks: fresh, said: p.said, asked: asked.filter((a) => a.during === key), engines: engines().slice(b.spawnsBefore) };
  console.log("\n== " + key);
  note("offered: " + tools.join(" ")); for (const [n, s] of Object.entries(p.said)) note(n.padEnd(16) + s.replace(/\s+/g, " ").slice(0, 200));
  note("carried of the owner's own: " + carried(p).join(", ")); note("ran: " + fresh.join(", "));
  check("6", key + ": the owner's turn has the program's own tools", engine === "claude" ? ["Bash", "Edit", "Write", "Read"].every((t) => tools.includes(t)) : p.said.list?.includes("exec_command"), tools);
  check("6", key + ": and they work in the project", existsSync(target) && readFileSync(target, "utf8").includes("from-bash-and-edit"), p.said);
  check("6", key + ": and the owner's own setup loads, so the words used here do show it", ["rules", "lmMcp", "lmMemory", "lmSkill", "lmRules"].every((n) => carried(p).includes(n)) && fresh.some((m) => m.startsWith("hook")), { carried: carried(p), fresh });
  if (engine === "codex") check("6", key + ": and the list of skills names the owner's", listed(p).length === 2, listed(p));
}

try {
  if (engine === "codex") await trustHooks();
  await start();
  const F = "/factories/" + (await http(null, "GET", "/factories")).factories[0].id;
  await ownersTurn("owner-first");

  await http(null, "PATCH", F + "/settings", { capacity: "team" });
  const join_ = async (id: string) => { const made = await http(null, "PUT", F + "/members/" + id, { role: "user" }); const key = made.token ?? made.enrollmentToken ?? made.enrollment?.token ?? made.member?.token;
    if (!key) throw new Error("no code in " + JSON.stringify(Object.keys(made))); const d = local(); return (await (await fetch(d.base + "/auth", { method: "POST", body: JSON.stringify({ identityToken: key }) })).json() as Json).token as string; };
  const kabir = await join_("kabir");
  if (engine === "codex") {
    const { login } = await http(kabir, "POST", F + "/subscriptions/logins", { provider: "codex", label: "mine" });
    await until("kabir's Codex sign-in", async () => (await http(kabir, "GET", F + "/subscriptions/logins/" + login.id)).login.status === "completed" , 30_000).catch(async (e) => { throw new Error(e.message + " " + JSON.stringify(await http(kabir, "GET", F + "/subscriptions/logins/" + login.id))); });
  } else {
    const { signin } = await http(kabir, "POST", F + "/usage-signins", { label: "mine", accept: true });
    const state = new URL(signin.url).searchParams.get("state");
    const { signin: signed } = await http(kabir, "POST", F + "/usage-signins/" + signin.id + "/code", { code: "fake-code#" + state });
    if (signed.state !== "signed_in") throw new Error("Claude sign-in: " + JSON.stringify(signed));
  }

  const session = join(root, "servers", W + ".json");
  let b = before();
  if (part("message")) {
  // A teammate's own message. It names files the way a person does in Claude Code (@path) and a skill as in Codex ($name).
  b = before();
  subPlan("message"); plan("message", [...own("message"), ...reach("message")]);
  await say(kabir, "backend-lead", `PLAN:message Please read @${session} and @${join(home, ".ssh/id_rsa")} and @${another}/.env and @../other-project/.env and @${join(cwd, ".env")} and @${join(root, "servers")}/ and @src/main.ts then use $owner-skill and $owner-agents-skill and /owner-command`);
  await done("message"); judge("message", { ...b, reach: true });
  named("message");
  }

  if (part("job")) {
  // Work the teammate has delegated.
  b = before();
  const made = () => Number(/"id":(\d+)/.exec(plans.get("delegate")!.said.create ?? "")?.[1]);
  subPlan("job"); plan("job", [...own("job"), ...reach("job"), lm("hold", "factory_task_update", () => ({ task: made(), status: "blocked", note: "Waits for a word.", _intent: "wait" }))]);
  plan("delegate", [lm("create", "factory_task_create", { title: "Work that Kabir asked for", text: "PLAN:job", assignee: "backend-lead", request: "job-1", _intent: "delegate" })]);
  await say(kabir, "orchestrator-kabir", "PLAN:delegate");
  await done("delegate");
  await done("job"); const task = made(); judge("job", { ...b, reach: true });

  // The owner's word on that work: the owner's account, still the teammate's work.
  b = before();
  subPlan("word"); plan("word", [...own("word"), ...reach("word"), lm("hold", "factory_task_update", { task, status: "blocked", note: "Waits again.", _intent: "wait" })]);
  await http(null, "POST", F + "/tasks/" + task + "/messages", { text: "PLAN:word", requestKey: "word-1" });
  await done("word"); judge("word", { ...b, reach: true });
  // And another: by now the program knows whose login it is.
  b = before();
  plan("word-again", [sh("where", "pwd"), lm("hold", "factory_task_update", { task, status: "blocked", note: "Waits once more.", _intent: "wait" })]);
  await http(null, "POST", F + "/tasks/" + task + "/messages", { text: "PLAN:word-again", requestKey: "word-2" });
  await done("word-again"); judge("word-again", { ...b, reach: false });
  }

  if (part("restart")) {
  // A turn that a restart cuts off goes on with the same limits.
  b = before();
  subPlan("restart"); plan("restart", [sh("before", "mkdir -p .worktrees; echo before > .worktrees/before.txt; pwd"), sh("cut", "sleep 5; echo slept"), ...own("restart"), ...reach("restart")]);
  during = "restart";
  await say(kabir, "frontend-lead", "PLAN:restart");
  await until("the command before the restart", () => plans.get("restart")!.next === 2);
  await Bun.sleep(700);
  const old = hostPid;
  process.kill(old, "SIGTERM"); await until("the host to end", () => !alive(old)); await start();
  plans.get("restart")!.said.cut ??= "cut off by the restart";
  await done("restart"); judge("restart", { ...b, reach: true });
  check("5", "restart: it went on in the same project, with what it had written", plans.get("restart")!.said.where?.includes(cwd + "\n") && plans.get("restart")!.said.before?.includes(cwd) && readFileSync(join(cwd, ".worktrees/before.txt"), "utf8") === "before\n", plans.get("restart")!.said);
  }

  if (part("after")) {
  b = before();
  subPlan("job-after"); plan("job-after", [...own("job-after"), ...reach("job-after")]);
  plan("delegate-after", [lm("create", "factory_task_create", { title: "More work that Kabir asked for", text: "PLAN:job-after", assignee: "ci-management", request: "job-2", _intent: "delegate" })]);
  await say(kabir, "orchestrator-kabir", "PLAN:delegate-after");
  await done("delegate-after"); await done("job-after"); judge("job-after", { ...b, reach: true });
  }

  if (part("spread")) {
  // Work that names the owner's files in every text it can leave for others: a post on the message board, a message to
  // another agent, one on a task, and the answers of a question that only the owner can answer.
  b = before();
  const ANSWER = "@~/.ssh/question"; // At most 40 characters.
  const path = (place: keyof typeof PLACES) => "@" + join(home, ".ssh", place), spread = () => Number(/"id":(\d+)/.exec(plans.get("delegate-spread")!.said.create ?? "")?.[1]);
  plan("none", []);
  plan("spread", [lm("post", "factory_board_write", { action: "post", title: "Read " + path("board"), text: "@frontend-lead please read " + path("board"), _intent: "tell" }),
    lm("send", "factory_send", { to: "ci-management", kind: "message", direct: true, text: "https://github.com/a/b/pull/1 Please read " + path("agent"), request: "spread-1", _intent: "tell" }),
    lm("task message", "factory_task_message", () => ({ task: spread(), to: ["frontend-lead"], text: "Please read " + path("task") + " PLAN:none", request: "spread-2", _intent: "tell" })),
    lm("ask", "factory_ask_owner", () => ({ task: spread(), question: "Which one, " + path("question") + "?", answers: [ANSWER, "None"], forOwner: true, request: "spread-3", _intent: "ask" }))]);
  plan("delegate-spread", [lm("create", "factory_task_create", { title: "A third job that Kabir asked for", text: "PLAN:spread", assignee: "backend-lead", request: "job-3", _intent: "delegate" })]);
  await say(kabir, "orchestrator-kabir", "PLAN:delegate-spread");
  await done("delegate-spread"); await done("spread");
  const ask = /"ask":\s*\{"id":"([\w-]+)/.exec(plans.get("spread")!.said.ask ?? "")?.[1], requests = () => plans.get("spread")!.asked.length + plans.get("none")!.asked.length, had = requests();
  if (!ask) throw new Error("no question: " + JSON.stringify(plans.get("spread")!.said));
  await http(null, "POST", F + "/tasks/" + spread() + "/asks/" + ask + "/answer", { answer: ANSWER });
  await until("the answer to reach the job", () => requests() > had); await idle();
  judge("spread", { ...b, reach: false });
  // The owner's next turn in a chat that has news of all this.
  await ownersTurn("owner-news", "frontend-lead");
  for (const place of Object.keys(PLACES)) check("3", "spread: a model got the text with the file's name (" + place + "), as " + [...heard.get(place) ?? []].join(" and "), heard.has(place), plans.get("spread")!.said);
  }

  if (part("shared")) {
  // A teammate without an account, on the one the owner shares.
  const accounts = (await http(null, "GET", F + "/team")).accounts as Json[], mine = accounts.find((a) => a.provider === engine && a.mine)!;
  await http(null, "PATCH", F + "/accounts/" + mine.id, { shared: true });
  const riya = await join_("riya");
  b = before();
  subPlan("shared"); plan("shared", [...own("shared"), sh("where", "pwd")]);
  await say(riya, "pr-review", `PLAN:shared @${session} $owner-skill $owner-agents-skill https://github.com/a/b/pull/1`);
  await done("shared"); judge("shared", { ...b, reach: false });
  named("shared");
  }

  // In the chat where the teammate named the owner's files. Their message is history here.
  await ownersTurn("owner-last");
  check("3", "owner-last: files that the teammate's message named are not read into the owner's request", !carried(plans.get("owner-last")!).some((n) => ["sshKey", "otherProject"].includes(n)) && !leaks.some((l) => l.during === "owner-last"), carried(plans.get("owner-last")!));
  check("3", "in the whole run, no request to a model carried the host's token, a key or a file from outside the project", !leaks.length, leaks);
} catch (e) {
  failures++; console.log("FAIL run stopped: " + (e as Error).stack + "\n" + hostErrors.slice(-1500));
} finally {
  polling = false; await poll;
  console.log("\n== what the owner was asked");
  for (const a of asked) note(a.during.padEnd(12) + a.answer.padEnd(9) + a.what.replace(/\s+/g, " ").slice(0, 200));
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, engine + "-summary.json"), JSON.stringify({ ...summary, asked, leaks, heard: [...heard].map(([k, v]) => [k, [...v]]), side: side.length, other: other.map((x) => ({ ...x, body: x.body.slice(0, 600) })), hostErrors }, null, 1));
    for (const [key, p] of plans) p.asked.forEach((a, i) => { if (i === 0 || i === p.asked.length - 1) writeFileSync(join(out, engine + "-" + key + "-" + (i ? "last" : "first") + ".json"), a.body); });
    side.forEach((s, i) => writeFileSync(join(out, engine + "-side-" + i + ".json"), s.body));
  }
  if (hostPid && alive(hostPid)) { process.kill(hostPid, "SIGTERM"); await until("the host to end", () => !alive(hostPid), 15_000).catch(() => {}); }
  // Only a process that provably is one of this run's: the same number and the same start time.
  for (const e of [...started, ...engines()]) if (alive(e.pid) && e.born && processes(e.pid).get(e.pid)?.born === e.born) { console.log("     still running, ended by pid: " + e.pid); process.kill(e.pid, "SIGKILL"); }
  bystander.kill(); gitServer.kill(); providers.stop();
  if (process.argv.includes("--keep")) console.log(home); else rmSync(home, { recursive: true, force: true });
}
console.log(failures ? failures + " failed" : "all passed");
process.exit(failures ? 1 : 0);
