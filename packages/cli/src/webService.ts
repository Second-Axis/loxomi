// The LM host supervises exactly one local service: the Factory UI (next dev on
// 127.0.0.1:3410). LM ships the app, so every project shares one running copy,
// which lists each project it was started from. An LM checkout runs its own
// copy. An LM installed from npm has no sources of the app: it runs the built
// app in its web/ folder with Node.js instead of next dev. The host is already
// trusted and unsandboxed, so it runs the service itself and agents never
// need a wider sandbox. The only input from any caller is the action.
//
// Identity before any signal or adoption: the recorded pid is alive, its OS
// start time, process group, working directory and command all match the
// record, and that group owns the 127.0.0.1 LISTEN socket. Nothing is ever
// signalled by pid or port alone. A listener this host did not start is
// reported and left alone.

import { createHash } from "node:crypto";
import {
  accessSync, closeSync, constants, existsSync, fchmodSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ToolDef } from "@secondaxis/core";
import { Accounts, atomicFile, childEnv, privateDir } from "./accounts";
import { workspaceId } from "./agentStore";
import { redact } from "./approvalRelay";
import { CLI } from "./commandName";
import { KEY_HEADER, OwnerKeys, openUrl, ownerCookie } from "../../../apps/factory-ui/lib/owner-keys";
import { ownersFolder } from "./ownerCommands";
import { underAgent } from "./underAgent";

export const WEB_HOST = "127.0.0.1";
export const WEB_PORT = 3410;
export const APP_NAME = "loxomi-factory-ui";
export const DEV_SCRIPT = "next dev --hostname 127.0.0.1 --port 3410";
export const WEB_ACTIONS = ["status", "start", "stop", "restart"] as const;
export type WebAction = (typeof WEB_ACTIONS)[number];

export type WebState =
  | "managed-running"
  | "managed-starting"
  | "stopped"
  | "unmanaged-running"
  | "foreign-listener"
  | "stale-record"
  | "degraded";

export type WebCode =
  | "unmanaged_running"
  | "port_in_use"
  | "busy"
  | "not_ready"
  | "app_missing"
  | "app_invalid"
  | "deps_missing"
  | "bridge_unavailable"
  | "stop_failed"
  | "spawn_failed"
  | "inspect_failed"
  | "projects_unreadable"
  | "invalid_request";

export interface Readiness {
  /** GET / status, or 0 when the request failed. */
  http: number;
  /** POST /api/factory {op:"projects"} status. */
  projects?: number;
  /** POST /api/factory {op:"factories", project} status. */
  factories?: number;
  /** Typed bridge failure: the bridge's own code, or bridge_<status>, or project_missing. */
  bridgeCode?: string;
  bridgeError?: string;
  checkedAt: string;
}

/** The typed result of every action. Stable fields: ok, action, state, code,
 *  detail, changed. The rest is evidence and may grow. */
export interface WebResult {
  ok: boolean;
  action: WebAction;
  state: WebState;
  code?: WebCode;
  detail: string;
  /** This call started or stopped a process, or cleared a record. */
  changed: boolean;
  /** Another lifecycle operation holds the lock (status only). */
  inProgress?: boolean;
  /** The managed process (managed states only). */
  pid?: number;
  pgid?: number;
  startedAt?: string;
  /** A listener this host does not manage. cwd only for this project's own app. */
  listener?: { pid: number; cwd?: string };
  readiness?: Readiness;
  /** Redacted tail of the service log (not_ready and failed stops only). */
  logTail?: string;
  log?: string;
}

/** The durable record of the one process this host started. 0600, atomic. */
export interface WebRecord {
  version: 1;
  project: string;
  pid: number;
  pgid: number;
  startedAt: string;
  processStartTime: string;
  cwd: string;
  command: string;
  commandFingerprint: string;
  port: number;
  state: "starting" | "running" | "stale";
}

export interface ProcessInfo {
  pgid: number;
  /** OS start time, as the inspector reports it. Compared for equality only. */
  startTime: string;
  command: string;
}
export interface Listener {
  pid: number;
  /** host:port as lsof prints it, e.g. 127.0.0.1:3410 or [::1]:3410. */
  address: string;
}
/** Read-only process inspection. Return undefined when the process does not
 *  exist; throw InspectError when the tool itself failed, so a failed
 *  inspection never clears a record. */
export interface Inspector {
  alive(pid: number): boolean;
  groupAlive(pgid: number): boolean;
  info(pid: number): ProcessInfo | undefined;
  cwd(pid: number): string | undefined;
  listeners(port: number): Listener[];
}
export class InspectError extends Error {}

export interface SpawnPlan {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  detached: true;
}
export interface Spawned {
  pid: number;
  /** True once the child has exited. While false, its pid cannot be reused. */
  exited(): boolean;
  exitCode(): number | null;
}

export interface WebServiceOptions {
  /** Project root. */
  root: string;
  /** Where LM is installed; its apps/factory-ui serves projects without their own copy. Tests only. */
  install?: string;
  /** LM state directory (default ~/.loxomi). */
  stateRoot?: string;
  /** Tests only. Never exposed to a caller. */
  port?: number;
  inspector?: Inspector;
  signal?: (pgid: number, signal: NodeJS.Signals) => void;
  spawn?: (plan: SpawnPlan, logFd: number) => Spawned;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  timeouts?: Partial<Timeouts>;
}
interface Timeouts {
  /** First HTTP 200 must arrive within this. */
  ready: number;
  /** After HTTP 200, the bridge has this long to answer 200. */
  bridgeGrace: number;
  probe: number;
  poll: number;
  stopInt: number;
  stopTerm: number;
  stopKill: number;
  /** A lock older than this, or held by a dead pid, is abandoned. */
  lockStale: number;
}
const DEFAULT_TIMEOUTS: Timeouts = {
  ready: 180_000, bridgeGrace: 20_000, probe: 5_000, poll: 500,
  stopInt: 10_000, stopTerm: 5_000, stopKill: 3_000, lockStale: 15 * 60_000,
};

const ENV_NAMES = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "TERM", "SHELL", "LOGNAME"];
/** The service's whole environment: the existing childEnv allowlist, the
 *  real home of this user, Node on PATH and telemetry off. NODE_ENV is never
 *  set (next dev runs as development). Nothing else is inherited. */
export function webEnv(): Record<string, string> {
  const base = childEnv();
  const env: Record<string, string> = {};
  for (const key of ENV_NAMES) if (base[key]) env[key] = base[key]!;
  env.HOME = userInfo().homedir;
  const path = (env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]) if (!path.includes(dir)) path.push(dir);
  env.PATH = path.join(":");
  env.NEXT_TELEMETRY_DISABLED = "1";
  return env;
}

export function appDir(root: string) {
  return join(resolve(root), "apps", "factory-ui");
}

const LM_ROOT = resolve(import.meta.dir, "../../..");
/** The built app of an LM installed from npm (apps/npm/build.ts). It keeps its command line, which Next would replace. */
export const BUILT_ENTRY = "start.cjs";
const builtApp = (home: string) => existsSync(join(home, "web", BUILT_ENTRY)) && !ownsApp(home) ? join(home, "web") : undefined;
/** Whether this project is an LM checkout, which runs its own copy of the app. */
export function ownsApp(root: string): boolean {
  try {
    return JSON.parse(readFileSync(join(appDir(root), "package.json"), "utf8"))?.name === APP_NAME;
  } catch {
    return false;
  }
}

