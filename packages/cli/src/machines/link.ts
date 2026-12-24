// One link per connected machine: a small background process (lm machines daemon ID)
// that owns the machine's single SSH master connection and everything riding on it.
//
//   - Connects with the system ssh (ssh.ts), probes the remote, and runs setup only
//     when the caller confirmed it (--setup or POST /setup {confirm:true}).
//   - Opens projects: starts or attaches to the remote LM host and web UI (lm machines
//     up PATH on the remote), forwards the web UI through one local proxy (proxy.ts),
//     and forwards a project's host on demand for remote-client routing.
//   - Reconnects after a drop with backoff (1 s doubling to 30 s), keeping its local
//     ports, then restores forwards and reattaches opened projects.
//   - Lives while a holder is attached (an open GET /events) or it is pinned (a remote
//     client's machine-connect). Ends on POST /disconnect, or 5 s after the last holder
//     leaves when not pinned.
//
// Control: HTTP over <root>/machines/run/<id>.sock (0700 directory, owner only).
// Status: <root>/machines/run/<id>.json, rewritten on every change, no secrets.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { atomicFile, privateDir } from "../accounts";
import type {
  ConnectionEvent, ConnectStepId, ConnectUi, LinkHook, MachineError, MachinePrompt, MachineRecord, MachineState, OpenProject, ProjectView,
  RemoteCheck, RemoteExec, SshKey,
} from "./contract";
import { remoteProjectId } from "./contract";
import { linkHooks } from "./hooks";
import { createKey, installKey, keyInfo, listKeys, verifyKeyLogin } from "./keys";
import { hostKeyAnswer, parsePrompt, promptKey, type ParsedPrompt } from "./prompts";
import { WebProxy } from "./proxy";
import { localCommit, probe, remoteLm, runSetup, stopWebOf } from "./remote";
import { classify, hostKeyChange, machineError, remoteExec, replaceCommand, spawnMaster, sshControl } from "./ssh";
import { codeOf, failure, MachineFailure, MachineStore } from "./store";

export interface LinkPaths { dir: string; sock: string; ssh: string; status: string; lock: string }
export function linkPaths(root: string, id: string): LinkPaths {
  const dir = join(root, "machines", "run");
  const short = createHash("sha256").update(id).digest("hex").slice(0, 12);
  return { dir, sock: join(dir, id + ".sock"), ssh: join(dir, short + ".ssh"), status: join(dir, id + ".json"), lock: join(dir, id + ".lock") };
}

/** What <id>.json holds. */
export interface LinkStatus {
  version: 1;
  machine: string;
  pid: number;
  state: MachineState;
  detail: string;
  since: string;
  lastError?: MachineError;
  check?: RemoteCheck;
  open: OpenProject[];
  pinned: boolean;
  holders: number;
  updatedAt: string;
  /** task 120: how the current connection logged in. */
  login?: "key" | "password";
  /** task 120: questions waiting for the owner (never a secret). */
  prompts?: MachinePrompt[];
}


const BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];
const FATAL = new Set(["host_key_unknown", "host_key_changed", "auth_failed", "ssh_missing", "cancelled"]);
/** How long a question waits for the owner, and how long a link started for an answerer waits for one to attach. */
const PROMPT_MS = 10 * 60_000;
const ANSWERER_GRACE_MS = 60_000;

async function freePort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

export interface LinkOptions {
  root: string;
  record: MachineRecord;
  setup?: boolean;
  pin?: boolean;
  localPort?: number;
  hooks?: LinkHook[];
  log?: (line: string) => void;
  /** First idle grace after start, before any holder attached. */
  startGraceMs?: number;
  idleGraceMs?: number;
  /** task 120: a holder that can answer ssh's questions is about to attach (lm machines daemon --interactive). */
  interactive?: boolean;
  /** task 120: the remote's own web UI is wanted (--ui remote), so setup installs its Node.js dependencies. */
  remoteUi?: boolean;
}

interface Pending { prompt: MachinePrompt; parsed: ParsedPrompt; key: string; done: (answer: string | null, why: "answered" | "cancelled" | "timeout" | "gone") => void }

export class Link {
  readonly paths: LinkPaths;
  private record: MachineRecord;
  private store: MachineStore;
  private state: MachineState = "disconnected";
  private detail = "Not connected.";
  private since = new Date().toISOString();
  private lastError: MachineError | undefined;
  private check?: RemoteCheck;
  private master?: Subprocess<"ignore", "ignore", "pipe">;
  private everConnected = false;
  private attempt = 0;
  private stopping = false;
  private setupConfirmed: boolean;
  private pinned: boolean;
  private holders = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private idleSince = Date.now();
  private server?: ReturnType<typeof Bun.serve>;
  private proxy: WebProxy | undefined;
  private webTunnel = 0;
  private opened = new Map<string, { project: OpenProject["project"]; ui: ConnectUi }>();
  private hostForwards = new Map<string, { local: number; remote: number; token: string; at: number }>();
  private waiters: (() => void)[] = [];
  private busy: Promise<unknown> = Promise.resolve();
  private hookTimers: ReturnType<typeof setInterval>[] = [];
  // task 120: ssh's questions. Secrets stay in this process's memory, for this link only.
  private pending = new Map<string, Pending>();
  private secrets = new Map<string, string>();
  private asked = new Map<string, number>();
  private interactiveHolders = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private answererUntil = 0;
  private attempt_ = { password: false, answered: false, cancelled: "" as "" | MachinePrompt["kind"], refused: false };
  private login: "key" | "password" | undefined;
  private keyOffered = false;
  private readonly log: (line: string) => void;
  private readonly hooks: LinkHook[];
  private done!: () => void;
  readonly finished = new Promise<void>((resolve) => { this.done = resolve; });

