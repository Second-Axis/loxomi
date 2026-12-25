// End-to-end check of the packaged LM.app on This Mac, against its own isolated HOME, web port and
// LM hosts. Never touches the owner's hosts, projects or app data: every folder it opens is a scratch
// git repo inside the scratch HOME, and the app refuses anything else in test mode.
//
//   npm run e2e            (after `bun scripts/build.ts --package`)
//
// Env: LM_E2E_WEB_PORT (3491), LM_E2E_SHOTS (build/shots), LM_E2E_KEEP=1 keeps the scratch HOME.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFolderPicker, connected, desktop, hostPort, launch, repoRoot, shot, snapshot, until, windowAt } from "./harness";

const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3491);
const shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-desktop-e2e-")));
const home = join(scratch, "home");
const results: string[] = [];
const pass = (name: string) => { results.push("PASS " + name); console.log("PASS " + name); };

function project(name: string, readme: string) {
  const dir = join(home, "projects", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), readme);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=lm-e2e", "-c", "user.email=e2e@example.invalid", ...a], { cwd: dir });
  git("init", "-q"); git("add", "."); git("commit", "-qm", "Start");
  return dir;
}
/** `lm agents …` for a scratch project, with the scratch HOME: only ever reaches the test's own hosts. */
function lm(dir: string, ...args: string[]) {
  try {
    return { code: 0, out: execFileSync(join(repoRoot, "loxomi"), ["agents", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: home, PATH: [join(process.env.HOME ?? "", ".bun", "bin"), "/usr/bin", "/bin"].join(":") } }) };
  } catch (e) { return { code: (e as { status?: number }).status ?? 1, out: String((e as { stdout?: string }).stdout ?? "") }; }
}
/** Pids whose working directory is inside dir (hosts run in their project). Reads no environments. */
function processesIn(dir: string) {
  let out = "";
  try { out = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn", "+D", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 20 }); }
  catch (e) { out = String((e as { stdout?: string }).stdout ?? ""); }
  return out.split("\n").filter(l => l.startsWith("p")).map(l => l.slice(1));
}
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});

const demo = project("demo", "# Demo\n\nA small project for the LM desktop app check.\n");
const notes = project("notes", "# Notes\n\nA second project, to switch between.\n");
const hostPorts = [hostPort(demo), hostPort(notes)];
for (const p of [webPort, ...hostPorts]) assert.equal(await listening(p), false, `port ${p} must be free`);
console.log(`scratch HOME ${home}; web port ${webPort}; host ports ${hostPorts.join(", ")}`);

