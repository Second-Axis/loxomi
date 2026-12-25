// End-to-end check of a release LM.app (`bun scripts/build.ts --release`), which has LM and Bun built in.
//
//   npm run e2e:builtin -- fresh      a clean Mac: LM.app run from the mounted .dmg with a new HOME, no Bun, Node.js,
//                                     Git, Claude Code or Codex on the PATH and no checkout. Every missing tool
//                                     and its button, a failed install, a stub Codex installed by its button,
//                                     an account connected in the app and a reply from an agent.
//   npm run e2e:builtin -- override   installs from before the built-in LM keep running their checkout.
//   npm run e2e:builtin -- update     LM_E2E_OLDER_DMG=<older .dmg>: the app is replaced while its host runs.
//   npm run e2e:builtin -- from010    LM_E2E_010_DMG=<the 0.1.0 release's .dmg>: 0.1.0 with a checkout, then this
//                                     version over it, then the built-in LM.
//   npm run e2e:builtin -- remote     Settings › Remote access › Run the relay on this Mac, with the built-in LM: the
//                                     relay serves the app's own page, the connector reaches it, and both stop.
// In update and from010 everything in the app's Resources carries a browser's download mark.
//
// The vendors' installers never run: LM_DESKTOP_INSTALLERS points the buttons at test/fixtures/installers. The
// account is that folder's fake Codex, which keeps its sign-in in a file, so nothing touches the Keychain.
// Env: LM_E2E_DMG (out/LM-<version>-arm64.dmg), LM_E2E_SHOTS (build/shots-builtin), LM_E2E_KEEP=1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Page } from "playwright-core";
import { answerFolderPicker, connected, desktop, hostPort, launch, repoRoot, shot, snapshot, until, windowAt } from "./harness";

const stage = process.argv[2] ?? "";
const PORT = { fresh: 3501, override: 3521, update: 3541, from010: 3561, remote: 3581 }[stage];
if (!PORT) throw new Error("Usage: npm run e2e:builtin -- fresh|override|update|from010|remote");
const version = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
const dmg = process.env.LM_E2E_DMG ?? join(desktop, "out", `LM-${version}-arm64.dmg`);
const shots = join(process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots-builtin"), stage);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-builtin-e2e-")));
const home = join(scratch, "home");
const dataDir = join(home, "Library", "Application Support", "LM");
/** The fake Codex, compiled for this run. */
const stubProgram = join(scratch, "codex-stub");
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const mounts: string[] = [];
let mounted = 0;
let passed = 0;
const pass = (text: string) => { passed++; console.log("PASS " + text); };
const sh = (file: string, args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) =>
  execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 << 20, ...o });

