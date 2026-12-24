// Workspaces (DESIGN.md §7): the execution environment as a leased resource.
// The manager enforces the attach policy — `lazy` is the default and the
// G1 guarantee: a conversation that never touches a grounded tool never
// touches a workspace.

import type { ShellSandbox } from "./sandbox";
import type { Principal } from "../types";
import { mkdir, readFile, writeFile, readdir, lstat, open, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, sep, dirname } from "node:path";

// ── Background processes ────────────────────────────────────────────────
// A development server started with `&` outlives its shell. Its process
// group is tracked so the sandbox's temporary HOME stays until the group
// exits, the workspace can stop it, and the host never leaves it behind.
interface Background { pgid: number; root: string; dispose(): void }
const background = new Map<number, Background>();
let reaper: ReturnType<typeof setInterval> | undefined;
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
function reap() {
  for (const [pgid, job] of background) {
    if (groupAlive(pgid)) continue;
    background.delete(pgid);
    job.dispose();
  }
  if (!background.size && reaper) {
    clearInterval(reaper);
    reaper = undefined;
  }
}
function track(job: Background) {
  background.set(job.pgid, job);
  reaper ??= setInterval(reap, 1000);
  reaper.unref?.();
}
/** Signal a process, everything it started and, with `group`, its process
 *  group. A command such as `timeout` runs in a group of its own, so signalling
 *  one group would leave it and its children running. False if nothing was there. */
export function signalTree(pid: number, signal: NodeJS.Signals, group = false): boolean {
  const found = new Set([pid]);
  try {
    const out = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid="], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    const rows = out.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number) as [number, number, number]);
    if (group) for (const [id, , pgid] of rows) if (pgid === pid) found.add(id);
    const children = new Map<number, number[]>();
    for (const [id, parent] of rows) children.set(parent, [...(children.get(parent) ?? []), id]);
    // A Set visits what is added while it is iterated.
    for (const id of found) for (const child of children.get(id) ?? []) if (child !== process.pid) found.add(child);
  } catch { /* Without a process list, signal what is known. */ }
  let sent = false;
  for (const id of [...(group ? [-pid] : []), ...found])
    try { process.kill(id, signal); sent = true; } catch { /* already gone */ }
  return sent;
}
/** Stop every tracked background group, optionally only under one root. */
export function stopBackground(root?: string, signal: NodeJS.Signals = "SIGTERM"): number {
  let stopped = 0;
  for (const [pgid, job] of background) {
    if (root && job.root !== root) continue;
    if (signalTree(pgid, signal, true)) stopped++;
  }
  // SIGKILL cannot be ignored, so the group is finished.
  if (signal === "SIGKILL") {
    for (const [pgid, job] of background) {
      if (root && job.root !== root) continue;
      background.delete(pgid);
      job.dispose();
    }
  }
  return stopped;
}
/** Process groups still running in the background, for status and tests. */
export const backgroundGroups = (root?: string) =>
  [...background.values()].filter((job) => !root || job.root === root).map((job) => job.pgid);
process.on("exit", () => stopBackground(undefined, "SIGKILL"));

function processGroup(pid: number): number | undefined {
  try {
    const out = Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const value = Number(out.stdout.toString().trim());
    return out.exitCode === 0 && Number.isInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined; // Unknown group: fall through to the sandbox.
  }
}

// `kill [-SIGNAL] PID...` naming only processes this workspace started in
// the background. The sandbox cannot signal other processes, so the harness
// delivers it, and only to tracked groups under the same root.
const KILL = /^\s*kill(?:\s+-(?:s\s+)?([A-Z]+|[0-9]+))?(?:\s+--)?((?:\s+-?[0-9]+)+)\s*$/;
const SIGNALS = new Set(["TERM", "INT", "HUP", "KILL", "QUIT", "USR1", "USR2"]);

