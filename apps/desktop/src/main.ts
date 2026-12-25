// LM for macOS. Electron main process.
//
// - Home window (dist/home): projects on This Mac, SSH machines and the app's settings.
// - One window per open project, showing the LM web app from the app's own copy of it (webServer.ts).
//   A remote project is listed in that web app's project file while its `machines connect` runs; the
//   web app reaches the remote host through that link.
// - SSH machines are driven through `lm machines … --json` (machines.ts). ssh's questions (host key,
//   password, passphrase) come back as prompts the Home window shows; answers go only to the
//   process's stdin.
// - Quitting closes the windows, the app's web server and every SSH link. LM hosts on this Mac keep
//   running (they're detached `lm agents start` hosts, so agents keep working). Remote LM keeps running
//   too unless the owner removes the machine with "Also stop LM's agents" ticked. LM says so once (quit.ts).
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, powerMonitor, screen, session, shell, type IpcMainInvokeEvent } from "electron";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { BuiltinLm, hostPort, processes } from "./builtin";
import { readJson, writePrivate } from "./files";
import { builtinPath, Hosts, launcher, startArgs, toolPath, type HostState } from "./lm";
import {
  Link, MachineFailure, Machines, testSummary, type ConnectStepId, type MachineError, type MachineTest, type MachineView,
  type OpenProject, type Proc, type SshKey,
} from "./machines";
import { menuTemplate } from "./menu";
import { Projects } from "./projects";
import { BUTTONS, mayQuit, working, type Notice, type Place } from "./quit";
import { earlierCheckout, isCheckout, Settings, type BuildInfo } from "./settings";
import { Teams, type TeamView } from "./teams";
import { TOOL_IDS, Tools, type ToolId } from "./tools";
import { WebServer, type ServerStatus } from "./webServer";
import { addressProject, externalLink, isJoin, JOIN, JOIN_TITLE, joinUrl, projectUrl, sameOrigin, signedInUrl, teamUrl, windowTitle } from "./windows";
import { ownerKeys } from "../../factory-ui/lib/owner-keys";

const NAME = "LM";
// Test runs (LM_DESKTOP_TEST=1) never show a window, so nobody can drive a test instance by accident,
// and open folders only inside their own HOME.
const TEST = process.env.LM_DESKTOP_TEST === "1";
/** Whether LM asks and warns in Mac dialogs. A test run does so only if it answers them itself. */
const ASKS = !TEST || process.env.LM_DESKTOP_TEST_ASKS === "1";
app.setName(NAME);
// The app's data follows HOME (macOS would otherwise use the account's real Library), so a test run
// with its own HOME is fully separate. For the owner this is the usual ~/Library/Application Support/LM.
app.setPath("userData", process.env.LM_DESKTOP_USER_DATA || join(homedir(), "Library", "Application Support", NAME));

const appRoot = app.getAppPath();
const data = () => app.getPath("userData");
const build: BuildInfo = readJson(join(appRoot, "build-info.json")) as BuildInfo
  ?? { lmRoot: join(appRoot, "..", "..", ".."), commit: "dev", builtAt: "", version: app.getVersion() };
/** Tests: the exact PATH the built-in LM and its tools get, so nothing installed on this Mac is found. */
const testPath = TEST ? process.env.LM_DESKTOP_TOOL_PATH : undefined;

let settings: Settings;
let builtin: BuiltinLm;
let tools: Tools;
let projects: Projects;
let hosts: Hosts;
let machines: Machines;
let web: WebServer;
let teams: Teams;
let teamError = "";
let home: BrowserWindow | undefined;
let homeView: "projects" | "machines" | "settings" = "projects";
let quitting = false;

type Busy = { state: "starting" | "stopping"; detail?: string };
const hostStates = new Map<string, HostState>();
const busy = new Map<string, Busy>();
const errors = new Map<string, string>();
let machineList: MachineView[] | null = null;
let machineError = "";
const machineBusy = new Map<string, string>();
/**
 * One running (or just finished) `lm machines` process the owner may need to answer: a connect for
 * one remote project (kept while its window is open), a test, a setup or a key install.
 */
type OpKind = "connect" | "test" | "setup" | "key-install";
type Op = {
  key: string; kind: OpKind; machine: string; machineName: string; path?: string;
  proc: Proc; link?: Link; window?: BrowserWindow; webListed?: boolean; startedAt: number;
  endCode?: number | null; offerShown?: boolean; keyChoice?: string;
};
const ops = new Map<string, Op>();
const lastTests = new Map<string, { at: string; test: MachineTest; summary: string }>();
let attention: { key: string; seq: number } | undefined;
let keysCache: SshKey[] = [];
const CONNECT_STEPS: ConnectStepId[] = ["connect", "check", "setup", "start", "open"];
const projectWindows = new Map<number, { win: BrowserWindow; kind: "local" | "remote"; id: string; remote?: string }>();

/** The PATH for LM's hosts and commands. A checkout gets what it always got. */
const hostPath = () => settings.checkout ? toolPath() : testPath ?? builtinPath(undefined, homedir(), tools.extraDirs);
const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, PATH: hostPath() };
  delete e.ELECTRON_RUN_AS_NODE;
  delete e.FACTORY_PROJECTS;
  return e;
};

// ---------------------------------------------------------------- which LM

/** The LM folder commands run from. */
function lmRoot() {
  const root = settings.checkout ?? (builtin.isReady ? builtin.root : undefined);
  if (!root) throw new Error(lmError || "LM is still getting ready. Try again in a moment.");
  return root;
}
let lmError = "";
let lmPreparing = false;
/** Resolves once lmRoot() works: at once for a checkout, after the first copy for the built-in LM. */
async function lmReady() {
  if (settings.checkout || builtin.isReady) return;
  lmPreparing = true;
  lmError = "";
  push();
  try { await builtin.ready(); }
  catch (e) { lmError = (e as Error).message; throw e; }
  finally { lmPreparing = false; push(); }
}

