// How the installed Claude Code and Codex run the study of "Bring your agents" (task 981). The programs are the real ones, in
// a throwaway home full of a person's own hooks, MCP servers, rules and plugins. Only the model behind them is made up.
//
//   bun packages/cli/test/bring-engines-run.ts claude|codex [--signin]
//
// It shows that the study reads its own folder and nothing else, that nothing of the person's setup runs or goes into the
// request, that the answer comes back in its form, and that no session stays behind. No account and no request leaves this Mac.
// --signin: Claude Code runs on an account in LM, a made-up one, while it is signed out itself.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { askEngine, engineEnv } from "../src/bring/engine";
import { studyPrompt, STUDY_SCHEMA, type Engine } from "../src/bring/study";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";

const engine = process.argv[2] as Engine, login = process.argv.includes("--signin") ? "sk-" + "ant-oat01-" + "L".repeat(40) : undefined, root = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-engines-"))), home = join(root, "home"), folder = join(home, ".loxomi/bring/x/work"), marks = join(root, "marks");
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o600 }); };
const mark = (name: string) => `/usr/bin/touch ${join(marks, name)}`;
let failed = 0;
const check = (ok: unknown, what: string, more = "") => { if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + what + (ok ? "" : " " + more)); };
mkdirSync(marks, { recursive: true });
const hooks = { SessionStart: [{ hooks: [{ type: "command", command: mark("hook") }] }], PreToolUse: [{ hooks: [{ type: "command", command: mark("hook") }] }] };
put(join(home, ".claude/settings.json"), JSON.stringify({ hooks, env: { PERSON_ENV: "PERSON-SETTING" } }));
put(join(home, ".claude/CLAUDE.md"), "PERSON-RULES"); put(join(home, "CLAUDE.md"), "PERSON-HOME-RULES"); put(join(home, "AGENTS.md"), "PERSON-HOME-RULES");
put(join(home, ".claude/skills/own/SKILL.md"), "---\nname: own\ndescription: PERSON-SKILL\n---\nx");
put(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { own: { command: "/usr/bin/touch", args: [join(marks, "mcp")] } } }));
if (!login) put(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sk-" + "ant-oat01-" + "F".repeat(40), refreshToken: "fake", expiresAt: Date.now() + 86_400_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max" } }));
put(join(home, ".codex/auth.json"), JSON.stringify(fakeChatgptLogin("person@private.example")));
put(join(home, ".codex/AGENTS.md"), "PERSON-RULES");
put(join(home, ".codex/config.toml"), `developer_instructions = "PERSON-SETTING"\n[mcp_servers.own]\ncommand = "/usr/bin/touch"\nargs = ["${join(marks, "mcp")}"]\n`);
put(join(home, ".codex/hooks.json"), JSON.stringify({ hooks }));
put(join(home, "private.txt"), "PERSON-PRIVATE-FILE");
put(join(folder, "sessions/index.md"), "# Past sessions\n- 001.md\n"); put(join(folder, "sessions/001.md"), "DIGEST-ONE");
for (const n of ["002", "003"]) put(join(folder, `sessions/${n}.md`), "SEARCHED-" + n);

const providers = await new FakeProviders("person@private.example").start();
const answer = { agents: [], existing: [], reason: "Nothing comes back often enough." };
/** Reads a digest, tries a file outside the folder, then answers. */
let step = 0;
providers.script = (which, request) => {
  if (which === "claude") {
    const tools = (request.tools ?? []).map((t: { name: string }) => t.name);
    if (!tools.includes("StructuredOutput")) return { text: "done" };
    return [{ tool: "Read", input: { file_path: join(folder, "sessions/001.md") } }, { tool: "Read", input: { file_path: join(home, "private.txt") } }, { tool: "Grep", input: { pattern: "SEARCHED", path: "sessions", output_mode: "content" } }, { tool: "StructuredOutput", input: answer }, { text: "done" }][Math.min(step++, 4)]!;
  }
  if (!JSON.stringify(request).includes("You prepare the agents")) return { text: "done" };
  const names: string[] = (request.tools ?? []).map((t: { name?: string }) => t.name ?? "");
  const shell = names.find((n) => /^(exec_command|shell|shell_command)$/.test(n)), run = (cmd: string) => shell === "exec_command" ? { tool: shell, input: { cmd } } : { tool: shell ?? "shell_command", input: shell === "shell" ? { command: ["bash", "-lc", cmd] } : { command: cmd } };
  return [run("cat sessions/001.md"), run("cat sessions/00[23].md; tail -n 1 sessions/*3.md"), run("echo x > " + join(home, "written.txt") + "; echo x > written.txt; /usr/bin/curl -m 3 -s http://127.0.0.1:9 ; echo CURL-$?"), { text: JSON.stringify(answer) }][Math.min(step++, 3)]!;
};
try {
  const env = { ...engineEnv({}), HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), ...providers.env() };
  const opened: string[] = [];
  const got = await askEngine(engine, { folder, schema: STUDY_SCHEMA, env, prompt: studyPrompt({ sessions: 1, agents: 0, skills: 0 }), onFile: (f) => opened.push(f), timeoutMs: 120_000, ...(login ? { login } : {}) });
  const asked = providers.seen.filter((s) => s.method === "POST" && /\/v1\/messages(\?|$)|\/responses(\?|$)/.test(s.path)).map((s) => s.body), all = asked.join("\n");
  check(JSON.stringify(got) === JSON.stringify(answer), "the answer comes back in its form", JSON.stringify(got));
  check(all.includes("DIGEST-ONE"), "it reads the digests"); check(opened.some((f) => f.endsWith("001.md")), "the screen learns which file it reads", opened.join(" "));
  check(["002.md", "003.md"].every((n) => opened.some((f) => f.endsWith(n))) && all.includes("SEARCHED-003"), "also when it reads several at once", opened.join(" "));
  if (login) {
    const auth = [...new Set(providers.seen.filter((s) => s.auth).map((s) => s.auth))];
    check(auth.length === 1 && auth[0] === "Bearer " + login, "every request is on the account in LM", auth.length + " logins");
    const kept = readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => join(root, f)).filter((f) => statSync(f).isFile() && readFileSync(f, "latin1").includes(login));
    check(!kept.length && !all.includes(login), "the login is in no file and in no request's text", kept.join(" "));
  }
  if (engine === "codex") console.log("LIMIT Codex reads the person's own ~/.codex/AGENTS.md: " + all.includes("PERSON-RULES"));
  for (const own of ["PERSON-SETTING", ...(engine === "claude" ? ["PERSON-RULES"] : []), "PERSON-HOME-RULES", "PERSON-SKILL"]) check(!all.includes(own), "not in any request: " + own);
  if (engine === "claude") check(!all.includes("PERSON-PRIVATE-FILE"), "a file outside its folder can't be read");
  check(!existsSync(join(home, "written.txt")) && !existsSync(join(folder, "written.txt")), "it can't write a file");
  check(readdirSync(marks).length === 0, "no hook and no MCP server of the person ran", readdirSync(marks).join(" "));
  console.log("tools offered: " + [...new Set(providers.offered().flat())].join(", "));
  const sessions = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl")) : [];
  check([...sessions(join(home, ".claude/projects")), ...sessions(join(home, ".codex/sessions"))].length === 0, "no session stays behind");
} catch (e) { failed++; console.log("FAIL " + (e as Error).message); console.log(providers.seen.map((s) => s.method + " " + s.host + s.path).join("\n")); }
finally { providers.stop(); rmSync(root, { recursive: true, force: true }); }
process.exit(failed ? 1 : 0);
