// Home window: projects on This Mac, SSH machines and settings. Renders the snapshot the main process
// pushes; every action is a named call through the preload (window.lm). A password typed here goes
// to the main process in one call and from there only to the ssh process that asked; this page
// clears the field as soon as it is sent and never stores it.
import type { OpView, Snapshot } from "../main";
import type { HostKeyChange, MachineError, MachineFix, ProjectView, SshConfigHost, SshKey } from "../machines";
import { ICONS, type IconName } from "./icons";

type Result = { ok: boolean; error?: string; code?: string; machineError?: MachineError };
type Api = {
  state(): Promise<Snapshot>;
  setView(v: string): Promise<void>;
  openFolder(): Promise<void>;
  openProject(id: string): Promise<void>;
  joinTeam(): Promise<void>;
  openTeam(id: string): Promise<void>;
  leaveTeam(id: string): Promise<void>;
  removeProject(id: string): Promise<void>;
  stopHost(id: string): Promise<void>;
  reveal(id: string): Promise<void>;
  refresh(): Promise<void>;
  addMachine(form: { target: string; name?: string; identityFile?: string; jump?: string; writeSshConfig?: boolean }): Promise<Result & { machine?: { id: string; name: string } }>;
  editMachine(id: string, form: { name?: string; target?: string; identityFile?: string | null; jump?: string | null }): Promise<Result>;
  removeMachine(id: string, stop: boolean): Promise<Result | undefined>;
  disconnectMachine(id: string): Promise<Result | undefined>;
  connect(id: string, path: string): Promise<Result & { key?: string }>;
  testMachine(id: string): Promise<Result & { key?: string }>;
  setupMachine(id: string): Promise<Result & { key?: string }>;
  installKey(id: string, choice: { path?: string; create?: boolean }): Promise<Result & { key?: string }>;
  answer(key: string, promptId: string, answer: { trust?: true; secret?: string }): Promise<{ ok: boolean }>;
  cancelPrompt(key: string, promptId: string): Promise<{ ok: boolean }>;
  confirmSetup(key: string, confirm: boolean): Promise<{ ok: boolean }>;
  offerKey(key: string, choice: { path?: string; create?: boolean; skip?: boolean }): Promise<{ ok: boolean }>;
  stopOp(key: string): Promise<void>;
  dismissOp(key: string): Promise<void>;
  machineProjects(id: string): Promise<Result & { projects?: ProjectView[] }>;
  sshHosts(): Promise<Result & { hosts?: SshConfigHost[] }>;
  sshKeys(): Promise<Result & { keys?: SshKey[]; suggested?: string | null }>;
  createKey(): Promise<Result & { key?: SshKey }>;
  copyPublicKey(path: string): Promise<{ ok: boolean }>;
  chooseKeyFile(): Promise<string | undefined>;
  trustFetch(id: string): Promise<Result & { hostKey?: { host: string; keyType: string; fingerprint: string } }>;
  trust(id: string, fingerprint: string): Promise<Result>;
  replaceHostKey(id: string, fingerprint: string): Promise<Result & { backup?: string }>;
  chooseLmRoot(): Promise<void>;
  resetLmRoot(): Promise<void>;
  useBuiltin(): Promise<void>;
  installTool(id: string): Promise<void>;
  cancelInstall(id: string): Promise<void>;
  showInstallLog(id: string): Promise<void>;
  openWaiting(): Promise<void>;
  restartHost(id: string): Promise<void>;
  showData(): Promise<void>;
  restartWeb(): Promise<void>;
  onState(fn: (s: Snapshot) => void): void;
  onCommand(fn: (c: string) => void): void;
};
type Machine = NonNullable<Snapshot["machines"]>[number];
type Check = NonNullable<Machine["check"]>;

const lm = (window as unknown as { lm: Api }).lm;
const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
let state: Snapshot | undefined;
// Feedback for one machine's last quick action, shown on its card and detail view.
const remoteNotes = new Map<string, { text: string; bad?: boolean }>();

type Child = Node | string | false | null | undefined;
function h(tag: string, attrs: Record<string, unknown> = {}, ...children: (Child | Child[])[]) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c !== false && c !== null && c !== undefined) el.append(c);
  return el;
}
/** An icon the web page and the iPhone app show for the same thing (icons.ts). It is decoration: the words beside it say it. */
function icon(name: IconName) {
  const { shape, tone }: { shape: string; tone?: string } = ICONS[name];
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", "lm-icon" + (tone ? " icon-" + tone : ""));
  s.dataset.icon = name;
  s.innerHTML = shape;
  return s;
}
const tilde = (p: string, home?: string) => home && p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

function status(text: string, kind: "ok" | "busy" | "bad" | "off") {
  return h("span", { class: "status" }, h("span", { class: "dot " + kind }), text);
}

// ---------------------------------------------------------------- tools LM needs

type Tool = NonNullable<Snapshot["tools"]>[number];
/** What each tool is for, and exactly what its button does. */
const TOOL_TEXT: Record<Tool["id"], { about: string; action: string }> = {
  claude: { about: "Anthropic's coding agent, for a Claude plan that includes it.",
    action: "Downloads and runs Anthropic's installer from claude.ai. It installs into your home folder." },
  codex: { about: "OpenAI's coding agent, for a ChatGPT plan that includes it.",
    action: "Downloads and runs OpenAI's installer from chatgpt.com. It installs into your home folder." },
  git: { about: "Agents use it to commit, branch and work side by side.",
    action: "Opens Apple's installer for the Command Line Tools, which include Git." },
};

function toolRow(t: Tool, primary: boolean) {
  const text = TOOL_TEXT[t.id];
  const line = t.state === "found" ? status("Installed", "ok") : t.state === "installing" ? status("Installing…", "busy")
    : t.state === "failed" ? status("Couldn't install", "bad") : t.state === "checking" ? status("Checking…", "off") : status("Not installed", "off");
  return h("li", { class: "row tool", "data-tool": t.id, "data-state": t.state },
    h("div", { class: "main" }, h("div", { class: "name" }, t.name),
      h("div", { class: "about" }, text.about, t.state === "missing" || t.state === "failed" ? " " + text.action : "")),
    line,
    h("div", { class: "actions" },
      t.state === "installing" && h("button", { class: "link", type: "button", onclick: () => void lm.cancelInstall(t.id), "aria-label": "Cancel installing " + t.name }, "Cancel"),
      (t.state === "missing" || t.state === "failed") && h("button", { class: primary ? "primary" : "secondary", type: "button", onclick: () => void lm.installTool(t.id) },
        (t.state === "failed" ? "Try Again" : "Install " + t.name))),
    t.state === "found" && h("p", { class: "note path" }, homeTilde(t.path!)),
    t.state === "installing" && h("p", { class: "note muted", role: "status" }, t.detail ?? ""),
    t.state === "failed" && h("p", { class: "note error-text", role: "alert" }, icon("warning"), t.detail ?? "",
      t.hasLog ? h("button", { class: "link", type: "button", onclick: () => void lm.showInstallLog(t.id) }, "Show Log") : null));
}

/** Shown on Projects while something the first project needs is missing. */
function setupCard(s: Snapshot) {
  const tools = s.tools;
  if (!tools || tools.some(t => t.state === "checking")) return null;
  const agents = tools.filter(t => t.id !== "git"), git = tools.find(t => t.id === "git")!;
  const ready = agents.some(t => t.state === "found");
  const rows = [...(ready ? agents.filter(t => t.state === "installing" || t.state === "failed") : agents), ...(git.state === "found" ? [] : [git])];
  if (!rows.length) return null;
  return h("section", { class: "setup", "aria-labelledby": "setup-title" },
    h("h2", { id: "setup-title" }, ready ? "One more tool for your agents" : "LM needs Claude Code or Codex"),
    h("p", { class: "muted" }, ready ? "Your agents can answer without it, but they can't commit their work or work side by side."
      : "LM's agents run on one of these two, with your own subscription. Neither is on this Mac yet. Install the one your plan includes, or both."),
    h("ul", { class: "list" }, rows.map(t => toolRow(t, t.id !== "git" || ready))),
    s.waitingFor && h("p", { class: "waiting", role: "status" }, `${s.waitingFor} opens as soon as one of them is installed.`,
      h("button", { class: "link", type: "button", onclick: () => void lm.openWaiting() }, "Open It Without One")));
}

// ---------------------------------------------------------------- projects

function hostLine(p: Snapshot["projects"][number]) {
  if (p.busy) return status(p.busy.detail ?? (p.busy.state === "starting" ? "Starting…" : "Stopping…"), "busy");
  if (p.error) return status("Couldn't start", "bad");
  const host = p.host;
  if (!host) return status("Checking…", "off");
  if (host.state === "running") return status(p.outdated ? "Runs the previous LM" : p.open ? "Open" : "Running", p.outdated ? "busy" : "ok");
  if (host.state === "stopped") return status("Stopped", "off");
  return status("Unknown", "bad");
}

const joinButton = (kind: "secondary" | "link") => h("button", { class: kind, type: "button", onclick: () => void lm.joinTeam() }, "Join a Team…");