/** The checkout an app from before the built-in LM ran here (settings.ts). */
async function findEarlierCheckout() {
  const links = [];
  for (const dir of (testPath ?? toolPath()).split(":")) for (const name of ["lm", "loxomi"])
    try { links.push(realpathSync(join(dir, name))); } catch { /* not there */ }
  return earlierCheckout(await processes().catch(() => []), new Set(projects.list().map(p => hostPort(p.id))), links);
}

/** Projects whose host still runs the LM of an earlier version of the app. */
const outdated = new Set<string>();
/** After an app update: move idle hosts to this version. A host with work in progress keeps running and is
 *  offered as Restart Agents. Agents, tasks and conversations are in ~/.loxomi and stay. */
async function updateHosts(left?: string) {
  if (settings.checkout || !builtin.isReady) return;
  const older = await builtin.olderHosts(left).catch(() => new Map<number, string>());
  outdated.clear();
  for (const p of projects.list()) if (older.has(hostPort(p.id))) outdated.add(p.id);
  for (const id of [...outdated]) await updateHost(id);
  push();
  await builtin.prune().catch(() => []);
}
const updating = new Map<string, Promise<void>>();
function updateHost(id: string, ask = true): Promise<void> {
  const now = updating.get(id) ?? moveHost(id, ask).finally(() => updating.delete(id));
  updating.set(id, now);
  return now;
}
async function moveHost(id: string, ask: boolean) {
  const p = projects.find(id);
  if (!p || busy.has(id) || (ask && !await hosts.idle(p.path))) return;
  busy.set(id, { state: "starting", detail: "Updating LM for this project…" });
  push();
  try {
    await hosts.stop(p.path);
    await hosts.start(p.path);
    outdated.delete(id);
    errors.delete(id);
  } catch (e) { errors.set(id, (e as Error).message); }
  busy.delete(id);
  await refreshHost(id);
}

/** A folder waiting for Claude Code or Codex to be installed. */
let waitingFolder: string | undefined;
async function installTool(id: ToolId) {
  if (settings.checkout) return;
  await tools.install(id);
  const path = waitingFolder;
  if (path && tools.hasEngine) { waitingFolder = undefined; await openLocal(path); }
}

/** After the LM in use changed in Settings, or on launch. */
async function useLm(left?: string) {
  try { await lmReady(); } catch { push(); return; }
  if (!settings.checkout) await tools.refresh();
  await updateHosts(left);
  await Promise.all([refreshAllHosts(), refreshMachines()]);
}

// ---------------------------------------------------------------- state pushed to the Home window

function snapshot() {
  const joined = teams.list(), shown = (id: string) => [...projectWindows.values()].some(w => w.kind === "local" && w.id === id);
  return {
    view: homeView,
    teams: joined.map(t => ({ ...t, open: shown(t.id) })),
    teamError,
    projects: projects.list().map(p => ({
      ...p,
      host: hostStates.get(p.id),
      busy: busy.get(p.id),
      error: errors.get(p.id),
      open: shown(p.id),
      outdated: outdated.has(p.id),
      // This folder is a checkout of a team's project, so Open shows the team's factory.
      team: joined.length ? teams.forFolder(p.path) : undefined,
    })),
    machines: machineList,
    machineError,
    machineBusy: Object.fromEntries(machineBusy),
    // Live remote project connections (the Machines cards list them under their machine).
    links: [...ops.values()].filter(o => o.kind === "connect" && o.proc.live).map(o => ({ key: o.key, machine: o.machine, path: o.path!,
      state: o.proc.state, detail: o.proc.detail, error: o.proc.lastError?.message, url: o.window && !o.window.isDestroyed() ? o.window.webContents.getURL() : undefined,
      open: !!o.window && !o.window.isDestroyed(), project: o.link?.open?.project.name })),
    ops: [...ops.values()].map(opView),
    attention,
    tests: Object.fromEntries(lastTests),
    server: web.status,
    settings: { checkout: settings.checkout, lmSource: settings.lmSource, builtin: builtin.bundle, dataDir: data(), build: settings.buildInfo, port: settings.port },
    lm: { preparing: lmPreparing, error: lmError },
    // Only the built-in LM looks after its tools.
    tools: settings.checkout ? null : tools.list(),
    waitingFor: waitingFolder && basename(waitingFolder),
  };
}
export type Snapshot = ReturnType<typeof snapshot>;

let pushQueued = false;
/** The web app's server runs `lm` for "Bring your agents", also after another LM was chosen (apps/factory-ui/lib/study.ts). */
const commandFile = () => join(data(), "lm-command.json");
let commandNow = "";
function saveCommand() {
  let command: string;
  try { command = launcher(lmRoot()); } catch { return; /* still getting ready, or the checkout is gone: Home says so */ }
  const now = JSON.stringify({ command, path: hostPath() });
  if (now === commandNow) return;
  writePrivate(commandFile(), now);
  commandNow = now;
}

function push() {
  if (pushQueued) return;
  pushQueued = true;
  setImmediate(() => {
    pushQueued = false;
    saveCommand();
    if (home && !home.isDestroyed()) home.webContents.send("lm:state", snapshot());
    buildMenu();
  });
}

// ---------------------------------------------------------------- windows

function savedBounds(): Electron.Rectangle | undefined {
  const b = readJson(join(data(), "window.json")) as Electron.Rectangle | undefined;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return undefined;
  const area = screen.getDisplayMatching(b).workArea;
  return b.width >= 720 && b.height >= 480 && b.x >= area.x - 40 && b.y >= area.y - 40 ? b : undefined;
}

/** The window that last sent the person to the browser. It comes forward when Google sends them back. */
let sentOut: BrowserWindow | undefined;
/** Test runs open nothing in the owner's browser; the test reads the address here and plays the browser. */
const testLinks: string[] = [];
/** Test runs: the windows that came forward, by id, the last one at the end. */
const testFronts: number[] = [];
function forward(win: BrowserWindow) { if (TEST) testFronts.push(win.id); else win.focus(); }
function openOutside(win: BrowserWindow, url: string) {
  sentOut = win;
  if (TEST) testLinks.push(url); else void shell.openExternal(url);
}

