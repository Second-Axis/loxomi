// The in-process machines API (contract.MachinesApi). The CLI, the host's
// remote-client ops and the connector all go through it. Live state comes from
// each machine's link process (link.ts) over its private control socket.
import { underAgent } from "../underAgent";
import { closeSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { Accounts, childEnv, privateDir } from "../accounts";
import { basename } from "node:path";
import { listRemoteProject } from "../webService";
import {
  LOCAL_MACHINE_ID, type CloseOptions, type Connection, type ConnectionEvent, type ConnectOptions, type MachineError, type MachinePrompt,
  type MachineRecord, type MachinesApi, type MachineSshOptions, type MachineState, type MachineTest, type MachineView, type OpenProject,
  type ProjectView, type RemoteCheck, type SshKey,
} from "./contract";
import { replaceHostKey, trustHostKey, fetchHostKey } from "./hostKeys";
import { createKey, listKeys } from "./keys";
import { linkPaths, readStatus, type LinkStatus } from "./link";
import { localProjects } from "./projects";
import { localCommit, probe } from "./remote";
import { classify, machineError } from "./ssh";
import { listHosts, writeHostBlock } from "./sshConfig";
import { codeOf, failure, MachineFailure, MachineStore } from "./store";

/** This Mac's LM web app (`lm web`). */
export const LOCAL_WEB = "http://127.0.0.1:3410";

const MAIN = resolve(import.meta.dir, "../main.ts");
const safeCommit = () => { try { return localCommit(); } catch { return undefined; } };

export interface ConnectHooks {
  /** Asked when the remote needs setup and options.setup is not set. Resolve true to confirm. */
  confirmSetup?: (check: RemoteCheck) => Promise<boolean>;
  /** Every event from the link, as it arrives. */
  onEvent?: (event: ConnectionEvent) => void;
  /**
   * task 120: answers ssh's questions. Present means "an answerer is here": the link asks instead of
   * refusing. Resolve { trust: true } for a host key, { secret } otherwise, or null to cancel.
   */
  onPrompt?: (prompt: MachinePrompt) => Promise<{ trust?: true; secret?: string } | null>;
  /** task 120: closes a prompt the caller is showing (answered elsewhere, timed out or no longer needed). */
  onPromptClosed?: (id: string) => void;
}

/** A link call failed with a contract error. */
function fromBody(body: { error?: MachineError | string } | null, status: number): MachineFailure {
  const e = body?.error;
  if (e && typeof e === "object") return failure(e.code, e.message);
  return failure(status === 404 ? "not_found" : "internal", typeof e === "string" ? e : "The machine link failed.");
}

export class Machines implements MachinesApi {
  readonly store: MachineStore;
  constructor(readonly root = new Accounts().root) {
    this.store = new MachineStore(root);
  }

  // ------------------------------------------------------------------ link plumbing

  /** One request to a machine's link. undefined when no link is running. */
  async call<T>(id: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T | undefined> {
    const sock = linkPaths(this.root, id).sock;
    let res: Response;
    try {
      res = await fetch("http://link" + path, {
        unix: sock, method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      } as RequestInit);
    } catch (e) {
      if ((e as { name?: string }).name === "TimeoutError") throw failure("busy", "The machine link did not answer in time.");
      return undefined;
    }
    const data = await res.json().catch(() => null) as T & { error?: MachineError | string } | null;
    if (!res.ok) throw fromBody(data, res.status);
    return data as T;
  }

  async linkStatus(id: string): Promise<LinkStatus | undefined> {
    return await this.call<LinkStatus>(id, "/status", undefined, 5000).catch(() => undefined) ?? readStatus(this.root, id);
  }

  /** Starts the machine's link when none runs. setup and pin are passed on to a running one too. */
  async ensureLink(record: MachineRecord, o: { setup?: boolean; pin?: boolean; wait?: boolean; interactive?: boolean; remoteUi?: boolean } = {}): Promise<LinkStatus> {
    let status = await this.call<LinkStatus>(record.id, "/status", undefined, 5000).catch(() => undefined);
    if (!status) {
      const logs = privateDir(join(this.root, "logs"));
      const fd = openSync(join(logs, "machine-" + record.id + ".log"), "a", 0o600);
      const env: Record<string, string> = { ...childEnv() };
      for (const key of ["SSH_AUTH_SOCK", "LM_SSH_CONFIG"]) if (process.env[key]) env[key] = process.env[key]!;
      const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, "machines", "daemon", record.id,
        ...(o.setup ? ["--setup"] : []), ...(o.pin ? ["--pin"] : []), ...(o.interactive ? ["--interactive"] : []), ...(o.remoteUi ? ["--ui", "remote"] : [])], {
        env, detached: true, stdin: "ignore", stdout: fd, stderr: fd, cwd: this.root,
      });
      child.unref();
      closeSync(fd);
      for (let i = 0; i < 100 && !status; i++) {
        await Bun.sleep(100);
        status = await this.call<LinkStatus>(record.id, "/status", undefined, 2000).catch(() => undefined);
        if (!status && child.exitCode !== null) {
          // Another link won the start race, or the link refused: ask once more.
          status = await this.call<LinkStatus>(record.id, "/status", undefined, 2000).catch(() => undefined);
          if (!status) throw failure("internal", "The machine link did not start. See " + join(logs, "machine-" + record.id + ".log") + ".");
        }
      }
      if (!status) throw failure("internal", "The machine link did not start in time.");
      return status;
    }
    // A running link that stopped on an error tries again, now that someone may answer ssh's questions.
    if (status.state === "error" || o.interactive) status = await this.call<LinkStatus>(record.id, "/retry", { interactive: !!o.interactive }) ?? status;
    // A running link: with wait, the answer comes once an update to this Mac's commit has finished.
    if (o.setup) status = await this.call<LinkStatus>(record.id, "/setup", { confirm: true, ...(o.pin ? { pin: true } : {}), ...(o.wait ? { wait: true } : {}) },
      o.wait ? 1_800_000 : 30_000) ?? status;
    else if (o.pin) status = await this.call<LinkStatus>(record.id, "/pin", {}) ?? status;
    return status;
  }

  // ------------------------------------------------------------------ views

  private localView(projects: ProjectView[] | null): MachineView {
    return { id: LOCAL_MACHINE_ID, name: "This Mac", kind: "local", state: "connected", detail: "This Mac.", setupNeeded: false, projects };
  }

  async view(record: MachineRecord, withProjects = true): Promise<MachineView> {
    const s = await this.linkStatus(record.id);
    const state: MachineState = s?.state ?? "disconnected";
    let projects: ProjectView[] | null = null;
    if (withProjects && state === "connected") projects = await this.projects(record.id).catch(() => null);
    const check = s?.check;
    return {
      id: record.id, name: record.name, kind: "ssh", target: record.target, state,
      detail: s?.detail ?? "Not connected.", ...(s?.since ? { since: s.since } : {}),
      ...(s?.lastError ? { lastError: s.lastError } : {}),
      setupNeeded: check ? !check.ready : record.installedCommit ? false : null,
      ...(check ? { check } : {}), projects, ...(s?.open?.length ? { open: s.open } : {}),
      ...(record.lastConnectedAt ? { lastConnectedAt: record.lastConnectedAt } : {}),
      recentProjects: record.recentProjects,
      address: record.address, ...(record.ssh ? { ssh: record.ssh } : {}),
      ...(state === "connected" && s?.login ? { login: s.login } : {}),
      ...(check?.lm.installedCommit && !check.lm.current ? { updateAvailable: true } : record.installedCommit && check === undefined && safeCommit() !== record.installedCommit ? { updateAvailable: true } : {}),
    };
  }

  async list(o: { projects?: boolean; machine?: string } = {}): Promise<MachineView[]> {
    const withProjects = o.projects !== false;
    const views: MachineView[] = [];
    if (!o.machine || o.machine === LOCAL_MACHINE_ID)
      views.push(this.localView(withProjects ? await localProjects(this.root, LOCAL_MACHINE_ID) : null));
    const records = o.machine && o.machine !== LOCAL_MACHINE_ID ? [this.store.get(o.machine)] : o.machine ? [] : this.store.list();
    views.push(...await Promise.all(records.map((r) => this.view(r, withProjects))));
    return views;
  }

  // ------------------------------------------------------------------ records

  /** Saves a machine. With writeSshConfig (the owner's consent), also appends a Host block to the ssh config. */
  async add(target: string, options: { name?: string; identityFile?: string; proxyJump?: string; writeSshConfig?: boolean } = {}) {
    const ssh: MachineSshOptions = {
      ...(options.identityFile ? { identityFile: options.identityFile } : {}), ...(options.proxyJump ? { proxyJump: options.proxyJump } : {}),
    };
    let record = this.store.add(target, options.name, new Date(), ssh);
    if (options.writeSshConfig) {
      try {
        writeHostBlock(record.id, record);
        record = this.store.update(record.id, (r) => { r.ssh = { ...r.ssh, sshConfigHost: record.id }; }) ?? record;
      } catch (e) {
        // The machine is saved either way; the config is untouched when writing it failed.
        throw Object.assign(e as Error, { machine: record });
      }
    }
    return record;
  }

  async edit(machine: string, patch: { name?: string; target?: string; identityFile?: string | null; proxyJump?: string | null }) {
    const record = this.store.get(machine);
    if ((patch.target !== undefined || patch.identityFile !== undefined || patch.proxyJump !== undefined) && (await this.linkStatus(record.id))?.state === "connected")
      throw failure("busy", record.name + " is connected. Disconnect it before changing how LM reaches it.");
    return this.store.edit(record.id, patch);
  }

  hosts() { return listHosts(this.store.list()); }
  keys() { return listKeys(); }
  keyCreate(): SshKey { return createKey(); }

  /** The host key a machine offers now, for the owner to compare (trust / replace). */
  async hostKey(machine: string) { const f = await fetchHostKey(this.root, this.store.get(machine)); return { host: f.host, keyType: f.keyType, fingerprint: f.fingerprint }; }
  async trust(machine: string, fingerprint: string) { const f = await trustHostKey(this.root, this.store.get(machine), fingerprint); return { host: f.host, keyType: f.keyType, fingerprint: f.fingerprint }; }
  async replaceHostKey(machine: string, fingerprint: string) {
    const record = this.store.get(machine);
    const f = await replaceHostKey(this.root, record, fingerprint);
    return { hostKey: { host: f.host, keyType: f.keyType, fingerprint: f.fingerprint }, backup: f.backup };
  }

  /** Connects (asking through hooks when given), reports what it found, and detaches. */
  async test(machine: string, hooks: ConnectHooks = {}): Promise<MachineTest> {
    const record = this.store.get(machine);
    let held: Held | undefined;
    try {
      held = await this.attach(record, {}, { ...hooks, confirmSetup: async () => false });
      const s = await this.linkStatus(record.id);
      return { machine: record.id, state: "connected", ...(s?.login ? { login: s.login } : {}), ...(s?.check ? { check: s.check } : {}) };
    } catch (e) {
      const check = (e as { check?: RemoteCheck }).check;
      const code = codeOf(e);
      if (code === "setup_required") {
        const s = await this.linkStatus(record.id);
        return { machine: record.id, state: "setup-required", ...(s?.login ? { login: s.login } : {}), ...(check ? { check } : {}) };
      }
      const error = (e as { error?: MachineError }).error ?? { code, message: (e as Error).message, at: new Date().toISOString() };
      return { machine: record.id, state: "error", error };
    } finally { await held?.close(); }
  }

  /** Installs a public key for key login, over the open connection or a new one (asking through hooks when given). */
  async keyInstall(machine: string, o: { key?: string; create?: true }, hooks: ConnectHooks = {}) {
    const record = this.store.get(machine);
    const running = await this.linkStatus(record.id);
    let held: Held | undefined;
    if (running?.state !== "connected") held = await this.attach(record, {}, hooks);
    try {
      const r = await this.call<{ key: SshKey; verified: boolean; machine: MachineRecord }>(record.id, "/install-key", o, 120_000);
      if (!r) throw failure("not_connected", record.name + " disconnected.");
      return r;
    } finally { await held?.close(); }
  }

  async remove(machine: string) {
    const record = this.store.get(machine);
    await this.disconnect(record.id).catch(() => undefined);
    this.store.remove(record.id);
    return { removed: record.id };
  }

  // ------------------------------------------------------------------ remote

  /** Read-only probe. Uses the link's connection when one is open, else a direct ssh. */
  async check(machine: string): Promise<RemoteCheck> {
    const record = this.store.get(machine);
    try {
      return await probe(record, linkPaths(this.root, record.id).ssh, localCommit());
    } catch (e) {
      if (e instanceof MachineFailure && e.code === "ssh_failed") {
        const c = classify(e.message);
        throw Object.assign(failure(c.code, c.message), { error: machineError(c) });
      }
      throw e;
    }
  }

  async setup(machine: string, confirm: true, onEvent?: (event: ConnectionEvent) => void, hooks: ConnectHooks = {}): Promise<RemoteCheck> {
    if (confirm !== true) throw failure("invalid_request", "Setup needs explicit confirmation.");
    const record = this.store.get(machine);
    const conn = await this.attach(record, { setup: true }, { ...hooks, ...(onEvent ? { onEvent } : {}) });
    try {
      const status = await this.linkStatus(record.id);
      if (!status?.check) throw failure("setup_failed", "Setup did not report a result.");
      return status.check;
    } finally { await conn.close(); }
  }

  async connect(machine: string, projectPath: string, options: ConnectOptions = {}, hooks: ConnectHooks = {}): Promise<Connection> {
    const record = this.store.get(machine);
    if (!projectPath.startsWith("/") && !projectPath.startsWith("~")) throw failure("invalid_request", "Give an absolute project path on the machine (or one starting with ~).");
    const ui = options.ui ?? "local";
    // This Mac's LM web app lists the project; it reaches the host through this link.
    const local = (o: OpenProject): OpenProject => o.uiProject ? { ...o, url: LOCAL_WEB + "/?project=" + o.uiProject, origin: LOCAL_WEB, localPort: 3410 } : o;
    const onEvent = hooks.onEvent;
    if (ui === "local" && onEvent) hooks = { ...hooks, onEvent: (e) => onEvent(e.type === "ready" && !e.open.url ? { ...e, open: local(e.open) } : e) };
    const held = await this.attach(record, { ...(options.setup ? { setup: true } : {}), ...(ui === "remote" ? { remoteUi: true } : {}) }, hooks);
    try {
      const path = projectPath.startsWith("~") ? await this.expandHome(record, held, projectPath) : projectPath;
      const r = await this.call<{ open: OpenProject }>(record.id, "/open", { path, ui, ...(options.localPort ? { localPort: options.localPort } : {}) }, 600_000);
      if (!r) throw failure("not_connected", record.name + " disconnected.");
      // A one-time code for the machine's page is for a person. An agent that connects gets the plain address.
      let open = underAgent() ? { ...r.open, url: r.open.url.replace(/#open=.*$/, "") } : r.open;
      if (ui === "local" && open.uiProject) {
        listRemoteProject((open.project.name || basename(open.project.path)) + " — " + record.name, record.id, open.project.path, this.root);
        open = local(open);
      }
      return held.connection(open);
    } catch (e) {
      await held.close();
      throw e;
    }
  }

  private async expandHome(record: MachineRecord, held: Held, path: string): Promise<string> {
    const home = held.check?.home ?? (await this.linkStatus(record.id))?.check?.home;
    if (!home) throw failure("invalid_request", "Give an absolute project path on the machine.");
    return home + path.slice(1);
  }

  /** Becomes a holder of the machine's link and waits until it is usable. */
  private async attach(record: MachineRecord, o: { setup?: boolean; remoteUi?: boolean }, hooks: ConnectHooks): Promise<Held> {
    const interactive = !!hooks.onPrompt;
    const held = new Held(this, record, hooks);
    // With an answerer, the link waits up to a minute for it to attach before refusing a question,
    // and a link that stopped on an error tries again first.
    await this.ensureLink(record, { ...o, ...(o.setup ? { wait: true } : {}), interactive });
    await held.open(interactive);
    const end = await held.until(["connected", "setup-required", "error", "disconnected"]);
    if (end === "setup-required") {
      const check = held.check ?? (await this.linkStatus(record.id))?.check;
      const yes = o.setup || (hooks.confirmSetup && check ? await hooks.confirmSetup(check) : false);
      if (!yes) {
        await held.close();
        throw Object.assign(failure("setup_required", "LM needs to be set up on " + record.name + ". Confirm the setup to continue."), { check });
      }
      await this.call(record.id, "/setup", { confirm: true });
      const after = await held.until(["connected", "error", "disconnected"]);
      if (after !== "connected") { await held.close(); throw held.failure(); }
    } else if (end !== "connected") {
      await held.close();
      throw held.failure();
    }
    return held;
  }

  /**
   * Closes the machine's link. With stopRemote and no link running, it connects just long
   * enough to stop what LM runs there; a machine LM was never set up on has nothing to stop.
   */
  async disconnect(machine: string, options: CloseOptions = {}, hooks: ConnectHooks = {}): Promise<{ stoppedRemote: boolean }> {
    const record = this.store.get(machine);
    const stopRemote = options.stopRemote === true;
    let r: { stoppedRemote?: boolean } | undefined;
    if (await this.linkStatus(record.id)) r = await this.call<{ stoppedRemote: boolean }>(record.id, "/disconnect", { stopRemote }, 300_000).catch(() => undefined);
    if (!r && stopRemote) {
      let held: Held | undefined;
      try { held = await this.attach(record, {}, hooks); }
      catch (e) {
        await this.call(record.id, "/disconnect", { stopRemote: false }, 30_000).catch(() => undefined);
        if (codeOf(e) !== "setup_required") throw e;
      }
      if (held) r = { stoppedRemote: await held.close({ stopRemote: true }) };
    }
    for (let i = 0; i < 50; i++) {
      if (!(await this.call(record.id, "/status", undefined, 1000).catch(() => undefined))) break;
      await Bun.sleep(100);
    }
    return { stoppedRemote: r?.stoppedRemote === true };
  }

  async projects(machine: string): Promise<ProjectView[]> {
    if (machine === LOCAL_MACHINE_ID) return localProjects(this.root, LOCAL_MACHINE_ID);
    const record = this.store.get(machine);
    const r = await this.call<{ projects: ProjectView[] }>(record.id, "/projects", undefined, 90_000);
    if (!r) throw failure("not_connected", record.name + " is not connected.");
    return r.projects;
  }

  /** A remote project's host, forwarded to this Mac, for routing a remote client's request. */
  async hostFor(machine: string, project: string): Promise<{ base: string; token: string }> {
    const record = this.store.get(machine);
    const r = await this.call<{ base: string; token: string }>(record.id, "/host", { project }, 90_000);
    if (!r) throw failure("not_connected", record.name + " is not connected. Connect it first.");
    return r;
  }
}

/** One holder: an open /events stream. Closing it lets the link idle out. */
class Held {
  private controller = new AbortController();
  private listeners = new Set<(e: ConnectionEvent) => void>();
  state: MachineState = "disconnected";
  check?: RemoteCheck;
  lastError?: MachineError;
  private last?: ConnectionEvent;
  private ended = false;

  constructor(private readonly api: Machines, private readonly record: MachineRecord, private readonly hooks: ConnectHooks) {}

  async open(interactive = false) {
    const res = await fetch("http://link/events" + (interactive ? "?interactive=1" : ""), { unix: linkPaths(this.api.root, this.record.id).sock, signal: this.controller.signal } as RequestInit);
    if (!res.ok || !res.body) throw failure("internal", "Could not attach to the machine link.");
    void this.pump(res.body);
  }

  private async pump(body: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let event: ConnectionEvent;
          try { event = JSON.parse(line); } catch { continue; }
          this.take(event);
        }
      }
    } catch { /* aborted or link gone */ }
    if (!this.controller.signal.aborted && !this.ended) {
      this.state = "disconnected";
      this.take({ type: "state", machine: this.record.id, state: "disconnected", detail: "The machine link ended.", at: new Date().toISOString() });
    }
  }

  private take(event: ConnectionEvent) {
    if (event.type === "prompt" && this.hooks.onPrompt) void this.ask(event.prompt);
    if (event.type === "prompt-closed") this.hooks.onPromptClosed?.(event.id);
    if (event.type === "state") this.state = event.state;
    if (event.type === "check" || event.type === "setup-required") this.check = event.check;
    if (event.type === "error") this.lastError = event.error;
    if (event.type === "state") this.last = event;
    this.hooks.onEvent?.(event);
    for (const l of this.listeners) l(event);
  }

  private asking = new Set<string>();
  /** One question to the caller's answerer; its answer goes back to the link, never anywhere else. */
  private async ask(prompt: MachinePrompt) {
    if (this.asking.has(prompt.id)) return;
    this.asking.add(prompt.id);
    try {
      const answer = await this.hooks.onPrompt!(prompt).catch(() => null);
      await this.api.call(this.record.id, "/answer", answer ? { id: prompt.id, ...answer } : { id: prompt.id, cancel: true }, 10_000).catch(() => undefined);
    } finally { this.asking.delete(prompt.id); }
  }

  until(states: MachineState[]): Promise<MachineState> {
    if (states.includes(this.state) && this.last) return Promise.resolve(this.state);
    return new Promise((resolve) => {
      const l = (e: ConnectionEvent) => {
        if (e.type === "state" && states.includes(e.state)) { this.listeners.delete(l); resolve(e.state); }
      };
      this.listeners.add(l);
    });
  }

  failure(): MachineFailure {
    return Object.assign(failure(this.lastError?.code ?? "not_connected", this.lastError?.message ?? this.record.name + " is not connected."),
      this.lastError ? { error: this.lastError } : {});
  }

  async close(o: CloseOptions = {}): Promise<boolean> {
    let stoppedRemote = false;
    if (o.stopRemote) {
      const r = await this.api.call<{ stoppedRemote: boolean }>(this.record.id, "/disconnect", { stopRemote: true }, 300_000).catch(() => undefined);
      stoppedRemote = !!r?.stoppedRemote;
    }
    this.ended = true;
    this.controller.abort();
    return stoppedRemote;
  }

  connection(open: OpenProject): Connection {
    const self = this;
    return {
      machine: this.record, project: open.project, url: open.url, localPort: open.localPort,
      state: () => self.state,
      on(listener) {
        self.listeners.add(listener);
        if (self.last) listener(self.last);
        return () => self.listeners.delete(listener);
      },
      async close(options) { return { stoppedRemote: await self.close(options ?? {}) }; },
    };
  }
}