/** A team's project. It runs on its owner's Mac, so there is no host here to show or stop. */
function teamRow(t: Snapshot["teams"][number]) {
  return h("li", { class: "row", "data-team": t.id },
    h("div", { class: "icon" }, icon("teammates")),
    h("div", { class: "main" }, h("div", { class: "name" }, t.name), h("div", { class: "path" }, `Team project on ${t.owner}'s Mac`)),
    t.ended ? status("Access ended", "bad") : status(t.open ? "Open" : "Joined", "ok"),
    h("div", { class: "actions" },
      h("div", { class: "more" }, !t.ended && h("button", { class: "link", type: "button", onclick: () => void lm.leaveTeam(t.id), "aria-label": "Leave " + t.name }, "Leave…")),
      h("button", { class: t.open || t.ended ? "secondary" : "primary", type: "button", onclick: () => void lm.openTeam(t.id), "aria-label": (t.open ? "Show " : "Open ") + t.name }, t.open ? "Show" : t.ended ? "Details" : "Open")),
    t.ended && h("p", { class: "note error-text" }, icon("warning"), t.ended));
}

function projectsView(s: Snapshot) {
  const home = homeDir(s);
  const toolbar = h("header", { class: "toolbar" }, h("h1", {}, "Projects"), !s.teams.length && h("span", { class: "sub" }, "This Mac"),
    h("div", { class: "grow" }),
    h("button", { class: "link", type: "button", onclick: () => void lm.refresh(), title: "Check every project again" }, icon("retry"), "Refresh"),
    joinButton("secondary"),
    h("button", { class: "primary", type: "button", onclick: () => void lm.openFolder() }, "Open Folder…"));
  // A team's agents run on the owner's Mac, so someone who only works there needs none of the tools here.
  const teamOnly = s.teams.length > 0 && !s.projects.length && !s.waitingFor;
  const top = [toolbar, s.lm.preparing && h("p", { class: "banner", role: "status" }, status("Getting LM ready. This happens once after an install or update.", "busy")),
    s.lm.error && h("p", { class: "banner error-text", role: "alert" }, icon("warning"), s.lm.error,
      h("button", { class: "link", type: "button", onclick: () => void lm.refresh() }, icon("retry"), "Try Again")),
    s.teamError && h("p", { class: "banner error-text", role: "alert" }, icon("warning"), s.teamError),
    !teamOnly && setupCard(s)].filter((n): n is HTMLElement => !!n);
  if (!s.projects.length && !s.teams.length) return [...top, h("div", { class: "empty" },
    h("h2", {}, "Open a project to start"),
    h("p", {}, "Choose a folder on this Mac. LM opens it in a window, and its agents work in that folder."),
    h("button", { class: "primary", type: "button", onclick: () => void lm.openFolder() }, "Open Folder…"),
    h("p", { class: "or" }, "Did someone send you a code for their project? Work with them in it."),
    joinButton("secondary"))];
  const rows = s.projects.map(p => h("li", { class: "row", "data-project": p.id },
    h("div", { class: "icon" }, icon("folder")),
    h("div", { class: "main" }, h("div", { class: "name" }, p.name), h("div", { class: "path", title: p.path }, tilde(p.path, home))),
    p.team ? status("Team project", "off") : hostLine(p),
    h("div", { class: "actions" },
      h("div", { class: "more" },
        h("button", { class: "link", type: "button", onclick: () => void lm.reveal(p.id), "aria-label": "Show " + p.name + " in Finder" }, "Show in Finder"),
        p.outdated && !p.busy && h("button", { class: "link", type: "button", onclick: () => void lm.restartHost(p.id),
          title: "Its agents are busy. LM updates this project by itself once they are done. Restarting now interrupts them." }, "Restart Agents"),
        p.host?.state === "running" && !p.busy && h("button", { class: "link", type: "button", onclick: () => void lm.stopHost(p.id) }, "Stop Agents"),
        !p.open && !p.busy && h("button", { class: "link", type: "button", onclick: () => void lm.removeProject(p.id), "aria-label": "Remove " + p.name + " from the list" }, "Remove")),
      h("button", { class: p.open ? "secondary" : "primary", type: "button", disabled: !!p.busy, onclick: () => void lm.openProject(p.id) },
        p.open ? "Show" : "Open")),
    p.team && h("p", { class: "note muted" }, `Your copy of ${p.team.name}, which your team works on. Open shows it on ${p.team.owner}'s Mac.`
      + (p.host?.state === "running" ? " Your own agents still run here until you stop them." : "")),
    p.error && h("p", { class: "note error-text", role: "alert" }, icon("warning"), p.error)));
  return [...top, h("ul", { class: "list", "aria-label": s.teams.length ? "Projects" : "Projects on This Mac" }, s.teams.map(teamRow), rows),
    rows.length > 0 && h("p", { class: "hint", style: "margin-top:10px" },
      "Agents keep working after you close a project's window or quit LM. To stop them, choose Stop Agents.")].filter((n): n is HTMLElement => !!n);
}

function homeDir(s: Snapshot) {
  const m = /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(s.settings.dataDir);
  return m?.[1];
}

// ---------------------------------------------------------------- machines

/** The machine whose detail view is showing (Machines area), if any. */
let selected: string | undefined;
/** The operation whose sheet is showing. */
let opKey: string | undefined;
let attentionSeen = 0;
let hostsCache: { hosts: SshConfigHost[]; error?: string } | undefined;
let keysCache: { keys: SshKey[]; suggested: string | null; error?: string } | undefined;
const projectsCache = new Map<string, { at: number; projects?: ProjectView[]; error?: string; loading?: boolean }>();

const STATE_LABEL: Record<string, string> = { disconnected: "Not connected", connecting: "Connecting…", checking: "Checking…",
  "setup-required": "Needs LM", "setting-up": "Setting up…", connected: "Connected", reconnecting: "Reconnecting…", error: "Problem" };

function machineState(m: Machine) {
  const kind = m.state === "connected" ? "ok" : m.state === "error" ? "bad"
    : ["connecting", "checking", "setting-up", "reconnecting"].includes(m.state) ? "busy" : "off";
  return status(STATE_LABEL[m.state] ?? m.state, kind as "ok");
}

const liveOp = (s: Snapshot, machine: string) => s.ops.find(o => o.machine === machine && o.live && !o.open);
const machineById = (id: string) => state?.machines?.find(m => m.id === id);
const basename = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;
const homeTilde = (p: string) => { const h = homeDir(state!); return h ? tilde(p, h) : p; };

/** How a machine is reached, in words: address, user, port, key, jump host. */
function connection(m: Machine) {
  const a = m.address;
  const host = a?.kind === "alias" ? hostsCache?.hosts.find(x => x.alias === a.alias) : undefined;
  const rows: [string, string][] = [];
  if (a?.kind === "alias") {
    rows.push(["SSH config host", a.alias]);
    if (host) {
      rows.push(["Address", host.hostName]);
      if (host.user) rows.push(["User", host.user]);
      rows.push(["Port", String(host.port ?? 22)]);
      if (host.proxyJump && !m.ssh?.proxyJump) rows.push(["Jump host", host.proxyJump + " (from SSH config)"]);
    }
  } else if (a?.kind === "address") {
    rows.push(["Address", a.host], ["User", a.user ?? "your user name on this Mac"], ["Port", String(a.port ?? 22)]);
  } else if (m.target) rows.push(["Address", m.target]);
  rows.push(["Key file", m.ssh?.identityFile ? homeTilde(m.ssh.identityFile) : "Your SSH agent and default keys"]);
  if (m.ssh?.proxyJump) rows.push(["Jump host", jumpMachine(m.ssh.proxyJump, m.id)?.name ?? m.ssh.proxyJump]);
  if (m.ssh?.sshConfigHost) rows.push(["In ~/.ssh/config", "Host " + m.ssh.sshConfigHost]);
  if (m.login) rows.push(["Logged in with", m.login === "key" ? "A key" : "A password"]);
  return rows;
}