function guard(win: BrowserWindow, allowed: () => string | undefined) {
  const contents = win.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    const base = allowed();
    const out = externalLink(url);
    if (out && !(base && sameOrigin(url, base))) openOutside(win, out);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    const base = allowed();
    if (base && sameOrigin(url, base)) return;
    event.preventDefault();
    const out = externalLink(url);
    if (out) openOutside(win, out);
  });
  contents.on("will-attach-webview", e => e.preventDefault());
}

function projectWindow(url: string, title: string, kind: "local" | "remote", id: string, remote?: string) {
  const last = BrowserWindow.getFocusedWindow();
  const bounds = savedBounds();
  const win = new BrowserWindow({
    width: bounds?.width ?? 1320, height: bounds?.height ?? 860, minWidth: 720, minHeight: 480,
    ...(last && last !== home ? { x: last.getBounds().x + 24, y: last.getBounds().y + 24 } : bounds ? { x: bounds.x, y: bounds.y } : {}),
    title, show: false, backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff",
    tabbingIdentifier: "lm-project",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true,
      partition: "persist:lm" },
  });
  const origin = new URL(url).origin;
  guard(win, () => origin);
  win.on("page-title-updated", e => e.preventDefault());
  win.once("ready-to-show", () => { if (!TEST) win.show(); });
  const entry = { win, kind, id, ...(remote ? { remote } : {}) };
  projectWindows.set(win.id, entry);
  // The web app keeps ?project= in step when the owner picks another workspace in the page. The page for a team's code
  // loads the project once the person is in.
  const arrived = (next: string) => {
    const now = isJoin(next) ? JOIN : addressProject(next);
    if (!now || now === entry.id) return;
    entry.id = now;
    if (kind === "local") {
      const p = projects.find(now), team = p ? undefined : teams.find(now);
      if (p || team) win.setTitle(windowTitle((p ?? team)!.name));
      else if (now === JOIN) win.setTitle(JOIN_TITLE);
      win.setRepresentedFilename(p?.path ?? "");
    }
    push();
  };
  win.webContents.on("did-navigate-in-page", (_e, next) => arrived(next));
  win.webContents.on("did-navigate", (_e, next) => arrived(next));
  const save = () => { if (!win.isFullScreen() && !win.isMaximized()) writePrivate(join(data(), "window.json"), win.getBounds()); };
  win.on("resized", save);
  win.on("moved", save);
  win.on("closed", () => {
    projectWindows.delete(win.id);
    if (remote) {
      const op = ops.get(remote);
      // Closing the window ends its connection; the remote LM keeps running.
      if (op && op.window === win) { op.window = undefined; if (!quitting) void endConnect(op); }
    }
    push();
  });
  // The page takes only a browser with the owner's key, so each window brings a code for one.
  void win.loadURL(signedInUrl(url, ownerKeys().code(Number(new URL(url).port))));
  push();
  return win;
}

function windowFor(kind: "local" | "remote", id: string) {
  return [...projectWindows.values()].find(w => w.kind === kind && (kind === "remote" ? w.remote === id : w.id === id))?.win;
}

function showHome(view?: typeof homeView) {
  if (view) homeView = view;
  if (home && !home.isDestroyed()) {
    if (home.isMinimized()) home.restore();
    if (!TEST) home.show();
    forward(home);
    push();
    return home;
  }
  home = new BrowserWindow({
    width: 980, height: 660, minWidth: 760, minHeight: 520, title: NAME, show: false,
    titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#f6f6f4",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false,
      preload: join(appRoot, "dist", "preload.js") },
  });
  const page = pathToFileURL(join(appRoot, "dist", "home", "index.html")).toString();
  guard(home, () => undefined);
  home.webContents.on("will-navigate", e => e.preventDefault());
  home.once("ready-to-show", () => { if (!TEST) home?.show(); });
  home.on("closed", () => { home = undefined; });
  void home.loadURL(page);
  return home;
}

// ---------------------------------------------------------------- local projects

let webStarting: Promise<string> | undefined;
/** The app's web server, started once; every caller waits on the same start. */
function webReady(): Promise<string> {
  if (web.status.state === "ready" && web.url) return Promise.resolve(web.url);
  webStarting ??= web.start().finally(() => { webStarting = undefined; });
  return webStarting;
}

async function refreshHost(id: string) {
  const p = projects.find(id);
  if (!p || (!settings.checkout && !builtin.isReady)) return;
  hostStates.set(id, await hosts.status(p.path));
  push();
}

async function refreshAllHosts() {
  const list = projects.list();
  for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(p => refreshHost(p.id)));
}

/** Open a folder on This Mac: list it, start its LM host or attach to the running one, then show it. */
async function openLocal(path: string, withoutTools = false) {
  let p;
  try {
    const real = realpathSync(path);
    if (TEST && !real.startsWith(realpathSync(homedir()) + "/")) throw new Error("A test run opens folders only inside its own HOME.");
    // The team works on this project in the owner's factory. A second one here would have other agents and another Queue.
    const team = teams.forFolder(real);
    if (team) {
      // On Home the project's row says so already.
      if (ASKS && !projects.list().some(l => l.path === real)) {
        const r = await dialog.showMessageBox({ type: "info", message: `This folder is your team's project ${team.name}`, buttons: ["Open Team Project", "Cancel"], defaultId: 0, cancelId: 1,
          detail: `It opens on ${team.owner}'s Mac, with the team's agents and Queue. LM starts no agents of its own in this folder.` });
        if (r.response !== 0) return;
      }
      return await openTeam(team.id);
    }
    p = projects.add(real);
  }
  catch (e) {
    if (!ASKS) { console.error("open refused: " + (e as Error).message); return; }
    await dialog.showMessageBox({ type: "warning", message: "Can't open that folder", detail: (e as Error).message });
    return;
  }
  app.addRecentDocument(p.path);
  errors.delete(p.id);
  const existing = windowFor("local", p.id);
  if (existing) { forward(existing); push(); return existing; }
  await updating.get(p.id);
  if (busy.get(p.id)?.state === "starting") return;
  waitingFolder = undefined;
  if (!settings.checkout && !withoutTools) {
    await tools.refresh();
    if (!tools.hasEngine) { waitingFolder = p.path; showHome("projects"); push(); return; }
  }
  busy.set(p.id, { state: "starting", detail: builtin.isReady || settings.checkout ? "Connecting…" : "Getting LM ready…" });
  push();
  try {
    await lmReady();
    if (outdated.has(p.id) && await hosts.idle(p.path)) { await hosts.stop(p.path); outdated.delete(p.id); }
    // Attach to a host that already answers; start one only when it doesn't.
    const before = await hosts.status(p.path);
    if (before.state !== "running") await hosts.start(p.path);
    hostStates.set(p.id, before.state === "running" ? before : { state: "running", agents: 0 });
    busy.set(p.id, { state: "starting", detail: "Opening…" });
    push();
    const base = await webReady();
    busy.delete(p.id);
    const win = projectWindow(projectUrl(base, p.id), windowTitle(p.name), "local", p.id);
    win.setRepresentedFilename(p.path);
    void refreshHost(p.id);
    return win;
  } catch (e) {
    busy.delete(p.id);
    errors.set(p.id, (e as Error).message);
    showHome("projects");
    push();
  }
}