/** The launcher's check (Start Loxomi Software Factory.command), without the install. */
export function checkApp(dir: string):
  | { ok: true; nextBin: string }
  | { ok: false; code: "app_missing" | "app_invalid" | "deps_missing"; detail: string } {
  let pkg: { name?: unknown; scripts?: { dev?: unknown }; dependencies?: object; devDependencies?: object };
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return { ok: false, code: "app_missing", detail: "No Factory UI app at " + dir + "." };
  }
  if (pkg?.name !== APP_NAME || pkg.scripts?.dev !== DEV_SCRIPT)
    return { ok: false, code: "app_invalid", detail: "Expected the local Software Factory dev script on 127.0.0.1:3410." };
  const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) });
  const missing = deps.filter((name) => !existsSync(join(dir, "node_modules", name, "package.json")));
  const nextBin = join(dir, "node_modules", ".bin", "next");
  let executable = true;
  try { accessSync(nextBin, constants.X_OK); } catch { executable = false; }
  if (missing.length || !executable)
    return {
      ok: false, code: "deps_missing",
      detail: "Factory UI dependencies are missing" + (missing.length ? " (" + missing.slice(0, 5).join(", ") + (missing.length > 5 ? ", …" : "") + ")" : "") +
        ". The supervisor never installs. Run npm ci --workspaces=false in " + dir + ", then start again.",
    };
  return { ok: true, nextBin };
}

export function spawnPlan(dir: string, nextBin: string, port: number, env: Record<string, string>): SpawnPlan {
  // The bridge expects WEB_PORT unless FACTORY_PORT names another, such as a test's.
  return { argv: [nextBin, "dev", "--hostname", WEB_HOST, "--port", String(port)], cwd: dir, env: port === WEB_PORT ? env : { ...env, FACTORY_PORT: String(port) }, detached: true };
}
/** The built app: Node.js runs it as production, on the same address. FACTORY_PORT is the bridge's own check of it.
 *  The app reads hosts under its HOME, so that is the home of this LM's state directory. */
export function builtPlan(dir: string, node: string, port: number, env: Record<string, string>, state: string): SpawnPlan {
  return { argv: [node, join(dir, BUILT_ENTRY)], cwd: dir, detached: true,
    env: { ...env, ...(basename(state) === ".loxomi" ? { HOME: dirname(state) } : {}),
      NODE_ENV: "production", HOSTNAME: WEB_HOST, PORT: String(port), FACTORY_PORT: String(port) } };
}
export const fingerprint = (argv: string[]) => createHash("sha256").update(JSON.stringify(argv)).digest("hex");
/** `ps` shows the interpreter the shebang selected, then the argv we spawned. */
export function commandMatches(observed: string, expected: string): boolean {
  const text = observed.trim();
  if (text === expected) return true;
  if (!text.endsWith(" " + expected)) return false;
  const prefix = text.slice(0, -expected.length - 1).trim();
  return /^(?:\S*\/)?node$/.test(prefix) || /^(?:\S*\/)?env node$/.test(prefix);
}

// ---------------------------------------------------------------- inspector

