// Keeps the host's Claude Code current (task 173).
//
// LM starts every Claude Code agent with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
// (claude.ts). That switch also turns off Claude Code's own background updater:
// `claude doctor` under it reports "Auto-updates: disabled (set by env:
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC)". A Mac whose Claude Code runs only
// as LM agents therefore never updated: 2.1.346 stayed from Dec 13 while Opus 5.6
// needed 2.1.354 ("Use Claude Code v2.1.354 or later with Opus 5.6",
// code.claude.com/docs/en/model-config).
//
// The host runs Claude Code's own updater instead, the documented manual path
// (`claude update`, code.claude.com/docs/en/setup#update-manually). It follows
// the owner's release channel and installs into ~/.local/share/claude/versions/,
// then re-points the ~/.local/bin/claude launcher. A turn already running keeps
// the binary it started, and the installer keeps any version a session on this
// Mac is running. The next turn starts the new version. Agents keep their privacy
// switch, and benchmark hosts never update, so a counted run keeps one version.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { childEnv } from "./accounts";

/** The owner's switches that turn Claude Code's updates or version checks off. Any one set keeps the host from updating. */
export const UPDATE_OPT_OUTS = [
  "DISABLE_AUTOUPDATER",
  "DISABLE_UPDATES",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DISABLE_NONESSENTIAL_TRAFFIC",
] as const;
export const UPDATE_EVERY_MS = 6 * 60 * 60_000;
export const FIRST_UPDATE_MS = 60_000;
export const UPDATE_TIMEOUT_MS = 10 * 60_000;
/** A lock older than this belongs to a host that died mid-update. */
export const STALE_LOCK_MS = 20 * 60_000;

/** The native installer's launcher: a symlink into ~/.local/share/claude/versions/. Homebrew, npm and custom launchers update their own way. */
export function nativeLauncher(binary: string, home = homedir()): boolean {
  try {
    if (!lstatSync(binary).isSymbolicLink()) return false;
    const target = resolve(dirname(binary), readlinkSync(binary));
    return target.startsWith(join(home, ".local", "share", "claude", "versions") + sep);
  } catch {
    return false;
  }
}

/** The `env` block of the owner's ~/.claude/settings.json, where Claude Code reads DISABLE_AUTOUPDATER. */
export function settingsEnv(home = homedir()): Record<string, unknown> {
  try {
    const env = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))?.env;
    return env && typeof env === "object" ? env : {};
  } catch {
    return {};
  }
}

export type UpdatePlan = { run: true } | { run: false; reason: "benchmark" | "not_native" | "opted_out" };
/** Whether this host keeps Claude Code current. Pure apart from `native`. */
export function claudeUpdatePlan(o: {
  binary: string;
  benchmark: boolean;
  env: Record<string, string | undefined>;
  settings: Record<string, unknown>;
  native: (binary: string) => boolean;
}): UpdatePlan {
  if (o.benchmark) return { run: false, reason: "benchmark" };
  const set = (v: unknown) => v !== undefined && v !== "" && v !== "0" && v !== false;
  if (UPDATE_OPT_OUTS.some((name) => set(o.env[name]) || set(o.settings[name]))) return { run: false, reason: "opted_out" };
  if (!o.native(o.binary)) return { run: false, reason: "not_native" };
  return { run: true };
}

export type UpdateResult =
  | { state: "updated"; from: string; to: string }
  | { state: "current"; version?: string }
  | { state: "busy" }
  | { state: "failed"; exitCode: number | null };
