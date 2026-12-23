// Saved SSH machines: <root>/machines.json, 0600, written atomically under a
// short O_EXCL lock so two LM processes never lose each other's change.
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { atomicFile, privateDir } from "../accounts";
import { isAbsolute } from "node:path";
import { formatTarget, LOCAL_MACHINE_ID, machineId, parseTarget, type MachineErrorCode, type MachineRecord, type MachineSshOptions } from "./contract";

export class MachineFailure extends Error {
  constructor(readonly code: MachineErrorCode, message: string) { super(message); }
}
export const failure = (code: MachineErrorCode, message: string) => new MachineFailure(code, message);
/** Maps anything thrown to a contract error code. */
export function codeOf(error: unknown): MachineErrorCode {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[a-z_]{2,40}$/.test(code) ? code as MachineErrorCode : "internal";
}

interface File { version: 1; machines: MachineRecord[] }
const RECENT = 20;

export class MachineStore {
  constructor(readonly root: string) {}
  get path() { return join(this.root, "machines.json"); }

  list(): MachineRecord[] {
    if (!existsSync(this.path)) return [];
    const data = JSON.parse(readFileSync(this.path, "utf8")) as File;
    if (data?.version !== 1 || !Array.isArray(data.machines)) throw failure("internal", "machines.json is unreadable.");
    return data.machines;
  }

  /** By id, or by name (case-insensitive). */
  get(ref: string): MachineRecord {
    const key = ref.trim().toLowerCase();
    const found = this.list().find((m) => m.id === key || m.name.toLowerCase() === key);
    if (!found) throw failure("not_found", "No saved machine called " + JSON.stringify(ref) + ". See lm machines list.");
    return found;
  }

  add(target: string, name?: string, now = new Date(), ssh?: MachineSshOptions): MachineRecord {
    const address = parseTarget(target);
    const options = ssh ? checkOptions(ssh, this.list()) : undefined;
    const display = (name ?? (address.kind === "alias" ? address.alias : address.host)).trim();
    if (!display || display.length > 60 || /[\u0000-\u001f]/.test(display)) throw failure("invalid_name", "Choose a name of 1 to 60 characters.");
    const id = machineId(display);
    const normalized = formatTarget(address);
    return this.change((machines) => {
      if (machines.some((m) => m.id === id || m.name.toLowerCase() === display.toLowerCase()))
        throw failure("duplicate", "A machine called " + JSON.stringify(display) + " already exists.");
      if (machines.some((m) => m.target === normalized))
        throw failure("duplicate", normalized + " is already saved.");
      const record: MachineRecord = { id, name: display, target: normalized, address, addedAt: now.toISOString(), recentProjects: [],
        ...(options && Object.keys(options).length ? { ssh: options } : {}) };
      machines.push(record);
      return record;
    });
  }

  /**
   * Changes a saved machine (task 120): its display name, how it is reached, its key or jump host.
   * The id never changes. `null` clears an option.
   */
  edit(ref: string, patch: { name?: string; target?: string; identityFile?: string | null; proxyJump?: string | null }): MachineRecord {
    const current = this.get(ref);
    const address = patch.target !== undefined ? parseTarget(patch.target) : current.address;
    const display = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!display || display.length > 60 || /[\u0000-\u001f]/.test(display)) throw failure("invalid_name", "Choose a name of 1 to 60 characters.");
    const ssh: MachineSshOptions = { ...current.ssh };
    if (patch.identityFile !== undefined) { if (patch.identityFile === null) delete ssh.identityFile; else ssh.identityFile = patch.identityFile; }
    if (patch.proxyJump !== undefined) { if (patch.proxyJump === null) delete ssh.proxyJump; else ssh.proxyJump = patch.proxyJump; }
    // Only a changed jump host is resolved again (a saved one is already a target).
    const { proxyJump: keptJump, ...rest } = ssh;
    const options = checkOptions(patch.proxyJump === undefined ? rest : ssh, this.list(), current.id);
    if (patch.proxyJump === undefined && keptJump) options.proxyJump = keptJump;
    const normalized = formatTarget(address);
    return this.change((machines) => {
      if (machines.some((m) => m.id !== current.id && m.name.toLowerCase() === display.toLowerCase()))
        throw failure("duplicate", "A machine called " + JSON.stringify(display) + " already exists.");
      if (machines.some((m) => m.id !== current.id && m.target === normalized)) throw failure("duplicate", normalized + " is already saved.");
      const record = machines.find((m) => m.id === current.id);
      if (!record) throw failure("not_found", "That machine was removed.");
      record.name = display;
      record.target = normalized;
      record.address = address;
      if (Object.keys(options).length) record.ssh = options; else delete record.ssh;
      return record;
    });
  }

  remove(ref: string): MachineRecord {
    const record = this.get(ref);
    this.change((machines) => machines.splice(machines.findIndex((m) => m.id === record.id), 1));
    return record;
  }

  update(id: string, patch: (record: MachineRecord) => void): MachineRecord | undefined {
    return this.change((machines) => {
      const record = machines.find((m) => m.id === id);
      if (record) patch(record);
      return record;
    });
  }

  /** Records a successful connection to a project. */
  opened(id: string, projectPath: string, now = new Date()) {
    return this.update(id, (r) => {
      r.lastConnectedAt = now.toISOString();
      r.recentProjects = [projectPath, ...r.recentProjects.filter((p) => p !== projectPath)].slice(0, RECENT);
    });
  }

  private change<T>(edit: (machines: MachineRecord[]) => T): T {
    privateDir(this.root);
    const lock = this.path + ".lock";
    let fd: number | undefined;
    for (let i = 0; i < 200 && fd === undefined; i++) {
      try { fd = openSync(lock, "wx", 0o600); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // A lock left by a crashed writer is stale after 10 s.
        try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true }); } catch { /* gone */ }
        Bun.sleepSync(10);
      }
    }
    if (fd === undefined) throw failure("busy", "Another LM process is changing the saved machines. Try again.");
    try {
      writeSync(fd, String(process.pid));
      const machines = this.list();
      const result = edit(machines);
      atomicFile(this.path, { version: 1, machines } satisfies File);
      return result;
    } finally {
      closeSync(fd);
      rmSync(lock, { force: true });
    }
  }
}

export const isLocal = (ref: string) => ref === LOCAL_MACHINE_ID;

/** Validates per-machine ssh options. A jump host may be a saved machine's id or name: it becomes that machine's target. */
export function checkOptions(o: MachineSshOptions, saved: MachineRecord[], self?: string): MachineSshOptions {
  const out: MachineSshOptions = {};
  if (o.identityFile !== undefined) {
    if (!isAbsolute(o.identityFile) || o.identityFile.length > 1024 || /[\u0000-\u001f"]/.test(o.identityFile))
      throw failure("invalid_request", "Choose a key file by its full path.");
    out.identityFile = o.identityFile;
  }
  if (o.proxyJump !== undefined) {
    const ref = o.proxyJump.trim().toLowerCase();
    const machine = saved.find((m) => m.id === ref || m.name.toLowerCase() === ref);
    const jump = machine ? machine.target : o.proxyJump.trim();
    try { parseTarget(jump); } catch { throw failure("invalid_target", "Use a saved machine, an ~/.ssh/config Host alias or user@host[:port] as the jump host."); }
    if (machine?.id === self) throw failure("invalid_request", "A machine can't be its own jump host.");
    out.proxyJump = jump;
  }
  if (o.sshConfigHost !== undefined) out.sshConfigHost = o.sshConfigHost;
  return out;
}