function mount(file: string) {
  const at = join(scratch, "volume-" + ++mounted);
  mkdirSync(at);
  // macOS attaches one image file once, so a copy lets the stages run side by side.
  const image = at + ".dmg";
  copyFileSync(file, image, constants.COPYFILE_FICLONE);
  sh("/usr/bin/hdiutil", ["attach", image, "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", at]);
  mounts.push(at);
  return at;
}
function eject(at: string) {
  sh("/usr/bin/hdiutil", ["detach", at]);
  mounts.splice(mounts.indexOf(at), 1);
}
const exe = (app: string) => join(app, "Contents", "MacOS", "LM");
function project(name: string) {
  const dir = join(home, "projects", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  writeFileSync(join(dir, "orders.csv"), "id,total\n1,20\n");
  return dir;
}
/** The environment of an app opened from Finder on a Mac with nothing installed. */
const cleanMac = (extra: Record<string, string> = {}): Record<string, string> => ({
  HOME: home, PATH: SYSTEM_PATH, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", SHELL: "/bin/zsh",
  LM_DESKTOP_TEST: "1", LM_DESKTOP_PORT: String(PORT), LM_DESKTOP_HOST_ARGS: "--local-only",
  LM_DESKTOP_TOOL_PATH: join(home, ".local", "bin") + ":" + SYSTEM_PATH,
  LM_DESKTOP_INSTALLERS: join(desktop, "test", "fixtures", "installers"),
  LM_STUB_CODEX: stubProgram,
  // Apple's developer tools are "missing" until the stub installer makes this folder.
  DEVELOPER_DIR: join(scratch, "developer"),
  ...extra,
});
type Process = { pid: string; command: string };
/** Processes started from this test's own folders. */
const mine = (): Process[] => sh("/bin/ps", ["-axww", "-o", "pid=,command="]).split("\n")
  .map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(m => !!m).map(m => ({ pid: m[1]!, command: m[2]! }))
  .filter(p => p.command.includes(scratch) && !p.command.includes("builtin-e2e.mjs"));
const hostOf = (dir: string) => mine().find(p => p.command.includes("main.ts serve --agents") && p.command.endsWith("--port " + hostPort(dir)));
const files = (pid: string) => { try { return sh("/usr/sbin/lsof", ["-w", "-p", pid, "-Fn"]).split("\n").filter(l => l.startsWith("n/")).map(l => l.slice(1)); } catch { return []; } };

async function connectAccount(win: Page) {
  await win.getByRole("button", { name: "Settings" }).click();
  await win.getByRole("tab", { name: "Accounts" }).click();
  await win.getByRole("button", { name: /Connect a Codex account/ }).click();
  const dialog = win.getByRole("dialog");
  await dialog.getByLabel("Label").fill("dev-plus");
  await dialog.getByRole("button", { name: "Get sign-in code" }).click();
  await dialog.getByText("ABCD-EFGHJ").waitFor({ timeout: 30_000 });
  await shot(win, shots, "connect-code");
  writeFileSync(join(home, "approve-stub-login"), "");
  await win.getByText("Connected dev-plus.").waitFor({ timeout: 30_000 });
  await win.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}
async function ask(win: Page, text: string, replies: number) {
  await win.reload();
  await connected(win);
  const box = win.getByPlaceholder(/Message [Oo]rchestrator/);
  await box.fill(text);
  await box.press("Enter");
  const reply = win.getByText(/Hello from the stub Codex account\. This project has: README\.md, orders\.csv\./);
  await until("reply " + replies, async () => await reply.count() >= replies, 45_000).catch(async e => { await shot(win, shots, "no-reply"); throw e; });
}
const projectWindow = (app: Parameters<typeof windowAt>[0]) => windowAt(app, u => u.startsWith(`http://127.0.0.1:`) && u.includes("/?project="));

async function fresh() {
  const volume = mount(dmg);
  const shop = project("shop");
  const env = { home, webPort: PORT!, shots, env: cleanMac(), exe: exe(join(volume, "LM.app")) };
  for (const tool of ["bun", "node", "claude", "codex"]) assert.throws(() => sh("/usr/bin/which", [tool], { env: { PATH: SYSTEM_PATH } }), tool + " must not be on the PATH");
  assert.throws(() => sh("/usr/bin/git", ["--version"], { env: cleanMac() }), "Apple's git must not work");
  const { app, home: h } = await launch(env);
  try {
    // ---------------------------------------------------------------- what is missing, and the buttons
    await h.getByRole("heading", { name: "LM needs Claude Code or Codex" }).waitFor({ timeout: 30_000 });
    for (const [id, button] of [["claude", "Install Claude Code"], ["codex", "Install Codex"], ["git", "Install Git"]] as const) {
      const row = h.locator(`[data-tool="${id}"]`);
      assert.equal(await row.getAttribute("data-state"), "missing");
      assert.ok(await row.getByRole("button", { name: button }).isEnabled());
      assert.match((await row.textContent())!, /Not installed/);
    }
    let s = await snapshot(app);
    assert.equal(s.settings.lmSource, "builtin");
    assert.equal(s.settings.checkout, undefined);
    await shot(h, shots, "01-missing-tools");
    pass("from the mounted .dmg with a new HOME: Home names all three missing tools, each with its Install button; LM itself is the built-in one (" + s.settings.builtin!.id + ")");
    await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "dark"; });
    await shot(h, shots, "02-missing-tools-dark");
    await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = "light"; });

    // ---------------------------------------------------------------- opening a folder waits for an agent CLI
    await answerFolderPicker(app, shop);
    await h.getByRole("button", { name: "Open Folder…" }).first().click();
    await h.getByText("shop opens as soon as one of them is installed.").waitFor();
    assert.equal(hostOf(shop), undefined);
    pass("Open Folder without Claude Code or Codex says the folder opens once one is installed, and offers to open it anyway");

    // ---------------------------------------------------------------- an install that fails
    await h.getByRole("button", { name: "Install Claude Code" }).click();
    await h.locator('[data-tool="claude"][data-state="installing"]').waitFor();
    await h.locator('[data-tool="claude"][data-state="failed"]').waitFor({ timeout: 20_000 });
    assert.match((await h.locator('[data-tool="claude"]').textContent())!, /The installer stopped \(exit 6\)\. curl: \(6\) Could not resolve host.*Show Log/);
    await shot(h, shots, "03-install-failed");
    pass("a failed install shows the installer's own last line, Show Log and Try Again");

    // ---------------------------------------------------------------- an install that works opens the folder
    await h.getByRole("button", { name: "Install Codex" }).click();
    await h.locator('[data-tool="codex"][data-state="installing"]').waitFor();
    await shot(h, shots, "04-installing");
    const win = await projectWindow(app);
    await connected(win);
    s = await snapshot(app);
    assert.equal(s.tools!.find(t => t.id === "codex")!.path, join(home, ".local", "bin", "codex"));
    pass("Install Codex runs the (stub) installer; the waiting folder then opens by itself, with its host running");

    const host = hostOf(shop)!;
    const runtime = join(dataDir, "runtime", s.settings.builtin!.id);
    assert.ok(host.command.startsWith(join(runtime, "bin", "bun") + " "), host.command);
    const open = mine().flatMap(p => files(p.pid));
    const checkouts = [repoRoot, dirname(sh("/usr/bin/git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"]).trim())];
    const outside = open.filter(f => checkouts.some(c => f.startsWith(c + "/")) || /\/\.bun\/|\/\.nvm\//.test(f));
    // The app's stdout and stderr go to this test's log.
    assert.deepEqual(outside.filter(f => !f.startsWith(shots)), []);
    pass(`the host runs the app's own Bun and code from ${runtime.replace(home, "~")}; of ${open.length} files its processes hold open, none is in a checkout or another Bun`);

    // ---------------------------------------------------------------- Git, through Apple's installer
    await h.getByRole("heading", { name: "One more tool for your agents" }).waitFor();
    await h.getByRole("button", { name: "Install Git" }).click();
    await h.getByText("Finish the install in Apple's window.").waitFor({ timeout: 10_000 });
    await shot(h, shots, "05-git-waiting");
    await until("Git to be noticed", async () => (await snapshot(app)).tools!.find(t => t.id === "git")!.state === "found", 30_000);
    pass("Install Git waits for Apple's installer and notices when Git is there");

    // ---------------------------------------------------------------- connect an account, get a reply
    await connectAccount(win);
    await shot(win, shots, "06-account");
    pass("Settings › Accounts › Connect: the (stub) Codex account is connected with a device code");
    await ask(win, "What is in this project?", 1);
    await shot(win, shots, "07-reply");
    pass("the orchestrator answers a message with that account, from the project's folder");
    // The setup agent starts by itself as soon as an account is there. A person who looks sees its answer, not a failed turn.
    await win.getByRole("navigation", { name: "Project sessions" }).getByText("Setup", { exact: true }).click();
    await win.getByText(/Hello from the stub Codex account/).or(win.getByText("Turn failed")).first().waitFor({ timeout: 60_000 });
    await shot(win, shots, "08-setup-agent");
    assert.equal(await win.getByText("Turn failed").count(), 0, "the setup agent's first turn failed");
    pass("the setup agent's first turn goes through as well");

    await h.click('[data-view="settings"]');
    await h.getByText("Built-in LM").waitFor();
    await shot(h, shots, "09-settings");
  } finally { await app.close().catch(() => {}); }

  // ---------------------------------------------------------------- the host doesn't need the disk image
  assert.ok(hostOf(shop), "the host keeps running after quit");
  eject(volume);
  await new Promise(r => setTimeout(r, 1000));
  assert.ok(hostOf(shop), "the host keeps running after the disk image is ejected");
  pass("after quitting, the .dmg ejects and the project's host keeps running");
}

