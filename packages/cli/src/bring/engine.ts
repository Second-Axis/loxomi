// Runs the Claude Code or Codex that a person has for one answer in a fixed form (task 981): on their own sign-in, able to
// read one folder, with none of their hooks, MCP servers, plugins and settings, and without leaving a session behind.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { childEnv } from "../accounts";
import { redact } from "../approvalRelay";
import { LOGIN_FD, openLogin, scrub } from "../protocol";
import type { OwnSignin } from "./signins";
import type { Engine } from "./study";

export const ENGINES: Record<Engine, string> = { claude: "Claude Code", codex: "Codex" };
/** Says in plain words why the study couldn't run. `fix` is what the screen offers. */
export class EngineError extends Error { constructor(message: string, readonly fix: "sign-in" | "update" | "limit" | "retry" = "retry") { super(message); } }

/** The person's own settings folders go along, as they say where their sign-in is. Nothing else of the environment does. */
export function engineEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const base = childEnv(), bins = [join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const path = (base.PATH ?? "").split(":").filter(Boolean);
  return { ...base, PATH: [...path, ...bins.filter((b) => !path.includes(b))].join(":"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...(env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } : {}), ...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}) };
}
export const binaryOf = (engine: Engine, env = engineEnv()) => Bun.which(engine, { PATH: env.PATH! });

async function output(argv: string[], env: Record<string, string>, timeout = 15_000) {
  const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout, cwd: tmpdir() });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}
/** signin: one of the person's own Claude accounts in LM. Without it, the program's own sign-in. */
export type EngineState = { id: Engine; name: string; state: "ready" | "signed-out" | "missing"; account?: string; signin?: string };
/** What the study can run on: the programs the person has, on their own sign-in and on each Claude account in LM. */
export async function engineStates(env = engineEnv(), own: OwnSignin[] = []): Promise<EngineState[]> {
  const [claude, codex] = await programStates(env);
  const mine = claude!.state === "missing" ? [] : own.map((o): EngineState => ({ id: "claude", name: ENGINES.claude, state: o.state, account: o.name, signin: o.id }));
  return [...(claude!.state === "ready" || !mine.length ? [claude!] : []), ...mine, codex!];
}
async function programStates(env: Record<string, string>): Promise<EngineState[]> {
  return Promise.all((["claude", "codex"] as const).map(async (id): Promise<EngineState> => {
    const name = ENGINES[id], binary = binaryOf(id, env);
    if (!binary) return { id, name, state: "missing" };
    try {
      const r = await output(id === "claude" ? [binary, "auth", "status", "--json"] : [binary, "login", "status"], env);
      if (id === "codex") return { id, name, state: r.code === 0 ? "ready" : "signed-out" };
      const d = JSON.parse(r.out) as { loggedIn?: unknown; email?: unknown };
      return { id, name, state: d.loggedIn === true ? "ready" : "signed-out", ...(typeof d.email === "string" ? { account: d.email } : {}) };
    } catch { return { id, name, state: "signed-out" }; }
  }));
}

/** What each program is started with. Options that keep something out are only left away if this version doesn't know them
 *  and another one does the same. */
export function argsFor(engine: Engine, help: string, o: { folder: string; schema: object; schemaFile: string; lastFile: string; model?: string }): string[] {
  if (engine === "claude") {
    if (!help.includes("--json-schema") || !help.includes("--no-session-persistence")) throw new EngineError("This Claude Code is too old for this. Update it, then try again.", "update");
    return ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", "Read,Grep,Glob",
      // Reading in the folder it starts in needs no permission. Everything else would, and nobody is asked.
      "--permission-mode", "dontAsk", "--disable-slash-commands", ...(help.includes("--restricted") ? ["--restricted"] : []), "--json-schema", JSON.stringify(o.schema), ...(o.model ? ["--model", o.model] : [])];
  }
  // Codex reads the person's own ~/.codex/AGENTS.md whatever it is started with. Nothing else of their setup comes along.
  for (const flag of ["--output-schema", "--ephemeral", "--ignore-user-config"]) if (!help.includes(flag)) throw new EngineError("This Codex is too old for this. Update it, then try again.", "update");
  return ["exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "-C", o.folder, "--output-schema", o.schemaFile, "-o", o.lastFile,
    ...["apps", "plugins", "hooks", "memories", "image_generation"].flatMap((f) => ["--disable", f]), "-c", 'web_search="disabled"', "-c", 'approval_policy="never"', "-c", 'shell_environment_policy.inherit="core"',
    ...(o.model ? ["-m", o.model] : []), "-"];
}