function facts(rows: [string, string | Node][]) {
  return h("dl", { class: "facts" }, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

const FIX_LABEL: Record<MachineFix, string> = {
  retry: "Retry", "trust-host-key": "Trust Key…", "replace-host-key": "Review the New Key…", "set-up-key-login": "Set Up Key Login…",
  "install-lm": "Install LM…", "update-lm": "Update LM…", "edit-machine": "Edit…",
};

/** The fix for an error, from the CLI; a changed or unknown key always gets its review even without one. */
function fixFor(err: MachineError): MachineFix | undefined {
  if (err.fix) return err.fix;
  if (err.code === "host_key_changed" && err.hostKey) return "replace-host-key";
  if (err.code === "host_key_unknown") return "trust-host-key";
  return undefined;
}

/** A plain message, its fix as a button, and a command only where no in-app action exists. */
function problem(m: Machine, err: MachineError, op?: OpView) {
  const fix = fixFor(err);
  // The owner's own Cancel or Don't Trust isn't a fault: said plainly, with Retry, not as an alert.
  const quiet = err.code === "cancelled";
  return h("div", { class: "problem" + (quiet ? " quiet" : ""), role: quiet ? "status" : "alert", "data-code": err.code },
    h("p", { class: quiet ? "" : "error-text" }, !quiet && icon("warning"), err.message),
    fix ? h("div", { class: "fix" }, h("button", { class: "primary", type: "button", "data-fix": fix, onclick: () => void runFix(m, fix, err, op) }, fix === "retry" && icon("retry"), FIX_LABEL[fix]))
      : err.command ? h("div", { class: "command" }, h("code", {}, err.command),
        h("button", { class: "link", type: "button", onclick: (e: Event) => copyText(err.command!, e.currentTarget as HTMLButtonElement) }, icon("copy"), "Copy")) : null);
}

function copyText(text: string, button: HTMLButtonElement) {
  void navigator.clipboard.writeText(text).then(() => flash(button, "Copied"), () => flash(button, "Couldn't copy"));
}
function flash(button: HTMLButtonElement, text: string) {
  const was = [...button.childNodes];
  button.textContent = text;
  setTimeout(() => button.replaceChildren(...was), 1500);
}

/** Run what an error's fix button says. `op` is the operation that failed, when there is one. */
async function runFix(m: Machine, fix: MachineFix, err: MachineError, op?: OpView) {
  const again = () => op?.kind === "connect" && op.path ? connect(m, op.path) : op?.kind === "setup" ? start(m, "setup")
    : op?.kind === "key-install" ? keyLoginSheet(m) : start(m, "test");
  // The fix takes over from the failed operation's sheet.
  if (op) { if (!op.live) void lm.dismissOp(op.key); if (opKey === op.key) { opKey = undefined; renderOp(); } }
  switch (fix) {
    case "retry": return again();
    case "trust-host-key": return trustSheet(m, again);
    case "replace-host-key": return err.hostKey ? replaceKeySheet(m, err.hostKey, again) : again();
    case "set-up-key-login": return keyLoginSheet(m);
    case "install-lm": case "update-lm":
      return op?.kind === "connect" && op.path ? connect(m, op.path) : setupSheet(m, fix === "update-lm");
    case "edit-machine": return editSheet(m);
  }
}

function linkRows(s: Snapshot, machine: string) {
  return s.links.filter(l => l.machine === machine).map(l => h("li", { class: "row", "data-link": l.path },
    h("div", { class: "main" }, h("div", { class: "name" }, l.project ?? basename(l.path)), h("div", { class: "path" }, l.path)),
    status(l.open ? "Open" : l.state === "connected" ? "Connected" : (STATE_LABEL[l.state] ?? l.state),
      l.open || l.state === "connected" ? "ok" : l.state === "error" ? "bad" : "busy"),
    h("div", { class: "actions" },
      !l.open && h("button", { class: "link", type: "button", onclick: () => showOp(l.key) }, "Show Progress"),
      h("button", { class: "link", type: "button", onclick: () => void lm.stopOp(l.key) }, l.open ? "Close" : "Cancel"))));
}

function remoteProjectRows(s: Snapshot, m: Machine, list: { path: string; name: string; online?: boolean; needsYou?: number }[]) {
  const linked = new Set(s.links.filter(l => l.machine === m.id).map(l => l.path));
  return list.filter(p => !linked.has(p.path)).map(p => h("li", { class: "row", "data-remote-project": p.path },
    h("div", { class: "main" }, h("div", { class: "name" }, p.name), h("div", { class: "path" }, p.path)),
    p.online === undefined ? h("span", {}) : status(p.online ? (p.needsYou ? plural(p.needsYou, "item") + " need you" : "Running") : "Stopped", p.online ? "ok" : "off"),
    h("div", { class: "actions" },
      h("button", { class: "secondary", type: "button", disabled: !!liveOp(s, m.id), onclick: () => connect(m, p.path) }, "Open"))));
}

/** Projects on a connected machine (`lm machines projects`), else the folders opened there before. */
function knownProjects(m: Machine) {
  const fresh = projectsCache.get(m.id)?.projects ?? (m.state === "connected" ? m.projects : null);
  if (fresh) return fresh.filter(p => p.path).map(p => ({ path: p.path!, name: p.name, online: p.online, needsYou: p.status?.needsYou }));
  return (m.recentProjects ?? []).map(path => ({ path, name: basename(path) }));
}

function loadProjects(m: Machine) {
  const c = projectsCache.get(m.id);
  if (m.state !== "connected" || c?.loading || (c && Date.now() - c.at < 30_000)) return;
  projectsCache.set(m.id, { at: Date.now(), loading: true, ...(c?.projects ? { projects: c.projects } : {}) });
  void lm.machineProjects(m.id).then(r => {
    projectsCache.set(m.id, { at: Date.now(), ...(r.ok ? { projects: r.projects ?? [] } : { error: r.error }) });
    render();
  });
}

function machinesView(s: Snapshot) {
  // A computer just added may not be in this snapshot yet: show the list until it is. Removing one
  // clears the selection itself.
  const m = selected ? s.machines?.find(x => x.id === selected && x.kind === "ssh") : undefined;
  if (m) return machineDetail(s, m);
  const toolbar = h("header", { class: "toolbar" }, h("h1", {}, "Machines"), h("div", { class: "grow" }),
    h("button", { class: "link", type: "button", onclick: () => void lm.refresh() }, icon("retry"), "Refresh"),
    h("button", { class: "secondary", type: "button", onclick: () => keysSheet() }, "SSH Keys…"),
    h("button", { class: "primary", type: "button", onclick: () => addMachineSheet() }, icon("add"), "Add Computer…"));
  const local = h("section", { class: "machine", "data-machine": "local", "aria-label": "This Mac" },
    h("header", {},
      h("div", { class: "row-icon icon" }, icon("thisComputer")),
      h("div", {}, h("div", { class: "name" }, "This Mac"),
        h("div", { class: "path" }, plural(s.projects.length, "project") + " · "
          + s.projects.filter(p => p.host?.state === "running").length + " running")),
      status("Local", "ok"),
      h("div", { class: "actions" },
        h("button", { class: "link", type: "button", onclick: () => void lm.setView("projects") }, "Projects"),
        h("button", { class: "primary", type: "button", onclick: () => void lm.openFolder() }, "Open Folder…"))));
  const ssh = (s.machines ?? []).filter(m => m.kind === "ssh");
  const cards = ssh.map(m => {
    const busy = s.machineBusy[m.id];
    const op = liveOp(s, m.id);
    const note = remoteNotes.get(m.id);
    const links = linkRows(s, m.id);
    return h("section", { class: "machine", "data-machine": m.id, "aria-label": m.name },
      h("header", {},
        h("div", { class: "icon" }, icon("machine")),
        h("button", { class: "title", type: "button", onclick: () => select(m.id), "aria-label": "Details for " + m.name },
          h("span", { class: "name" }, m.name), h("span", { class: "path" }, m.target ?? "")),
        busy ? status(busy, "busy") : op ? status(opLabel(op), "busy") : machineState(m),
        h("div", { class: "actions" },
          op ? h("button", { class: "link", type: "button", onclick: () => showOp(op.key) }, "Show Progress")
            : h("button", { class: "link", type: "button", onclick: () => select(m.id) }, "Details"),
          h("button", { class: "primary", type: "button", disabled: !!busy || !!op, onclick: () => openRemoteSheet(m) },
            m.state === "connected" ? "Open Project…" : [icon("connectMachine"), "Connect…"]))),
      note ? h("p", { class: "detail" + (note.bad ? " error-text" : ""), role: note.bad ? "alert" : "status" }, note.bad && icon("warning"), note.text)
        : m.lastError && !op ? h("div", { class: "detail" }, problem(m, m.lastError))
        : (m.detail && !["connected", "disconnected"].includes(m.state)) ? h("p", { class: "detail", role: "status" }, m.detail) : null,
      links.length ? h("ul", { class: "projects" }, links) : null);
  });
  const body: Node[] = [toolbar, local];
  if (s.machineError) body.push(h("div", { class: "empty small" },
    h("p", { class: "error-text" }, icon("warning"), "Couldn't list SSH machines: " + s.machineError)));
  else if (s.machines && !ssh.length) body.push(h("div", { class: "empty small" },
    h("p", {}, "Add a computer you reach over SSH to run LM there and open its projects in a window here."),
    h("button", { class: "primary", type: "button", onclick: () => addMachineSheet() }, icon("add"), "Add Computer…")));
  body.push(...cards);
  return body;
}

function opLabel(op: OpView) {
  if (op.prompt) return op.prompt.kind === "host-key" ? "Waiting for you to check its key" : "Waiting for your password";
  if (op.setup) return "Waiting for your OK to set up";
  return { connect: "Connecting…", test: "Testing…", setup: "Setting up LM…", "key-install": "Setting up key login…" }[op.kind];
}

function select(id: string | undefined) {
  selected = id;
  if (id) { const m = machineById(id); if (m) loadProjects(m); if (!hostsCache) void loadHosts(); }
  render();
  $("#main").scrollTop = 0;
}

function machineDetail(s: Snapshot, m: Machine): Node[] {
  loadProjects(m);
  const busy = s.machineBusy[m.id];
  const op = liveOp(s, m.id);
  const note = remoteNotes.get(m.id);
  const test = s.tests[m.id];
  const off = !!busy || !!op;
  const toolbar = h("header", { class: "toolbar" },
    h("button", { class: "link back", type: "button", onclick: () => select(undefined), "aria-label": "Back to Machines" }, "‹ Machines"),
    h("div", { class: "grow" }),
    h("button", { class: "link", type: "button", disabled: off, onclick: () => editSheet(m) }, icon("rename"), "Edit…"),
    h("button", { class: "link", type: "button", disabled: off, onclick: () => removeMachineSheet(m) }, icon("remove"), "Remove…"),
    m.state === "connected" && h("button", { class: "link", type: "button", disabled: off, onclick: () => void disconnect(m) }, icon("disconnectMachine"), "Disconnect"),
    h("button", { class: "secondary", type: "button", disabled: off, onclick: () => start(m, "test") }, "Test Connection"),
    h("button", { class: "primary", type: "button", disabled: off, onclick: () => openRemoteSheet(m) }, m.state === "connected" ? "Open Project…" : [icon("connectMachine"), "Connect…"]));
  const head = h("section", { class: "detail-head", "data-machine-detail": m.id },
    h("div", { class: "icon big" }, icon("machine")),
    h("div", { class: "grow" }, h("h1", {}, m.name), h("div", { class: "path" }, m.target ?? "")),
    busy ? status(busy, "busy") : op ? h("button", { class: "link", type: "button", onclick: () => showOp(op.key) }, status(opLabel(op), "busy")) : machineState(m));
  const parts: Node[] = [toolbar, head];
  if (note) parts.push(h("p", { class: "note-line" + (note.bad ? " error-text" : ""), role: note.bad ? "alert" : "status" }, note.bad && icon("warning"), note.text));
  if (m.lastError && !op) parts.push(h("section", { class: "card" }, h("h2", {}, m.lastError.code === "cancelled" ? "Not connected" : "Problem"), problem(m, m.lastError)));
  else if (m.detail && !["connected", "disconnected"].includes(m.state)) parts.push(h("p", { class: "note-line", role: "status" }, m.detail));

  parts.push(h("section", { class: "card" }, h("h2", {}, "Connection"), facts(connection(m)),
    h("div", { class: "buttons" },
      h("button", { class: "secondary", type: "button", disabled: off, onclick: () => editSheet(m) }, "Edit Connection…"),
      h("button", { class: "secondary", type: "button", disabled: off, onclick: () => keyLoginSheet(m) }, "Set Up Key Login…"),
      h("button", { class: "link", type: "button", onclick: () => keysSheet() }, "SSH Keys…")),
    test && h("p", { class: "hint test-result", "data-test-state": test.test.state }, "Last test, " + new Date(test.at).toLocaleTimeString() + ": " + test.summary)));

  const check = m.check;
  const lmRows: [string, string][] = [];
  if (check) {
    lmRows.push(["System", `${check.os} ${check.arch}`]);
    lmRows.push(["LM there", check.lm.installedCommit ? check.lm.installedCommit.slice(0, 10) + (check.lm.current ? " (same as this Mac)" : " (older than this Mac)") : "Not installed"]);
    lmRows.push(["This Mac", check.lm.localCommit.slice(0, 10)]);
  } else lmRows.push(["LM there", m.setupNeeded === null ? "Not checked yet. Test the connection to find out." : m.setupNeeded ? "Needs setup" : "Installed"]);
  parts.push(h("section", { class: "card" }, h("h2", {}, "LM on this computer"), facts(lmRows),
    (m.updateAvailable || (check && !check.lm.current)) ? h("div", { class: "buttons" },
      h("button", { class: "primary", type: "button", disabled: off, onclick: () => setupSheet(m, !!check?.lm.installedCommit || !!m.updateAvailable) },
        check?.lm.installedCommit || m.updateAvailable ? "Update LM on This Computer…" : [icon("install"), "Install LM…"])) : null));

  const links = linkRows(s, m.id);
  const known = remoteProjectRows(s, m, knownProjects(m));
  const cache = projectsCache.get(m.id);
  parts.push(h("section", { class: "card" },
    h("h2", {}, "Projects", h("span", { class: "badge" }, m.state === "connected" ? "on the computer" : "opened before")),
    (links.length || known.length) ? h("ul", { class: "projects", "aria-label": "Projects on " + m.name }, links, known)
      : h("p", {}, m.state === "connected" ? (cache?.loading ? "Looking for projects…" : "No LM projects there yet.") : "No projects opened there yet."),
    cache?.error && h("p", { class: "hint error-text" }, icon("warning"), cache.error),
    h("div", { class: "buttons" }, h("button", { class: "secondary", type: "button", disabled: off, onclick: () => openRemoteSheet(m) }, "Open Another Folder…"))));
  return parts;
}

// ---------------------------------------------------------------- operations (connect, test, setup, key login)

/** Start a remote project: one process connects, checks, sets up after the owner agrees, starts and opens it. */
async function connect(m: Machine, path: string) {
  remoteNotes.delete(m.id);
  const r = await lm.connect(m.id, path);
  if (r.ok && r.key) showOp(r.key);
  else { remoteNotes.set(m.id, { text: r.error ?? "Couldn't connect.", bad: true }); render(); }
}

async function start(m: Machine, kind: "test" | "setup") {
  remoteNotes.delete(m.id);
  const r = kind === "test" ? await lm.testMachine(m.id) : await lm.setupMachine(m.id);
  if (r?.ok && r.key) showOp(r.key);
  else { remoteNotes.set(m.id, { text: r?.error ?? "Couldn't start that.", bad: true }); render(); }
}

async function disconnect(m: Machine) {
  const r = await lm.disconnectMachine(m.id);
  if (r && !r.ok) { remoteNotes.set(m.id, { text: r.error ?? "Couldn't disconnect.", bad: true }); render(); }
}

function showOp(key: string) {
  opKey = key;
  renderOp();
}

const STEP_LABEL: Record<string, string> = { connect: "Connect over SSH", check: "Check the computer", setup: "Set up LM", start: "Start LM there", open: "Open the project" };
const SETUP_LABEL: Record<string, string> = { "install-bun": "Copy Bun there", "copy-lm": "Copy LM there", "install-deps": "Install LM's dependencies",
  "install-ui-deps": "Install the web UI's dependencies", select: "Use the new version" };
const STEP_MARK: Record<string, string> = { pending: "", running: "", done: "✓", failed: "✕", skipped: "–" };
const STEP_WORD: Record<string, string> = { pending: "Not started", running: "In progress", done: "Done", failed: "Failed", skipped: "Not needed" };

function opTitle(op: OpView) {
  const err = !op.live && op.error;
  switch (op.kind) {
    case "connect": return op.open ? `Opened ${op.project ?? basename(op.path ?? "")} on ${op.machineName}`
      : err ? `Couldn't open ${basename(op.path ?? "")} on ${op.machineName}` : `Connecting to ${op.machineName}`;
    case "test": return `Testing the connection to ${op.machineName}`;
    case "setup": return `Setting up LM on ${op.machineName}`;
    case "key-install": return `Setting up key login on ${op.machineName}`;
  }
}

/** Keep a part that is already showing the same thing (so a half-typed password survives a refresh). */
function keep(container: Element, key: string, build: () => HTMLElement) {
  const have = [...container.children].find(c => (c as HTMLElement).dataset.part === key) as HTMLElement | undefined;
  if (have) return have;
  const el = build();
  el.dataset.part = key;
  return el;
}

function renderOp() {
  const d = $<HTMLDialogElement>("#op");
  const s = state;
  const op = s && opKey ? s.ops.find(o => o.key === opKey) : undefined;
  const m = op && machineById(op.machine);
  // A connection that opened its window needs nothing more here, unless a key-login question is open.
  if (op && op.kind === "connect" && op.open && !op.prompt && !op.setup && !op.keyOffer && !op.keyChoice) opKey = undefined;
  if (!op || !opKey) {
    if (d.open) d.close();
    // A closed sheet keeps nothing from the last operation.
    $(".op-body", d).replaceChildren();
    $(".progress", d).replaceChildren();
    $(".op-buttons", d).replaceChildren();
    return;
  }
  $("#op-title", d).textContent = opTitle(op);
  $(".op-sub", d).textContent = op.kind === "connect" && op.path ? op.machineName + " · " + op.path : (m?.target ?? "");
  const progress = $(".progress", d);
  progress.hidden = op.kind !== "connect" && !op.setupSteps.length;
  const plan = op.plan ?? m?.check?.steps;
  const setupRows = op.setupSteps.map(st => h("li", { class: "sub " + st.status, "data-setup-step": st.id },
    h("span", { class: "mark", "aria-hidden": "true" }, STEP_MARK[st.status] ?? ""),
    h("span", {}, plan?.find(x => x.id === st.id)?.description ?? SETUP_LABEL[st.id] ?? st.id, h("span", { class: "sr" }, " — " + (STEP_WORD[st.status] ?? st.status))),
    st.detail && h("span", { class: "step-detail" }, st.detail)));
  progress.replaceChildren(...(op.kind === "connect" ? op.steps.flatMap(st => [
    h("li", { class: st.status, "data-step": st.id },
      h("span", { class: "mark", "aria-hidden": "true" }, STEP_MARK[st.status] ?? ""),
      h("span", {}, STEP_LABEL[st.id] ?? st.id, h("span", { class: "sr" }, " — " + (STEP_WORD[st.status] ?? st.status))),
      st.detail && h("span", { class: "step-detail" }, st.detail)),
    ...(st.id === "setup" ? setupRows : [])]) : setupRows));

  const body = $(".op-body", d);
  const parts: HTMLElement[] = [];
  if (op.prompt) parts.push(keep(body, "prompt:" + op.prompt.id + (op.prompt.retry ? ":retry" : ""), () => promptPart(op)));
  else if (op.setup) parts.push(keep(body, "setup:" + op.key, () => setupPart(op, op.setup!)));
  else if (op.keyOffer) parts.push(keep(body, "offer:" + op.key, () => offerPart(op)));
  if (op.keyLogin && op.keyChoice !== "skip") parts.push(h("p", { class: op.keyLogin.status === "failed" ? "error-text" : "hint", role: "status", "data-key-login": op.keyLogin.status },
    op.keyLogin.status === "running" ? "Setting up key login…"
      : op.keyLogin.status === "done" ? `Key login is set up. LM uses ${op.keyLogin.key ? homeTilde(op.keyLogin.key.path) : "that key"} for ${op.machineName} from now on, so it won't ask for a password.`
      : "Key login wasn't set up: " + (op.keyLogin.detail ?? "the key couldn't be installed.")));
  if (op.live && !op.prompt && !op.setup && !op.keyOffer && !op.keyLogin && op.kind !== "connect")
    parts.push(h("p", { class: "hint", role: "status" }, h("span", { class: "dot busy" }), " ", op.detail || opLabel(op)));
  if (op.result) parts.push(h("p", { class: "result", role: "status" }, op.result));
  if (op.error && m) parts.push(keep(body, "error:" + op.error.code + ":" + op.error.message, () => problem(m, op.error!, op)));
  else if (op.error) parts.push(h("p", { class: "error-text", role: "alert" }, icon("warning"), op.error.message));
  body.replaceChildren(...parts);

  const buttons = $(".op-buttons", d);
  const busyLive = op.live && !op.open;
  buttons.replaceChildren(...(op.prompt || op.setup || op.keyOffer ? [] : [
    busyLive ? h("button", { type: "button", onclick: () => { void lm.stopOp(op.key); } }, "Cancel") : null,
    busyLive ? h("button", { type: "button", onclick: () => { opKey = undefined; renderOp(); } }, "Hide") : null,
    !busyLive ? h("button", { type: "button", class: "primary", onclick: () => closeOp(op) }, op.open || op.result ? "Done" : "Close") : null,
  ].filter(Boolean) as HTMLElement[]));
  if (!d.open) { d.showModal(); focusFirst(d); }
}

function closeOp(op: OpView) {
  opKey = undefined;
  if (!op.live) void lm.dismissOp(op.key);
  renderOp();
}

function focusFirst(root: Element) {
  const el = root.querySelector<HTMLElement>(".op-body input:not([type=radio]), .op-body button.primary, .op-buttons button.primary, .op-body input");
  el?.focus();
}

/** One question from ssh: an unknown host key to trust, or a password, passphrase or code. */
function promptPart(op: OpView): HTMLElement {
  const p = op.prompt!;
  if (p.kind === "host-key") {
    return h("form", { class: "part", "data-prompt": "host-key", onsubmit: (e: Event) => {
      e.preventDefault();
      for (const b of (e.currentTarget as HTMLElement).querySelectorAll("button")) b.disabled = true;
      void lm.answer(op.key, p.id, { trust: true });
    } },
      h("h3", {}, "Trust this computer?"),
      h("p", { class: "hint" }, `This is the first time this Mac connects to ${p.host}. Compare the key's fingerprint with the one its administrator or hosting provider gives you. LM records the key only when you trust it.`),
      facts([["Key type", p.keyType ?? "unknown"], ["Fingerprint", h("code", { class: "fingerprint" }, p.fingerprint ?? "")]]),
      h("div", { class: "buttons" },
        h("button", { type: "button", onclick: () => void lm.cancelPrompt(op.key, p.id) }, "Don't Trust"),
        h("button", { type: "submit", class: "primary" }, "Trust")));
  }
  const label = p.kind === "password" ? `Password for ${p.host}` : p.kind === "passphrase" ? `Passphrase for ${p.keyFile ? homeTilde(p.keyFile) : "your key"}` : p.text;
  const input = h("input", { type: "password", name: "secret", autocomplete: "off", spellcheck: "false", required: true, "aria-describedby": "prompt-hint" }) as HTMLInputElement;
  const form = h("form", { class: "part", "data-prompt": p.kind, onsubmit: (e: Event) => {
    e.preventDefault();
    const secret = input.value;
    input.value = "";
    if (!secret) return;
    for (const b of form.querySelectorAll("button")) b.disabled = true;
    input.disabled = true;
    void lm.answer(op.key, p.id, { secret });
  } },
    h("h3", {}, p.kind === "password" ? "Enter your password" : p.kind === "passphrase" ? "Unlock your key" : "Answer the computer's question"),
    p.retry && h("p", { class: "error-text", role: "alert" }, p.kind === "passphrase" ? "That passphrase didn't work. Try again." : "That didn't work. Try again."),
    h("label", {}, label, input),
    h("p", { class: "hint", id: "prompt-hint" }, "LM hands it to ssh for this connection only. It isn't saved anywhere."),
    h("div", { class: "buttons" },
      h("button", { type: "button", onclick: () => { input.value = ""; void lm.cancelPrompt(op.key, p.id); } }, "Cancel"),
      h("button", { type: "submit", class: "primary" }, "Continue"))) as HTMLFormElement;
  setTimeout(() => input.focus(), 0);
  return form;
}

function planPart(check: Check, update: boolean) {
  return [
    h("p", { class: "hint" }, (update ? "LM on this computer is older than this Mac's. " : "This computer doesn't have LM yet. ") + "Nothing has changed on it so far. Setting up runs:"),
    h("ol", { class: "steps" }, check.steps.map(st => h("li", {}, st.description))),
    check.blockers.length ? h("div", { class: "blockers" }, h("p", { class: "error-text" }, "LM can't set up this computer until these are fixed:"),
      h("ul", {}, check.blockers.map(b => h("li", {}, icon("stopsSetup"), b.message)))) : null,
    h("p", { class: "hint" }, `${check.os} ${check.arch}` + (check.diskFreeMb !== undefined ? ` · ${Math.round(check.diskFreeMb / 1024 * 10) / 10} GB free` : "")
      + ` · LM ${check.lm.localCommit.slice(0, 10)} from this Mac` + (check.lm.installedCommit ? ` · now ${check.lm.installedCommit.slice(0, 10)}` : "")),
  ];
}

/** The setup plan a connect is waiting on: confirming sends {type:"setup",confirm:true} to the same process. */
function setupPart(op: OpView, check: Check): HTMLElement {
  const update = !!check.lm.installedCommit;
  return h("form", { class: "part", "data-setup": "", onsubmit: (e: Event) => {
    e.preventDefault();
    for (const b of (e.currentTarget as HTMLElement).querySelectorAll("button")) b.disabled = true;
    void lm.confirmSetup(op.key, true);
  } },
    h("h3", {}, (update ? "Update" : "Set up") + " LM on " + op.machineName + "?"),
    ...planPart(check, update),
    h("div", { class: "buttons" },
      h("button", { type: "button", onclick: () => void lm.confirmSetup(op.key, false) }, "Cancel"),
      h("button", { type: "submit", class: "primary", disabled: check.blockers.length > 0 }, (update ? "Update" : "Set Up") + " and Open")));
}

/** Choices of key: the keys on this Mac, then LM's own key (created only when picked and confirmed). */
function keyChoices(keys: SshKey[], suggested: string | null, machine: string, onChange: (create: boolean) => void) {
  const lmKey = keys.find(k => k.lm);
  const first = suggested && keys.some(k => k.path === suggested) ? suggested : keys[0]?.path;
  const rows = keys.map(k => h("label", { class: "choice" },
    h("input", { type: "radio", name: "key", value: k.path, checked: k.path === first, onchange: () => onChange(false) }),
    h("span", { class: "grow" }, h("span", { class: "name" }, `${k.type} key ${homeTilde(k.path)}`, k.lm && h("span", { class: "badge" }, "LM")),
      h("span", { class: "path" }, k.fingerprint + (k.encrypted ? " · asks for its passphrase" : "")))));
  if (!lmKey) rows.push(h("label", { class: "choice" },
    h("input", { type: "radio", name: "key", value: "", "data-create": "", checked: !first, onchange: () => onChange(true) }),
    h("span", { class: "grow" }, h("span", { class: "name" }, "Create a new key for LM"),
      h("span", { class: "path" }, `Creates ~/.ssh/lm_ed25519 on this Mac (ed25519, no passphrase). Only its public key goes to ${machine}.`))));
  return rows;
}

/** After a password login: offer to set up key login, inside the same connection. */
function offerPart(op: OpView): HTMLElement {
  const offer = op.keyOffer!;
  const submit = h("button", { type: "submit", class: "primary" }, "Set Up Key Login") as HTMLButtonElement;
  const label = (create: boolean) => { submit.textContent = create ? "Create Key and Set Up" : "Set Up Key Login"; };
  const choices = keyChoices(offer.keys, offer.suggested, op.machineName, label);
  const form = h("form", { class: "part", "data-key-offer": "", onsubmit: (e: Event) => {
    e.preventDefault();
    const picked = form.querySelector<HTMLInputElement>('input[name="key"]:checked');
    if (!picked) return;
    for (const b of form.querySelectorAll("button")) b.disabled = true;
    void lm.offerKey(op.key, picked.hasAttribute("data-create") ? { create: true } : { path: picked.value });
  } },
    h("h3", {}, "Set up key login?"),
    h("p", { class: "hint" }, `You signed in to ${op.machineName} with a password. With key login, LM connects without asking for it.`),
    h("div", { class: "choices", role: "radiogroup", "aria-label": "Key to use" }, choices),
    h("div", { class: "buttons" },
      h("button", { type: "button", onclick: () => void lm.offerKey(op.key, { skip: true }) }, "Not Now"), submit)) as HTMLFormElement;
  label(!!form.querySelector('input[data-create]:checked'));
  return form;
}

// ---------------------------------------------------------------- sheets

function sheet(id: string, setup: (d: HTMLDialogElement) => void, done: (d: HTMLDialogElement) => Promise<string | undefined> | string | undefined) {
  const d = $<HTMLDialogElement>("#" + id);
  const form = $<HTMLFormElement>("form", d);
  const error = d.querySelector<HTMLElement>(".error");
  form.reset();
  if (error) { error.hidden = true; error.textContent = ""; }
  setup(d);
  // Enter in a text field presses the form's first submit button. Where there is something to type, Cancel isn't one.
  // The forms that remove or trust something keep it first, so that Enter there does nothing.
  const cancel = d.querySelector<HTMLButtonElement>('[data-action="cancel"]');
  if (cancel) cancel.onclick = () => d.close();
  form.onsubmit = async ev => {
    const submitter = (ev as SubmitEvent).submitter as HTMLButtonElement | null;
    if (submitter?.value !== "ok") return;
    ev.preventDefault();
    for (const b of form.querySelectorAll("button")) b.disabled = true;
    const problem = await done(d);
    for (const b of form.querySelectorAll("button")) b.disabled = false;
    if (problem && error) { error.textContent = problem; error.hidden = false; return; }
    d.close();
  };
  if (!d.open) d.showModal();
}

async function loadHosts() {
  const r = await lm.sshHosts();
  hostsCache = r.ok ? { hosts: r.hosts ?? [] } : { hosts: [], error: r.error };
  return hostsCache;
}

async function loadKeys() {
  const r = await lm.sshKeys();
  keysCache = r.ok ? { keys: r.keys ?? [], suggested: r.suggested ?? null } : { keys: [], suggested: null, error: r.error };
  return keysCache;
}

/** The saved computer a stored jump host names: LM stores a chosen computer as its address, so match that too. */
function jumpMachine(stored: string | undefined, except?: string): Machine | undefined {
  if (!stored) return undefined;
  return (state?.machines ?? []).find(m => m.kind === "ssh" && m.id !== except && (m.id === stored || m.target === stored));
}

/** Jump host choices: none, saved computers, then ssh config hosts. */
function jumpOptions(select: HTMLSelectElement, except: string | undefined, stored: string | undefined) {
  const current = jumpMachine(stored, except)?.id ?? stored;
  const saved = (state?.machines ?? []).filter(m => m.kind === "ssh" && m.id !== except);
  const hosts = (hostsCache?.hosts ?? []).filter(x => !saved.some(m => m.target === x.alias));
  const values = new Set<string>(["", ...saved.map(m => m.id), ...hosts.map(x => x.alias)]);
  const groups: HTMLElement[] = [h("option", { value: "" }, "None")];
  if (saved.length) groups.push(h("optgroup", { label: "Saved computers" }, saved.map(m => h("option", { value: m.id }, m.name))));
  if (hosts.length) groups.push(h("optgroup", { label: "SSH config hosts" }, hosts.map(x => h("option", { value: x.alias }, x.alias))));
  if (current && !values.has(current)) groups.push(h("option", { value: current }, current));
  select.replaceChildren(...groups);
  select.value = current ?? "";
}

/** A key file field: shows the chosen file, Choose… opens the native picker, Clear empties it. */
function keyField(d: HTMLElement, initial: string | undefined, empty: string) {
  let value = initial;
  const name = $(".file-name", d), clear = $<HTMLButtonElement>('[data-action="clear-key"]', d);
  const show = () => { name.textContent = value ? homeTilde(value) : empty; name.classList.toggle("muted", !value); clear.hidden = !value; };
  $<HTMLButtonElement>('[data-action="choose-key"]', d).onclick = async () => { const f = await lm.chooseKeyFile(); if (f) { value = f; show(); } };
  clear.onclick = () => { value = undefined; show(); };
  show();
  return () => value;
}

function addMachineSheet() {
  let tab: "config" | "new" = "config";
  let keyFile: () => string | undefined = () => undefined;
  sheet("add-machine", d => {
    const tabs = [...d.querySelectorAll<HTMLButtonElement>("[data-tab]")];
    const setTab = (t: "config" | "new") => {
      tab = t;
      for (const b of tabs) { b.setAttribute("aria-selected", String(b.dataset.tab === t)); b.tabIndex = b.dataset.tab === t ? 0 : -1; }
      for (const p of d.querySelectorAll<HTMLElement>("[data-panel]")) p.hidden = p.dataset.panel !== t;
    };
    // The owner's own choices win over a host list that arrives later: a tab they picked, a host they
    // checked and a jump host they chose stay as they are when the list loads.
    let touched = false;
    for (const b of tabs) b.onclick = () => { touched = true; setTab(b.dataset.tab as "config" | "new"); };
    keyFile = keyField(d, undefined, "Your SSH agent and default keys");
    const list = $(".host-list", d);
    const jump = $<HTMLSelectElement>('select[name="jump"]', d);
    const fill = (c: { hosts: SshConfigHost[]; error?: string }) => {
      const free = c.hosts;
      const checked = list.querySelector<HTMLInputElement>('input[name="alias"]:checked')?.value;
      list.replaceChildren(...(c.error ? [h("p", { class: "error-text" }, "Couldn't read your SSH config: " + c.error)]
        : !free.length ? [h("p", { class: "hint" }, "No computers in your SSH config yet. Add one under New computer.")]
        : free.map(x => h("label", { class: "choice" + (x.saved ? " taken" : ""), "data-host": x.alias },
          h("input", { type: "radio", name: "alias", value: x.alias, disabled: !!x.saved }),
          h("span", { class: "grow" }, h("span", { class: "name" }, x.alias),
            h("span", { class: "path" }, (x.user ? x.user + "@" : "") + x.hostName + (x.port && x.port !== 22 ? ":" + x.port : "")
              + (x.proxyJump ? " · through " + x.proxyJump : "") + (x.saved ? " · already added" : "")))))));
      const enabled = [...list.querySelectorAll<HTMLInputElement>('input[name="alias"]:not([disabled])')];
      const pick = enabled.find(i => i.value === checked) ?? enabled[0];
      if (pick) pick.checked = true;
      if (!touched) setTab(free.some(x => !x.saved) ? "config" : "new");
      jumpOptions(jump, undefined, jump.value || undefined);
    };
    list.replaceChildren(h("p", { class: "hint" }, "Reading your SSH config…"));
    setTab("config");
    jumpOptions(jump, undefined, undefined);
    void loadHosts().then(fill);
  }, async d => {
    const val = (n: string) => $<HTMLInputElement>(`[name="${n}"]`, d).value.trim();
    const name = val("name") || undefined;
    let r;
    if (tab === "config") {
      const picked = d.querySelector<HTMLInputElement>('input[name="alias"]:checked');
      if (!picked) return "Pick a computer from the list, or add a new one.";
      r = await lm.addMachine({ target: picked.value, name });
    } else {
      const target = targetFrom(val("host"), val("user"), val("port"));
      if (typeof target !== "string") return target.error;
      r = await lm.addMachine({ target, name, identityFile: keyFile(), jump: val("jump") || undefined,
        writeSshConfig: $<HTMLInputElement>('input[name="writeConfig"]', d).checked });
    }
    if (!r.ok) return r.error ?? "Couldn't add that computer.";
    if (r.machine) { selected = r.machine.id; hostsCache = undefined; void loadHosts().then(() => render()); }
    render();
    return undefined;
  });
}

/** user@host:port from the New computer fields. The host field may hold all of it. */
function targetFrom(hostRaw: string, userRaw: string, portRaw: string): string | { error: string } {
  let host = hostRaw, user = userRaw, port = portRaw;
  if (!host) return { error: "Enter the computer's host name or IP address." };
  const at = host.lastIndexOf("@");
  if (at >= 0) { user ||= host.slice(0, at); host = host.slice(at + 1); }
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(host);
  if (v6) { host = v6[1]!; port ||= v6[2] ?? ""; }
  else if ((host.match(/:/g) ?? []).length === 1) { const [hh, pp] = host.split(":"); host = hh!; port ||= pp!; }
  if (port && !/^\d{1,5}$/.test(port)) return { error: "The port is a number, usually 22." };
  if (port && (Number(port) < 1 || Number(port) > 65535)) return { error: "The port is between 1 and 65535." };
  const hostPart = host.includes(":") ? "[" + host + "]" : host;
  return (user ? user + "@" : "") + hostPart + (port && port !== "22" ? ":" + port : port === "22" && !user ? ":22" : "");
}

function editSheet(m: Machine) {
  let keyFile: () => string | undefined = () => undefined;
  // The jump host in the select's terms, so an unchanged choice isn't sent again (LM refuses a jump change while connected).
  const before = { name: m.name, target: m.target ?? "", identityFile: m.ssh?.identityFile, jump: jumpMachine(m.ssh?.proxyJump, m.id)?.id ?? m.ssh?.proxyJump };
  sheet("edit-machine", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    $<HTMLInputElement>('input[name="name"]', d).value = m.name;
    $<HTMLInputElement>('input[name="target"]', d).value = m.target ?? "";
    keyFile = keyField(d, m.ssh?.identityFile, "Your SSH agent and default keys");
    $(".connected-note", d).hidden = m.state !== "connected";
    jumpOptions($<HTMLSelectElement>('select[name="jump"]', d), m.id, m.ssh?.proxyJump);
    if (!hostsCache) void loadHosts().then(() => jumpOptions($<HTMLSelectElement>('select[name="jump"]', d), m.id, $<HTMLSelectElement>('select[name="jump"]', d).value || m.ssh?.proxyJump));
  }, async d => {
    const name = $<HTMLInputElement>('input[name="name"]', d).value.trim();
    const target = $<HTMLInputElement>('input[name="target"]', d).value.trim();
    const key = keyFile();
    const jump = $<HTMLSelectElement>('select[name="jump"]', d).value;
    const form: { name?: string; target?: string; identityFile?: string | null; jump?: string | null } = {};
    if (name && name !== before.name) form.name = name;
    if (target && target !== before.target) form.target = target;
    if (key !== before.identityFile) form.identityFile = key ?? null;
    if ((jump || undefined) !== before.jump) form.jump = jump || null;
    if (!Object.keys(form).length) return undefined;
    let r = await lm.editMachine(m.id, form);
    // LM changes how it reaches a computer only while it isn't connected: disconnect here, then save.
    if (!r.ok && r.code === "busy" && machineById(m.id)?.state === "connected") {
      const d2 = await lm.disconnectMachine(m.id);
      if (d2 && !d2.ok) return d2.error ?? "Couldn't disconnect to save the changes.";
      r = await lm.editMachine(m.id, form);
    }
    return r.ok ? undefined : r.error ?? "Couldn't save the changes.";
  });
}

function openRemoteSheet(m: Machine) {
  sheet("open-remote", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    const paths = [...new Set([...(m.recentProjects ?? []), ...knownProjects(m).map(p => p.path)])];
    $("#remote-paths", d).replaceChildren(...paths.map(p => h("option", { value: p })));
    const input = $<HTMLInputElement>('input[name="path"]', d);
    input.value = paths[0] ?? "";
    setTimeout(() => input.select(), 0);
  }, d => {
    const path = $<HTMLInputElement>('input[name="path"]', d).value.trim();
    if (!path.startsWith("/") && !path.startsWith("~")) return "Use the folder's full path on " + m.name + ", like ~/project or /home/you/project.";
    void connect(m, path);
    return undefined;
  });
}