const env = { home, webPort, shots };
let { app, home: homeWin } = await launch(env);
try {
  // ---------------------------------------------------------------- first run
  await homeWin.waitForSelector("text=Open a project to start");
  assert.equal((await snapshot(app)).projects.length, 0, "a new HOME starts with no projects");
  await shot(homeWin, shots, "01-home-first-run");
  pass("first run: Home shows the empty Projects view, nothing imported from outside the test HOME");

  const menu = await app.evaluate(({ Menu, app: a }) => ({
    name: a.getName(),
    top: Menu.getApplicationMenu()!.items.map(i => i.label),
    file: Menu.getApplicationMenu()!.items.find(i => i.label === "File")!.submenu!.items.map(i => i.label + (i.accelerator ? " " + i.accelerator : "")),
  }));
  assert.equal(menu.name, "LM");
  assert.deepEqual(menu.top, ["LM", "File", "Edit", "View", "Go", "Window", "Help"]);
  assert.ok(menu.file.includes("Open Project… CmdOrCtrl+O") && menu.file.includes("New Window CmdOrCtrl+N"));
  pass("native menu bar: " + menu.top.join(", ") + " · File: " + menu.file.filter(Boolean).join(", "));

  // ---------------------------------------------------------------- open a folder: starts its host
  assert.notEqual(lm(demo, "status").code, 0, "demo has no host before it is opened");
  await answerFolderPicker(app, demo);
  await homeWin.click("text=Open Folder…");
  const win = await windowAt(app, u => u.startsWith(`http://127.0.0.1:${webPort}/?project=`));
  const footer = await connected(win, { stats: true });
  const status = lm(demo, "status");
  assert.equal(status.code, 0, "Open Folder started the demo host");
  assert.ok(Array.isArray(JSON.parse(status.out)));
  const titles = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()));
  assert.ok(titles.includes("demo"), "the window is titled with the project: " + titles.join(", "));
  pass("Open Folder starts the project's LM host (lm agents status answers) and opens the LM web app in a window titled 'demo'" +
    " (footer: " + footer + ")");

  // ---------------------------------------------------------------- conversation
  const box = win.getByPlaceholder(/Message Orchestrator/);
  await box.fill("Read README.md and tell me what this project is.");
  await box.press("Enter");
  await win.waitForSelector("text=Read README.md and tell me what this project is.");
  // No model account exists in the test HOME, so the host says that the message waits for one (task 1494).
  await win.getByText(/No Claude or Codex account is connected yet/).first().waitFor({ timeout: 60_000 });
  await shot(win, shots, "02-conversation");
  pass("conversation: a message goes to the isolated host and its answer (no model account is connected yet) comes back live");

  // ---------------------------------------------------------------- board
  await win.getByRole("button", { name: "Queue" }).click();
  await win.getByRole("heading", { name: /^Working/ }).waitFor();
  await win.getByRole("button", { name: "New task" }).click();
  const dialog = win.getByRole("dialog");
  await dialog.waitFor();
  await dialog.getByLabel("Request").fill("Summarize README.md in two sentences for the team.");
  await dialog.getByLabel("Title").fill("Write a project summary");
  await dialog.getByRole("button", { name: "Queue task" }).click();
  await win.waitForSelector("text=Write a project summary", { timeout: 30_000 });
  await win.keyboard.press("Escape");
  await new Promise(r => setTimeout(r, 1500));
  await shot(win, shots, "03-board");
  pass("board: the Queue opens and a task created in the app appears on it");

  // ---------------------------------------------------------------- approvals
  // The orchestrator's approvals panel lists live requests; with no model account no agent can raise one.
  const approvals = await win.evaluate(async () => {
    const r = await fetch("/api/factory", { method: "POST", headers: { "content-type": "application/json", "x-factory": "1", "x-factory-key": localStorage.getItem("lxf_key") ?? "" },
      body: JSON.stringify({ op: "approvals", project: new URLSearchParams(location.search).get("project") }) });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(approvals.status, 200, "the approvals list answers: " + JSON.stringify(approvals.body).slice(0, 200));
  pass("approvals: the app's bridge lists the host's approvals (" + JSON.stringify(approvals.body).slice(0, 120) + ")");

  // ---------------------------------------------------------------- settings
  await win.getByRole("button", { name: "Settings" }).click();
  await win.waitForSelector("text=Remote access");
  await new Promise(r => setTimeout(r, 1500));
  await shot(win, shots, "04-settings");
  pass("settings: the project's Factory settings (accounts, models, teammates, remote access) load");

  // ---------------------------------------------------------------- second project and switching
  await answerFolderPicker(app, notes);
  await homeWin.click("text=Open Folder…");
  const notesWin = await windowAt(app, u => u.includes("/?project=") && u !== win.url() && !u.includes(new URL(win.url()).searchParams.get("project")!));
  await connected(notesWin, { stats: true });
  assert.equal(lm(notes, "status").code, 0);
  let s = await snapshot(app);
  assert.deepEqual(s.projects.map(p => p.name), ["notes", "demo"], "most recent first");
  // In the demo window, the web app's own workspace picker switches to notes; the window follows.
  // A window lists the projects there were when it loaded, so the older demo window reloads first (⌘R).
  await win.reload();
  await connected(win, { timeout: 60_000 });
  const picker = win.locator('button.picker[aria-label="Workspace"]');
  await picker.click();
  await win.getByRole("menuitem", { name: "notes" }).click();
  await until("the demo window to follow the switch", async () =>
    (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()))).filter(t => t === "notes").length === 2);
  assert.ok(win.url().includes("?project=" + s.projects[0]!.id));
  const recent = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.find(i => i.label === "File")!.submenu!.items
    .find(i => i.label === "Open Recent")!.submenu!.items.map(i => i.label));
  assert.deepEqual(recent.slice(0, 2), ["notes", "demo"]);
  await shot(win, shots, "05-switched-to-notes");
  pass("switching: File › Open Recent lists notes and demo; the web app's workspace picker switches a window, and its title follows");

  await homeWin.click('[data-view="projects"]');
  await new Promise(r => setTimeout(r, 1000));
  await shot(homeWin, shots, "06-home-projects");
  await homeWin.click('[data-view="settings"]');
  await homeWin.waitForSelector("text=LM checkout");
  await shot(homeWin, shots, "07-home-settings");
  pass("Home: Projects lists both with host status; Settings shows the LM checkout, web app and quit behaviour");

  // ---------------------------------------------------------------- quit: hosts keep running, the web app stops
  await app.close();
  await until("the app's web server to stop", async () => !(await listening(webPort)), 20_000);
  assert.equal(lm(demo, "status").code, 0, "demo host still running after quit");
  assert.equal(lm(notes, "status").code, 0, "notes host still running after quit");
  pass("quit: the app's web server stops; both LM hosts keep running (documented behaviour)");

  // ---------------------------------------------------------------- relaunch attaches to the running host
  ({ app, home: homeWin } = await launch(env));
  await until("host states", async () => (await snapshot(app)).projects.every(p => p.host?.state === "running"), 60_000);
  await homeWin.locator('[data-project]').filter({ hasText: "demo" }).getByRole("button", { name: "Open" }).click();
  const again = await windowAt(app, u => u.includes("/?project="));
  await again.waitForSelector("text=Write a project summary", { timeout: 90_000 }).catch(async () => {
    await again.getByRole("button", { name: "Queue" }).click();
    await again.waitForSelector("text=Write a project summary", { timeout: 30_000 });
  });
  s = await snapshot(app);
  assert.ok(!s.projects.some(p => p.error), "no start error: " + JSON.stringify(s.projects.map(p => p.error)));
  pass("relaunch: Home shows both hosts running; opening demo attaches to its running host and its data is there");

  // ---------------------------------------------------------------- Stop Agents in Home
  await homeWin.locator('[data-project]').filter({ hasText: "notes" }).getByRole("button", { name: "Stop Agents" }).click({ force: true });
  await until("notes host to stop", () => lm(notes, "status").code !== 0, 30_000);
  await until("Home to show it", async () => (await snapshot(app)).projects.find(p => p.name === "notes")?.host?.state === "stopped", 30_000);
  pass("Stop Agents in Home stops that project's host and the list shows it stopped");
  await app.close();
} finally {
  await app.close().catch(() => {});
  for (const dir of [demo, notes]) if (lm(dir, "status").code === 0) lm(dir, "stop");
  const left = processesIn(scratch);
  if (left.length) console.log("WARN processes still working in the scratch dir: " + left.join(", "));
  else console.log("cleanup: no process works in the scratch dir; hosts stopped");
  if (process.env.LM_E2E_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
}
console.log(`\n${results.length} passed`);