async function override() {
  const volume = mount(dmg);
  const bun = join(process.env.HOME ?? "", ".bun", "bin");
  const shop = project("shop");
  mkdirSync(dataDir, { recursive: true });
  // As before the built-in LM: the PATH a checkout needs, and settings.json as those apps wrote it.
  const env = { home, webPort: PORT!, shots, exe: exe(join(volume, "LM.app")), env: cleanMac({ PATH: SYSTEM_PATH }) };
  delete (env.env as Record<string, string | undefined>).LM_DESKTOP_TOOL_PATH;
  const checkoutRun = async (what: string, source: string) => {
    const { app, home: h } = await launch(env);
    try {
      let s = await until("settings", async () => { const x = await snapshot(app); return x.machines ? x : undefined; });
      assert.deepEqual([s.settings.checkout, s.settings.lmSource, s.tools], [repoRoot, source, null]);
      assert.equal(await h.locator(".setup").count(), 0);
      await answerFolderPicker(app, shop);
      await h.getByRole("button", { name: "Open Folder…" }).first().click();
      await connected(await projectWindow(app));
      const host = hostOfCheckout(shop);
      assert.ok(host?.command.startsWith(join(bun, "bun") + " ") || host?.command.startsWith("bun "), host?.command);
      assert.equal(existsSync(join(dataDir, "runtime")), false, "the built-in LM is not even unpacked");
      await h.click('[data-view="settings"]');
      await h.getByRole("button", { name: "Use the Built-in LM" }).waitFor();
      assert.ok((await h.locator('[data-card="lm"]').textContent())!.includes(repoRoot));
      await shot(h, shots, source);
      s = await snapshot(app);
      assert.ok(!s.projects.some(p => p.error));
      pass(`${what}: the host runs ${repoRoot.split("/").at(-1)}'s code with this Mac's Bun, no tool is asked for and nothing is unpacked`);
    } finally { await app.close().catch(() => {}); }
  };
  // The host of a checkout isn't started from the test's folders, so it is found by its port.
  const hostOfCheckout = (dir: string) => sh("/bin/ps", ["-axww", "-o", "pid=,command="]).split("\n").map(l => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter(m => !!m).map(m => ({ pid: m[1]!, command: m[2]! })).find(p => p.command.includes("main.ts serve --agents") && p.command.endsWith("--port " + hostPort(dir)));

  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ lmRoot: repoRoot }));
  await checkoutRun("a checkout chosen in Settings", "settings");
  // An app built from a checkout left no settings.json at all. Its projects' hosts still run from there.
  rmSync(join(dataDir, "settings.json"));
  assert.ok(hostOfCheckout(shop));
  await checkoutRun("a checkout only the old app's build knew", "adopted");
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")), { lmRoot: repoRoot, adopted: true, version: 1 });
  sh(join(repoRoot, "loxomi"), ["agents", "stop"], { cwd: shop, env: { HOME: home, PATH: bun + ":" + SYSTEM_PATH } });
}