// ---------------------------------------------------------------- teams (task 993)

/** A window on the app's own web page that has no LM host behind it on this Mac. */
async function teamWindow(id: string, title: string, url: (base: string) => string, again = false) {
  const existing = windowFor("local", id);
  if (existing && !again) { forward(existing); push(); return existing; }
  let base: string;
  try { base = await webReady(); teamError = ""; }
  catch (e) { teamError = (e as Error).message; showHome("projects"); push(); return; }
  if (!existing) return projectWindow(url(base), title, "local", id);
  void existing.loadURL(signedInUrl(url(base), ownerKeys().code(Number(new URL(base).port))));
  forward(existing);
  return existing;
}
const joinTeam = () => teamWindow(JOIN, JOIN_TITLE, joinUrl);
/** A team's project runs on its owner's Mac, so this starts nothing here. */
async function openTeam(id: string, leave = false) {
  const t = teams.find(id);
  return t && teamWindow(id, windowTitle(t.name), base => teamUrl(base, id, leave), leave);
}

let known: TeamView[] = [];
/** The web server joined, left or lost a team. */
function teamsChanged() {
  const before = known;
  known = teams.list();
  for (const gone of before.filter(t => !known.some(k => k.id === t.id))) {
    const windows = [...projectWindows.values()].filter(w => w.kind === "local" && w.id === gone.id);
    if (windows.length) showHome("projects");
    for (const w of windows) w.win.close();
  }
  push();
}
function backFromBrowser() {
  if (!sentOut || sentOut.isDestroyed()) return;
  if (TEST) return forward(sentOut);
  if (sentOut.isMinimized()) sentOut.restore();
  sentOut.show();
  app.focus({ steal: true });
}

async function chooseFolder() {
  const parent = BrowserWindow.getFocusedWindow() ?? undefined;
  const options: Electron.OpenDialogOptions = { title: "Open Project", buttonLabel: "Open", properties: ["openDirectory", "createDirectory"] };
  const r = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  if (!r.canceled && r.filePaths[0]) await openLocal(r.filePaths[0]);
}

async function stopHost(id: string) {
  const p = projects.find(id);
  if (!p) return;
  const win = windowFor("local", id);
  if (win && ASKS) {
    const r = await dialog.showMessageBox(win, { type: "question", buttons: ["Stop Agents", "Cancel"], defaultId: 1, cancelId: 1,
      message: `Stop the agents of ${p.name}?`, detail: "They stop working until you open the project again. The window closes." });
    if (r.response !== 0) return;
  }
  win?.close();
  busy.set(id, { state: "stopping", detail: "Stopping the agents…" });
  push();
  try { await hosts.stop(p.path); errors.delete(id); }
  catch (e) { errors.set(id, (e as Error).message); }
  busy.delete(id);
  await refreshHost(id);
}

// ---------------------------------------------------------------- machines

async function refreshMachines() {
  if (!settings.checkout && !builtin.isReady) return;
  try { machineList = await machines.list(); machineError = ""; }
  catch (e) { machineError = (e as Error).message; }
  push();
}

const nameOf = (id: string) => machineList?.find(m => m.id === id)?.name ?? id;
const fail = (e: unknown) => ({ ok: false as const, error: (e as Error).message,
  ...(e instanceof MachineFailure ? { code: e.error.code, machineError: e.error } : {}) });

type AddForm = { target: string; name?: string; identityFile?: string; jump?: string; writeSshConfig?: boolean };

async function addMachine(form: AddForm) {
  machineBusy.set("add", "Adding…");
  push();
  try {
    const m = await machines.add(form.target, form);
    return { ok: true as const, machine: { id: m.id, name: m.name } };
  } catch (e) { return fail(e); }
  finally { machineBusy.delete("add"); await refreshMachines(); }
}

async function editMachine(id: string, form: { name?: string; target?: string; identityFile?: string | null; jump?: string | null }) {
  machineBusy.set(id, "Saving…");
  push();
  try {
    // A link that isn't connected can still be running for a few seconds after its last use, with the old
    // address; a connect then would reuse it. End it first so the next connect uses the new address.
    const reach = form.target !== undefined || form.identityFile !== undefined || form.jump !== undefined;
    if (reach && machineList?.find(m => m.id === id)?.state !== "connected") await machines.disconnect(id).catch(() => {});
    const m = await machines.edit(id, form);
    return { ok: true as const, machine: { id: m.id, name: m.name } };
  }
  catch (e) { return fail(e); }
  finally { machineBusy.delete(id); await refreshMachines(); }
}

/** End every connection to a machine here (windows close); the remote LM keeps running. */
async function disconnectMachine(id: string) {
  machineBusy.set(id, "Disconnecting…");
  push();
  try {
    for (const op of [...ops.values()].filter(o => o.machine === id && o.proc.live)) await endConnect(op);
    await machines.disconnect(id);
    return { ok: true as const };
  } catch (e) { return fail(e); }
  finally { machineBusy.delete(id); push(); await refreshMachines(); }
}