const problem = (engine: Engine, text: string): EngineError => {
  const name = ENGINES[engine], line = redact(text).split("\n").map((l) => l.trim()).filter(Boolean)[0]?.slice(0, 300) ?? "";
  if (/log ?in|sign ?in|authenticat|session expired|unauthori[sz]ed|\b401\b|invalid api key|oauth token/i.test(text)) return new EngineError(`${name} isn't signed in, or its sign-in has run out. Sign in to it again, then start here.`, "sign-in");
  const again = /(?:try again|resets?) ((?:at|after|in|on) [^.\n"·|]{3,60})/i.exec(text)?.[1]?.trim();
  if (/usage limit|rate limit|limit reached|hit your|quota|\b429\b/i.test(text)) return new EngineError(`Your ${name} plan has reached its limit. ` + (again ? `It says to try again ${again}.` : "Start again when it has room, or use the other one."), "limit");
  return new EngineError(`${name} couldn't finish.` + (line ? " It said: " + line : ""));
};

export type Ask = { folder: string;
  /** For the form and the answer of Codex, which are files: a new folder outside the one it reads. The caller removes it too when it ends this process. */
  aside?: string;
  prompt: string; schema: object; model?: string; env?: Record<string, string>; binary?: string;
  /** The login of a Claude account in LM. Claude Code gets it as LM's own turns do, through a file that has no name. */
  login?: string;
  /** Called with the name of each file it opens, and once it starts to write. */
  onFile?: (name: string) => void; onWrite?: () => void; onStart?: (pid: number) => void; timeoutMs?: number };

/** "sessions/00*.md" in a command stands for several digests. */
const named = (path: string, folder: string) => {
  if (!/[*?[]/.test(path)) return [path];
  const glob = new Bun.Glob(basename(path));
  try { return readdirSync(join(folder, "sessions")).filter((n) => glob.match(n)); } catch { return []; }
};

/** One run. It resolves with the answer in the form of `schema`. */
export async function askEngine(engine: Engine, o: Ask): Promise<unknown> {
  const env = o.env ?? engineEnv(), binary = o.binary ?? binaryOf(engine, env);
  if (!binary) throw new EngineError(`${ENGINES[engine]} isn't installed on this Mac.`, "sign-in");
  const help = await output(engine === "claude" ? [binary, "--help"] : [binary, "exec", "--help"], env);
  const aside = o.aside ?? mkdtempSync(join(tmpdir(), "lm-bring-"));
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  const schemaFile = join(aside, "schema.json"), lastFile = join(aside, "answer.json");
  writeFileSync(schemaFile, JSON.stringify(o.schema), { mode: 0o600 });
  try {
    const args = argsFor(engine, help.out + help.err, { folder: o.folder, schema: o.schema, schemaFile, lastFile, ...(o.model ? { model: o.model } : {}) });
    // On an account in LM it has a settings folder of its own, as the usual one names whoever is signed in there.
    const settings = join(aside, "claude"), login = o.login === undefined ? undefined : openLogin(o.login);
    if (login !== undefined) mkdirSync(settings, { recursive: true, mode: 0o700 });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, args, { cwd: o.folder, stdio: ["pipe", "pipe", "pipe", ...(login === undefined ? [] : [login])],
        env: login === undefined ? env : { ...env, CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(LOGIN_FD), CLAUDE_CONFIG_DIR: settings, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } }) as ChildProcessWithoutNullStreams;
    } finally { if (login !== undefined) closeSync(login); }
    if (child.pid) o.onStart?.(child.pid);
    let answer: unknown, said = "", err = "", rest = "", late = false;
    const timer = setTimeout(() => { late = true; child.kill("SIGTERM"); }, o.timeoutMs ?? 45 * 60_000);
    child.stdin.on("error", () => { /* It ended before it read the prompt. The exit code says why. */ });
    child.stdin.end(o.prompt);
    child.stderr.on("data", (b: Buffer) => { err = (err + b.toString()).slice(-4000); });
    const searches = new Map<string, string>();
    const line = (text: string) => {
      let e: any;
      try { e = JSON.parse(text); } catch { return; }
      if (engine === "claude") {
        for (const b of Array.isArray(e.message?.content) && e.type === "assistant" ? e.message.content : []) {
          if (b?.type !== "tool_use") continue;
          if (b.name === "StructuredOutput") o.onWrite?.();
          else if (typeof b.input?.file_path === "string") o.onFile?.(b.input.file_path);
          // It can read many files with one search. The answer names them, unless it searched a single one.
          else if (b.name === "Grep" && b.input?.output_mode === "content") searches.set(b.id, String(b.input.path ?? ""));
        }
        for (const b of e.type === "user" && Array.isArray(e.message?.content) ? e.message.content : []) {
          const path = b?.type === "tool_result" && !b.is_error ? searches.get(b.tool_use_id) : undefined;
          if (path === undefined) continue;
          const found = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((c: { text?: string }) => c?.text ?? "").join("\n") : "";
          for (const name of new Set(path.endsWith(".md") ? [path] : [...found.matchAll(/^([^:\n]*?\d+\.md)[:-]/gm)].map((m) => m[1]!))) o.onFile?.(name);
        }
        if (e.type === "result") { answer = e.structured_output; said = typeof e.result === "string" ? e.result : ""; if (e.is_error) answer = undefined; }
      } else {
        const item = e.item;
        if (item?.type === "command_execution" && e.type === "item.started") for (const m of String(item.command ?? "").matchAll(/[\w./*?[\]-]+\.(?:md|json)/g)) for (const name of named(m[0], o.folder)) o.onFile?.(name);
        if (e.type === "error" || e.type === "turn.failed") said = String(e.message ?? e.error?.message ?? "");
      }
    };
    child.stdout.on("data", (b: Buffer) => {
      const lines = (rest + b.toString()).split("\n");
      rest = lines.pop()!;
      for (const l of lines) line(l);
    });
    const code = await new Promise<number | null>((done, fail) => { child.once("error", fail); child.once("close", done); }).finally(() => clearTimeout(timer));
    if (rest) line(rest);
    if (late) throw new EngineError(`${ENGINES[engine]} took longer than 45 minutes, so LM stopped it. Start again, and say what to focus on.`);
    if (engine === "codex" && code === 0 && existsSync(lastFile)) try { answer = JSON.parse(readFileSync(lastFile, "utf8")); } catch { /* not the form */ }
    if (!answer || typeof answer !== "object") throw problem(engine, scrub(said || err || "It gave no answer.", o.login));
    return answer;
  } finally { rmSync(aside, { recursive: true, force: true }); }
}