/** Install or update LM from the detail view: the plan first, then a confirmed `machines setup`. */
function setupSheet(m: Machine, update: boolean) {
  sheet("setup", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    $(".verb", d).textContent = update ? "Update" : "Set up";
    const check = m.check;
    $(".lead", d).textContent = (update ? "LM on this computer is older than this Mac's. " : "This computer doesn't have LM yet. ")
      + (check?.steps.length ? "Nothing changes until you confirm. Setting up runs:" : "LM copies this Mac's LM there, installs what it needs in your home folder (no administrator rights) and selects the new version.");
    $(".steps", d).replaceChildren(...(check?.steps ?? []).map(st => h("li", {}, st.description)));
    const blockers = $(".blockers", d);
    blockers.hidden = !check?.blockers.length;
    $("ul", blockers).replaceChildren(...(check?.blockers ?? []).map(b => h("li", {}, icon("stopsSetup"), b.message)));
    $(".facts", d).textContent = check ? `${check.os} ${check.arch} · LM ${check.lm.localCommit.slice(0, 10)} from this Mac` + (check.lm.installedCommit ? ` · now ${check.lm.installedCommit.slice(0, 10)}` : " · not installed") : "";
    const ok = $<HTMLButtonElement>("button.primary", d);
    ok.textContent = update ? "Update LM" : "Install LM";
    ok.disabled = !!check?.blockers.length;
  }, () => { void start(m, "setup"); return undefined; });
}