const PS = "/bin/ps";
// macOS keeps lsof in /usr/sbin; Linux distributions in /usr/bin (remote machines, docs/REMOTE-MACHINES.md).
const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof"].find((path) => existsSync(path)) ?? "/usr/sbin/lsof";
const toolEnv = { LC_ALL: "C", TZ: "UTC0", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
function run(argv: string[]) {
  try {
    const r = Bun.spawnSync(argv, { env: toolEnv, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  } catch (e) {
    throw new InspectError(argv[0] + " unavailable: " + (e instanceof Error ? e.message : String(e)));
  }
}
const signalZero = (target: number) => {
  try {
    process.kill(target, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
export function parsePs(out: string): ProcessInfo | undefined {
  const line = out.split("\n").find((l) => l.trim());
  if (!line) return undefined;
  const m = /^\s*(\d+)\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.+?)\s*$/.exec(line);
  if (!m) throw new InspectError("Unexpected ps output");
  return { pgid: Number(m[1]), startTime: m[2]!.replace(/\s+/g, " "), command: m[3]! };
}
export function parseLsofListeners(out: string): Listener[] {
  const found: Listener[] = [];
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) found.push({ pid, address: line.slice(1) });
  }
  return found;
}
/** Listening sockets on `port` from /proc/net/tcp or tcp6 text: inode to host:port as lsof prints it. */
export function parseProcNet(text: string, port: number, v6: boolean): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    const [hex, p] = f[1]!.split(":");
    if (!hex || parseInt(p ?? "", 16) !== port) continue;
    let host: string;
    if (!v6) host = [3, 2, 1, 0].map((i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)).join(".");
    else {
      const words = (hex.match(/.{8}/g) ?? []).map((w) => w.match(/../g)!.reverse().join(""));
      const groups = words.join("").match(/.{4}/g)!.map((g) => parseInt(g, 16).toString(16));
      host = "[" + groups.join(":").replace(/(^|:)0(:0)+(:|$)/, "::") + "]";
    }
    found.set(f[9]!, host + ":" + port);
  }
  return found;
}
/** Linux: lsof skips processes whose name holds a parenthesis (next dev's "next-server (v16)"), so read /proc. */
const procInspector = {
  cwd(pid: number): string | undefined {
    try { return readlinkSync("/proc/" + pid + "/cwd"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new InspectError("could not read the working directory of pid " + pid);
    }
  },
  listeners(port: number): Listener[] {
    const sockets = new Map<string, string>();
    try {
      for (const [file, v6] of [["/proc/net/tcp", false], ["/proc/net/tcp6", true]] as const)
        if (existsSync(file)) for (const [inode, address] of parseProcNet(readFileSync(file, "utf8"), port, v6)) sockets.set(inode, address);
    } catch { throw new InspectError("could not read /proc/net"); }
    const found: Listener[] = [];
    if (!sockets.size) return found;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let fds: string[];
      try { fds = readdirSync("/proc/" + entry + "/fd"); } catch { continue; }
      for (const fd of fds) {
        let target: string;
        try { target = readlinkSync("/proc/" + entry + "/fd/" + fd); } catch { continue; }
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
        const address = inode && sockets.get(inode);
        if (address && !found.some((l) => l.pid === Number(entry) && l.address === address)) found.push({ pid: Number(entry), address });
      }
    }
    return found;
  },
};
const LINUX = process.platform === "linux";
/** ps and lsof, by absolute path, with a fixed locale and UTC. On Linux, /proc instead of lsof. */
export const systemInspector: Inspector = {
  alive: (pid) => pid > 0 && signalZero(pid),
  groupAlive: (pgid) => pgid > 1 && signalZero(-pgid),
  info(pid) {
    const r = run([PS, "-o", "pgid=,lstart=,command=", "-p", String(pid)]);
    if (r.code !== 0 && !r.out.trim()) return undefined;
    return parsePs(r.out);
  },
  cwd(pid) {
    if (LINUX) return procInspector.cwd(pid);
    const r = run([LSOF, "-a", "-nP", "-w", "-p", String(pid), "-d", "cwd", "-Fn"]);
    const name = r.out.split("\n").find((l) => l.startsWith("n"));
    if (name) return name.slice(1);
    if (r.code !== 0 && !r.err.trim()) return undefined;
    throw new InspectError("lsof could not read the working directory");
  },
  listeners(port) {
    if (LINUX) return procInspector.listeners(port);
    const r = run([LSOF, "-nP", "-w", "-iTCP:" + port, "-sTCP:LISTEN", "-Fpn"]);
    if (r.code !== 0 && r.err.trim()) throw new InspectError("lsof could not list listeners");
    return parseLsofListeners(r.out);
  },
};

function systemSpawn(plan: SpawnPlan, logFd: number): Spawned {
  // Its own process group and session, so an LM restart or a Ctrl-C in the
  // host's terminal never reaches it. unref: the host never waits for it.
  const proc = Bun.spawn(plan.argv, {
    cwd: plan.cwd, env: plan.env, detached: plan.detached, stdin: "ignore", stdout: logFd, stderr: logFd,
  });
  proc.unref();
  return { pid: proc.pid, exited: () => proc.exitCode !== null || proc.signalCode !== null, exitCode: () => proc.exitCode };
}

// ------------------------------------------------------------------ service

interface Listening extends Listener { pgid?: number; cwd?: string }
type Identity = { level: "verified" | "process" } | { level: "mismatch"; reason: string };
interface Snapshot {
  record?: WebRecord;
  /** Set when a record exists. */
  identity?: Identity;
  listeners: Listening[];
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const RESTART_HINT =
  "Stop it where it was started (Ctrl-C in the Terminal running \"Start Loxomi Software Factory.command\"), then run lm web start.";

const projectsPath = (state: string) => join(state, "web", "projects.json");

/** A saved file is there and LM can't tell what it holds, so no new project list may be written from it. */
class UnreadableFile extends Error {
  constructor(path: string, why: string) {
    super("LM can't read " + path + " (" + why + "). The project list was not changed. Repair the file, or move it away to start without it. Then try again.");
  }
}
/** The JSON object in a saved file. Only a file that doesn't exist is undefined. */
function savedObject(path: string): Record<string, unknown> | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new UnreadableFile(path, code === "EACCES" || code === "EPERM" ? "no permission" : code ?? "read error");
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { /* refused below */ }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableFile(path, "its content is damaged");
  return value as Record<string, unknown>;
}

/** The app's list with this project in it, first or else after the others. Keeps those whose folder and LM host registration exist. */
function listWith(root: string, first: boolean, state: string) {
  const entries = Object.entries(savedObject(projectsPath(state)) ?? {});
  const paths = entries.map(([, path]) => path).filter((path): path is string =>
    typeof path === "string" && isAbsolute(path) && (path === root ? !first :
      existsSync(path) && existsSync(join(state, "servers", workspaceId(path) + ".json"))));
  if (first) paths.unshift(root);
  else if (!paths.includes(root)) paths.push(root);
  const list: Record<string, string | RemoteEntry> = {};
  for (const path of paths) list[basename(path) in list ? path : basename(path)] = path;
  // Projects on SSH machines (task 120) stay listed while their machine is saved.
  const remote = entries.filter((entry): entry is [string, RemoteEntry] => isRemote(entry[1]));
  const machines = remote.length ? savedMachines(state) : [];
  for (const [name, entry] of remote) if (machines.includes(entry.machine) && !(name in list)) list[name] = entry;
  return list;
}
function writeList(list: Record<string, unknown>, state: string) {
  privateDir(join(privateDir(state), "web"));
  atomicFile(projectsPath(state), list);
}
/** Put a project in the app's list. Throws, and writes nothing, when what is saved can't be read. */
export function listProject(root: string, first = false, state = new Accounts().root) {
  writeList(listWith(root, first, state), state);
}

type RemoteEntry = { machine: string; path: string };
function isRemote(entry: unknown): entry is RemoteEntry {
  const e = entry as Partial<RemoteEntry> | null;
  return !!e && typeof e === "object" && typeof e.machine === "string" && typeof e.path === "string" && e.path.startsWith("/");
}
function savedMachines(state: string): unknown[] {
  const path = join(state, "machines.json"), saved = savedObject(path);
  if (!saved) return [];
  if (!Array.isArray(saved.machines)) throw new UnreadableFile(path, "its content is damaged");
  return saved.machines.map((m: { id?: unknown } | null) => m?.id);
}

/** Lists a project on an SSH machine in the app (task 120): "<name> — <machine name>" -> {machine, path}. */
export function listRemoteProject(name: string, machine: string, path: string, state = new Accounts().root) {
  const list = savedObject(projectsPath(state)) ?? {};
  for (const [k, v] of Object.entries(list)) {
    const e = v as Partial<RemoteEntry> | null;
    if (e && typeof e === "object" && e.machine === machine && e.path === path) delete list[k];
  }
  let key = name;
  for (let i = 2; key in list; i++) key = name + " (" + i + ")";
  list[key] = { machine, path };
  writeList(list, state);
}

export class WebService {
  readonly root: string;
  readonly app: string;
  readonly project: string;
  readonly port: number;
  /** Names the record, lock and log. Projects that share an app share them, and so do the versions npm installed. */
  private readonly key: string;
  /** Runs a built app, not next dev. */
  private readonly built: boolean;
  private readonly what: string;
  private readonly state: string;
  private readonly inspector: Inspector;
  private readonly signalGroup: (pgid: number, signal: NodeJS.Signals) => void;
  private readonly spawnProcess: (plan: SpawnPlan, logFd: number) => Spawned;
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly t: Timeouts;
  private app_?: string;

  constructor(o: WebServiceOptions) {
    this.root = resolve(o.root);
    const home = ownsApp(this.root) ? this.root : resolve(o.install ?? LM_ROOT);
    const built = builtApp(home);
    this.built = !!built;
    this.what = built ? "the LM web app" : "next dev";
    this.app = built ?? appDir(home);
    this.project = workspaceId(this.root);
    // Each npm version has its own folder beside the others (<state>/npm/<id>).
    this.key = workspaceId(built ? dirname(home) : home);
    this.port = o.port ?? WEB_PORT;
    this.state = o.stateRoot ?? new Accounts().root;
    this.inspector = o.inspector ?? systemInspector;
    this.signalGroup = o.signal ?? ((pgid, signal) => process.kill(-pgid, signal));
    this.spawnProcess = o.spawn ?? systemSpawn;
    this.fetcher = o.fetch ?? ((url, init) => fetch(url, init));
    this.t = { ...DEFAULT_TIMEOUTS, ...o.timeouts };
  }

  get recordPath() { return join(this.state, "web", this.key + ".json"); }
  get lockPath() { return join(this.state, "web", this.key + ".lock"); }
  get logPath() { return join(this.state, "logs", "factory-ui-" + this.key.slice(0, 16) + ".log"); }
  /** The projects the app lists: display name to absolute path. The app reads it on every request. */
  get projectsPath() { return projectsPath(this.state); }
  private get base() { return "http://" + WEB_HOST + ":" + this.port; }
  /** Whether this is the page of the person whose computer this is, not one a job runs in its own home folder. */
  get owners() { return ownersFolder(this.state); }
  /** The keys of the browsers that are the owner on this LM's page (apps/factory-ui/lib/owner-keys.ts). */
  get keys() { return new OwnerKeys(join(this.state, "web-keys")); }
  /** The app directory as the OS reports it (symlinks resolved). */
  private get appReal() {
    if (!this.app_) {
      try { this.app_ = realpathSync(this.app); } catch { return this.app; }
    }
    return this.app_;
  }

  /** This app's folder, or for a built app the same folder of another installed version. */
  private ours(cwd: string | undefined): boolean {
    if (!cwd) return false;
    if (cwd === this.appReal) return true;
    return this.built && basename(cwd) === "web" && dirname(dirname(cwd)) === dirname(dirname(this.appReal));
  }

  /** The one entry point for every surface. */
  async run(action: WebAction): Promise<WebResult> {
    if (!(WEB_ACTIONS as readonly string[]).includes(action))
      return { ok: false, action: "status", state: "stopped", code: "invalid_request", detail: "Unknown action.", changed: false };
    const release = this.lock();
    if (!release) {
      const view = this.readOnly(action);
      return action === "status"
        ? { ...view, inProgress: true, detail: view.detail + " Another lifecycle operation is in progress." }
        : { ...view, ok: false, code: "busy", detail: "Another Factory UI lifecycle operation is in progress. Try again when it finishes." };
    }
    try {
      if (action === "status") return await this.doStatus();
      // Starting saves the project list. One that can't be read stops this before a restart stops the page.
      if (action !== "stop") listWith(this.root, true, this.state);
      if (action === "start") return await this.doStart("start");
      if (action === "stop") {
        const { stopped: _stopped, ...result } = await this.doStop("stop");
        return result;
      }
      return await this.doRestart();
    } catch (e) {
      if (e instanceof UnreadableFile)
        return { ...this.readOnly(action), ok: false, code: "projects_unreadable", detail: e.message };
      if (e instanceof InspectError)
        return { ok: false, action, state: "stopped", code: "inspect_failed", detail: "Could not inspect processes safely: " + e.message + ". Nothing was signalled.", changed: false };
      throw e;
    } finally {
      release();
    }
  }
  status() { return this.run("status"); }
  start() { return this.run("start"); }
  stop() { return this.run("stop"); }
  restart() { return this.run("restart"); }

  /** LM startup: a verified record stays managed. Positive evidence of a
   *  different process marks it stale. An inspection failure leaves it. */
  reconcile(): { state: "none" | "managed" | "stale" | "unknown" | "busy"; detail: string } {
    const release = this.lock();
    if (!release) return { state: "busy", detail: "A lifecycle operation holds the lock." };
    try {
      const record = this.readRecord();
      if (!record) return { state: "none", detail: "No managed Factory UI." };
      if (record === "invalid") {
        this.clearRecord();
        return { state: "stale", detail: "Cleared an unreadable record." };
      }
      if (record.state === "stale") return { state: "stale", detail: "Record already marked stale." };
      // Only LM_TEST_WEB_PORT makes one. This host looks at its own port and can't tell.
      if (record.port !== this.port) return { state: "unknown", detail: "The record is for port " + record.port + "; kept." };
      let identity: Identity;
      try {
        identity = this.verify(record, this.listening());
      } catch (e) {
        return { state: "unknown", detail: "Inspection failed; record kept: " + (e instanceof Error ? e.message : String(e)) };
      }
      if (identity.level === "mismatch") {
        this.writeRecord({ ...record, state: "stale" });
        return { state: "stale", detail: identity.reason };
      }
      return { state: "managed", detail: "Verified pid " + record.pid + "." };
    } finally {
      release();
    }
  }

  // -------------------------------------------------------------- actions

  private async doStatus(): Promise<WebResult> {
    const snap = this.snapshot();
    if (snap.record && snap.identity?.level === "mismatch") {
      this.clearRecord();
      const port = this.portView(snap.listeners);
      return {
        ...port, ok: true, action: "status", state: "stale-record", changed: true,
        detail: "Cleared a stale record (" + snap.identity.reason + "). " + port.detail,
      };
    }
    return this.describe("status", snap, true);
  }

  private async doStart(action: "start" | "restart"): Promise<WebResult> {
    let snap = this.snapshot();
    let cleared = false;
    if (snap.record && snap.identity?.level === "mismatch") {
      this.clearRecord();
      cleared = true;
      snap = { listeners: snap.listeners };
    }
    if (snap.record) {
      listProject(this.root, true, this.state);
      const current = await this.describe(action, snap, true);
      if (current.state === "managed-running") return { ...current, ok: true, detail: "Already running. " + current.detail +
        (snap.record.cwd === this.appReal ? "" : " It is from another installed version of LM. To switch to this one, run lm web restart.") };
      if (current.state === "managed-starting") return { ...current, ok: true, detail: "Already starting. " + current.detail };
      return current;
    }
    const port = this.portView(snap.listeners);
    if (port.state !== "stopped") return { ...port, ok: false, action, changed: cleared };
    const env: Record<string, string> = { ...webEnv(), LM_PROJECTS_FILE: this.projectsPath };
    if (this.built) {
      const node = Bun.which("node", { PATH: env.PATH ?? "" });
      if (!node) return { ok: false, action, state: "stopped", code: "deps_missing", detail: "Node.js is not on PATH. The web app needs Node.js 22 or later.", changed: cleared };
      return this.launch(action, builtPlan(this.appReal, node, this.port, env, this.state));
    }
    const app = checkApp(this.appReal);
    if (!app.ok) return { ok: false, action, state: "stopped", code: app.code, detail: app.detail, changed: cleared };
    return this.launch(action, spawnPlan(this.appReal, app.nextBin, this.port, env));
  }

  private async doStop(action: "stop" | "restart"): Promise<WebResult & { stopped?: boolean }> {
    const snap = this.snapshot();
    if (!snap.record) {
      const port = this.portView(snap.listeners);
      if (port.state === "stopped") return { ...port, ok: true, action, detail: "Already stopped.", stopped: true };
      return { ...port, ok: false, action };
    }
    if (snap.identity?.level === "mismatch") {
      this.clearRecord();
      const port = this.portView(snap.listeners);
      const detail = "Cleared a stale record (" + snap.identity.reason + "). ";
      if (port.state === "stopped") return { ...port, ok: true, action, changed: true, detail: detail + "Nothing was running.", stopped: true };
      return { ...port, ok: false, action, changed: true, detail: detail + port.detail };
    }
    const record = snap.record;
    const owned = this.owns(record, snap.listeners);
    const others = snap.listeners.filter((l) => l.pgid !== record.pgid);
    if (!owned && others.length) {
      return {
        ok: false, action, state: "foreign-listener", code: "port_in_use", changed: false, pid: record.pid,
        detail: "The managed process is alive but another process holds port " + this.port + ". Nothing was signalled.",
      };
    }
    const result = await this.terminate(record);
    if (!result.ok)
      return {
        ok: false, action, state: owned ? "managed-running" : "managed-starting", code: "stop_failed", changed: true,
        pid: record.pid, pgid: record.pgid, detail: result.detail, ...this.tail(), log: this.logPath,
      };
    this.clearRecord();
    return { ok: true, action, state: "stopped", changed: true, detail: "Stopped the managed Factory UI (pid " + record.pid + ").", stopped: true };
  }

  private async doRestart(): Promise<WebResult> {
    const { stopped: done, ...stopped } = await this.doStop("restart");
    if (!done) return stopped;
    const started = await this.doStart("restart");
    return { ...started, changed: started.changed || stopped.changed };
  }

  // ------------------------------------------------------------ lifecycle

  private async launch(action: "start" | "restart", plan: SpawnPlan): Promise<WebResult> {
    listProject(this.root, true, this.state);
    const expected = plan.argv.join(" ");
    const fd = this.openLog();
    let spawned: Spawned;
    try {
      spawned = this.spawnProcess(plan, fd);
    } catch (e) {
      return { ok: false, action, state: "stopped", code: "spawn_failed", detail: "Could not start " + this.what + ": " + (e instanceof Error ? e.message : String(e)), changed: false, log: this.logPath };
    } finally {
      closeSync(fd);
    }
    const info = await this.firstInfo(spawned);
    if (!info || info.pgid !== spawned.pid) {
      if (!spawned.exited()) await this.killSpawned(spawned);
      return {
        ok: false, action, state: "stopped", code: "spawn_failed", changed: true, log: this.logPath, ...this.tail(),
        detail: info ? this.what + " did not get its own process group; stopped it." : this.what + " exited or could not be inspected right after start.",
      };
    }
    const record: WebRecord = {
      version: 1, project: this.key, pid: spawned.pid, pgid: info.pgid, startedAt: new Date().toISOString(),
      processStartTime: info.startTime, cwd: this.appReal, command: expected, commandFingerprint: fingerprint(plan.argv),
      port: this.port, state: "starting",
    };
    this.writeRecord(record);
    const outcome = await this.waitReady(spawned);
    const fail = async (detail: string, readiness?: Readiness): Promise<WebResult> => {
      const stop = spawned.exited() ? { ok: true, detail: "" } : await this.terminate(record, spawned);
      if (stop.ok) this.clearRecord();
      return {
        ok: false, action, state: stop.ok ? "stopped" : "managed-starting", code: stop.ok ? "not_ready" : "stop_failed", changed: true,
        detail: detail + (stop.ok ? " The process it started was stopped." : " " + stop.detail),
        ...(readiness ? { readiness } : {}), ...this.tail(), log: this.logPath,
      };
    };
    if (outcome.kind === "exited")
      return fail(this.what + " exited before it was ready (exit code " + (spawned.exitCode() ?? "signal") + ").", outcome.readiness);
    if (outcome.kind === "timeout")
      return fail(this.what + " did not answer 200 on " + this.base + "/ within " + Math.round(this.t.ready / 1000) + "s.", outcome.readiness);
    const identity = this.verify(record, this.listening());
    if (identity.level !== "verified")
      return fail("The listener on port " + this.port + " is not the process this host started.", outcome.readiness);
    this.writeRecord({ ...record, state: "running" });
    const managed = { pid: record.pid, pgid: record.pgid, startedAt: record.startedAt, log: this.logPath };
    if (outcome.kind === "degraded")
      return {
        ...managed, ok: false, action, state: "degraded", code: "bridge_unavailable", changed: true, readiness: outcome.readiness,
        detail: this.what + " answers 200 but the bridge does not (" + (outcome.readiness.bridgeCode ?? "unknown") + "). Left running; check lm agents status.",
      };
    return { ...managed, ok: true, action, state: "managed-running", changed: true, readiness: outcome.readiness, detail: "Started and ready on " + this.base + "/." };
  }

  private async firstInfo(spawned: Spawned): Promise<ProcessInfo | undefined> {
    for (let i = 0; i < 20; i++) {
      if (spawned.exited()) return undefined;
      try {
        const info = this.inspector.info(spawned.pid);
        if (info) return info;
      } catch { /* retry briefly */ }
      await sleep(100);
    }
    return undefined;
  }

  /** Only for a child this call spawned and has not seen exit: its pid and
   *  group cannot have been reused. */
  private async killSpawned(spawned: Spawned) {
    for (const [signal, wait] of [["SIGINT", this.t.stopInt], ["SIGTERM", this.t.stopTerm], ["SIGKILL", this.t.stopKill]] as const) {
      if (spawned.exited()) return;
      try { this.signalGroup(spawned.pid, signal); } catch { /* exited meanwhile */ }
      await this.until(() => spawned.exited(), wait);
    }
  }

  private async waitReady(spawned: Spawned): Promise<{ kind: "ready" | "degraded" | "timeout" | "exited"; readiness: Readiness }> {
    const deadline = Date.now() + this.t.ready;
    let httpOkAt: number | undefined;
    let last: Readiness = { http: 0, checkedAt: new Date().toISOString() };
    for (;;) {
      if (spawned.exited()) return { kind: "exited", readiness: last };
      last = await this.probe();
      if (last.http === 200) {
        if (!last.bridgeCode) return { kind: "ready", readiness: last };
        httpOkAt ??= Date.now();
        if (Date.now() - httpOkAt >= this.t.bridgeGrace) return { kind: "degraded", readiness: last };
      }
      if (Date.now() >= deadline) return { kind: httpOkAt ? "degraded" : "timeout", readiness: last };
      await sleep(this.t.poll);
    }
  }

  /** SIGINT, then SIGTERM, then SIGKILL, only to the verified group, then
   *  confirm the group and its listener are gone. Re-verifies before every
   *  signal: the leader's identity, or (once the leader has exited) a
   *  listener in the same group with this app's cwd. A group id is never
   *  reused while any member is alive. */
  private async terminate(record: WebRecord, spawned?: Spawned): Promise<{ ok: boolean; detail: string }> {
    const gone = () => !this.inspector.groupAlive(record.pgid) && !this.listening().some((l) => l.pgid === record.pgid);
    for (const [signal, wait] of [["SIGINT", this.t.stopInt], ["SIGTERM", this.t.stopTerm], ["SIGKILL", this.t.stopKill]] as const) {
      if (gone()) break;
      const ours = (spawned && !spawned.exited()) || this.stillOurs(record);
      if (!ours) {
        if (await this.until(gone, wait)) break;
        return { ok: false, detail: "Process group " + record.pgid + " is still alive but can no longer be verified. Nothing more was signalled." };
      }
      try { this.signalGroup(record.pgid, signal); } catch { /* exited meanwhile */ }
      if (await this.until(gone, wait)) break;
    }
    if (!gone()) return { ok: false, detail: "Process group " + record.pgid + " did not exit after SIGKILL." };
    return { ok: true, detail: "" };
  }

  private stillOurs(record: WebRecord): boolean {
    const listeners = this.listening();
    const identity = this.verify(record, listeners);
    if (identity.level !== "mismatch") return true;
    // The leader exited; a worker in the same group may still hold the port.
    return this.inspector.groupAlive(record.pgid) &&
      listeners.some((l) => l.pgid === record.pgid && l.cwd === record.cwd);
  }

  private async until(check: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      if (check()) return true;
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(100, this.t.poll));
    }
  }

  // ----------------------------------------------------------- inspection

  private snapshot(): Snapshot {
    const record = this.readRecord();
    const listeners = this.listening();
    if (!record) return { listeners };
    if (record === "invalid") {
      this.clearRecord();
      return { listeners };
    }
    if (record.state === "stale") return { record, identity: { level: "mismatch", reason: "marked stale at LM startup" }, listeners };
    return { record, identity: this.verify(record, listeners), listeners };
  }

  /** Every listener on the port, any address, with group and cwd. */
  private listening(): Listening[] {
    return this.inspector.listeners(this.port).map((l) => {
      const info = this.inspector.info(l.pid);
      const cwd = this.inspector.cwd(l.pid);
      return { ...l, ...(info ? { pgid: info.pgid } : {}), ...(cwd ? { cwd } : {}) };
    });
  }

  private owns(record: WebRecord, listeners: Listening[]) {
    return listeners.some((l) => l.address === WEB_HOST + ":" + this.port && l.pgid === record.pgid && l.cwd === record.cwd);
  }

  private verify(record: WebRecord, listeners: Listening[]): Identity {
    if (record.port !== this.port || record.project !== this.key || !this.ours(record.cwd))
      return { level: "mismatch", reason: "record belongs to another app or port" };
    if (!this.inspector.alive(record.pid)) return { level: "mismatch", reason: "pid " + record.pid + " exited" };
    const info = this.inspector.info(record.pid);
    if (!info) return { level: "mismatch", reason: "pid " + record.pid + " exited" };
    if (info.startTime !== record.processStartTime) return { level: "mismatch", reason: "pid " + record.pid + " was reused (start time differs)" };
    if (info.pgid !== record.pgid) return { level: "mismatch", reason: "pid " + record.pid + " changed process group" };
    const argv = record.command.split(" ");
    if (record.commandFingerprint !== fingerprint(argv) || !commandMatches(info.command, record.command))
      return { level: "mismatch", reason: "pid " + record.pid + " runs a different command" };
    const cwd = this.inspector.cwd(record.pid);
    if (cwd === undefined) throw new InspectError("working directory unreadable for a live process");
    if (cwd !== record.cwd) return { level: "mismatch", reason: "pid " + record.pid + " runs in another directory" };
    return { level: this.owns(record, listeners) ? "verified" : "process" };
  }

  /** What is on the port when no record of ours applies. */
  private portView(listeners: Listening[]): Omit<WebResult, "ok" | "action"> {
    if (!listeners.length) return { state: "stopped", detail: "Nothing listens on " + WEB_HOST + ":" + this.port + ".", changed: false };
    const own = listeners.find((l) => this.ours(l.cwd));
    if (own)
      return {
        state: "unmanaged-running", code: "unmanaged_running", changed: false, listener: { pid: own.pid, cwd: own.cwd! },
        detail: "The Factory UI is running but was not started by LM (pid " + own.pid + "). It is never adopted or signalled. " + RESTART_HINT,
      };
    return {
      state: "foreign-listener", code: "port_in_use", changed: false, listener: { pid: listeners[0]!.pid },
      detail: "Another process (pid " + listeners[0]!.pid + ") listens on port " + this.port + ". It is left alone.",
    };
  }

  /** Managed or port view, with readiness evidence when something serves. */
  private async describe(action: WebAction, snap: Snapshot, probe: boolean): Promise<WebResult> {
    const record = snap.record;
    if (!record || !snap.identity || snap.identity.level === "mismatch") {
      const port = this.portView(snap.listeners);
      const readiness = probe && port.state === "unmanaged-running" ? await this.probe() : undefined;
      return { ...port, ok: true, action, ...(readiness ? { readiness } : {}) };
    }
    const managed = { pid: record.pid, pgid: record.pgid, startedAt: record.startedAt, log: this.logPath, changed: false };
    if (snap.identity.level === "process") {
      const others = snap.listeners.filter((l) => l.pgid !== record.pgid);
      if (others.length)
        return { ...managed, ok: false, action, state: "foreign-listener", code: "port_in_use", detail: "The managed process is alive but another process holds port " + this.port + "." };
      return { ...managed, ok: true, action, state: "managed-starting", detail: "Managed " + this.what.replace(/^the /, "") + " (pid " + record.pid + ") is not listening yet." };
    }
    if (!probe) return { ...managed, ok: true, action, state: "managed-running", detail: "Managed " + this.what.replace(/^the /, "") + " (pid " + record.pid + ")." };
    const readiness = await this.probe();
    if (readiness.http !== 200)
      return { ...managed, ok: true, action, state: "managed-starting", readiness, detail: "Managed " + this.what.replace(/^the /, "") + " (pid " + record.pid + ") listens but / is not 200 yet." };
    if (readiness.bridgeCode)
      return { ...managed, ok: false, action, state: "degraded", code: "bridge_unavailable", readiness, detail: "HTTP 200 but the bridge fails (" + readiness.bridgeCode + ")." };
    return { ...managed, ok: true, action, state: "managed-running", readiness, detail: "Managed " + this.what.replace(/^the /, "") + " (pid " + record.pid + ") is ready." };
  }

  /** Without the lock: never clears, never signals, never probes. */
  private readOnly(action: WebAction): WebResult {
    try {
      const record = this.readRecord();
      const listeners = this.listening();
      if (record && record !== "invalid" && record.state !== "stale") {
        const level = this.verify(record, listeners).level;
        if (level !== "mismatch")
          return {
            ok: true, action, state: level === "verified" ? "managed-running" : "managed-starting", changed: false,
            pid: record.pid, pgid: record.pgid, startedAt: record.startedAt, detail: "Managed " + this.what.replace(/^the /, "") + " (pid " + record.pid + ").",
          };
      }
      return { ...this.portView(listeners), ok: true, action };
    } catch {
      return { ok: false, action, state: "stopped", code: "inspect_failed", changed: false, detail: "State unavailable while another operation runs." };
    }
  }

  /** GET / then the bridge's read-only projects and factories operations,
   *  exactly as the browser sends them. Bodies are never returned. */
  async probe(): Promise<Readiness> {
    const checkedAt = new Date().toISOString();
    const call = async (url: string, init?: RequestInit) => {
      try {
        const res = await this.fetcher(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(this.t.probe) });
        return res;
      } catch {
        return undefined;
      }
    };
    const page = await call(this.base + "/");
    const http = page?.status ?? 0;
    await page?.body?.cancel().catch(() => {});
    if (http !== 200) return { http, checkedAt };
    // The bridge answers the owner's browser only, so this check holds a key of its own for as long as it takes.
    const keys = this.keys, key = keys.issue(this.port);
    try { return await this.probeBridge(http, checkedAt, (body) => call(this.base + "/api/factory", {
      method: "POST",
      headers: { origin: this.base, "x-factory": "1", "content-type": "application/json",
        cookie: ownerCookie(this.port) + "=" + key.cookie, [KEY_HEADER]: key.page },
      body: JSON.stringify(body),
    })); } finally { keys.revoke(key); }
  }
  private async probeBridge(http: number, checkedAt: string, bridge: (body: object) => Promise<Response | undefined>): Promise<Readiness> {
    const failure = async (res: Response | undefined) => {
      if (!res) return { bridgeCode: "bridge_unreachable" };
      const data = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
      const code = typeof data?.code === "string" && /^[a-z0-9_]{1,64}$/.test(data.code) ? data.code : "bridge_" + res.status;
      return { bridgeCode: code, ...(typeof data?.error === "string" ? { bridgeError: redact(data.error).slice(0, 200) } : {}) };
    };
    const projects = await bridge({ op: "projects" });
    if (projects?.status !== 200) return { http, ...(projects ? { projects: projects.status } : {}), ...(await failure(projects)), checkedAt };
    const list = await projects.json().catch(() => null) as Array<{ id?: unknown }> | null;
    if (!Array.isArray(list) || !list.some((p) => p?.id === this.project))
      return { http, projects: 200, bridgeCode: "project_missing", bridgeError: "This project is not in the app's project list.", checkedAt };
    const factories = await bridge({ op: "factories", project: this.project });
    if (factories?.status !== 200)
      return { http, projects: 200, ...(factories ? { factories: factories.status } : {}), ...(await failure(factories)), checkedAt };
    await factories.body?.cancel().catch(() => {});
    return { http, projects: 200, factories: 200, checkedAt };
  }

  // -------------------------------------------------------------- storage

  private readRecord(): WebRecord | "invalid" | undefined {
    const path = this.recordPath;
    let info;
    try { info = lstatSync(path); } catch { return undefined; }
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) return "invalid";
    try {
      const r = JSON.parse(readFileSync(path, "utf8")) as WebRecord;
      const ints = [r.pid, r.pgid, r.port].every((n) => Number.isInteger(n) && n > 0);
      const strings = [r.project, r.startedAt, r.processStartTime, r.cwd, r.command, r.commandFingerprint].every((s) => typeof s === "string" && s);
      if (r.version !== 1 || !ints || !strings || !["starting", "running", "stale"].includes(r.state)) return "invalid";
      return r;
    } catch {
      return "invalid";
    }
  }
  private writeRecord(record: WebRecord) {
    privateDir(join(privateDir(this.state), "web"));
    atomicFile(this.recordPath, record);
  }
  private clearRecord() {
    rmSync(this.recordPath, { force: true });
  }

  /** Truncated at every start; the previous run is kept as .1. */
  private openLog(): number {
    privateDir(join(privateDir(this.state), "logs"));
    const path = this.logPath;
    if (existsSync(path)) renameSync(path, path + ".1");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600);
    return fd;
  }
  private tail(): { logTail?: string } {
    const text = this.logTail();
    return text ? { logTail: text } : {};
  }
  logTail(lines = 30): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(this.logPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const size = statSync(this.logPath).size;
      const length = Math.min(size, 8192);
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      const text = buf.toString("utf8")
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
      return redact(text).split("\n").slice(-lines).join("\n").trim() || undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** One lifecycle operation per project, across the host and the CLI. */
  private lock(): (() => void) | undefined {
    privateDir(join(privateDir(this.state), "web"));
    const path = this.lockPath;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, "wx", 0o600);
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        closeSync(fd);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          rmSync(path, { force: true });
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let holder: { pid?: unknown; at?: unknown } | null = null;
        try { holder = JSON.parse(readFileSync(path, "utf8")); } catch { /* being written */ }
        const pid = typeof holder?.pid === "number" ? holder.pid : undefined;
        const at = typeof holder?.at === "number" ? holder.at : undefined;
        const abandoned = (pid !== undefined && pid !== process.pid && !signalZero(pid)) ||
          (at !== undefined && Date.now() - at > this.t.lockStale);
        if (!abandoned || attempt) return undefined;
        rmSync(path, { force: true });
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------- surfaces

  /** Host route /web. The server admits the owner bearer only. */
  async route(req: Request): Promise<Response> {
    if (req.method === "GET") return Response.json(await this.run("status"));
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const body = await req.json().catch(() => undefined);
    const action = parseWebAction(body);
    if (!action)
      return Response.json({ error: "Expected exactly {\"action\": \"status|start|stop|restart\"}.", code: "invalid_request" }, { status: 400 });
    return Response.json(await this.run(action));
  }

  /** factory_web for one Factory agent session. Authorization is the loop's
   *  normal policy path; this tool adds no grant of its own. */
  tool(sessionId: string): ToolDef {
    return {
      spec: {
        name: "factory_web",
        description:
          "Status, start, stop or restart the Factory UI (next dev on 127.0.0.1:3410), run by the LM host. " +
          "The only input is the action; the command, directory, port and environment are fixed. Each call needs the owner's approval " +
          "unless the owner has authorized this agent. It never adopts or signals a server LM did not start: if one is running, " +
          "the owner stops it once and LM starts its own.",
        inputSchema: {
          type: "object",
          properties: { action: { type: "string", enum: [...WEB_ACTIONS] } },
          required: ["action"],
          additionalProperties: false,
        },
      },
      grounded: false,
      // The approval shows only the verified requester and the action.
      intentExempt: true,
      capability: () => null,
      run: async (raw, ctx) => {
        if (ctx.sessionId !== sessionId) return "denied: factory_web is bound to another session";
        const action = parseWebAction(raw);
        if (!action) throw new Error("Expected exactly {\"action\": \"status|start|stop|restart\"}");
        return JSON.stringify(await this.run(action));
      },
    };
  }
}