  constructor(private readonly o: LinkOptions) {
    this.record = o.record;
    this.store = new MachineStore(o.root);
    this.paths = linkPaths(o.root, o.record.id);
    this.setupConfirmed = !!o.setup;
    this.pinned = !!o.pin;
    this.log = o.log ?? ((line) => console.error(line));
    this.hooks = o.hooks ?? linkHooks();
    if (o.interactive) this.answererUntil = Date.now() + ANSWERER_GRACE_MS;
  }

  // ------------------------------------------------------------------ lifecycle

  /** Returns false when another live link already serves this machine. */
  async start(): Promise<boolean> {
    privateDir(join(this.o.root, "machines"));
    privateDir(this.paths.dir);
    if (!this.takeLock()) return false;
    rmSync(this.paths.sock, { force: true });
    // No idle timeout: an /events stream is a holder and may stay quiet for hours.
    // (Bun applies idleTimeout to unix sockets too; its types only list it for TCP.)
    this.server = Bun.serve({ unix: this.paths.sock, idleTimeout: 0, fetch: (req: Request) => this.route(req) } as unknown as Parameters<typeof Bun.serve>[0]);
    // A master left by a crashed link would block ours: ask it to exit first.
    if (existsSync(this.paths.ssh)) await sshControl(this.record, this.paths.ssh, "exit").catch(() => undefined);
    const grace = setInterval(() => this.idleCheck(), 1000);
    this.idleSince = Date.now() + (this.o.startGraceMs ?? 30_000) - (this.o.idleGraceMs ?? 5000);
    void this.finished.then(() => clearInterval(grace));
    process.once("exit", () => { try { this.master?.kill("SIGTERM"); } catch { /* gone */ } });
    void this.connectLoop();
    return true;
  }