function keysSheet() {
  const d = $<HTMLDialogElement>("#keys");
  const list = $(".key-list", d), error = $(".error", d);
  const fill = (c: NonNullable<typeof keysCache>) => {
    error.hidden = !c.error;
    error.textContent = c.error ? "Couldn't list your keys: " + c.error : "";
    list.replaceChildren(...(!c.keys.length && !c.error ? [h("li", { class: "hint" }, "No SSH keys on this Mac yet. Create one for LM.")] : c.keys.map(k => {
      const pub = h("div", { class: "public", hidden: true },
        h("code", { class: "pubkey" }, k.publicKey),
        h("button", { class: "secondary", type: "button", onclick: async (e: Event) => {
          const b = e.currentTarget as HTMLButtonElement;
          flash(b, (await lm.copyPublicKey(k.path)).ok ? "Copied" : "Couldn't copy");
        } }, icon("copy"), "Copy"));
      return h("li", { class: "key", "data-key": k.path },
        h("div", { class: "key-head" },
          h("div", { class: "grow" }, h("div", { class: "name" }, `${k.type}${k.bits ? " " + k.bits : ""} · ${homeTilde(k.path)}`,
            k.lm && h("span", { class: "badge" }, "LM"), k.encrypted && h("span", { class: "badge" }, "Passphrase")),
            h("div", { class: "path" }, k.fingerprint + (k.comment ? " · " + k.comment : ""))),
          h("button", { class: "link", type: "button", "aria-expanded": "false", onclick: (e: Event) => {
            const b = e.currentTarget as HTMLButtonElement;
            pub.hidden = !pub.hidden;
            b.setAttribute("aria-expanded", String(!pub.hidden));
            b.textContent = pub.hidden ? "Show Public Key" : "Hide Public Key";
          } }, "Show Public Key")),
        pub);
    })));
    $<HTMLButtonElement>('[data-action="create-key"]', d).hidden = c.keys.some(k => k.lm);
  };
  $<HTMLButtonElement>('[data-action="create-key"]', d).onclick = () => createKeySheet(() => void loadKeys().then(fill));
  list.replaceChildren(h("li", { class: "hint" }, "Reading your keys…"));
  if (!d.open) d.showModal();
  void loadKeys().then(fill);
}