async function removeMachine(id: string, stopRemote: boolean) {
  machineBusy.set(id, stopRemote ? "Stopping LM there and removing…" : "Removing…");
  push();
  try {
    // Stop LM there before the windows close, so the stop rides the link they already hold.
    if (stopRemote) await machines.disconnect(id, true);
    for (const op of [...ops.values()].filter(o => o.machine === id)) { await endConnect(op); ops.delete(op.key); }
    await machines.remove(id);
    lastTests.delete(id);
    return { ok: true as const };
  } catch (e) { return fail(e); }
  finally { machineBusy.delete(id); push(); await refreshMachines(); }
}

/** Ask for the owner: bring the Home window forward and have it show this operation's sheet. */
function needOwner(op: Op) {
  attention = { key: op.key, seq: (attention?.seq ?? 0) + 1 };
  showHome("machines");
}

function opView(op: Op) {
  const p = op.proc;
  const live = p.live;
  const test = op.kind === "test" ? p.result?.test as MachineTest | undefined : undefined;
  let result: string | undefined;
  if (!live && op.endCode === 0) {
    if (test) result = testSummary(test, op.machineName);
    else if (op.kind === "setup") result = `LM is set up on ${op.machineName}.`;
    else if (op.kind === "key-install") {
      const key = p.result?.key as SshKey | undefined;
      const file = key ? key.path : "that key";
      // verified is false when the key was added but a login with only the key didn't work yet.
      result = p.result?.verified === false
        ? `LM added ${file} on ${op.machineName} and will use it, but a login with only the key didn't work yet, so it may still ask for a password. Test Connection shows how it logs in.`
        : `Key login is set up. LM uses ${file} for ${op.machineName}, so it won't ask for a password.`;
    }
  }
  const error: MachineError | undefined = test?.error ?? (live ? (p.state === "error" ? p.lastError : undefined) : op.endCode ? p.lastError : undefined);
  return {
    key: op.key, kind: op.kind, machine: op.machine, machineName: op.machineName, path: op.path,
    live, state: p.state, detail: p.detail,
    steps: op.kind === "connect" ? CONNECT_STEPS.map(id => ({ id, status: p.steps[id]?.status ?? "pending", detail: p.steps[id]?.detail })) : [],
    setupSteps: p.setupSteps,
    // A prompt carries ssh's question only, never an answer.
    prompt: live ? [...p.prompts.values()][0] : undefined,
    setup: live && p.setupPlan && !p.setupAnswered ? p.setupPlan : undefined,
    // The plan's step descriptions, for labelling setup progress after it was confirmed.
    plan: (p.setupPlan ?? p.check)?.steps,
    keyOffer: live && p.keyOffer && !op.keyChoice ? p.keyOffer : undefined,
    keyLogin: p.keyLogin,
    keyChoice: op.keyChoice,
    error,
    test,
    result,
    open: !!op.window && !op.window.isDestroyed(),
    project: op.link?.open?.project.name,
  };
}
export type OpView = ReturnType<typeof opView>;

function watch(op: Op) {
  op.proc.on(e => {
    if (e.type === "prompt" || e.type === "setup-required") needOwner(op);
    // Offered once per connection, after a password login.
    if (e.type === "key-login-offer" && !op.offerShown) { op.offerShown = true; needOwner(op); }
    if (e.type === "key-login" && e.status !== "running") void refreshMachines();
    push();
  });
  op.proc.ended.then(end => {
    op.endCode = end.code;
    if (op.kind === "test") {
      const test = end.result?.test as MachineTest | undefined;
      if (test) lastTests.set(op.machine, { at: new Date().toISOString(), test, summary: testSummary(test, op.machineName) });
    }
    if (op.kind === "connect") {
      const win = op.window;
      if (!win || win.isDestroyed()) unlist(op);
      // A link that ends for good (not a reconnect) while its window is open says why and offers to reconnect.
      if (win && !win.isDestroyed() && end.code && !quitting && ASKS) {
        void dialog.showMessageBox(win, { type: "warning", message: `Lost the connection to ${op.machineName}`,
          detail: end.error?.message ?? "The SSH connection ended.", buttons: ["Reconnect", "Close Window"], defaultId: 0, cancelId: 1 })
          .then(r => { win.close(); if (r.response === 0 && op.path) startConnect(op.machine, op.path); });
      }
      // Failures stay for the sheet to show with their fix; a clean end needs nothing more.
      if (!end.code && !op.window) ops.delete(op.key);
    }
    push();
    void refreshMachines();
  });
}

/** Drop the remote project from the web app's list. */
function unlist(op: Op) {
  if (op.webListed) { projects.setRemote(op.key); op.webListed = false; }
}

/** End a connection: close its window, end the process and drop its web app entry. */
async function endConnect(op: Op) {
  if (op.window && !op.window.isDestroyed()) { const w = op.window; op.window = undefined; w.close(); }
  await op.proc.close();
  unlist(op);
  if (op.kind === "connect" && !op.endCode) ops.delete(op.key);
  push();
  void refreshMachines();
}

type Started = { ok: true; key: string } | { ok: false; error: string; code?: string };

/**
 * Open a project folder on an SSH machine: one `machines connect --interactive --ui none` that
 * connects, checks, sets up (after the owner confirms the listed steps), starts LM there and opens
 * the project, asking for a host key or password along the way. Returns at once; the Home window
 * follows its progress.
 */
function startConnect(machine: string, rawPath: string): Started {
  const path = rawPath.trim();
  const key = "connect\u0000" + machine + "\u0000" + path;
  const existing = ops.get(key);
  if (existing?.window && !existing.window.isDestroyed()) { forward(existing.window); return { ok: true, key }; }
  if (existing?.proc.live) return { ok: true, key };
  let link: Link;
  try { link = machines.connect(machine, path); }
  catch (e) { return fail(e); }
  const op: Op = { key, kind: "connect", machine, machineName: nameOf(machine), path, proc: link, link, startedAt: Date.now() };
  ops.set(key, op);
  watch(op);
  link.ready().then(open => void showRemote(op, open), () => {});
  push();
  return { ok: true, key };
}

