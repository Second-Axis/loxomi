// LM runs the owner's remote connector (#1770 W-C): when
// ~/.loxomi/remote/connector.json says enabled, the host starts the existing
// connector (packages/remote) as a child process and keeps exactly one running.
//
// - Nothing happens without connector.json {enabled: true}. The file holds no
//   secret; the connector reads the existing 0600 connector.secret itself.
// - One connector per machine: an O_EXCL lock file names the LM that runs it.
//   A live holder means this LM doesn't start one; a dead holder's lock is retaken.
// - The child gets a minimal environment (HOME, PATH, USER, TMPDIR, LANG). It reads
//   connector.json itself from the directory named in its argv. Provider keys and
//   the rest of LM's environment never reach it.
// - The child exits when LM goes away (its stdin closes), so a crashed LM never
//   leaves an orphan that a restarted LM would duplicate.
// - Exit codes from the connector: EXIT_REPLACED (another current connector holds
//   this id) stops it until the settings change or LM restarts;
//   EXIT_REPLACED_OLD_RELAY (an older relay replaced it) cools down, then retries,
//   so the order of the LM restart and the relay release doesn't matter.
//   Anything else restarts with backoff (1 s, doubling, at most 60 s).
// - "connected" means the relay socket is open now: the child reports relay.open and
//   relay.closed. If the relay stays unreachable for RECONNECT_GRACE_MS after a close
//   (or after launch), LM restarts the connector itself, so a connector that gave up
//   reconnecting is retried with backoff instead of sitting idle.
// - Each state change is written to connector-status.json (no secrets or identities)
//   for the local Settings op; LM never reads connector.secret's contents, only stats it.
import { closeSync, constants, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CHILD_ENV_KEEP, readConnectorConfig, secretProblem, writeConnectorStatus, type ConnectorConfig, type ConnectorState } from "../../remote/src/connectorConfig";
import { remoteDir } from "../../remote/src/host";

export const EXIT_REPLACED = 3;
export const EXIT_REPLACED_OLD_RELAY = 4;
export const COOLDOWN_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_MS = 60_000;
/** No relay socket for this long (after launch or a close) → LM restarts the connector. */
export const RECONNECT_GRACE_MS = 90_000;

export type { ConnectorState };
export interface ConnectorStatus { state: ConnectorState; detail: string; since: number; pid?: number }

/** A running connector process, as the supervisor sees it. */
export interface ConnectorChild {
  pid: number;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}
export type SpawnConnector = (cmd: string[], env: Record<string, string>, onLine: (line: string) => void) => ConnectorChild;

export interface RemoteConnectorOpts {
  dir?: string;
  /** The child entry; defaults to remoteConnectorChild.ts next to this file. */
  entry?: string;
  spawn?: SpawnConnector;
  now?: () => number;
  pollMs?: number;
  /** Lock owner id; defaults to this process. */
  pid?: number;
  alive?: (pid: number) => boolean;
  baseEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  insecureLoopback?: boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** Write connector-status.json on each change (default true). */
  statusFile?: boolean;
}


/** Spawns with stdin piped and kept open: the child exits on EOF, i.e. when LM is gone. */
export const bunSpawn: SpawnConnector = (cmd, env, onLine) => {
  const proc = Bun.spawn(cmd, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of stream) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    if (buf) onLine(buf);
  };
  void pump(proc.stdout).catch(() => {});
  void pump(proc.stderr).catch(() => {});
  return { pid: proc.pid, exited: proc.exited, kill: (signal) => proc.kill(signal) };
};