/** Consent for LM's own key; nothing is created unless the owner clicks Create Key. */
function createKeySheet(after?: () => void) {
  sheet("create-key", () => {}, async () => {
    const r = await lm.createKey();
    if (!r.ok) return r.error ?? "Couldn't create the key.";
    after?.();
    return undefined;
  });
}

/** Standalone key login: pick a key (or LM's new one), then `machines key-install`. */
function keyLoginSheet(m: Machine) {
  sheet("key-login", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    const box = $(".key-choices", d), ok = $<HTMLButtonElement>("button.primary", d);
    const label = (create: boolean) => { ok.textContent = create ? "Create Key and Set Up" : "Set Up Key Login"; };
    box.replaceChildren(h("p", { class: "hint" }, "Reading your keys…"));
    void loadKeys().then(c => {
      box.replaceChildren(...(c.error ? [h("p", { class: "error-text" }, "Couldn't list your keys: " + c.error)] : keyChoices(c.keys, c.suggested, m.name, label)));
      label(!!box.querySelector("input[data-create]:checked"));
    });
  }, async d => {
    const picked = d.querySelector<HTMLInputElement>('input[name="key"]:checked');
    if (!picked) return "Choose a key.";
    const r = await lm.installKey(m.id, picked.hasAttribute("data-create") ? { create: true } : { path: picked.value });
    if (!r?.ok || !r.key) return r?.error ?? "Couldn't start setting up key login.";
    setTimeout(() => showOp(r.key!), 0);
    return undefined;
  });
}