/** The project is ready: list it in the app's own web app and open a window on it there. */
async function showRemote(op: Op, open: OpenProject) {
  const link = op.link!;
  const ui = link.uiProject(open)!;
  projects.setRemote(op.key, { project: open.project.name, machineName: op.machineName,
    entry: { machine: open.target?.machine ?? open.machine ?? op.machine, path: open.project.path } });
  op.webListed = true;
  let base: string;
  try { base = await webReady(); }
  catch (e) { await link.close(); unlist(op); push(); return; }
  if (!link.live || ops.get(op.key) !== op) { unlist(op); return; }
  op.window = projectWindow(projectUrl(base, ui), windowTitle(open.project.name, op.machineName), "remote", ui, op.key);
  push();
  void refreshMachines();
}

function startOp(kind: Exclude<OpKind, "connect">, machine: string, make: () => Proc): Started {
  const key = kind + "\u0000" + machine;
  const existing = ops.get(key);
  if (existing?.proc.live) return { ok: true, key };
  let proc: Proc;
  try { proc = make(); }
  catch (e) { return fail(e); }
  const op: Op = { key, kind, machine, machineName: nameOf(machine), proc, startedAt: Date.now() };
  ops.set(key, op);
  watch(op);
  push();
  return { ok: true, key };
}

// ---------------------------------------------------------------- IPC (Home window only)

function fromHome(e: IpcMainInvokeEvent) {
  const url = e.senderFrame?.url ?? "";
  return !!home && e.sender === home.webContents && url.startsWith("file://") && url.endsWith("/dist/home/index.html");
}
const str = (v: unknown, max = 4096) => typeof v === "string" && v.length <= max ? v : undefined;

function handle(channel: string, fn: (...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!fromHome(e)) throw new Error("Not allowed.");
    return fn(...args);
  });
}