const PIPE_GRACE_MS = 300;
function drain(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  let open = true;
  const done = (async () => {
    for await (const chunk of stream) if (open) text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  return {
    done,
    text() {
      if (open) text += decoder.decode();
      open = false;
      return text;
    },
  };
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ExecOptions {
  timeoutMs?: number;
  requester?: Principal;
  signal?: AbortSignal;
}

export interface Workspace {
  readonly id: string;
  readonly kind: "local" | "container" | "remote";
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  editFile(path: string, oldText: string, newText: string): Promise<void>;
  ls(path: string, requester?: Principal): Promise<string[]>;
  /** Create a new file with exactly these bytes (#1607 saveAs): never
   *  overwrites, never through a symbolic link, and the bytes on disk must
   *  hash to `sha256` or the file is removed. Optional: a workspace without it
   *  can't save attachments. */
  createFile?(path: string, bytes: Uint8Array, sha256: string): Promise<void>;
}

/**
 * Host-process workspace rooted at a directory. Path confinement is a
 * correctness guard against escaping the root via `..` — NOT a security
 * boundary (DESIGN.md §13: local means the user's own machine).
 */
export class LocalWorkspace implements Workspace {
  readonly id: string;
  readonly kind = "local" as const;
  protected root: string;

  constructor(
    root: string,
    id = "local",
    private readonly sandbox?: ShellSandbox,
    private readonly externalListing?: (path: string, requester: Principal) => string | undefined,
  ) {
    this.root = resolve(root);
    this.id = id;
  }

  protected confine(path: string): string {
    const abs = resolve(this.root, path);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) {
      throw new Error(`workspace: path escapes root: ${path}`);
    }
    return abs;
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    opts.signal?.throwIfAborted();
    const stop = this.stopTracked(cmd);
    if (stop) return stop;
    const launch = this.sandbox?.launch(this.root, cmd, opts.requester);
    let pgid: number | undefined;
    try {
      const result = await this.execute(launch?.argv ?? ["bash", "-c", cmd], launch?.env, opts.timeoutMs ?? 120_000, opts.signal,
        (pid) => { pgid = pid; });
      if (pgid && process.platform !== "win32" && groupAlive(pgid))
        result.stderr += (result.stderr && !result.stderr.endsWith("\n") ? "\n" : "") +
          `[loxomi] background process group ${pgid} is still running. Stop it with: kill -- -${pgid}\n`;
      return result;
    } finally {
      // Keep the sandbox's temporary HOME while background jobs still use it.
      if (pgid && process.platform !== "win32" && groupAlive(pgid))
        track({ pgid, root: this.root, dispose: () => launch?.dispose() });
      else launch?.dispose();
    }
  }

  /** Background process groups this workspace started that are still running. */
  background(): number[] {
    reap();
    return backgroundGroups(this.root);
  }

  /** Stop this workspace's background processes. */
  stopBackground(signal: NodeJS.Signals = "SIGTERM"): number {
    return stopBackground(this.root, signal);
  }

  private stopTracked(cmd: string): ExecResult | undefined {
    const m = KILL.exec(cmd);
    // A read-only shell cannot stop work it could not have started.
    if (!m || process.platform === "win32" || this.sandbox?.mode === "read-only") return;
    const name = (m[1] ?? "TERM").toUpperCase();
    const signal = /^[0-9]+$/.test(name) ? Number(name) : SIGNALS.has(name) ? (("SIG" + name) as NodeJS.Signals) : undefined;
    if (signal === undefined) return;
    const ids = m[2]!.trim().split(/\s+/).map(Number);
    const mine = new Set(backgroundGroups(this.root));
    const targets = ids.map((id) => (id < 0 ? -id : processGroup(id)));
    // Anything else falls through to the sandbox, which refuses it.
    if (!ids.length || targets.some((g) => g === undefined || !mine.has(g))) return;
    try {
      for (const id of ids) process.kill(id, signal);
    } catch (e) {
      return { code: 1, stdout: "", stderr: `kill: ${(e as NodeJS.ErrnoException).code ?? "failed"}\n` };
    }
    return { code: 0, stdout: "", stderr: "" };
  }

  private async execute(
    argv: string[], env: Record<string, string> | undefined, timeoutMs: number, signal?: AbortSignal,
    started?: (pid: number) => void,
  ): Promise<ExecResult> {
    const proc = Bun.spawn(argv, {
      // Isolate the shell's process group so stopping a pipeline only affects this tool.
      detached: process.platform !== "win32",
      ...(env ? { env } : {}),
      stdin: "ignore",
      cwd: this.root,
      stdout: "pipe",
      stderr: "pipe",
    });
    started?.(proc.pid);
    const stop = () => {
      if (process.platform !== "win32" && signalTree(proc.pid, "SIGKILL", true)) return;
      if (proc.exitCode === null) proc.kill("SIGKILL");
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const out = drain(proc.stdout);
      const err = drain(proc.stderr);
      const code = await proc.exited;
      // A background job may keep the pipes open. Return once the shell has
      // exited and output has settled, and keep draining so it never blocks.
      await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(PIPE_GRACE_MS)]);
      signal?.throwIfAborted();
      return { code, stdout: out.text(), stderr: err.text() };
    } finally {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
    }
  }

  async readFile(path: string): Promise<string> {
    return readFile(this.confine(path), "utf8");
  }

  async writeFile(path: string, content: string): Promise<void> {
    const abs = this.confine(path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  async editFile(path: string, oldText: string, newText: string): Promise<void> {
    const abs = this.confine(path);
    const current = await readFile(abs, "utf8");
    const first = current.indexOf(oldText);
    if (first === -1) throw new Error(`workspace: oldText not found in ${path}`);
    if (current.indexOf(oldText, first + 1) !== -1) {
      throw new Error(`workspace: oldText is not unique in ${path}`);
    }
    await writeFile(abs, current.replace(oldText, newText), "utf8");
  }

  async createFile(path: string, bytes: Uint8Array, sha256: string): Promise<void> {
    const abs = this.confine(path);
    if (abs === this.root) throw new Error(`workspace: not a file path: ${path}`);
    // Every existing directory between the root and the file must be a real
    // directory. The last component is covered by O_EXCL|O_NOFOLLOW below.
    const parts = abs.slice(this.root.length + 1).split(sep);
    let cur = this.root;
    for (const part of parts.slice(0, -1)) {
      cur += sep + part;
      const st = await lstat(cur).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return null; throw e; });
      if (!st) break;
      if (st.isSymbolicLink()) throw new Error(`workspace: ${path} goes through a symbolic link`);
      if (!st.isDirectory()) throw new Error(`workspace: ${path} is under a file, not a directory`);
    }
    await mkdir(dirname(abs), { recursive: true });
    // Exclusive create: an existing file, directory or symlink at the target is refused, never replaced.
    const fh = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
      .catch((e: NodeJS.ErrnoException) => {
        throw new Error(e.code === "EEXIST" ? `workspace: ${path} already exists; saveAs never overwrites` : `workspace: can't create ${path}: ${e.code ?? e.message}`);
      });
    let ok = false;
    try {
      for (let off = 0; off < bytes.length;) off += (await fh.write(bytes, off, bytes.length - off)).bytesWritten;
      await fh.sync();
      ok = true;
    } finally {
      await fh.close();
      if (!ok) await unlink(abs).catch(() => {});
    }
    const check = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    let digest: string;
    try { digest = createHash("sha256").update(await check.readFile()).digest("hex"); } finally { await check.close(); }
    if (digest !== sha256) {
      await unlink(abs).catch(() => {});
      throw new Error(`workspace: ${path} did not verify after writing; it was removed`);
    }
  }

  async ls(path: string, requester?: Principal): Promise<string[]> {
    // Only a local policy can authorize a second location for readdir.
    // Never let that location become the root for reads, writes or exec.
    const directory = requester && this.externalListing?.(path, requester);
    return readdir(directory ?? this.confine(path));
  }
}