  private takeLock(): boolean {
    for (let i = 0; i < 2; i++) {
      try {
        const fd = openSync(this.paths.lock, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(readFileSync(this.paths.lock, "utf8").trim());
        if (pid > 0 && pid !== process.pid && alive(pid)) return false;
        rmSync(this.paths.lock, { force: true });
      }
    }
    return false;
  }

  private idleCheck() {
    if (this.stopping || this.pinned || this.holders.size) return;
    if (Date.now() - this.idleSince >= (this.o.idleGraceMs ?? 5000)) void this.shutdown(false, "No client is using this machine.");
  }

  async shutdown(stopRemote: boolean, why = "Disconnected."): Promise<{ stoppedRemote: boolean }> {
    if (this.stopping) { await this.finished; return { stoppedRemote: false }; }
    this.stopping = true;
    for (const p of this.pending.values()) p.done(null, "gone");
    this.secrets.clear();
    const stoppedRemote = stopRemote && this.state === "connected" ? await this.stopRemote() : false;
    for (const t of this.hookTimers) clearInterval(t);
    this.proxy?.stop();
    this.proxy = undefined;
    await sshControl(this.record, this.paths.ssh, "exit").catch(() => undefined);
    try { this.master?.kill("SIGTERM"); } catch { /* gone */ }
    await this.master?.exited.catch(() => undefined);
    this.setState("disconnected", why + (stoppedRemote ? " The remote LM was stopped." : ""));
    this.emit({ type: "closed", machine: this.record.id, reason: "requested", stoppedRemote });
    for (const c of this.holders) { try { c.close(); } catch { /* closed */ } }
    this.holders.clear();
    this.writeStatus();
    // Let the answer to POST /disconnect flush before the socket goes away.
    setTimeout(() => {
      this.server?.stop(true);
      rmSync(this.paths.sock, { force: true });
      rmSync(this.paths.ssh, { force: true });
      rmSync(this.paths.lock, { force: true });
      this.done();
    }, 100);
    return { stoppedRemote };
  }

  // ------------------------------------------------------------------ connection

  private async connectLoop(): Promise<void> {
    let quickRetry = true;
    while (!this.stopping) {
      this.refreshRecord();
      const reconnect = this.everConnected;
      this.setState(reconnect ? "reconnecting" : "connecting",
        reconnect ? "The connection dropped. Reconnecting (attempt " + this.attempt + ")." : "Opening an SSH connection to " + this.record.target + ".");
      if (!reconnect) this.step("connect", "running");
      const result = await this.openMaster();
      if (this.stopping) return;
      if (!result.ok) {
        // A server drops a login that waits too long on the owner (sshd's LoginGraceTime). The key is
        // trusted and the answers are in memory now, so one immediate retry needs no one.
        if (!reconnect && quickRetry && this.attempt_.answered && result.error.code === "unreachable") { quickRetry = false; continue; }
        const fatal = !reconnect || FATAL.has(result.error.code);
        if (!reconnect) this.step("connect", "failed", result.error.message);
        this.failWith(result.error, fatal);
        if (fatal) return;
        await Bun.sleep(BACKOFF[Math.min(this.attempt++, BACKOFF.length - 1)]!);
        continue;
      }
      this.login = this.attempt_.password ? "password" : "key";
      if (!reconnect) this.step("connect", "done", this.login === "password" ? "Logged in with a password." : "Logged in.");
      try {
        if (!reconnect) await this.firstContact();
        else await this.restore();
      } catch (e) {
        if (this.stopping) return;
        if (this.master?.exitCode === null) {
          // The remote refused something that a retry won't fix (setup, project): stop here.
          this.failWith(this.errorOf(e), true);
          return;
        }
      }
      if (this.master?.exitCode === null && (this.state === "connected" || this.state === "setup-required")) {
        this.attempt = 1;
        await this.master!.exited;
      }
      if (this.stopping) return;
      if (this.state === "error") return;
      this.everConnected = this.everConnected || this.state === "connected";
      if (!this.everConnected) { this.fail("unreachable", "The connection closed before LM was ready.", true); return; }
      this.log("master exited; reconnecting");
      this.emit({ type: "error", machine: this.record.id, error: this.error("unreachable", "The SSH connection dropped."), fatal: false });
      await Bun.sleep(BACKOFF[0]!);
    }
  }

  /**
   * Every attempt reads the saved record again: the owner may have fixed the address, key or jump host
   * (`lm machines edit`, refused only while connected) since this link last tried. Answers kept for the
   * old address are dropped, so a password never goes to another computer.
   */
  private refreshRecord() {
    let saved: MachineRecord;
    try { saved = this.store.get(this.record.id); } catch { return; }
    const how = (r: MachineRecord) => JSON.stringify([r.target, r.address, r.ssh?.identityFile, r.ssh?.proxyJump]);
    if (how(saved) !== how(this.record)) this.secrets.clear();
    this.record = saved;
  }

  private async openMaster(): Promise<{ ok: true } | { ok: false; error: MachineError }> {
    rmSync(this.paths.ssh, { force: true });
    this.asked.clear();
    this.attempt_ = { password: false, answered: false, cancelled: "", refused: false };
    let master: Subprocess<"ignore", "ignore", "pipe">;
    try { master = this.master = spawnMaster(this.record, this.paths.ssh, { root: this.o.root, sock: this.paths.sock }); }
    catch (e) { return { ok: false, error: this.errorOf(e) }; }
    const stderr = new Response(master.stderr).text();
    let deadline = Date.now() + 40_000;
    while (Date.now() < deadline && !this.stopping) {
      // Time the owner spends on a question doesn't count.
      if (this.pending.size) deadline = Math.max(deadline, Date.now() + 40_000);
      if (master.exitCode !== null) {
        for (const p of this.pending.values()) p.done(null, "gone");
        return { ok: false, error: this.masterError(await stderr) };
      }
      if (existsSync(this.paths.ssh) && (await sshControl(this.record, this.paths.ssh, "check")).code === 0) return { ok: true };
      await Bun.sleep(150);
    }
    try { master.kill("SIGTERM"); } catch { /* gone */ }
    return { ok: false, error: this.error("unreachable", "The SSH connection did not open within 40 seconds.", { fix: "retry" }) };
  }

  /** Why the master ended, in the owner's terms: what ssh said, and what the owner did with its questions. */
  private masterError(stderr: string): MachineError {
    const c = classify(stderr);
    const a = this.attempt_;
    if (a.cancelled === "host-key")
      return this.error("cancelled", "You didn't trust the machine's host key, so LM didn't connect.", { fix: "retry" });
    if (a.cancelled)
      return this.error("cancelled", "You cancelled the " + (a.cancelled === "passphrase" ? "key passphrase" : a.cancelled === "code" ? "login question" : "password") + ", so LM didn't connect.", { fix: "retry" });
    if (c.code === "host_key_changed") {
      const change = hostKeyChange(stderr, this.record);
      return machineError(c, change ? { hostKey: change, command: replaceCommand(change) } : {});
    }
    if (c.code === "host_key_unknown" && a.refused)
      return machineError(c, { message: "LM hasn't seen this machine's host key before. Connect from the LM app (or lm machines connect in a terminal) to check its fingerprint and trust it." });
    if (c.code === "host_key_unknown")
      return machineError(c, { message: "LM hasn't seen this machine's host key, and your ssh config doesn't let ssh ask (StrictHostKeyChecking yes). Check the fingerprint and trust the key to connect.", command: "lm machines trust " + this.record.id });
    if (c.code === "auth_failed" && a.password)
      return machineError(c, { message: "The machine didn't accept the password. Check it and connect again." });
    if (c.code === "auth_failed" && a.refused)
      return machineError(c, { message: "This machine needs a password or a key it accepts. Connect from the LM app (or lm machines connect in a terminal) to enter the password, then set up key login." });
    return machineError(c);
  }

  private async firstContact() {
    this.setState("checking", "Connected. Checking what the machine has.");
    this.step("check", "running");
    const commit = localCommit();
    let check = await probe(this.record, this.paths.ssh, commit, { remoteUi: !!this.o.remoteUi });
    this.check = check;
    this.emit({ type: "check", machine: this.record.id, check });
    this.step("check", "done", check.os + " " + check.arch + (check.diskFreeMb !== undefined ? ", " + check.diskFreeMb + " MB free" : ""));
    if (!check.ready || (this.setupConfirmed && check.steps.length)) {
      if (!this.setupConfirmed) {
        if (check.blockers.length) { this.step("setup", "failed", check.blockers[0]!.message); throw failure(check.blockers[0]!.code, check.blockers.map((b) => b.message).join(" ")); }
        this.setState("setup-required", "LM needs to be set up on this machine. Confirm the setup to continue.");
        this.emit({ type: "setup-required", machine: this.record.id, check });
        await this.until(() => this.setupConfirmed || this.stopping || this.master?.exitCode !== null);
        if (this.stopping || this.master?.exitCode !== null) return;
      }
      check = await this.setup(check, commit);
    } else this.step("setup", "skipped", check.lm.current ? "LM is set up there." : "LM is set up there (an older version).");
    this.everConnected = true;
    this.lastError = undefined;
    this.store.update(this.record.id, (r) => { r.lastConnectedAt = new Date().toISOString(); });
    this.setState("connected", "Connected to " + this.record.target + (check.lm.current ? "." : ". Its LM is older than this Mac's; update it from the machine's details."));
    this.startHooks();
    this.offerKeyLogin();
  }

  /** After a password login: offer key login once, with this Mac's keys (public parts only). */
  private offerKeyLogin() {
    if (this.login !== "password" || this.keyOffered) return;
    this.keyOffered = true;
    try {
      const { keys, suggested } = listKeys();
      this.emit({ type: "key-login-offer", machine: this.record.id, keys, suggested });
    } catch (e) { this.log("listing keys failed: " + (e as Error).message); }
  }

  private async setup(check: RemoteCheck, commit: string): Promise<RemoteCheck> {
    this.setState("setting-up", "Setting up LM on this machine.");
    this.step("setup", "running");
    try {
      await runSetup(this.record, this.paths.ssh, check, (step, status, detail) => {
        this.emit({ type: "setup", machine: this.record.id, step, status, ...(detail ? { detail } : {}) });
        if (status === "running") this.setState("setting-up", "Setup: " + (check.steps.find((s) => s.id === step)?.description ?? step));
      }, undefined, this.o.root);
    } catch (e) { this.step("setup", "failed", (e as Error).message); throw e; }
    // The new install can't stop a web UI the old one started, so the old one stops it now.
    const previous = check.lm.installedCommit;
    if (previous && previous !== commit)
      await stopWebOf(this.record, this.paths.ssh, previous).catch((e) => this.log("stopping the old web UI failed: " + (e as Error).message));
    const after = await probe(this.record, this.paths.ssh, commit, { remoteUi: !!this.o.remoteUi });
    this.check = after;
    this.emit({ type: "check", machine: this.record.id, check: after });
    if (!after.ready) { this.step("setup", "failed", "The machine still isn't ready."); throw failure("setup_failed", "Setup finished but the machine still isn't ready."); }
    this.store.update(this.record.id, (r) => { r.installedCommit = commit; });
    this.step("setup", "done");
    return after;
  }

  /** A confirmed setup on a connected link: install this Mac's LM if the remote's differs. */
  private async update() {
    const commit = localCommit();
    const check = await probe(this.record, this.paths.ssh, commit, { remoteUi: !!this.o.remoteUi });
    this.check = check;
    if (!check.steps.length) return;
    await this.setup(check, commit);
    // The forwarded web UI comes back on the new install. Running agent hosts keep theirs.
    const first = [...this.opened.values()].find((o) => o.ui === "remote");
    if (this.webTunnel && first)
      await remoteLm(this.record, this.paths.ssh, ["up", first.project.path], 300_000).catch((e) => this.log("restarting the web UI failed: " + (e as Error).message));
    this.setState("connected", "Connected to " + this.record.target + ". LM was updated to " + commit.slice(0, 12) + ".");
  }

  /** After a reconnect: the same local ports, forwards back, opened projects reattached. */
  private async restore() {
    this.setState("connected", "Reconnected to " + this.record.target + ".");
    this.lastError = undefined;
    if (this.webTunnel) await this.forward(this.webTunnel, 3410);
    for (const [, f] of this.hostForwards) await this.forward(f.local, f.remote).catch(() => undefined);
    for (const { project, ui } of this.opened.values()) {
      try { await this.up(project.path, ui); }
      catch (e) { this.log("reattach failed for " + project.path + ": " + (e as Error).message); }
    }
    this.writeStatus();
    this.runHooks();
  }

  private async forward(local: number, remote: number) {
    const r = await sshControl(this.record, this.paths.ssh, "forward", "127.0.0.1:" + local + ":127.0.0.1:" + remote);
    if (r.code !== 0) throw failure("port_in_use", "Could not forward 127.0.0.1:" + local + ": " + r.stderr.trim().slice(0, 200));
  }

  // ------------------------------------------------------------------ operations

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.busy.then(work, work);
    this.busy = next.catch(() => undefined);
    return next;
  }