function registerIpc() {
  handle("lm:state", () => snapshot());
  handle("lm:view", v => { if (v === "projects" || v === "machines" || v === "settings") homeView = v; push(); });
  handle("lm:open-folder", () => chooseFolder());
  handle("lm:open-project", id => { const p = str(id) && projects.find(id as string); if (p) void openLocal(p.path); });
  handle("lm:join-team", () => void joinTeam());
  handle("lm:open-team", id => { if (str(id, 80)) void openTeam(id as string); });
  handle("lm:leave-team", id => { if (str(id, 80)) void openTeam(id as string, true); });
  handle("lm:remove-project", id => { if (str(id)) { projects.remove(id as string); hostStates.delete(id as string); push(); } });
  handle("lm:stop-host", id => str(id) && stopHost(id as string));
  handle("lm:refresh", () => useLm());
  const tool = (v: unknown) => TOOL_IDS.find(id => id === v);
  handle("lm:install-tool", id => { const t = tool(id); if (t) void installTool(t); });
  handle("lm:cancel-install", id => { const t = tool(id); if (t) tools.cancel(t); });
  handle("lm:show-install-log", id => { const t = tool(id); if (t && existsSync(tools.log(t))) return shell.openPath(tools.log(t)); });
  handle("lm:open-waiting", () => { const path = waitingFolder; if (path) void openLocal(path, true); });
  handle("lm:restart-host", id => str(id, 80) ? updateHost(id as string, false) : undefined);
  handle("lm:reveal", id => { const p = str(id) && projects.find(id as string); if (p) shell.showItemInFolder(p.path); });
  handle("lm:add-machine", form => {
    const f = (form ?? {}) as Record<string, unknown>;
    const target = str(f.target, 300)?.trim();
    if (!target) return { ok: false, error: "Enter the computer's host name or IP address." };
    return addMachine({ target, name: str(f.name, 100), identityFile: str(f.identityFile, 1024) || undefined,
      jump: str(f.jump, 300) || undefined, writeSshConfig: f.writeSshConfig === true });
  });
  handle("lm:edit-machine", (id, form) => {
    const m = str(id, 80), f = (form ?? {}) as Record<string, unknown>;
    if (!m) return { ok: false, error: "No machine." };
    const opt = (v: unknown, max: number) => v === null ? null : str(v, max);
    return editMachine(m, { name: str(f.name, 100), target: str(f.target, 300),
      identityFile: opt(f.identityFile, 1024), jump: opt(f.jump, 300) });
  });
  handle("lm:disconnect-machine", id => str(id, 80) ? disconnectMachine(id as string) : undefined);
  handle("lm:remove-machine", (id, stop) => str(id, 80) ? removeMachine(id as string, stop === true) : undefined);
  handle("lm:connect", (id, path) => {
    const m = str(id, 80), p = str(path, 1024);
    if (!m || !p?.trim()) return { ok: false, error: "Enter the project's folder on that machine." };
    return startConnect(m, p);
  });
  handle("lm:test-machine", id => { const m = str(id, 80); return m ? startOp("test", m, () => machines.test(m)) : undefined; });
  handle("lm:setup-machine", id => { const m = str(id, 80); return m ? startOp("setup", m, () => machines.setup(m)) : undefined; });
  handle("lm:install-key", (id, choice) => {
    const m = str(id, 80), c = (choice ?? {}) as Record<string, unknown>;
    if (!m) return undefined;
    const key = c.create === true ? { create: true } : { path: str(c.path, 1024) ?? "" };
    return startOp("key-install", m, () => machines.keyInstall(m, key));
  });
  // Answers to a running operation. A secret goes straight to that process's stdin and is not kept.
  handle("lm:op-answer", (key, promptId, answer) => {
    const op = str(key, 2200) && ops.get(key as string), id = str(promptId, 200);
    const a = (answer ?? {}) as Record<string, unknown>;
    if (!op || !id) return { ok: false };
    const sent = a.trust === true ? op.proc.send({ type: "answer", id, trust: true })
      : typeof a.secret === "string" && a.secret.length <= 4096 ? op.proc.send({ type: "answer", id, secret: a.secret }) : false;
    return { ok: sent };
  });
  handle("lm:op-cancel-prompt", (key, promptId) => {
    const op = str(key, 2200) && ops.get(key as string), id = str(promptId, 200);
    return { ok: !!op && !!id && op.proc.send({ type: "cancel", id }) };
  });
  handle("lm:op-setup", (key, confirm) => {
    const op = str(key, 2200) && ops.get(key as string);
    if (!op) return { ok: false };
    const sent = op.proc.send({ type: "setup", confirm: confirm === true });
    push();
    return { ok: sent };
  });
  handle("lm:op-install-key", (key, choice) => {
    const op = str(key, 2200) && ops.get(key as string), c = (choice ?? {}) as Record<string, unknown>;
    if (!op) return { ok: false };
    if (c.skip === true) { op.keyChoice = "skip"; push(); return { ok: true }; }
    const path = str(c.path, 1024);
    const sent = c.create === true ? op.proc.send({ type: "install-key", create: true })
      : path ? op.proc.send({ type: "install-key", key: path }) : false;
    if (sent) { op.keyChoice = c.create === true ? "create" : path; push(); }
    return { ok: sent };
  });
  handle("lm:op-stop", key => { const op = str(key, 2200) && ops.get(key as string); if (op) return endConnect(op); });
  handle("lm:op-dismiss", key => {
    const op = str(key, 2200) && ops.get(key as string);
    if (op && !op.proc.live) { ops.delete(op.key); unlist(op); push(); }
  });
  handle("lm:machine-projects", async id => {
    try { return { ok: true, projects: await machines.projects(String(str(id, 80) ?? "")) }; }
    catch (e) { return fail(e); }
  });
  handle("lm:ssh-hosts", async () => {
    try { return { ok: true, hosts: await machines.hosts() }; }
    catch (e) { return fail(e); }
  });
  handle("lm:ssh-keys", async () => {
    try { const r = await machines.keys(); keysCache = r.keys; return { ok: true, ...r }; }
    catch (e) { return fail(e); }
  });
  // Called only from the consent sheet: creates ~/.ssh/lm_ed25519 on this Mac.
  handle("lm:create-key", async () => {
    try { const key = await machines.keyCreate(); keysCache = [...keysCache.filter(k => k.path !== key.path), key]; return { ok: true, key }; }
    catch (e) { return fail(e); }
  });
  // Public keys only: the line comes from `lm machines keys`, looked up by its private key's path.
  handle("lm:copy-public-key", path => {
    const key = keysCache.find(k => k.path === str(path, 1024));
    if (!key) return { ok: false };
    clipboard.writeText(key.publicKey.trim());
    return { ok: true };
  });
  handle("lm:choose-key-file", async () => {
    const options: Electron.OpenDialogOptions = { title: "Choose a Private Key", buttonLabel: "Choose", defaultPath: join(homedir(), ".ssh"),
      message: "Choose the private key file (not the .pub file).", properties: ["openFile", "showHiddenFiles"] };
    const r = home ? await dialog.showOpenDialog(home, options) : await dialog.showOpenDialog(options);
    let file = r.filePaths[0];
    if (r.canceled || !file) return undefined;
    // A .pub picked by mistake: use its private key when it is beside it.
    if (file.endsWith(".pub") && existsSync(file.slice(0, -4))) file = file.slice(0, -4);
    try { if (!statSync(file).isFile()) return undefined; } catch { return undefined; }
    return file;
  });
  handle("lm:trust-fetch", async id => {
    try { return { ok: true, hostKey: await machines.trustFetch(String(str(id, 80) ?? "")) }; }
    catch (e) { return fail(e); }
  });
  handle("lm:trust", async (id, fingerprint) => {
    try { await machines.trust(String(str(id, 80) ?? ""), String(str(fingerprint, 200) ?? "")); return { ok: true }; }
    catch (e) { return fail(e); }
  });
  // Only after the owner compared the saved and the new fingerprint and chose "Replace the saved key".
  handle("lm:replace-host-key", async (id, fingerprint) => {
    try { return { ok: true, ...(await machines.replaceHostKey(String(str(id, 80) ?? ""), String(str(fingerprint, 200) ?? ""))) }; }
    catch (e) { return fail(e); }
    finally { void refreshMachines(); }
  });
  handle("lm:choose-lm-root", async () => {
    const r = await dialog.showOpenDialog(home!, { title: "Choose the LM checkout", properties: ["openDirectory"] });
    const dir = r.filePaths[0];
    if (r.canceled || !dir) return;
    if (!isCheckout(dir)) {
      await dialog.showMessageBox(home!, { type: "warning", message: "That folder isn't an LM checkout",
        detail: "Choose the folder that has the loxomi launcher and packages/cli." });
      return;
    }
    settings.setCheckout(dir);
    push();
    void useLm();
  });
  handle("lm:reset-lm-root", () => { settings.useBuild(); push(); void useLm(); });
  handle("lm:use-builtin", () => {
    if (!builtin.bundle) return;
    let left = settings.checkout;
    try { left = left && realpathSync(left); } catch { /* the folder is gone; its hosts keep the path they started with */ }
    settings.useBuiltin();
    push();
    void useLm(left);
  });
  handle("lm:show-data", () => shell.openPath(data()));
  handle("lm:restart-web", async () => { await web.stop(); await webReady().catch(() => {}); push(); });
}

// ---------------------------------------------------------------- menu

function buildMenu() {
  const focused = BrowserWindow.getFocusedWindow();
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(NAME, projects.list(), {
    openFolder: () => void chooseFolder(),
    joinTeam: () => void joinTeam(),
    openRecent: id => { const p = projects.find(id); if (p) void openLocal(p.path); },
    clearRecent: () => { for (const p of projects.list()) if (!windowFor("local", p.id)) projects.remove(p.id); app.clearRecentDocuments(); push(); },
    newWindow: () => {
      const w = focused && projectWindows.get(focused.id);
      if (w?.kind === "local") { const p = projects.find(w.id) ?? teams.find(w.id); if (p && web.url) projectWindow(projectUrl(web.url, p.id), windowTitle(p.name), "local", p.id); }
      else showHome("projects");
    },
    showHome: v => void showHome(v),
    addMachine: () => { showHome("machines"); home?.webContents.send("lm:command", "add-machine"); },
    reloadProject: () => BrowserWindow.getFocusedWindow()?.webContents.reload(),
    showDataFolder: () => void shell.openPath(data()),
    showLogs: async () => {
      const r = await dialog.showMessageBox({ type: "info", message: "LM web app log", detail: web.recentLog().slice(-40).join("\n") || "Nothing logged yet.",
        buttons: ["OK"] });
      void r;
    },
    quit: () => void quit(),
  }, !app.isPackaged || process.env.LM_DESKTOP_DEVTOOLS === "1")));
}

