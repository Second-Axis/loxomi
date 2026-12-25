// LM runs the owner's remote connector (#1770 W-C): when
// ~/.loxomi/remote/connector.json says enabled, the host starts the existing
// connector (packages/remote) as a child process and keeps exactly one running.
//
// - Nothing happens without connector.json {enabled: true}. The file holds no
//   secret; the connector reads the existing 0600 connector.secret itself.
// - One connector per machine: an O_EXCL lock file names the LM that runs it.
//   A live holder means this LM doesn't start one; a dead holder's lock is retaken, also
//   if another program has its process number now. Only one LM at a time looks and takes.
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
// - With a local relay in the settings (connector.json `local`), LM also runs the relay
//   (remoteRelayChild.ts) under the same lock, before the connector, and restarts it with
//   the same backoff. The connector reconnects to it by itself.
// - Each state change is written to connector-status.json (no secrets or identities)
//   for the local Settings op; LM never reads connector.secret's contents, only stats it.
// - Every LM on this machine shares that file. While one of them runs the connector, the
//   others leave the file alone, so all projects show the state of the one that does.
import { closeSync, constants, openSync, readFileSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { CHILD_ENV_KEEP, connectorStatusPath, readConnectorConfig, secretProblem, writeConnectorStatus, type ConnectorConfig, type ConnectorState } from "../../remote/src/connectorConfig";
import { remoteDir } from "../../remote/src/host";
import { processes } from "./protocol";

export const EXIT_REPLACED = 3;
export const EXIT_REPLACED_OLD_RELAY = 4;
export const COOLDOWN_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_MS = 60_000;
/** No relay socket for this long (after launch or a close) → LM restarts the connector. */
export const RECONNECT_GRACE_MS = 90_000;
/** macOS: open() also locks the file or folder for this process, or fails with EAGAIN. The lock ends with the process. */
const O_EXLOCK = process.platform === "darwin" ? 0x20 : 0;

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
  /** The local relay's entry; defaults to remoteRelayChild.ts next to this file. */
  relayEntry?: string;
  spawn?: SpawnConnector;
  now?: () => number;
  pollMs?: number;
  /** Lock owner id; defaults to this process. */
  pid?: number;
  alive?: (pid: number) => boolean;
  /** When a process began, or null if that can't be read. */
  born?: (pid: number) => number | null;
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
  private readonly relayEntry: string;
  private readonly spawnChild: SpawnConnector;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly alive: (pid: number) => boolean;
  private readonly born: (pid: number) => number | null;
  private readonly log: (line: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private poller: unknown;
  private retry: unknown;
  private watchdog: unknown;
  private child: ConnectorChild | null = null;
  private childKey = "";
  private relay: ConnectorChild | null = null;
  private relayUp = false;
  private relayProblem = "";
  private relayStartedAt = 0;
  private relayRetry: unknown;
  private relayBackoff = 1000;
  private startedAt = 0;
  private backoff = 1000;
  private locked = false;
  /** When this process began. */
  private began: number | null = null;
  /** The text of a lock whose holder was found to be the process that wrote it. */
  private confirmed = "";
  private stopping = false;
  /** Settings for which the connector was replaced by a current connector: not retried until they change. */
  private replacedFor = "";
  private current: ConnectorStatus;
  private mcpUrl: string | undefined;

  constructor(private readonly o: RemoteConnectorOpts = {}) {
    this.dir = o.dir ?? remoteDir();
    this.entry = o.entry ?? join(import.meta.dir, "remoteConnectorChild.ts");
    this.relayEntry = o.relayEntry ?? join(import.meta.dir, "remoteRelayChild.ts");
    this.spawnChild = o.spawn ?? bunSpawn;
    this.now = o.now ?? Date.now;
    this.pid = o.pid ?? process.pid;
    this.alive = o.alive ?? ((pid) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
    // On Linux, the start time that ps gives moves when the clock is set. There the process number alone counts.
    this.born = o.born ?? ((pid) => process.platform === "darwin" ? processes(pid).get(pid)?.born || null : null);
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
    this.clearRelayRetry();
    await Promise.all([this.child, this.relay].map(async (child) => {
      if (!child) return;
      child.kill("SIGTERM");
      const forced = new Promise<void>((r) => this.setTimer(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } r(); }, 3000));
      await Promise.race([child.exited.then(() => {}), forced]);
    }));
    this.child = this.relay = null;
    this.relayUp = false;
    this.disarm();
    this.releaseLock();
    this.set("off", "Remote access is off.");
  }

  /** Synchronous last resort on process exit. */
  kill() {
    this.stopping = true;
    for (const child of [this.child, this.relay]) try { child?.kill("SIGTERM"); } catch { /* gone */ }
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
      if (this.current.state !== "off" || this.child || this.relay || this.locked) { this.halt(); this.set("off", "Remote access is off."); }
      this.replacedFor = "";
      return;
    }
    // An LM of an older version writes its own state over this one, for example during an update.
    if (this.locked && this.writer() !== this.pid) this.record();
    const key = JSON.stringify(config);
    if ((this.child || this.relay || this.relayRetry !== undefined) && this.childKey !== key) {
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
    if (problem && !this.otherHolder()) { this.set("error", problem); return; }
    if (!this.takeLock()) return;
    if (config.local && !this.relayUp) {
      // The relay first; its "relay.start" line brings poll() back here for the connector.
      this.childKey = key;
      if (!this.relay && this.relayRetry === undefined) this.launchRelay();
      return;
    }
    let child: ConnectorChild;
    try {
      child = this.spawnChild([process.execPath, this.entry, this.dir], this.childEnv(), (line) => this.onLine(line));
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

  private childEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    const base = this.o.baseEnv ?? process.env;
    for (const k of CHILD_ENV_KEEP) if (base[k] !== undefined) env[k] = base[k]!;
    return env;
  }

  private launchRelay() {
    if (!this.child) this.set("starting", "Building the page and starting the relay on this machine.");
    this.relayProblem = "";
    let relay: ConnectorChild;
    try { relay = this.spawnChild([process.execPath, this.relayEntry, this.dir], this.childEnv(), (line) => { if (this.relay === relay) this.onRelayLine(line); }); }
    catch (e) { this.relayProblem = (e as Error).message; this.relayDown(-1); return; }
    this.relay = relay;
    this.relayStartedAt = this.now();
    const ended = (code: number) => { if (this.relay === relay) { this.relay = null; if (!this.stopping) this.relayDown(code); } };
    void relay.exited.then(ended, () => ended(-1));
  }

  private onRelayLine(line: string) {
    this.log("remote relay · " + line);
    let event: unknown;
    try { event = (JSON.parse(line) as { event?: unknown }).event; }
    catch { if (line.trim()) this.relayProblem = line.trim().replace(/^relay: (?:refusing to start: )?/, "").slice(0, 300); }
    if (event !== "relay.start" || this.relayUp) return;
    this.relayUp = true;
    this.poll();
  }

  /** The relay stopped or never started. A connector that is already running keeps retrying its socket meanwhile. */
  private relayDown(code: number) {
    if (this.relayUp && this.now() - this.relayStartedAt >= STABLE_MS) this.relayBackoff = 1000;
    this.relayUp = false;
    this.set("restarting", "The relay on this machine stopped: " + (this.relayProblem || "exit " + code) + (/[.!?]$/.test(this.relayProblem) ? "" : ".") + " Restarting it.");
    this.relayRetry = this.setTimer(() => { this.relayRetry = undefined; this.launchRelay(); }, this.relayBackoff);
    this.relayBackoff = Math.min(this.relayBackoff * 2, MAX_BACKOFF_MS);
  }

  private clearRelayRetry() {
    if (this.relayRetry !== undefined) this.clearTimer(this.relayRetry);
    this.relayRetry = undefined;
  }

  /** Takes the relay out of service and returns it, so the caller can wait for its port to be free. */
  private endRelay(): ConnectorChild | null {
    this.clearRelayRetry();
    const relay = this.relay;
    this.relay = null;
    this.relayUp = false;
    this.relayBackoff = 1000;
    try { relay?.kill("SIGTERM"); } catch { /* gone */ }
    return relay;
  }

  private onLine(line: string) {
    let event: string | undefined, url: unknown;
    try { ({ event, url } = JSON.parse(line) as { event?: string; url?: unknown }); } catch { /* plain text */ }
    // The relay says its MCP address right after it accepts the connector. An older one says nothing.
    if (event === "mcp.address" && this.child && typeof url === "string" && url !== this.mcpUrl) { this.mcpUrl = url; this.record(); }
    if (event === "relay.open" && this.child) { this.backoff = 1000; this.disarm(); this.mcpUrl = undefined; this.set("connected", "Connected to the relay.", this.child.pid); }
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
      this.endRelay();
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
    const child = this.child, relay = this.endRelay();
    this.child = null;
    this.disarm();
    try { child?.kill("SIGTERM"); } catch { /* gone */ }
    const ended = [child, relay].flatMap((c) => c ? [c.exited.catch(() => -1)] : []);
    // Neither was running, only a relay restart was due: start again now.
    if (ended.length) void Promise.all(ended).then(() => this.poll()); else this.poll();
  }

  /** Disabled or unusable: no child, no pending retry, no lock. */
  private halt() {
    if (this.retry !== undefined) this.clearTimer(this.retry);
    this.retry = undefined;
    const child = this.child;
    this.child = null;
    this.endRelay();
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
    this.record();
  }

  private record() {
    const { state, detail, since } = this.current;
    // Another LM runs the connector, or is about to: the file is that one's.
    if (this.o.statusFile === false || state === "locked" || !this.locked && this.otherHolder()) return;
    try {
      const mcpUrl = state === "off" ? undefined : this.mcpUrl;
      writeConnectorStatus({ version: 1, state, detail, since: new Date(since).toISOString(), host: this.pid, ...(mcpUrl ? { mcpUrl } : {}) }, this.dir);
    } catch (e) {
      this.log("Remote access · can't write connector-status.json: " + (e as Error).message);
    }
  }

  /** The LM that wrote connector-status.json last, or 0. */
  private writer(): number {
    try { return Number((JSON.parse(readFileSync(connectorStatusPath(this.dir), "utf8")) as { host?: unknown }).host) || 0; } catch { return 0; }
  }

  private lockPath() { return join(this.dir, "connector.lock"); }

  /** Another running LM that holds the lock, or 0. After a restart of the Mac, its number can belong to another program:
   *  that one began at another time than the lock says. If its start can't be read, it counts as the holder. */
  private otherHolder(): number {
    try {
      const text = readFileSync(this.lockPath(), "utf8"), { pid, at, born } = JSON.parse(text) as { pid?: number; at?: string; born?: number };
      if (!pid || pid === this.pid || !this.alive(pid)) return 0;
      if (text === this.confirmed) return pid;
      const began = this.born(pid);
      if (began === null) return pid;
      // An older LM doesn't write its start. It began before it took the lock; 10 s are for a clock that was corrected.
      if (born ? began !== born : began > Date.parse(at ?? "") + 10_000) return 0;
      this.confirmed = text;
      return pid;
    } catch { return 0; }
  }

  private takeLock(): boolean {
    if (this.locked) return true;
    // Asked first: an older LM takes a lock that is still empty for a dead one.
    this.began ??= this.born(this.pid);
    let turn: number | undefined;
    try {
      turn = openSync(this.dir, constants.O_RDONLY | constants.O_NONBLOCK | O_EXLOCK);
      const holder = this.otherHolder();
      if (holder) {
        this.set("locked", "Another Loxomi host on this machine is running the connector (pid " + holder + ").");
        return false;
      }
      // None, a dead holder's or our own leftover.
      rmSync(this.lockPath(), { force: true });
      const fd = openSync(this.lockPath(), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, JSON.stringify({ pid: this.pid, at: new Date(this.now()).toISOString(), born: this.began ?? undefined })); } finally { closeSync(fd); }
      this.locked = true;
      return true;
    } catch (e) {
      // Another LM looks or takes it right now.
      if (["EAGAIN", "EEXIST"].includes((e as NodeJS.ErrnoException).code!)) this.set("locked", "The connector lock is busy.");
      else this.set("error", "Can't take the connector lock: " + (e as Error).message);
      return false;
    } finally { if (turn !== undefined) closeSync(turn); }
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
