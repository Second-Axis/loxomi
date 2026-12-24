// LM hosts on this Mac, through LM's own launcher (`<root>/loxomi agents start|status|stop` run in the
// project directory), where root is the app's built-in LM or a checkout. The CLI stays the one place that knows how a host starts, registers
// and stops; the app never signals a host process itself. `agents start` leaves the host detached, so
// it keeps running after the app quits, exactly as from a terminal.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";

export type HostState =
  | { state: "running"; agents: number }
  | { state: "stopped"; detail: string }
  | { state: "error"; detail: string };

export type Run = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number })
  => Promise<{ code: number; stdout: string; stderr: string }>;

export const run: Run = (file, args, options) => new Promise(done => {
  execFile(file, args, { ...options, maxBuffer: 8 << 20, encoding: "utf8" }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
    done({ code, stdout: String(stdout), stderr: String(stderr) || (error && code === 1 && !stdout && !stderr ? error.message : "") });
  });
});

/** PATH for the CLI: what the app was started with (Finder gives only the system dirs), plus where bun
 *  and Homebrew live. The bun directory is the real user's, even when HOME points elsewhere. */
export function toolPath(current = process.env.PATH ?? "", home = userInfo().homedir) {
  const dirs = current.split(delimiter).filter(Boolean);
  for (const dir of [join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
    if (!dirs.includes(dir)) dirs.push(dir);
  return dirs.join(delimiter);
}

/** PATH for the built-in LM: it brings its own Bun, and Claude Code's and Codex's installers use ~/.local/bin. */
export function builtinPath(current = process.env.PATH ?? "", home = userInfo().homedir, extra: string[] = []) {
  const dirs = current.split(delimiter).filter(Boolean);
  for (const dir of [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", ...extra])
    if (!dirs.includes(dir)) dirs.push(dir);
  return dirs.join(delimiter);
}

export function launcher(root: string) {
  const file = join(root, "loxomi");
  if (!existsSync(join(root, "packages", "cli", "src", "main.ts"))) throw new Error("No LM checkout at " + root + ".");
  try { accessSync(file, constants.X_OK); } catch { throw new Error("The LM launcher " + file + " is missing or not executable."); }
  return file;
}

/** One line a person can act on, from the CLI's output. */
export function reason(out: { stdout: string; stderr: string }) {
  const text = (out.stderr || out.stdout).replace(/\x1b\[[0-9;]*m/g, "").trim();
  const line = text.split("\n").map(l => l.trim()).filter(Boolean).find(l => !/^at\s|^\s*\^/.test(l)) ?? "";
  return (line.replace(/^(error|Error):\s*/, "") || "The LM command failed.").slice(0, 400);
}

export class Hosts {
  constructor(private root: () => string, private extraStartArgs: () => string[] = () => [], private exec: Run = run,
    private env: () => NodeJS.ProcessEnv = () => ({ ...process.env, PATH: toolPath() })) {}

  private call(path: string, args: string[], timeout: number) {
    return this.exec(launcher(this.root()), ["agents", ...args], { cwd: path, env: this.env(), timeout });
  }

  async status(path: string): Promise<HostState> {
    let out;
    try { out = await this.call(path, ["status"], 20_000); }
    catch (e) { return { state: "error", detail: (e as Error).message }; }
    if (out.code === 0) {
      try {
        const roster = JSON.parse(out.stdout);
        if (Array.isArray(roster)) return { state: "running", agents: roster.length };
      } catch { /* fall through */ }
      return { state: "error", detail: "Unexpected answer from lm agents status." };
    }
    const detail = reason(out);
    // Offline or never started: the CLI's own words ("Run lm agents start…", connection refused).
    return /start|ECONNREFUSED|refused|Unable to connect|not running|No private|NO_AGENT_HOST|offline|stopped/i.test(detail)
      ? { state: "stopped", detail } : { state: "error", detail };
  }

  /** Whether no agent of a running host works or waits for its owner, and nothing is queued for one. */
  async idle(path: string): Promise<boolean> {
    try {
      const out = await this.call(path, ["status", "--summary"], 20_000);
      const s = out.code === 0 ? JSON.parse(out.stdout) as Record<string, number | null> : undefined;
      return !!s && ["working", "waitingApproval", "waitingAnswer", "unknown", "queuedMessages"].every(k => s[k] === 0);
    } catch { return false; }
  }

  /** Start the project's host, or attach to the one already running. Resolves once it answers. */
  async start(path: string): Promise<string> {
    const out = await this.call(path, ["start", ...this.extraStartArgs()], 90_000);
    if (out.code !== 0) throw new Error(reason(out));
    return out.stdout.trim().split("\n").at(-1) ?? "";
  }

  async stop(path: string): Promise<string> {
    const out = await this.call(path, ["stop"], 30_000);
    if (out.code !== 0) throw new Error(reason(out));
    return out.stdout.trim().split("\n").at(-1) ?? "";
  }
}

/** Host start options for tests (e.g. --local-only), from LM_DESKTOP_HOST_ARGS. Only the CLI's own
 *  validated flags pass; the CLI checks values again. */
export function startArgs(raw = process.env.LM_DESKTOP_HOST_ARGS ?? ""): string[] {
  const args = raw.split(/\s+/).filter(Boolean);
  const flags = new Set(["--local-only", "--watch-agents", "--native-tools"]);
  const valued = new Set(["--parallel-workers", "--default-access", "--port", "--prefer", "--tags", "--account", "--claude-model", "--codex-model"]);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flags.has(a)) out.push(a);
    else if (valued.has(a) && args[i + 1] && !args[i + 1]!.startsWith("-")) out.push(a, args[++i]!);
    else throw new Error("Unsupported host option " + a);
  }
  return out;
}