/** An unknown host key ssh couldn't ask about: show its fingerprint, record it only on Trust. */
function trustSheet(m: Machine, after: () => void) {
  let fingerprint = "";
  sheet("trust-key", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    const dl = $(".facts", d), ok = $<HTMLButtonElement>("button.primary", d);
    ok.disabled = true;
    dl.replaceChildren(h("dd", {}, "Asking the computer for its key…"));
    void lm.trustFetch(m.id).then(r => {
      if (!r.ok || !r.hostKey) { dl.replaceChildren(h("dd", { class: "error-text" }, r.error ?? "Couldn't get the computer's key.")); return; }
      fingerprint = r.hostKey.fingerprint;
      dl.replaceChildren(h("dt", {}, "Host"), h("dd", {}, r.hostKey.host), h("dt", {}, "Key type"), h("dd", {}, r.hostKey.keyType),
        h("dt", {}, "Fingerprint"), h("dd", {}, h("code", { class: "fingerprint" }, r.hostKey.fingerprint)));
      ok.disabled = false;
    });
  }, async () => {
    const r = await lm.trust(m.id, fingerprint);
    if (!r.ok) return r.error ?? "Couldn't record the key.";
    setTimeout(after, 0);
    return undefined;
  });
}

/** A changed host key: both fingerprints and a plain warning; only "Replace the Saved Key" replaces it. */
function replaceKeySheet(m: Machine, change: HostKeyChange, after: () => void) {
  sheet("replace-key", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    $(".host", d).textContent = change.host;
    $(".file", d).textContent = homeTilde(change.knownHostsFile);
    $(".facts", d).replaceChildren(
      h("dt", {}, "Saved key"), h("dd", { "data-old": "" }, change.previous.length ? change.previous.map(p => h("div", {},
        p.keyType + " ", h("code", { class: "fingerprint" }, p.fingerprint))) : "—"),
      h("dt", {}, "Key offered now"), h("dd", { "data-new": "" }, change.keyType + " ", h("code", { class: "fingerprint" }, change.fingerprint)));
  }, async () => {
    const r = await lm.replaceHostKey(m.id, change.fingerprint);
    if (!r.ok) return r.error ?? "Couldn't replace the saved key.";
    remoteNotes.set(m.id, { text: "Replaced the saved key" + (r.backup ? ` (the old file is backed up at ${homeTilde(r.backup)})` : "") + ". Connecting again…" });
    setTimeout(after, 0);
    return undefined;
  });
}