/** Exactly {action}. Any other field, including a command, port, cwd, env or
 *  project, is refused. */
export function parseWebAction(raw: unknown): WebAction | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  const action = (raw as { action?: unknown }).action;
  if (keys.length !== 1 || keys[0] !== "action" || typeof action !== "string") return undefined;
  return (WEB_ACTIONS as readonly string[]).includes(action) ? (action as WebAction) : undefined;
}

// ------------------------------------------------------------------- CLI

const describeLine = (r: WebResult) =>
  "Factory UI · " + r.state + (r.code ? " · " + r.code : "") + "\n" + r.detail +
  (r.readiness ? "\nreadiness · GET / " + r.readiness.http +
    (r.readiness.projects !== undefined ? " · projects " + r.readiness.projects : "") +
    (r.readiness.factories !== undefined ? " · factories " + r.readiness.factories : "") +
    (r.readiness.bridgeCode ? " · bridge " + r.readiness.bridgeCode : "") : "") +
  (r.log ? "\nlog · " + r.log : "") + (r.logTail ? "\n" + r.logTail : "");

export interface WebCommandDeps {
  /** The running host for this workspace; undefined when none is registered. */
  directory?: () => Promise<{ base: string; token: string } | undefined>;
  /** The local supervisor, used only when no host is registered or it cannot be reached. */
  local?: () => WebService;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  print?: (line: string) => void;
  timeoutMs?: (action: WebAction) => number;
  /** Tests: opens the address in the default browser, and whether an LM agent is asking. */
  open?: (url: string) => boolean;
  agent?: () => boolean;
}