/** Drag LM.app to Applications over what is there. Everything in Contents/Resources, the shipped Bun included, then
 *  carries the mark a browser's download has, not yet allowed by anyone: macOS would ask before running any of it.
 *  Only the app's own executables (MacOS, Frameworks), which the person allows once, go without it. */
const installed = join(scratch, "Applications", "LM.app");
const MARK = "com.apple.quarantine";
function install(file: string) {
  const volume = mount(file);
  rmSync(installed, { recursive: true, force: true });
  mkdirSync(join(scratch, "Applications"), { recursive: true });
  sh("/usr/bin/ditto", [join(volume, "LM.app"), installed]);
  eject(volume);
  const resources = join(installed, "Contents", "Resources"), bundle = join(resources, "lm", "bundle.json");
  sh("/usr/bin/xattr", ["-r", "-w", MARK, `0081;${Math.floor(Date.now() / 1000).toString(16)};Safari;`, resources]);
  if (!existsSync(bundle)) return { id: "" };
  assert.match(sh("/usr/bin/xattr", [join(resources, "lm", "bin", "bun")]), /com\.apple\.quarantine/);
  return JSON.parse(readFileSync(bundle, "utf8")) as { id: string };
}
/** The unpacked LM carries no download mark, and nothing runs from inside the app's Resources. */
function unmarked(id: string) {
  const root = join(dataDir, "runtime", id);
  const marked = sh("/usr/bin/xattr", ["-r", root]).split("\n").filter(l => l.endsWith(": " + MARK));
  assert.deepEqual(marked, [], "files of the unpacked LM that still carry the download mark");
  const inside = mine().filter(p => p.command.startsWith(join(installed, "Contents", "Resources") + "/"));
  assert.deepEqual(inside, []);
  return (readdirSync(root, { recursive: true }) as string[]).length;
}
/** What must be the same after an update: the accounts, project list and team files in ~/.loxomi. */
function kept() {
  const lmHome = join(home, ".loxomi");
  return Object.fromEntries((readdirSync(lmHome, { recursive: true }) as string[]).filter(f => /auth\.json$|web\/projects\.json$|factory\.json$/.test(f)).sort().map(f => [f, readFileSync(join(lmHome, f), "utf8")]));
}
/** The first account seen gives a team made before it that account's models, once (cli repickModels). */
const teamSettled = () => until("the new team to take the connected account's models", () =>
  !(readdirSync(join(home, ".loxomi", "agents"), { recursive: true }) as string[]).some(f => f.endsWith("pending-models.json")), 60_000);