  private async ready(timeoutMs = 600_000) {
    await this.until(() => this.state === "connected" || this.state === "error" || this.state === "setup-required" || this.stopping, timeoutMs);
    if (this.state === "connected") return;
    if (this.state === "setup-required") throw failure("setup_required", "LM needs to be set up on " + this.record.name + " first.");
    throw failure(this.lastError?.code ?? "not_connected", this.lastError?.message ?? this.record.name + " is not connected.");
  }

  /** `lm machines up` there: the project's host, and the remote web UI only for `ui: "remote"`. */
  private async up(path: string, ui: ConnectUi) {
    type Up = { project: OpenProject["project"]; web: { ok: boolean; detail: string; code?: string } | null };
    if (ui === "remote") return remoteLm<Up>(this.record, this.paths.ssh, ["up", path], 300_000);
    try { return await remoteLm<Up>(this.record, this.paths.ssh, ["up", path, "--no-web"], 300_000); }
    catch (e) {
      // An LM there from before task 120 doesn't know --no-web; it starts its web UI too, which is harmless.
      if (!/Unknown option|did not answer/i.test((e as Error).message)) throw e;
      return remoteLm<Up>(this.record, this.paths.ssh, ["up", path], 300_000);
    }
  }

  async open(path: string, localPort?: number, ui: ConnectUi = "local"): Promise<OpenProject> {
    await this.ready();
    return this.serial(async () => {
      this.step("start", "running", "Starting LM for " + path + ".");
      let up;
      try { up = await this.up(path, ui); }
      catch (e) { this.step("start", "failed", (e as Error).message); throw e; }
      if (ui === "remote" && !up.web?.ok) {
        this.step("start", "failed", up.web?.detail ?? "");
        throw failure("web_failed", "LM's web UI did not start on " + this.record.name + ": " + (up.web?.detail ?? "no detail"));
      }
      this.step("start", "done");
      this.step("open", "running");
      try {
        if (ui === "remote") {
          if (!this.webTunnel) {
            const port = await freePort();
            await this.forward(port, 3410);
            this.webTunnel = port;
          }
          if (!this.proxy) {
            this.proxy = new WebProxy(this.record.name).start(localPort ?? 0);
            this.proxy.upstreamPort = this.webTunnel;
          }
        } else await this.hostForLocked(up.project.id);
      } catch (e) { this.step("open", "failed", (e as Error).message); throw e; }
      this.opened.set(up.project.id, { project: up.project, ui });
      this.store.opened(this.record.id, up.project.path);
      // Only this answer carries the one-time code. The status file and later views have the plain address.
      const view = this.openView(up.project, ui);
      const open = ui === "remote" && up.web?.code && view.url ? { ...view, url: view.url + "#open=" + up.web.code } : view;
      this.step("open", "done");
      this.writeStatus();
      this.emit({ type: "ready", machine: this.record.id, open });
      return open;
    });
  }