async function registeredHost(cwd: string) {
  const { localDirectory } = await import("./roles");
  try {
    return localDirectory(cwd);
  } catch (e) {
    if ((e as { code?: unknown }).code === "NO_AGENT_HOST") return undefined;
    throw new Error("The LM host registration for this workspace is unreadable. Check lm agents status.");
  }
}

const systemOpen = (url: string) => {
  // The address goes in on stdin, so it is on no command line that another program could list.
  const run = Bun.spawnSync(["/usr/bin/osascript", "-"], { stdin: Buffer.from("open location " + JSON.stringify(url) + "\n"), stdout: "ignore", stderr: "ignore" });
  return run.exitCode === 0;
};

/** `lm web open [--print] [--json]` and `lm web sign-out [--json]`: which browsers are the owner on this page. */
async function browserCommand(action: "open" | "sign-out", flags: { json: boolean; print: boolean }, start: () => Promise<WebResult>, deps: WebCommandDeps, local: WebService) {
  const say = deps.print ?? ((line: string) => console.log(line));
  const fail = (error: string, code?: string) => {
    say(flags.json ? JSON.stringify({ ok: false, action, error, ...(code ? { code } : {}) }) : "LM's page · " + action + " failed\n" + error);
    return 1;
  };
  if (action === "sign-out") {
    const browsers = local.keys.revokeAll();
    say(flags.json ? JSON.stringify({ ok: true, action, browsers }) : "Signed out " + browsers + (browsers === 1 ? " browser" : " browsers") + ". Run " + CLI + " web open to open LM again.");
    return 0;
  }
  // An agent must not get the owner's page, where approvals are answered. A page an agent's own job runs, with its
  // records under another home folder, is not the owner's.
  if ((deps.agent ?? (() => local.owners && underAgent()))())
    return fail("Only you can open LM's page as the owner. Run " + CLI + " web open yourself, in a terminal that no LM agent started.", "agent");
  const page = await start();
  // This app, started by hand (npm run dev), is LM's page too.
  if (!page.ok && page.state !== "unmanaged-running") return fail(page.detail, page.code);
  const url = openUrl(local.port, local.keys.code(local.port));
  if (flags.json) say(JSON.stringify({ ok: true, action, ...(flags.print ? { url } : {}) }));
  else if (flags.print) say(url);
  if (flags.print) return 0;
  if (!(deps.open ?? (process.platform === "darwin" ? systemOpen : () => false))(url))
    return fail("No browser could be opened. Run " + CLI + " web open --print for an address to open yourself. It works once, for two minutes.", "no_browser");
  if (!flags.json) say("Opened LM in your browser. It stays signed in there.");
  return 0;
}