const stubCodex = () => sh("/bin/sh", [join(desktop, "test", "fixtures", "installers", "codex.sh")], { env: { HOME: home, PATH: SYSTEM_PATH, LM_STUB_SECONDS: "0", LM_STUB_CODEX: stubProgram } });

/** The real 0.1.0, which needed a checkout and Bun, then this version, then the built-in LM. */
async function from010() {
  const older = process.env.LM_E2E_010_DMG;
  if (!older) throw new Error("Set LM_E2E_010_DMG to the 0.1.0 release's .dmg.");
  const bun = join(process.env.HOME ?? "", ".bun", "bin");
  // 0.1.0 used the Codex on the PATH it was started with.
  const env = { home, webPort: PORT!, shots, exe: exe(installed), env: cleanMac({ PATH: join(home, ".local", "bin") + ":" + SYSTEM_PATH }) };
  const hostAt = (dir: string) => sh("/bin/ps", ["-axww", "-o", "pid=,command="]).split("\n").map(l => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter(m => !!m).map(m => ({ pid: m[1]!, command: m[2]! })).find(p => p.command.includes("main.ts serve --agents") && p.command.endsWith("--port " + hostPort(dir)));
  stubCodex();
  // 0.1.0 found Bun in ~/.bun; this Mac's own stands in for it.
  mkdirSync(join(home, ".bun", "bin"), { recursive: true });
  symlinkSync(join(bun, "bun"), join(home, ".bun", "bin", "bun"));
  const shop = project("shop");

  install(older);
  let run = await launch(env);
  await answerFolderPicker(run.app, repoRoot);
  await run.home.click('[data-view="settings"]');
  await run.home.getByRole("button", { name: "Change…" }).click();
  await run.home.getByText(repoRoot).first().waitFor();
  await run.home.click('[data-view="projects"]');
  await answerFolderPicker(run.app, shop);
  await run.home.getByRole("button", { name: "Open Folder…" }).first().click();
  let win = await projectWindow(run.app);
  await connected(win);
  await connectAccount(win);
  await ask(win, "What is in this project?", 1);
  await teamSettled();
  await run.app.close();
  const before = hostAt(shop)!;
  assert.ok(before.command.includes(repoRoot + "/packages/cli/"), before.command);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")), { lmRoot: repoRoot });
  const data = kept();
  pass("LM 0.1.0, with a checkout chosen in its Settings, opened a project, connected an account and got a reply");

  try {
    const now = install(dmg);
    run = await launch(env);
    let s = await until("settings", async () => { const x = await snapshot(run.app); return x.machines && x.projects.every(p => p.host?.state === "running") ? x : undefined; });
    assert.deepEqual([s.settings.checkout, s.settings.lmSource, s.tools], [repoRoot, "settings", null]);
    assert.equal(hostAt(shop)?.pid, before.pid, "the running host is left alone");
    assert.equal(existsSync(join(dataDir, "runtime")), false);
    await run.home.locator("[data-project]").getByRole("button", { name: "Open", exact: true }).click();
    win = await projectWindow(run.app);
    await connected(win);
    await win.getByText("What is in this project?").first().waitFor({ timeout: 30_000 });
    assert.deepEqual(kept(), data);
    pass(`${version} installed over it still runs that checkout: same host process, conversation, account and project list`);

    await run.home.click('[data-view="settings"]');
    await shot(run.home, shots, "settings-checkout");
    await run.home.getByRole("button", { name: "Use the Built-in LM" }).click();
    await until("the host to move to the built-in LM", () => hostAt(shop)?.command.includes(`/runtime/${now.id}/`), 60_000);
    s = await until("Home to be ready", async () => { const x = await snapshot(run.app); return x.projects.every(p => p.host?.state === "running" && !p.busy && !p.error && !p.outdated) ? x : undefined; });
    assert.deepEqual([s.settings.checkout, s.settings.lmSource], [undefined, "builtin"]);
    await shot(run.home, shots, "settings-builtin");
    await ask(win, "And now?", 2);
    assert.deepEqual(kept(), data);
    const count = unmarked(now.id);
    pass(`Use the Built-in LM moves the idle host to it; the conversation goes on with the same account. The app's copy of LM had the download mark; none of the ${count} unpacked files has it`);
    await run.app.close();
  } finally {
    const host = hostAt(shop);
    if (host?.command.includes(repoRoot + "/")) sh(join(repoRoot, "loxomi"), ["agents", "stop"], { cwd: shop, env: { HOME: home, PATH: bun + ":" + SYSTEM_PATH } });
  }
}

async function update() {
  const older = process.env.LM_E2E_OLDER_DMG;
  if (!older) throw new Error("Set LM_E2E_OLDER_DMG to a .dmg built from an earlier commit.");
  const env = { home, webPort: PORT!, shots, exe: exe(installed), env: cleanMac() };
  stubCodex();
  const shop = project("shop");

  const was = install(older);
  let run = await launch(env);
  await answerFolderPicker(run.app, shop);
  await run.home.getByRole("button", { name: "Open Folder…" }).first().click();
  let win = await projectWindow(run.app);
  await connected(win);
  await connectAccount(win);
  await ask(win, "What is in this project?", 1);
  await teamSettled();
  await run.app.close();
  const before = hostOf(shop)!;
  assert.ok(before.command.includes(`/runtime/${was.id}/`), before.command);
  const data = kept();
  assert.ok(Object.keys(data).some(f => f.endsWith("auth.json")), Object.keys(data).join());
  pass(`the older app (${was.id}) opened a project, connected an account and got a reply; its host still runs after quitting`);

  const now = install(dmg);
  assert.notEqual(now.id, was.id);
  assert.ok(hostOf(shop), "replacing the app leaves the running host alone");
  run = await launch(env);
  await until("the host to move to the new version", () => hostOf(shop)?.command.includes(`/runtime/${now.id}/`), 60_000);
  await until("the old version to be removed", () => readdirSync(join(dataDir, "runtime")).join() === now.id, 30_000);
  assert.notEqual(hostOf(shop)!.pid, before.pid);
  pass(`after replacing LM.app, the idle host moved to the new version (${now.id}) by itself and the old version's files are gone`);
  assert.deepEqual(kept(), data);
  await until("Home to be ready", async () => (await snapshot(run.app)).projects.every(p => p.host?.state === "running" && !p.busy && !p.error && !p.outdated));
  await run.home.locator("[data-project]").getByRole("button", { name: "Open", exact: true }).click();
  win = await projectWindow(run.app);
  await connected(win);
  await win.getByText("What is in this project?").first().waitFor({ timeout: 30_000 });
  await ask(win, "And now?", 2);
  await shot(win, shots, "after-update");
  pass("the project, its conversation, team and account in ~/.loxomi are as before, and the orchestrator answers again without a new sign-in");
  pass(`the app's copy of LM had a browser's download mark; none of the ${unmarked(now.id)} files it runs from has it, and nothing runs from inside the app's Resources`);
  await run.app.close();
}

/** Remote access through a relay on this Mac, from the packaged app alone. */
async function remote() {
  const volume = mount(dmg);
  stubCodex();
  const shop = project("shop");
  // Without --local-only, which the other stages use: it turns the connector off.
  const { app, home: h } = await launch({ home, webPort: PORT!, shots, env: cleanMac({ LM_DESKTOP_HOST_ARGS: "" }), exe: exe(join(volume, "LM.app")) });
  const port = PORT! + 5, relay = `http://127.0.0.1:${port}`;
  try {
    await answerFolderPicker(app, shop);
    await h.getByRole("button", { name: "Open Folder…" }).first().click();
    const win = await projectWindow(app);
    await connected(win);
    const runtime = join(dataDir, "runtime", (await snapshot(app)).settings.builtin!.id);
    await win.getByRole("button", { name: "Settings" }).click();
    const here = win.locator('[data-remote="relay"]');
    await here.getByRole("switch", { name: "Run the relay on this Mac" }).click();
    await here.getByLabel("Public https address").fill("https://lm.example.com");
    await here.getByLabel("Google OAuth client ID").fill("1234567890-fixture.apps.googleusercontent.com");
    await here.getByLabel("Your Google account").fill("owner@example.com");
    await here.getByLabel("Port").fill(String(port));
    await here.getByRole("button", { name: "Start relay" }).click();
    await here.locator('[data-remote="relay-details"]').waitFor({ timeout: 60_000 });
    await win.getByText("Connected to the relay.").first().waitFor({ timeout: 60_000 });
    await shot(win, shots, "remote-on");
    const get = async (path: string) => { const r = await fetch(relay + path, { headers: { host: "lm.example.com" } }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };
    assert.equal((await get("/")).status, 200);
    assert.ok((await get("/app.js")).body.equals(readFileSync(join(runtime, "packages", "remote", "prebuilt", "app.js"))), "the relay serves the page that came with the app");
    const children = () => mine().filter(p => /remote(Relay|Connector)Child/.test(p.command));
    assert.equal(children().length, 2, children().map(p => p.command).join("\n"));
    for (const p of children()) assert.ok(p.command.startsWith(join(runtime, "bin", "bun") + " "), p.command);
    pass("Settings › Remote access › Run the relay on this Mac starts the relay and the connector from the built-in LM; the connector reaches the relay, which serves the app's own page");
    await here.getByRole("switch", { name: "Run the relay on this Mac" }).click();
    await until("the relay and the connector to stop", () => !children().length, 30_000);
    await assert.rejects(fetch(relay + "/healthz"));
    assert.ok(hostOf(shop), "the host keeps running");
    pass("switching it off stops both; the project's host keeps running");
  } catch (e) { await shot(await projectWindow(app), shots, "failed").catch(() => {}); throw e; }
  finally { await app.close().catch(() => {}); }
}

try {
  console.log(`${stage}: scratch ${scratch}, web port ${PORT}, ${dmg}`);
  mkdirSync(home, { recursive: true });
  sh("bun", ["build", "--compile", join(desktop, "test", "fixtures", "codex-stub.ts"), "--outfile", stubProgram]);
  await { fresh, override, update, from010, remote }[stage as "fresh"]();
  console.log(`\n${passed} passed (${stage})`);
} catch (e) { console.error(e); process.exitCode = 1; }
finally {
  // Only processes started from this run's own folders.
  for (const p of mine()) try { process.kill(Number(p.pid), "SIGTERM"); } catch { /* gone */ }
  await new Promise(r => setTimeout(r, 1500));
  for (const at of [...mounts]) try { eject(at); } catch (e) { console.error("still mounted: " + at + " " + (e as Error).message); }
  const left = mine();
  console.log(left.length ? "WARN still running: " + left.map(p => p.pid + " " + p.command).join("\n") : "cleanup: nothing of this run is left running");
  if (process.env.LM_E2E_KEEP !== "1" && !left.length) rmSync(scratch, { recursive: true, force: true });
}