// ---------------------------------------------------------------- lifecycle

/** Open while LM asks before it quits. */
let asking: AbortController | undefined;
/** LM's own Quit, in the menu and with ⌘Q. An update, a logout and a restart of the Mac end LM with macOS's quit instead, as
 *  Quit in the Dock does. LM can't tell those apart and must hold none of them up, so they go straight to before-quit. */
async function quit() {
  if (asking) return;
  asking = new AbortController();
  const now = !ASKS || await mayQuit({ said: settings.saidAgentsGoOn, saidNow: () => settings.agentsGoOnSaid(), show: showNotice, signal: asking.signal,
    working: async () => web.status.state === "ready" && web.url ? working(web.url, places(), ownerKeys()) : [] });
  asking = undefined;
  if (now) app.quit();
}
/** Every project that LM shows. A team's counts only while its window is open: its answer comes from another Mac. */
const places = (): Place[] => [
  ...projects.list().map(p => ({ id: p.id })),
  ...[...ops.values()].flatMap(o => { const id = o.webListed && o.proc.live && o.link?.uiProject(); return id ? [{ id, on: o.machineName }] : []; }),
  ...teams.list().filter(t => !t.ended && windowFor("local", t.id)).map(t => ({ id: t.id, on: t.owner + "'s Mac", team: true as const })),
];
/** On a window, because macOS closes only such a message when the signal comes. */
async function showNotice(n: Notice, signal: AbortSignal) {
  const front = BrowserWindow.getFocusedWindow(), before = home, on = front ?? showHome("projects");
  if (on !== front && on !== before) await new Promise<void>(done => on.once("ready-to-show", () => done()));
  return (await dialog.showMessageBox(on, { type: "info", ...n, buttons: BUTTONS, defaultId: 0, cancelId: 1, signal })).response;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => showHome());
  // Folders dropped on the Dock icon, or chosen with Open With.
  const pending: string[] = [];
  app.on("open-file", (e, path) => { e.preventDefault(); if (app.isReady()) void openLocal(path); else pending.push(path); });

  app.whenReady().then(async () => {
    const earlier = existsSync(join(data(), "projects.json"));
    settings = new Settings(join(data(), "settings.json"), build);
    builtin = new BuiltinLm(join(process.resourcesPath, "lm"), join(data(), "runtime"));
    tools = new Tools({ home: homedir(), path: () => testPath ?? builtinPath(undefined, homedir()), logDir: join(data(), "logs"), onChange: push,
      ...(TEST && process.env.LM_DESKTOP_INSTALLERS ? { stubs: process.env.LM_DESKTOP_INSTALLERS, pollMs: 500 } : {}) });
    projects = new Projects(join(data(), "projects.json"), join(data(), "web-projects.json"), join(homedir(), ".loxomi"));
    teams = new Teams(join(data(), "teams"));
    known = teams.list();
    teams.watch(teamsChanged, backFromBrowser);
    const childEnv = env;
    await settings.start(earlier, findEarlierCheckout);
    hosts = new Hosts(lmRoot, () => startArgs(), undefined, childEnv);
    machines = new Machines(lmRoot, childEnv);
    web = new WebServer({
      appDir: join(appRoot, "web"), node: process.execPath, preferredPort: settings.port,
      env: () => ({ home: homedir(), path: hostPath(), projectsFile: join(data(), "web-projects.json"), commandFile: commandFile(),
        teamsDir: teams.dir, ...(TEST ? { teamsGoogle: process.env.LM_TEAMS_GOOGLE, teamsSecurity: process.env.LM_TEAMS_SECURITY } : {}),
        ...(process.env.LANG ? { lang: process.env.LANG } : {}), ...(process.env.TMPDIR ? { tmpdir: process.env.TMPDIR } : {}) }),
      onStatus: (_s: ServerStatus) => push(),
    });
    // The web app is the only page with remote content; deny it every device permission but the clipboard.
    session.fromPartition("persist:lm").setPermissionRequestHandler((_wc, permission, done) =>
      done(permission === "clipboard-sanitized-write" || permission === "fullscreen"));
    if (process.platform === "darwin" && !app.isPackaged) {
      const icon = join(appRoot, "dist", "icon.png");
      if (existsSync(icon)) app.dock?.setIcon(icon);
    }
    app.setAboutPanelOptions({ applicationName: NAME, applicationVersion: build.version,
      version: build.commit ? build.commit.slice(0, 12) : "", copyright: "Copyright © 2026 Aakash Bhatnagar" });
    registerIpc();
    buildMenu();
    powerMonitor.on("shutdown", () => asking?.abort());
    showHome();
    void webReady().catch(() => push());
    void useLm();
    for (const p of pending.splice(0)) void openLocal(p);
  });

  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) showHome(); });
  app.on("browser-window-focus", () => buildMenu());
  // macOS: the app stays in the Dock with no windows open; ⌘Q quits.
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

  let cleaned = false;
  app.on("before-quit", e => {
    quitting = true;
    asking?.abort();
    if (cleaned) return;
    e.preventDefault();
    const running = [...ops.values()];
    ops.clear();
    tools?.cancelAll();
    teams?.stop();
    void Promise.allSettled([...running.map(o => o.proc.close()), web?.stop()]).finally(() => { cleaned = true; app.quit(); });
  });
}

// The end-to-end test reads state through Playwright's evaluate in this (main) process only.
if (process.env.LM_DESKTOP_TEST === "1") (globalThis as Record<string, unknown>).__lm = { snapshot: () => snapshot(), links: () => [...testLinks], fronts: () => [...testFronts] };