export class RemoteConnector {
  private readonly dir: string;
  private readonly entry: string;
  private readonly spawnChild: SpawnConnector;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly log: (line: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private poller: unknown;
  private retry: unknown;
  private watchdog: unknown;
  private child: ConnectorChild | null = null;
  private childKey = "";
  private startedAt = 0;
  private backoff = 1000;
  private locked = false;
  private stopping = false;
  /** Settings for which the connector was replaced by a current connector: not retried until they change. */
  private replacedFor = "";
  private current: ConnectorStatus;

  constructor(private readonly o: RemoteConnectorOpts = {}) {
    this.dir = o.dir ?? remoteDir();
    this.entry = o.entry ?? join(import.meta.dir, "remoteConnectorChild.ts");
    this.spawnChild = o.spawn ?? bunSpawn;
    this.now = o.now ?? Date.now;
    this.pid = o.pid ?? process.pid;
    this.alive = o.alive ?? ((pid) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
    this.log = o.log ?? ((line) => console.log(line));
    this.setTimer = o.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); (t as { unref?: () => void }).unref?.(); return t; });
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.current = { state: "off", detail: "Remote access is off.", since: this.now() };
  }

  status(): ConnectorStatus { return { ...this.current }; }

  /** Poll connector.json now and then every pollMs (default 5 s). */
  start() {
    this.stopping = false;
    this.poll();
    const every = this.o.pollMs ?? 5000;
    const tick = () => { this.poll(); this.poller = this.setTimer(tick, every); };
    this.poller = this.setTimer(tick, every);
  }

  /** LM is stopping: end the child (SIGTERM, then SIGKILL after 3 s) and release the lock. */
  async stop() {
    this.stopping = true;
    if (this.poller !== undefined) this.clearTimer(this.poller);
    if (this.retry !== undefined) this.clearTimer(this.retry);
    this.poller = this.retry = undefined;
    const child = this.child;
    if (child) {
      child.kill("SIGTERM");
      const forced = new Promise<void>((r) => this.setTimer(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } r(); }, 3000));
      await Promise.race([child.exited.then(() => {}), forced]);
    }
    this.child = null;
    this.disarm();
    this.releaseLock();
    this.set("off", "Remote access is off.");
  }

  /** Synchronous last resort on process exit. */
  kill() {
    this.stopping = true;
    try { this.child?.kill("SIGTERM"); } catch { /* gone */ }
    this.releaseLock();
    if (this.current.state !== "off") this.set("off", "Remote access is off.");
  }

  poll() {
    if (this.stopping) return;
    let config: ConnectorConfig | null;
    try {
      config = readConnectorConfig(this.dir, this.o.insecureLoopback ? { insecureLoopback: true } : {});
    } catch (e) {
      this.halt();
      this.set("error", (e as Error).message);
      return;
    }
    if (!config?.enabled) {
      if (this.current.state !== "off" || this.child || this.locked) { this.halt(); this.set("off", "Remote access is off."); }
      this.replacedFor = "";
      return;
    }
    const key = JSON.stringify(config);
    if (this.child && this.childKey !== key) {
      // Settings changed: restart with the new ones.
      this.endChild();
      return;
    }
    if (this.child || this.retry !== undefined) return;
    if (this.replacedFor === key) return;
    this.replacedFor = "";
    this.launch(config, key);
  }

  private launch(config: ConnectorConfig, key: string) {
    const problem = secretProblem(this.dir);
    if (problem) { this.set("error", problem); return; }
    if (!this.takeLock()) return;
    const env: Record<string, string> = {};
    const base = this.o.baseEnv ?? process.env;
    for (const k of CHILD_ENV_KEEP) if (base[k] !== undefined) env[k] = base[k]!;
    let child: ConnectorChild;
    try {
      child = this.spawnChild([process.execPath, this.entry, this.dir], env, (line) => this.onLine(line));
    } catch (e) {
      this.set("error", "The connector didn't start: " + (e as Error).message);
      this.schedule(config);
      return;
    }
    this.child = child;
    this.childKey = key;
    this.startedAt = this.now();
    this.set("starting", "Connecting to the relay.", child.pid);
    this.arm(child);
    void child.exited.then((code) => this.onExit(child, code), () => this.onExit(child, -1));
  }

  private onLine(line: string) {
    let event: string | undefined;
    try { event = (JSON.parse(line) as { event?: unknown }).event as string | undefined; } catch { /* plain text */ }
    if (event === "relay.open" && this.child) { this.backoff = 1000; this.disarm(); this.set("connected", "Connected to the relay.", this.child.pid); }
    if (event === "relay.closed" && this.child) {
      this.set("restarting", "Lost the relay connection. Reconnecting.", this.child.pid);
      if (this.watchdog === undefined) this.arm(this.child);
    }
    // The connector redacts its own lines (secret, tokens); they're passed through as is.
    this.log("remote connector · " + line);
  }

  private onExit(child: ConnectorChild, code: number) {
    if (this.child !== child) return;
    this.child = null;
    this.disarm();
    if (this.stopping) return;
    const key = this.childKey;
    if (code === EXIT_REPLACED) {
      this.replacedFor = key;
      this.releaseLock();
      this.set("replaced", "Another connector is connected for this account. This one stays stopped.");
      return;
    }
    if (code === EXIT_REPLACED_OLD_RELAY) {
      this.set("cooldown", "Another connector replaced this one. Trying again in 5 minutes.");
      this.retry = this.setTimer(() => { this.retry = undefined; this.poll(); }, COOLDOWN_MS);
      return;
    }
    if (this.now() - this.startedAt >= STABLE_MS) this.backoff = 1000;
    this.set("restarting", "The connector stopped (exit " + code + "). Restarting.");
    this.retry = this.setTimer(() => { this.retry = undefined; this.poll(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private schedule(_config: ConnectorConfig) {
    this.retry = this.setTimer(() => { this.retry = undefined; this.poll(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  /** The relay must be reachable within RECONNECT_GRACE_MS, or LM restarts the connector (onExit backs off). */
  private arm(child: ConnectorChild) {
    this.disarm();
    this.watchdog = this.setTimer(() => {
      this.watchdog = undefined;
      if (this.child !== child) return;
      this.set("restarting", "The relay stayed unreachable for " + RECONNECT_GRACE_MS / 1000 + " seconds. Restarting the connector.", child.pid);
      try { child.kill("SIGTERM"); } catch { /* gone */ }
    }, RECONNECT_GRACE_MS);
  }

  private disarm() {
    if (this.watchdog !== undefined) this.clearTimer(this.watchdog);
    this.watchdog = undefined;
  }

  /** Stop the child for a settings change; the next poll starts it with the new ones. */
  private endChild() {
    const child = this.child;
    this.child = null;
    this.disarm();
    try { child?.kill("SIGTERM"); } catch { /* gone */ }
    if (child) void child.exited.then(() => this.poll(), () => this.poll());
  }

  /** Disabled or unusable: no child, no pending retry, no lock. */
  private halt() {
    if (this.retry !== undefined) this.clearTimer(this.retry);
    this.retry = undefined;
    const child = this.child;
    this.child = null;
    this.disarm();
    try { child?.kill("SIGTERM"); } catch { /* gone */ }
    this.backoff = 1000;
    this.releaseLock();
  }

  private set(state: ConnectorState, detail: string, pid?: number) {
    const changed = this.current.state !== state || this.current.detail !== detail;
    this.current = { state, detail, since: changed ? this.now() : this.current.since, ...(pid !== undefined ? { pid } : {}) };
    if (!changed) return;
    this.log("Remote access · " + state + " · " + detail);
    if (this.o.statusFile === false) return;
    try {
      writeConnectorStatus({ version: 1, state, detail, since: new Date(this.current.since).toISOString(), host: this.pid }, this.dir);
    } catch (e) {
      this.log("Remote access · can't write connector-status.json: " + (e as Error).message);
    }
  }

  private lockPath() { return join(this.dir, "connector.lock"); }

  private takeLock(): boolean {
    if (this.locked) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath(), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeSync(fd, JSON.stringify({ pid: this.pid, at: new Date(this.now()).toISOString() })); } finally { closeSync(fd); }
        this.locked = true;
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") { this.set("error", "Can't take the connector lock: " + (e as Error).message); return false; }
        let holder = 0;
        try { holder = Number((JSON.parse(readFileSync(this.lockPath(), "utf8")) as { pid?: unknown }).pid) || 0; } catch { holder = 0; }
        if (holder && holder !== this.pid && this.alive(holder)) {
          this.set("locked", "Another Loxomi host on this machine is running the connector (pid " + holder + ").");
          return false;
        }
        // A dead holder (or our own leftover): retake it.
        try { unlinkSync(this.lockPath()); } catch { /* raced */ }
      }
    }
    this.set("locked", "The connector lock is busy.");
    return false;
  }

  private releaseLock() {
    if (!this.locked) return;
    this.locked = false;
    try {
      const holder = Number((JSON.parse(readFileSync(this.lockPath(), "utf8")) as { pid?: unknown }).pid) || 0;
      if (holder === this.pid) unlinkSync(this.lockPath());
    } catch { /* already gone */ }
  }
}