  private openView(project: OpenProject["project"], ui: ConnectUi): OpenProject {
    const base = { machine: this.record.id, project, ui, target: { machine: this.record.id, project: project.id }, uiProject: remoteProjectId(this.record.id, project.path) };
    if (ui !== "remote" || !this.proxy) return { ...base, url: "", origin: "", localPort: 0 };
    const origin = this.proxy.origin;
    return { ...base, url: origin + "/?project=" + project.id, origin, localPort: this.proxy.port };
  }

  /** A remote project's host on this Mac, for routing a remote client's or this Mac's web app's request. The token stays in memory. */
  async hostFor(project: string): Promise<{ base: string; token: string }> {
    if (!/^[0-9a-f]{64}$/.test(project)) throw failure("invalid_request", "Unknown project.");
    const cached = this.hostForwards.get(project);
    if (cached && this.state === "connected" && Date.now() - cached.at <= 30_000) return { base: "http://127.0.0.1:" + cached.local, token: cached.token };
    await this.ready(30_000);
    return this.serial(() => this.hostForLocked(project));
  }

  private async hostForLocked(project: string): Promise<{ base: string; token: string }> {
    let f = this.hostForwards.get(project);
    if (!f || Date.now() - f.at > 30_000) {
      const r = await remoteLm<{ base: string; token: string }>(this.record, this.paths.ssh, ["token", project, "--start"], 120_000);
      const remote = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(r.base)?.[1] ?? 0);
      if (!remote) throw failure("host_failed", "The remote host registration is invalid.");
      if (!f || f.remote !== remote) {
        if (f) await sshControl(this.record, this.paths.ssh, "cancel", "127.0.0.1:" + f.local + ":127.0.0.1:" + f.remote).catch(() => undefined);
        const local = f?.local ?? await freePort();
        await this.forward(local, remote);
        f = { local, remote, token: r.token, at: Date.now() };
      } else f = { ...f, token: r.token, at: Date.now() };
      this.hostForwards.set(project, f);
    }
    return { base: "http://127.0.0.1:" + f.local, token: f.token };
  }

  async projects(): Promise<ProjectView[]> {
    await this.ready(30_000);
    const extra = this.record.recentProjects.flatMap((p) => ["--path", p]);
    const r = await remoteLm<{ projects: ProjectView[] }>(this.record, this.paths.ssh, ["here", ...extra], 60_000);
    return r.projects.map((p) => ({ ...p, machine: this.record.id }));
  }

  /**
   * Stops what LM runs on the remote for this machine: the hosts of projects opened here, of
   * projects a remote client reached through this link, and of the machine's recent projects,
   * plus the remote web UI. True when anything was running and stopped.
   */
  private async stopRemote(): Promise<boolean> {
    const paths = new Set([...this.opened.values()].map((o) => o.project.path));
    const saved = this.store.list().find((r) => r.id === this.record.id) ?? this.record;
    for (const path of saved.recentProjects) paths.add(path);
    if (this.hostForwards.size) {
      try { for (const p of await this.projects()) if (p.path && this.hostForwards.has(p.id)) paths.add(p.path); }
      catch (e) { this.log("listing remote projects failed: " + (e as Error).message); }
    }
    let stopped = false;
    for (const path of paths) {
      try {
        const r = await remoteLm<{ stopped?: { host?: boolean; web?: boolean } }>(this.record, this.paths.ssh, ["down", path, "--web"], 120_000);
        if (r.stopped?.host || r.stopped?.web) stopped = true;
      } catch (e) { this.log("down failed for " + path + ": " + (e as Error).message); }
    }
    return stopped;
  }

  get exec(): RemoteExec { return remoteExec(this.record, this.paths.ssh); }

  private startHooks() {
    this.runHooks();
    for (const hook of this.hooks) if (hook.everyMs) this.hookTimers.push(setInterval(() => this.runHook(hook), Math.max(hook.everyMs, 1000)));
  }
  private runHooks() { for (const hook of this.hooks) void this.runHook(hook); }
  private async runHook(hook: LinkHook) {
    if (this.state !== "connected") return;
    try { await hook.run({ machine: this.record, exec: this.exec, signal: AbortSignal.timeout(120_000) }); }
    catch (e) { this.log("hook " + hook.name + " failed: " + (e as Error).message); }
  }

  // ------------------------------------------------------------------ state

  private error(code: MachineError["code"], message: string, extra: Partial<MachineError> = {}): MachineError {
    return { code, message, at: new Date().toISOString(), ...extra };
  }
  /** A contract error from anything thrown, with the fix the owner can take where one exists. */
  private errorOf(e: unknown): MachineError {
    const code = e instanceof MachineFailure ? e.code : codeOf(e);
    const fix = ({ setup_required: "install-lm", setup_failed: "retry", disk_full: "retry", no_internet: "retry", host_failed: "retry", web_failed: "retry", unreachable: "retry", project_missing: undefined } as Partial<Record<MachineError["code"], MachineError["fix"]>>)[code];
    return this.error(code, (e as Error).message ?? String(e), fix ? { fix } : {});
  }
  private fail(code: MachineError["code"], message: string, fatal: boolean) {
    this.failWith(this.error(code, message), fatal);
  }
  private failWith(error: MachineError, fatal: boolean) {
    this.lastError = error;
    this.emit({ type: "error", machine: this.record.id, error, fatal });
    if (fatal) this.setState("error", error.message);
    else this.writeStatus();
  }
  private step(step: ConnectStepId, status: "running" | "done" | "failed" | "skipped", detail?: string) {
    this.emit({ type: "step", machine: this.record.id, step, status, ...(detail ? { detail } : {}) });
  }

  // ------------------------------------------------------------------ ssh's questions (task 120)

  /** An answerer is attached, or one was announced and may still attach. */
  private async answerer(): Promise<boolean> {
    if (this.interactiveHolders.size) return true;
    if (Date.now() >= this.answererUntil) return false;
    await this.until(() => this.interactiveHolders.size > 0 || this.stopping, this.answererUntil - Date.now());
    return this.interactiveHolders.size > 0;
  }

  /** One question from ssh (via askpass.ts). Resolves with the answer for ssh, or null to refuse. */
  private async askpass(text: string): Promise<string | null> {
    const parsed = parsePrompt(text, this.record.target);
    // ssh asks again after a refused answer (NumberOfPasswordPrompts); once the owner cancelled or
    // nobody can answer, this attempt asks nothing more.
    if (this.attempt_.cancelled || this.attempt_.refused) return null;
    const key = promptKey(parsed);
    const n = (this.asked.get(key) ?? 0) + 1;
    this.asked.set(key, n);
    const retry = n > 1;
    const secretKind = parsed.kind === "password" || parsed.kind === "code";
    if (parsed.kind !== "host-key") {
      const cached = this.secrets.get(key);
      if (cached !== undefined && !retry) {
        if (secretKind) this.attempt_.password = true;
        this.attempt_.answered = true;
        return cached;
      }
      if (retry) this.secrets.delete(key);
    }
    if (parsed.kind === "host-key" && !hostKeyAnswer(parsed)) return null;
    if (!(await this.answerer())) { this.attempt_.refused = true; return null; }
    const prompt: MachinePrompt = { id: randomUUID(), ...parsed, ...(retry ? { retry: true } : {}), at: new Date().toISOString() };
    let ended: "answered" | "cancelled" | "timeout" | "gone" = "gone";
    const answer = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => entry.done(null, "timeout"), PROMPT_MS);
      const entry: Pending = {
        prompt, parsed, key,
        done: (value, why) => {
          if (!this.pending.has(prompt.id)) return;
          clearTimeout(timer);
          ended = why;
          this.pending.delete(prompt.id);
          this.emit({ type: "prompt-closed", machine: this.record.id, id: prompt.id, reason: why });
          this.writeStatus();
          resolve(value);
        },
      };
      this.pending.set(prompt.id, entry);
      this.emit({ type: "prompt", machine: this.record.id, prompt });
      this.writeStatus();
    });
    if (answer === null) {
      if ((ended as string) === "cancelled") { if (!this.attempt_.cancelled) this.attempt_.cancelled = parsed.kind; }
      else this.attempt_.refused = true;
      return null;
    }
    this.attempt_.answered = true;
    if (secretKind) this.attempt_.password = true;
    if (parsed.kind !== "host-key") this.secrets.set(key, answer);
    return answer;
  }

  /** The owner's answer to a pending question. The secret goes to ssh and this link's memory only. */
  private answer(body: Record<string, unknown>) {
    const id = typeof body.id === "string" ? body.id : "";
    const p = this.pending.get(id);
    if (!p) throw failure("not_found", "That question is no longer open.");
    if (body.cancel === true) { p.done(null, "cancelled"); return; }
    if (p.parsed.kind === "host-key") {
      if (body.trust !== true) throw failure("invalid_request", "Answer a host key with trust: true, or cancel.");
      p.done(hostKeyAnswer(p.parsed)!, "answered");
      return;
    }
    const secret = body.secret;
    if (typeof secret !== "string" || secret.length > 4096 || /[\r\n\u0000]/.test(secret)) throw failure("invalid_request", "Answer with a secret.");
    p.done(secret, "answered");
  }

  /** Installs a key for key login over this connection, then checks a key-only login and saves the key for this machine. */
  private async installKey(body: Record<string, unknown>): Promise<{ key: SshKey; verified: boolean; machine: MachineRecord }> {
    await this.ready(30_000);
    return this.serial(async () => {
      this.emit({ type: "key-login", machine: this.record.id, status: "running" });
      try {
        const key = body.create === true ? createKey() : typeof body.key === "string" && body.key.startsWith("/") ? keyInfo(body.key) : undefined;
        if (!key) throw failure("key_failed", "Choose one of your keys, or let LM create one.");
        await installKey(this.exec, key);
        const verified = await verifyKeyLogin(this.record, key);
        const machine = this.store.update(this.record.id, (r) => { r.ssh = { ...r.ssh, identityFile: key.path }; }) ?? this.record;
        this.record = machine;
        if (verified) this.secrets.clear();
        this.emit({ type: "key-login", machine: this.record.id, status: verified ? "done" : "failed", key,
          ...(verified ? {} : { detail: key.encrypted ? "The key was added. It has a passphrase, so LM will ask for it when it connects." : "The key was added, but the machine didn't accept it for a test login. Check its SSH server allows key login." }) });
        return { key, verified, machine };
      } catch (e) {
        this.emit({ type: "key-login", machine: this.record.id, status: "failed", detail: (e as Error).message });
        throw e;
      }
    });
  }

  /** Connect again after an error, for example once the owner can answer ssh's questions. */
  private retry(interactive: boolean) {
    if (interactive) this.answererUntil = Date.now() + ANSWERER_GRACE_MS;
    if (this.state !== "error" || this.stopping) return;
    this.lastError = undefined;
    void this.connectLoop();
  }

  private setState(state: MachineState, detail: string) {
    if (this.state !== state) this.since = new Date().toISOString();
    this.state = state;
    this.detail = detail;
    this.emit({ type: "state", machine: this.record.id, state, detail, at: new Date().toISOString(), ...(state === "reconnecting" ? { attempt: this.attempt } : {}) });
    this.writeStatus();
    for (const w of this.waiters.splice(0)) w();
  }
  private until(test: () => boolean, timeoutMs = 3_600_000): Promise<void> {
    return new Promise((resolve) => {
      const end = Date.now() + timeoutMs;
      const tick = () => { if (test() || Date.now() > end) { clearInterval(t); resolve(); } };
      const t = setInterval(tick, 200);
      this.waiters.push(tick);
      tick();
    });
  }

  snapshot(): LinkStatus {
    return {
      version: 1, machine: this.record.id, pid: process.pid, state: this.state, detail: this.detail, since: this.since,
      ...(this.lastError ? { lastError: this.lastError } : {}), ...(this.check ? { check: this.check } : {}),
      open: [...this.opened.values()].map((o) => this.openView(o.project, o.ui)),
      pinned: this.pinned, holders: this.holders.size, updatedAt: new Date().toISOString(),
      ...(this.login && this.state === "connected" ? { login: this.login } : {}),
      ...(this.pending.size ? { prompts: [...this.pending.values()].map((p) => p.prompt) } : {}),
    };
  }
  private writeStatus() {
    try { atomicFile(this.paths.status, this.snapshot()); } catch (e) { this.log("status write failed: " + (e as Error).message); }
  }

  private emit(event: ConnectionEvent) {
    const line = new TextEncoder().encode(JSON.stringify(event) + "\n");
    for (const c of this.holders) { try { c.enqueue(line); } catch { /* closed */ } }
  }

  // ------------------------------------------------------------------ control socket

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) as Record<string, unknown> : {};
    try {
      if (url.pathname === "/status") return Response.json(this.snapshot());
      if (url.pathname === "/events") return this.events(url.searchParams.get("interactive") === "1");
      if (url.pathname === "/askpass" && req.method === "POST") {
        const answer = await this.askpass(String(body.prompt ?? ""));
        return answer === null ? Response.json({ error: "refused" }, { status: 409 }) : Response.json({ answer });
      }
      if (url.pathname === "/answer" && req.method === "POST") { this.answer(body); return Response.json({ ok: true }); }
      if (url.pathname === "/retry" && req.method === "POST") { this.retry(body.interactive === true); return Response.json(this.snapshot()); }
      if (url.pathname === "/install-key" && req.method === "POST") return Response.json(await this.installKey(body));
      if (url.pathname === "/pin" && req.method === "POST") { this.pinned = true; this.writeStatus(); return Response.json(this.snapshot()); }
      if (url.pathname === "/setup" && req.method === "POST") {
        if (body.confirm !== true) throw failure("invalid_request", "Setup needs confirm: true.");
        this.setupConfirmed = true;
        if (body.pin === true) this.pinned = true;
        // Already connected: a confirmed setup now updates the remote to this Mac's LM. With wait
        // (the CLI), the answer comes after the update, so its check is current; without it (a
        // remote client's machine-setup), the update runs on and the state shows its progress.
        if (this.state === "connected") {
          const run = this.serial(() => this.update());
          const failed = (e: unknown) => this.fail(codeOf(e), (e as Error).message, false);
          if (body.wait === true) { try { await run; } catch (e) { failed(e); throw e; } }
          else void run.catch(failed);
        }
        for (const w of this.waiters.splice(0)) w();
        return Response.json(this.snapshot());
      }
      if (url.pathname === "/open" && req.method === "POST") {
        if (typeof body.path !== "string" || !body.path.startsWith("/")) throw failure("invalid_request", "Give an absolute project path on the machine.");
        const port = typeof body.localPort === "number" ? body.localPort : undefined;
        const ui = body.ui === "remote" || body.ui === "none" ? body.ui : "local";
        return Response.json({ open: await this.open(body.path, port, ui) });
      }
      if (url.pathname === "/host" && req.method === "POST") return Response.json(await this.hostFor(String(body.project ?? "")));
      if (url.pathname === "/projects") return Response.json({ projects: await this.projects() });
      if (url.pathname === "/disconnect" && req.method === "POST") return Response.json(await this.shutdown(body.stopRemote === true));
      return Response.json({ error: "Not found." }, { status: 404 });
    } catch (e) {
      const code = e instanceof MachineFailure ? e.code : codeOf(e);
      return Response.json({ error: { code, message: (e as Error).message, at: new Date().toISOString() } }, { status: code === "invalid_request" ? 400 : 409 });
    }
  }

  private events(interactive = false): Response {
    let me: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        me = c;
        this.holders.add(c);
        if (interactive) this.interactiveHolders.add(c);
        const line = (e: ConnectionEvent) => c.enqueue(new TextEncoder().encode(JSON.stringify(e) + "\n"));
        line({ type: "state", machine: this.record.id, state: this.state, detail: this.detail, at: this.since });
        // A new answerer sees the questions already waiting.
        if (interactive) for (const p of this.pending.values()) line({ type: "prompt", machine: this.record.id, prompt: p.prompt });
        this.writeStatus();
        for (const w of this.waiters.splice(0)) w();
      },
      cancel: () => {
        this.holders.delete(me);
        this.interactiveHolders.delete(me);
        // No one is left to answer: the questions end, and ssh refuses that step.
        if (!this.interactiveHolders.size) for (const p of this.pending.values()) p.done(null, "gone");
        this.idleSince = Date.now();
        this.writeStatus();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  }
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The status file, with a dead link reported as disconnected. */
export function readStatus(root: string, id: string): LinkStatus | undefined {
  const paths = linkPaths(root, id);
  let status: LinkStatus;
  try { status = JSON.parse(readFileSync(paths.status, "utf8")); } catch { return undefined; }
  if (status.state !== "disconnected" && !alive(status.pid))
    return { ...status, state: status.state === "error" ? "error" : "disconnected", detail: status.state === "error" ? status.detail : "Not connected.", open: [], holders: 0 };
  return status;
}