function removeMachineSheet(m: Machine) {
  sheet("remove-machine", d => {
    for (const el of d.querySelectorAll(".machine-name")) el.textContent = m.name;
    $<HTMLInputElement>('input[name="stop"]', d).checked = false;
  }, async d => {
    const stop = $<HTMLInputElement>('input[name="stop"]', d).checked;
    const r = await lm.removeMachine(m.id, stop);
    if (r && !r.ok) return r.error ?? "Couldn't remove that computer.";
    if (selected === m.id) selected = undefined;
    render();
    return undefined;
  });
}

// ---------------------------------------------------------------- settings

/** Which LM runs: the one built into the app, or a checkout. */
function lmCard(s: Snapshot) {
  const st = s.settings;
  const badge = { build: "from this build", settings: "your choice", adopted: "kept from your earlier install", environment: "set by LM_DESKTOP_LM_ROOT", builtin: "built in" }[st.lmSource];
  const head = h("h2", {}, "LM checkout", h("span", { class: "badge" }, badge));
  if (!st.checkout) return h("section", { class: "card", "data-card": "lm" }, head,
    h("p", {}, "Agents on this Mac and SSH machines run with the LM built into this app. Updating the app updates it. To run LM's code from a folder instead, choose a checkout."),
    h("div", { class: "value" }, st.builtin ? `Built-in LM ${st.builtin.commit.slice(0, 12)} · Bun ${st.builtin.bun}` : "This copy of the app has no built-in LM."),
    h("div", { class: "buttons" }, h("button", { class: "secondary", type: "button", onclick: () => void lm.chooseLmRoot() }, "Choose a Checkout…"),
      st.build.lmRoot && h("button", { class: "link", type: "button", onclick: () => void lm.resetLmRoot() }, "Use the Build's Checkout")));
  return h("section", { class: "card", "data-card": "lm" }, head,
    h("p", {}, "Agents on this Mac and SSH machines run with the LM code in this folder, the same code `lm` runs in Terminal."),
    h("div", { class: "value" }, st.checkout),
    h("div", { class: "buttons" },
      h("button", { class: "secondary", type: "button", onclick: () => void lm.chooseLmRoot() }, "Change…"),
      st.lmSource === "settings" && st.build.lmRoot && h("button", { class: "link", type: "button", onclick: () => void lm.resetLmRoot() }, "Use the Build's Checkout"),
      st.builtin && st.lmSource !== "environment" && h("button", { class: "link", type: "button", onclick: () => void lm.useBuiltin() }, "Use the Built-in LM")));
}

function settingsView(s: Snapshot) {
  const st = s.settings;
  const server = s.server;
  return [h("header", { class: "toolbar" }, h("h1", {}, "Settings")),
    h("div", { class: "settings" },
      lmCard(s),
      s.tools && h("section", { class: "card", "data-card": "tools" }, h("h2", {}, "Tools"),
        h("p", {}, "LM's agents run Claude Code or Codex, and use Git."),
        h("ul", { class: "list flat" }, s.tools.map(t => toolRow(t, false)))),
      h("section", { class: "card" }, h("h2", {}, "Web app"),
        h("p", {}, "This app runs its own copy of the LM web app, only on this Mac's loopback address. It doesn't use or change `lm web start`."),
        h("div", { class: "value" }, server.port ? `http://127.0.0.1:${server.port}` : "Not running", server.detail ? " — " + server.detail : ""),
        h("div", { class: "buttons" }, h("button", { class: "secondary", type: "button", onclick: () => void lm.restartWeb() }, "Restart Web App"))),
      h("section", { class: "card" }, h("h2", {}, "When you quit"),
        h("p", {}, "LM closes its windows, its web app and its SSH connections. Your agents keep working, on this Mac and on your machines. To stop a project's agents on this Mac, choose Stop Agents in Projects. On a machine, open an agent's chat and click Stop, or remove the machine with “Also stop LM's agents” ticked.")),
      h("section", { class: "card" }, h("h2", {}, "App data"),
        h("div", { class: "value" }, st.dataDir),
        h("div", { class: "buttons" }, h("button", { class: "secondary", type: "button", onclick: () => void lm.showData() }, "Show in Finder"))),
      h("section", { class: "card" }, h("h2", {}, "About"),
        h("div", { class: "value" }, `LM ${st.build.version} · ${st.build.commit ? st.build.commit.slice(0, 12) : "development build"}`
          + (st.build.builtAt ? ` · built ${new Date(st.build.builtAt).toLocaleString()}` : "")))),
  ];
}

// ---------------------------------------------------------------- render

function serverLine(s: Snapshot) {
  const sv = s.server;
  const el = $("#server");
  const kind = sv.state === "ready" ? "ok" : sv.state === "failed" ? "bad" : sv.state === "starting" ? "busy" : "off";
  el.replaceChildren(h("span", { class: "dot " + kind }),
    sv.state === "ready" ? "Web app ready" : sv.state === "starting" ? "Starting web app…" : sv.state === "failed" ? "Web app stopped" : "Web app off");
  el.title = sv.detail ?? (sv.port ? "http://127.0.0.1:" + sv.port : "");
}

function render() {
  const s = state;
  if (!s) return;
  for (const b of document.querySelectorAll<HTMLButtonElement>(".nav")) {
    if (b.dataset.view === s.view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  serverLine(s);
  const main = $("#main");
  const scroll = main.scrollTop;
  const view = s.view === "machines" ? machinesView(s) : s.view === "settings" ? settingsView(s) : projectsView(s);
  main.replaceChildren(...view);
  main.scrollTop = scroll;
  // An operation that needs the owner (a prompt, a setup plan, a key-login offer) brings its sheet up.
  if (s.attention && s.attention.seq > attentionSeen) { attentionSeen = s.attention.seq; opKey = s.attention.key; }
  renderOp();
  document.title = { projects: "Projects", machines: "Machines", settings: "Settings" }[s.view] + " — LM";
}

const NAV_ICON: Record<string, IconName> = { projects: "folder", machines: "machine", settings: "settings" };
for (const b of document.querySelectorAll<HTMLButtonElement>(".nav")) b.prepend(icon(NAV_ICON[b.dataset.view!]!));
for (const b of document.querySelectorAll<HTMLButtonElement>(".nav")) b.addEventListener("click", () => {
  if (state) state.view = b.dataset.view as Snapshot["view"];
  render();
  void lm.setView(b.dataset.view!);
});
lm.onState(s => { state = s; render(); });
lm.onCommand(c => { if (c === "add-machine") addMachineSheet(); });
// Escape on the operation sheet: refuse what it asks (prompt, setup), otherwise just hide it.
$<HTMLDialogElement>("#op").addEventListener("cancel", e => {
  e.preventDefault();
  const op = state?.ops.find(o => o.key === opKey);
  if (op?.prompt) void lm.cancelPrompt(op.key, op.prompt.id);
  else if (op?.setup) void lm.confirmSetup(op.key, false);
  else if (op?.keyOffer) void lm.offerKey(op.key, { skip: true });
  else { opKey = undefined; renderOp(); }
});
void lm.state().then(s => { state = s; render(); });