type Spawn = (cmd: string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<{ exitCode: number | null; output: string }>;
const spawnUpdate: Spawn = async (cmd, { env, timeoutMs }) => {
  const child = Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const exitCode = await child.exited;
  clearTimeout(timer);
  return { exitCode, output: out + "\n" + err };
};

/** One exclusive update across this Mac's LM hosts, then `claude update`. Only the version line of its output is read. */
export async function updateClaudeCode(o: { binary: string; lockDir: string; spawn?: Spawn; now?: () => number; timeoutMs?: number }): Promise<UpdateResult> {
  const now = o.now ?? Date.now;
  mkdirSync(o.lockDir, { recursive: true, mode: 0o700 });
  const lock = join(o.lockDir, "claude-update.lock");
  try {
    if (existsSync(lock) && now() - statSync(lock).mtimeMs > STALE_LOCK_MS) unlinkSync(lock);
    closeSync(openSync(lock, "wx", 0o600));
  } catch {
    return { state: "busy" };
  }
  try {
    // The child allowlist only: no credential (the update needs none) and no privacy switch.
    const { exitCode, output } = await (o.spawn ?? spawnUpdate)([o.binary, "update"], { env: childEnv(), timeoutMs: o.timeoutMs ?? UPDATE_TIMEOUT_MS });
    const updated = /updated from (\d+\.\d+\.\d+\S*) to version (\d+\.\d+\.\d+\S*)/.exec(output);
    if (exitCode === 0 && updated) return { state: "updated", from: updated[1]!, to: updated[2]! };
    if (exitCode !== 0) return { state: "failed", exitCode };
    const current = /up to date \((\d+\.\d+\.\d+\S*)\)/.exec(output)?.[1];
    return current ? { state: "current", version: current } : { state: "current" };
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

/** An LM benchmark host on this Mac (`serve ... --benchmark`). Its counted run keeps the Claude Code it started with. */
export function benchmarkHostRunning(): boolean {
  try {
    return Bun.spawnSync(["/usr/bin/pgrep", "-f", "main\\.ts serve .*--benchmark"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
}

export function updateLine(r: UpdateResult): string | undefined {
  if (r.state === "updated") return `Claude Code · updated ${r.from} → ${r.to} · new turns use it`;
  if (r.state === "failed") return `Claude Code · update failed (exit ${r.exitCode ?? "killed"}) · run claude update to see why`;
  return undefined;
}

/**
 * Runs Claude Code's updater a minute after the host starts, then every six
 * hours, skipping a check while an LM benchmark host runs on this Mac. Prints a
 * line only when the version changed or the update failed.
 * Returns a stop function. Timers never keep the process alive.
 */
export function keepClaudeCodeCurrent(o: {
  /** Default: the native launcher ~/.local/bin/claude, the binary agents run (engines.ts). */
  binary?: string;
  benchmark: boolean;
  lockDir: string;
  env?: Record<string, string | undefined>;
  home?: string;
  log?: (line: string) => void;
  update?: typeof updateClaudeCode;
  benchmarkRunning?: () => boolean;
  firstMs?: number;
  everyMs?: number;
}): { plan: UpdatePlan; stop: () => void } {
  const home = o.home ?? homedir();
  const binary = o.binary ?? join(home, ".local", "bin", "claude");
  // Read again before every update, so an opt-out the owner adds later applies without a restart.
  const current = () => claudeUpdatePlan({
    binary, benchmark: o.benchmark, env: o.env ?? process.env, settings: settingsEnv(home),
    native: (b) => nativeLauncher(b, home),
  });
  const plan = current();
  if (!plan.run) return { plan, stop: () => {} };
  const log = o.log ?? ((line: string) => console.log(line));
  let running = false;
  const tick = async () => {
    // A counted run on this Mac keeps one version from start to end: wait for the next interval.
    if (running || !current().run || (o.benchmarkRunning ?? benchmarkHostRunning)()) return;
    running = true;
    try {
      const line = updateLine(await (o.update ?? updateClaudeCode)({ binary, lockDir: o.lockDir }));
      if (line) log(line);
    } catch {
      log("Claude Code · update failed · run claude update to see why");
    } finally {
      running = false;
    }
  };
  let every: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void tick();
    every = setInterval(() => void tick(), o.everyMs ?? UPDATE_EVERY_MS);
    every.unref?.();
  }, o.firstMs ?? FIRST_UPDATE_MS);
  first.unref?.();
  return { plan, stop: () => { clearTimeout(first); if (every) clearInterval(every); } };
}