/** `lm web status|start|stop|restart|open|sign-out [--json]`. In an LM checkout it talks to the
 *  running host's /web route. Any other project shares LM's app, which this
 *  command runs itself under the shared lock, so an older host that looks for
 *  the app inside the project never answers for it.
 *  A checkout acts locally, under the same supervisor and lock, only when no
 *  host is registered or the connection to it fails. Once the host answers,
 *  or while it is still working (a client timeout), nothing runs locally.
 *  Returns the exit code. */
export async function webCommand(args: string[], cwd = process.cwd(), deps: WebCommandDeps = {}): Promise<number> {
  const json = args.includes("--json"), printed = args.includes("--print");
  const words = args.filter((a) => a !== "--json" && a !== "--print");
  const asked = words[0] ?? "status";
  if (words.length > 1 || ![...WEB_ACTIONS, "open", "sign-out"].includes(asked) || (printed && asked !== "open"))
    throw new Error("Usage: lm web status|start|stop|restart|sign-out [--json], or lm web open [--print] [--json]");
  // LM_TEST_WEB_PORT is for the npm package's install test, which must not meet the web app of this Mac's own LM.
  const port = Number(process.env.LM_TEST_WEB_PORT);
  const local = deps.local ?? (() => new WebService({ root: cwd, ...(Number.isInteger(port) && port > 1023 && port < 65536 ? { port } : {}) }));
  if (asked === "open" || asked === "sign-out") {
    // Starting goes the usual way, through the host when there is one, and says nothing by itself.
    let result: WebResult | undefined;
    return browserCommand(asked, { json, print: printed }, async () => {
      await webCommand(["start", "--json"], cwd, { ...deps, print: (line) => {
        const r = JSON.parse(line) as WebResult & { error?: string };
        result = r.detail === undefined ? { ...r, detail: r.error ?? "The page did not start." } : r;
      } });
      return result!;
    }, deps, local());
  }
  const action = asked as WebAction;
  const print = deps.print ?? ((line: string) => console.log(line));
  const failed = (detail: string, extra: Record<string, unknown> = {}) => {
    print(json ? JSON.stringify({ ok: false, action, error: detail, ...extra }) : "Factory UI · " + action + " failed\n" + detail);
    return 1;
  };
  const directory = ownsApp(cwd) ? await (deps.directory ?? (() => registeredHost(cwd)))() : undefined;
  let result: WebResult | undefined;
  if (directory) {
    let res: Response | undefined;
    try {
      res = await (deps.fetch ?? fetch)(directory.base + "/web", {
        method: action === "status" ? "GET" : "POST",
        headers: { authorization: "Bearer " + directory.token, "content-type": "application/json" },
        ...(action === "status" ? {} : { body: JSON.stringify({ action }) }),
        signal: AbortSignal.timeout(deps.timeoutMs?.(action) ?? (action === "status" ? 30_000 : 240_000)),
      });
    } catch (e) {
      const name = (e as { name?: unknown }).name;
      // The host took the request and is still working: never start a second run.
      if (name === "TimeoutError" || name === "AbortError")
        return failed("The LM host did not answer in time; check lm web status.", { code: "host_timeout" });
      // Refused, reset or unreachable: no host is serving, so act locally.
    }
    if (res) {
      const body = await res.json().catch(() => null) as (WebResult & { error?: unknown; code?: unknown }) | null;
      if (!res.ok) {
        const error = typeof body?.error === "string" ? body.error.slice(0, 300) : "no detail";
        return failed("The LM host answered " + res.status + ": " + error,
          { httpStatus: res.status, ...(typeof body?.code === "string" ? { code: body.code } : {}) });
      }
      if (!body || typeof body.state !== "string" || typeof body.ok !== "boolean")
        return failed("The LM host answered " + res.status + " without a Factory UI result.", { httpStatus: res.status });
      result = body;
    }
  }
  result ??= await local().run(action);
  print(json ? JSON.stringify(result) : describeLine(result) +
    (result.ok && (action === "start" || action === "restart") ? "\nRun " + CLI + " web open to open it in your browser." : ""));
  return result.ok ? 0 : 1;
}