/**
 * A workspace whose file tools run in the same OS sandbox as its shell (task 551). LocalWorkspace opens files in the
 * host's own process, where a link that a job made, or swaps in at the right moment, leads anywhere the owner can
 * write. Here the kernel decides on the file that is really opened.
 */
export class SandboxedWorkspace extends LocalWorkspace {
  constructor(root: string, id: string, shell: ShellSandbox, private readonly files: ShellSandbox) {
    super(root, id, shell);
  }

  /** Runs `script` in the sandbox with the confined path as $1. */
  async run(script: string, args: string[] = [], input?: Uint8Array): Promise<Uint8Array> {
    const launch = this.files.launch(this.root, script);
    try {
      const proc = Bun.spawn([...launch.argv, "loxomi", ...args], { cwd: this.root, env: launch.env,
        stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) throw new Error("workspace: " + (err.trim().split("\n").at(-1) || "the file tool stopped with code " + code));
      return new Uint8Array(out);
    } finally {
      launch.dispose();
    }
  }

  override async readFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.run('[ -f "$1" ] || { echo "$1: not a file" >&2; exit 1; }; exec cat -- "$1"', [this.confine(path)]));
  }

  override async writeFile(path: string, content: string): Promise<void> {
    await this.run('mkdir -p -- "${1%/*}" && cat > "$1"', [this.confine(path)], new TextEncoder().encode(content));
  }

  override async editFile(path: string, oldText: string, newText: string): Promise<void> {
    const current = await this.readFile(path);
    const first = current.indexOf(oldText);
    if (first === -1) throw new Error(`workspace: oldText not found in ${path}`);
    if (current.indexOf(oldText, first + 1) !== -1) throw new Error(`workspace: oldText is not unique in ${path}`);
    await this.writeFile(path, current.replace(oldText, () => newText));
  }

  override async createFile(path: string, bytes: Uint8Array, sha256: string): Promise<void> {
    const abs = this.confine(path);
    if (abs === this.root) throw new Error(`workspace: not a file path: ${path}`);
    // noclobber creates the file exclusively, so an existing file or link is refused, never replaced.
    await this.run('mkdir -p -- "${1%/*}" && set -C && cat > "$1"', [abs], bytes);
    const digest = createHash("sha256").update(await this.run('exec cat -- "$1"', [abs])).digest("hex");
    if (digest === sha256) return;
    await this.run('rm -f -- "$1"', [abs]).catch(() => {});
    throw new Error(`workspace: ${path} did not verify after writing; it was removed`);
  }

  override async ls(path: string): Promise<string[]> {
    return new TextDecoder().decode(await this.run('exec ls -A -- "$1/"', [this.confine(path)])).split("\n").filter(Boolean);
  }
}

// ---------------------------------------------------------------------------

export type AttachPolicy = "eager" | "lazy" | "none";

/**
 * Lease manager: owns WHEN a workspace exists. Instruments attach count so
 * the "pure turns never touch a workspace" guarantee is a testable number.
 */
export class WorkspaceManager {
  readonly policy: AttachPolicy;
  private factory: () => Promise<Workspace>;
  private current: Workspace | null = null;
  private attaching: Promise<Workspace> | null = null;
  attachCount = 0;

  constructor(policy: AttachPolicy, factory: () => Promise<Workspace>) {
    this.policy = policy;
    this.factory = factory;
  }

  async ensure(): Promise<Workspace> {
    if (this.policy === "none") {
      throw new Error("workspace: this session has attach policy 'none' — grounded tools are unavailable");
    }
    if (this.current) return this.current;
    if (!this.attaching) {
      this.attaching = this.factory().then((ws) => {
        this.current = ws;
        this.attachCount++;
        this.attaching = null;
        return ws;
      });
    }
    return this.attaching;
  }

  attached(): boolean {
    return this.current !== null;
  }

  detach(): void {
    this.current = null;
  }
}
