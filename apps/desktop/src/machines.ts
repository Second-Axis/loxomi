// SSH machines, through the remote-machines contract (packages/cli/src/machines/contract.ts, owned by
// the SSH job): `loxomi machines … --json` for one-shot calls, and `--json --interactive` processes for
// anything that may need the owner (connect, test, setup, key-install). Those print NDJSON events;
// ssh's questions arrive as `prompt` events and the answers go back as PromptAnswer lines on the
// process's stdin. A secret is written to that stdin and nowhere else: not to argv, files, logs or
// the Home window's snapshot. The app has no SSH code of its own.
import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute } from "node:path";
import type {
  ConnectionEvent, ConnectStepId, HostKeyChange, MachineError, MachineFix, MachinePrompt, MachineRecord, MachineTest,
  MachineView, OpenProject, ProjectView, PromptAnswer, RemoteCheck, SetupStepId, SshConfigHost, SshKey,
} from "../../../packages/cli/src/machines/contract";
import { CLI_EXIT, LOCAL_MACHINE_ID, parseTarget, remoteProjectId } from "../../../packages/cli/src/machines/contract";
import { launcher, run as runFile, type Run } from "./lm";

export type {
  ConnectionEvent, ConnectStepId, HostKeyChange, MachineError, MachineFix, MachinePrompt, MachineRecord, MachineTest,
  MachineView, OpenProject, ProjectView, RemoteCheck, SetupStepId, SshConfigHost, SshKey,
};
export { LOCAL_MACHINE_ID, remoteProjectId };

export class MachineFailure extends Error {
  constructor(public error: MachineError) { super(error.message); }
}

function failure(code: MachineError["code"], message: string, extra: Partial<MachineError> = {}) {
  return new MachineFailure({ code, message, at: new Date().toISOString(), ...extra });
}

/** One JSON value from a one-shot command: { ok:true, … } or { ok:false, error }. */
export function parseResult(out: { code: number; stdout: string; stderr: string }): Record<string, unknown> {
  const text = out.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  let value: unknown;
  try { value = JSON.parse(text); } catch {
    // An LM checkout from before SSH machines prints its usage instead of JSON.
    if (/usage|commands?:|unknown command/i.test(out.stdout + out.stderr) || /^\s*\S+ \S+.*\s{2,}\S/.test(text))
      throw failure("internal", "This LM checkout has no `lm machines` command yet. Update it, or pick another checkout in Settings.");
    throw failure("internal", (out.stderr.trim().split("\n").at(-1) || "The LM machines command gave no answer.").slice(0, 400));
  }
  const v = value as { ok?: unknown; error?: MachineError };
  if (v && v.ok === true) return v as Record<string, unknown>;
  if (v && v.ok === false && v.error && typeof v.error.message === "string") throw new MachineFailure(v.error);
  throw failure("internal", "Unexpected answer from the LM machines command.");
}

/** Owner input checked with the contract's own parser before anything runs. */
export function checkTarget(raw: string) {
  try { parseTarget(raw); return raw.trim(); }
  catch (e) { throw failure("invalid_target", (e as Error).message); }
}

/** A jump host: a saved machine id, an ssh config alias or user@host[:port]. */
export function checkJump(raw: string) {
  const v = raw.trim();
  if (/^[a-z0-9][a-z0-9-]{0,39}$/.test(v)) return v;
  try { parseTarget(v); return v; }
  catch { throw failure("invalid_request", "Choose a saved machine or an SSH host as the jump host."); }
}

/** A private key file on this Mac: an absolute path, nothing that could read as an option. */
export function checkKeyFile(raw: string) {
  const v = raw.trim();
  if (!isAbsolute(v) || /[\n\r\0]/.test(v) || v.length > 1024) throw failure("invalid_request", "Choose the key file with Choose….");
  return v;
}

export type StepStatus = "running" | "done" | "failed" | "skipped";
export type ProcEnd = { code: number | null; result?: Record<string, unknown>; error?: MachineError };
export type KeyLogin = { status: "running" | "done" | "failed"; key?: SshKey; detail?: string };

/**
 * A running `lm machines … --json --interactive`: events as they come, pending prompts, the one
 * result line, and send() for PromptAnswer lines. Nothing it receives or sends is logged.
 */
export class Proc {
  state: string = "connecting";
  detail = "";
  lastError?: MachineError;
  check?: RemoteCheck;
  /** The plan a `setup-required` event listed, while the process waits for {type:"setup"}. */
  setupPlan?: RemoteCheck;
  setupAnswered?: boolean;
  setupSteps: { id: SetupStepId; status: string; detail?: string }[] = [];
  steps: Partial<Record<ConnectStepId, { status: StepStatus; detail?: string }>> = {};
  readonly prompts = new Map<string, MachinePrompt>();
  /** The last answered prompt was a password (or passphrase/code), for "how did it log in". */
  usedSecret = false;
  keyOffer?: { keys: SshKey[]; suggested: string | null };
  keyLogin?: KeyLogin;
  result?: Record<string, unknown>;
  readonly ended: Promise<ProcEnd>;
  protected listeners = new Set<(e: ConnectionEvent) => void>();
  protected closing = false;

  constructor(readonly machine: string, protected child: ChildProcess) {
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) this.take(line);
      }
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (c: string) => { stderr = (stderr + c).slice(-2000); });
    // A process that ends early must not take the app down with an EPIPE on a late answer.
    child.stdin?.on("error", () => {});
    this.ended = new Promise(done => {
      child.once("error", e => { this.lastError = failure("internal", e.message).error; done({ code: null, error: this.lastError }); });
      child.once("exit", code => {
        if (buffer.trim()) this.take(buffer.trim());
        this.prompts.clear();
        if (this.setupPlan && !this.setupAnswered) this.setupPlan = undefined;
        if (code && code !== CLI_EXIT.setupRequired && !this.lastError)
          this.lastError = failure("internal", (stderr.trim().split("\n").at(-1) || "The LM command ended (exit " + code + ").").slice(0, 400)).error;
        this.state = this.closing ? "disconnected" : code ? "error" : this.state === "connected" ? "disconnected" : this.state;
        this.exited(code);
        done({ code, ...(this.result ? { result: this.result } : {}), ...(this.lastError && code ? { error: this.lastError } : {}) });
        for (const l of this.listeners) l({ type: "closed", machine: this.machine, reason: this.closing ? "requested" : code ? "error" : "requested", stoppedRemote: false });
      });
    });
  }

  protected exited(_code: number | null) {}

  get live() { return this.child.exitCode === null && this.child.signalCode === null; }

  protected take(line: string) {
    let v: unknown;
    try { v = JSON.parse(line); } catch { return; }
    if (!v || typeof v !== "object") return;
    const r = v as { ok?: unknown; error?: MachineError; type?: unknown };
    if (typeof r.ok === "boolean" && r.type === undefined) {
      if (r.ok) this.result = r as Record<string, unknown>;
      else if (r.error && typeof r.error.message === "string") this.lastError = r.error;
      return;
    }
    if (typeof r.type !== "string") return;
    const e = v as ConnectionEvent;
    switch (e.type) {
      case "state": this.state = e.state; this.detail = e.detail; break;
      case "check": this.check = e.check; break;
      case "setup-required": this.setupPlan = e.check; this.check = e.check; this.setupAnswered = false; this.state = "setup-required"; break;
      case "setup": {
        const at = this.setupSteps.findIndex(s => s.id === e.step);
        const step = { id: e.step, status: e.status, ...(e.detail ? { detail: e.detail } : {}) };
        if (at >= 0) this.setupSteps[at] = step; else this.setupSteps.push(step);
        break;
      }
      case "step": this.steps[e.step] = { status: e.status, ...(e.detail ? { detail: e.detail } : {}) }; break;
      case "prompt": if (e.prompt && typeof e.prompt.id === "string") this.prompts.set(e.prompt.id, e.prompt); break;
      case "prompt-closed": this.prompts.delete(e.id); break;
      case "key-login-offer": this.keyOffer = { keys: Array.isArray(e.keys) ? e.keys : [], suggested: e.suggested ?? null }; break;
      case "key-login":
        this.keyLogin = { status: e.status, ...(e.key ? { key: e.key } : {}), ...(e.detail ? { detail: e.detail } : {}) };
        if (e.status === "done") this.keyOffer = undefined;
        break;
      case "error": this.lastError = e.error; if (e.fatal) this.state = "error"; break;
      case "closed": this.state = "disconnected"; break;
      default: this.event(e);
    }
    for (const l of this.listeners) l(e);
  }

  protected event(_e: ConnectionEvent) {}

  on(listener: (e: ConnectionEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  /** Write one PromptAnswer line to the process. The line is never logged or kept. */
  send(answer: PromptAnswer): boolean {
    if (!this.live || !this.child.stdin || this.child.stdin.destroyed) return false;
    if (answer.type === "answer" || answer.type === "cancel") {
      const prompt = this.prompts.get(answer.id);
      if (!prompt) return false;
      // Only Trust answers a host-key question, and a secret answers only the others.
      if (answer.type === "answer" && (prompt.kind === "host-key" ? answer.trust !== true || answer.secret !== undefined
        : typeof answer.secret !== "string" || answer.trust !== undefined)) return false;
      if (answer.type === "answer" && prompt.kind !== "host-key") this.usedSecret = true;
    }
    if (answer.type === "setup") {
      if (!this.setupPlan || this.setupAnswered) return false;
      this.setupAnswered = true;
    }
    this.child.stdin.write(JSON.stringify(answer) + "\n");
    return true;
  }

  /** Stop (SIGTERM; SIGKILL after 8 s). For connect this detaches; the remote LM keeps running. */
  async close() {
    this.closing = true;
    if (this.live) {
      const t = setTimeout(() => this.child.kill("SIGKILL"), 8000);
      this.child.kill("SIGTERM");
      await this.ended;
      clearTimeout(t);
    }
    return this.ended;
  }
}

/** A running `machines connect … --ui none`: a Proc that also reports the project once ready. */
export class Link extends Proc {
  open?: OpenProject;

  constructor(machine: string, readonly path: string, child: ChildProcess) { super(machine, child); }

  protected event(e: ConnectionEvent) {
    if (e.type === "ready") { this.open = e.open; this.state = "connected"; }
  }

  /** The project's id in the app's own web app list: OpenProject.uiProject, else remoteProjectId(). */
  uiProject(open = this.open) {
    return open ? open.uiProject ?? remoteProjectId(open.target?.machine ?? this.machine, open.project.path) : undefined;
  }

  /** Resolves with the project once ready; rejects if the process ends first. */
  ready(): Promise<OpenProject> {
    if (this.open) return Promise.resolve(this.open);
    return new Promise((resolve, reject) => {
      const off = this.on(e => { if (e.type === "ready") { off(); resolve(e.open); } });
      this.ended.then(end => {
        off();
        if (this.open) return resolve(this.open);
        reject(new MachineFailure(end.error ?? this.lastError ?? failure("internal", "The connection ended before it was ready.").error));
      });
    });
  }
}

export type AddOptions = { name?: string; identityFile?: string; jump?: string; writeSshConfig?: boolean };
export type EditOptions = { name?: string; target?: string; identityFile?: string | null; jump?: string | null };

export class Machines {
  constructor(private root: () => string, private env: () => NodeJS.ProcessEnv, private exec: Run = runFile,
    private spawnFn: typeof spawn = spawn) {}

  private async call(args: string[], timeout = 60_000) {
    const out = await this.exec(launcher(this.root()), ["machines", ...args, "--json"], { cwd: this.env().HOME ?? "/", env: this.env(), timeout });
    return parseResult(out);
  }

  private spawnCli(args: string[]) {
    return this.spawnFn(launcher(this.root()), ["machines", ...args], { cwd: this.env().HOME ?? "/", env: this.env(), stdio: ["pipe", "pipe", "pipe"] });
  }

  async list(): Promise<MachineView[]> {
    const r = await this.call(["list"], 30_000);
    return Array.isArray(r.machines) ? r.machines as MachineView[] : [];
  }

  /** Concrete Host entries of the ssh config (LM_SSH_CONFIG in tests). */
  async hosts(): Promise<SshConfigHost[]> {
    const r = await this.call(["hosts"], 30_000);
    return Array.isArray(r.hosts) ? r.hosts as SshConfigHost[] : [];
  }

  async add(target: string, o: AddOptions = {}): Promise<MachineRecord> {
    const args = ["add", checkTarget(target)];
    if (o.name?.trim()) args.push("--name", o.name.trim());
    if (o.identityFile?.trim()) args.push("--identity-file", checkKeyFile(o.identityFile));
    if (o.jump?.trim()) args.push("--jump", checkJump(o.jump));
    // The owner's tick is the consent; the CLI backs the file up and never rewrites existing blocks.
    if (o.writeSshConfig) args.push("--write-ssh-config");
    return (await this.call(args)).machine as MachineRecord;
  }

  async edit(id: string, o: EditOptions): Promise<MachineRecord> {
    const args = ["edit", id];
    if (o.name !== undefined && o.name.trim()) args.push("--name", o.name.trim());
    if (o.target !== undefined && o.target.trim()) args.push("--target", checkTarget(o.target));
    if (o.identityFile === null) args.push("--no-identity-file");
    else if (o.identityFile !== undefined) args.push("--identity-file", checkKeyFile(o.identityFile));
    if (o.jump === null) args.push("--no-jump");
    else if (o.jump !== undefined) args.push("--jump", checkJump(o.jump));
    return (await this.call(args)).machine as MachineRecord;
  }

  /**
   * Ends the machine's link. With stopRemote, LM's hosts (opened, recent and routed projects) and its
   * web UI on the machine are stopped first. With no link running, the CLI connects just long enough to
   * do that; an unreachable machine fails with the ssh error. Without stopRemote, a machine that isn't
   * connected is fine.
   */
  async disconnect(id: string, stopRemote = false) {
    await this.call(["disconnect", id, ...(stopRemote ? ["--stop-remote"] : [])], 300_000).catch(e => {
      if (!(e instanceof MachineFailure && e.error.code === "not_connected")) throw e;
    });
  }

  async remove(id: string) {
    await this.call(["remove", id]);
  }

  async check(id: string): Promise<RemoteCheck> {
    return (await this.call(["check", id], 120_000)).check as RemoteCheck;
  }

  async projects(id: string): Promise<ProjectView[]> {
    const r = await this.call(["projects", id], 60_000);
    return Array.isArray(r.projects) ? r.projects as ProjectView[] : [];
  }

  async keys(): Promise<{ keys: SshKey[]; suggested: string | null }> {
    const r = await this.call(["keys"], 30_000);
    return { keys: Array.isArray(r.keys) ? r.keys as SshKey[] : [], suggested: typeof r.suggested === "string" ? r.suggested : null };
  }

  /** Creates ~/.ssh/lm_ed25519. Call only after the owner agreed. */
  async keyCreate(): Promise<SshKey> {
    return (await this.call(["key-create", "--yes"], 60_000)).key as SshKey;
  }

  /** An unknown host key, when ssh itself can't ask: what the machine offers now. Records nothing. */
  async trustFetch(id: string): Promise<{ host: string; keyType: string; fingerprint: string }> {
    return (await this.call(["trust", id], 60_000)).hostKey as { host: string; keyType: string; fingerprint: string };
  }

  /** Records the machine's key, only if it still has the fingerprint the owner trusted. */
  async trust(id: string, fingerprint: string) {
    return this.call(["trust", id, "--fingerprint", checkFingerprint(fingerprint), "--yes"], 60_000);
  }

  /** A changed host key, after the owner compared both fingerprints. The CLI backs known_hosts up. */
  async replaceHostKey(id: string, fingerprint: string): Promise<{ backup?: string }> {
    const r = await this.call(["replace-host-key", id, "--fingerprint", checkFingerprint(fingerprint), "--yes"], 60_000);
    return typeof r.backup === "string" ? { backup: r.backup } : {};
  }

  /** `machines connect` for one project, shown in the app's own web app (--ui none). */
  connect(id: string, path: string): Link {
    if (!path.startsWith("/") && !path.startsWith("~")) throw failure("invalid_request", "Use the folder's full path on the machine, like /home/you/project or ~/project.");
    return new Link(id, path, this.spawnCli(["connect", id, path, "--json", "--interactive", "--ui", "none"]));
  }

  /** Connects, checks and detaches; the result line carries a MachineTest. */
  test(id: string): Proc {
    return new Proc(id, this.spawnCli(["test", id, "--json", "--interactive"]));
  }

  /** The confirmed setup or update (the owner confirmed before this is called). */
  setup(id: string): Proc {
    return new Proc(id, this.spawnCli(["setup", id, "--yes", "--json", "--interactive"]));
  }

  /** Installs a public key there and makes it the machine's key. `create` makes LM's key first (consented). */
  keyInstall(id: string, key: { path?: string; create?: boolean }): Proc {
    const which = key.create ? ["--create"] : ["--key", checkKeyFile(key.path ?? "")];
    return new Proc(id, this.spawnCli(["key-install", id, ...which, "--yes", "--json", "--interactive"]));
  }
}

function checkFingerprint(fp: string) {
  if (!/^SHA256:[A-Za-z0-9+/=]{20,90}$/.test(fp)) throw failure("invalid_request", "That isn't a SHA256 key fingerprint.");
  return fp;
}

/** What a MachineTest says, in one plain sentence. */
export function testSummary(t: MachineTest, name: string) {
  const login = t.login === "password" ? " with a password" : t.login === "key" ? " with a key" : "";
  if (t.state === "connected") return `Connected to ${name}${login}. LM is installed${t.check?.lm.current === false ? ", but older than this Mac's" : ""}.`;
  if (t.state === "setup-required") return `Reached ${name}${login}. ${t.check?.lm.installedCommit ? "LM there is older than this Mac's." : "LM isn't installed there yet."}`;
  return t.error?.message ?? `Couldn't connect to ${name}.`;
}
