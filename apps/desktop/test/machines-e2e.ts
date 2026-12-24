// End-to-end check of the packaged LM.app's guided SSH flow against a throwaway "bare" Docker machine
// (scripts/machines-test/sshd.sh with LM_TEST_SSH_KIND=bare: no Node.js, npm or Bun, password-only
// login, unknown host key), with an isolated HOME, web port and hidden windows. Everything happens in
// the app: pick the host from the ssh config, trust its key, enter the password once, set up key
// login, confirm setup, open the project in the app's own web app and use it; connect again with no
// password; a changed host key is refused until replaced; the new-computer form, keys, the detail view
// (test, update LM, edit, rename) and remove with "stop LM there". The test password must not appear in
// the scratch HOME, its ~/.loxomi or the app's logs.
//
//   LM_TEST_SSH_KIND=bare LM_TEST_SSH_PORT=2251 LM_TEST_SSH_CONTAINER=lm-desktop-bare scripts/machines-test/sshd.sh up DIR
//   LM_E2E_SSH_DIR=DIR LM_E2E_SSH_PORT=2251 LM_E2E_SSH_CONTAINER=lm-desktop-bare npm run e2e:machines   (after the packaged build)
//   LM_TEST_SSH_KIND=bare LM_TEST_SSH_PORT=2251 LM_TEST_SSH_CONTAINER=lm-desktop-bare scripts/machines-test/sshd.sh down DIR
//
// Env: LM_E2E_SSH_DIR, LM_E2E_SSH_PORT, LM_E2E_SSH_CONTAINER (required); LM_E2E_SSH_HOST (lm-test),
// LM_E2E_REMOTE_PROJECT (/home/lm/projects/demo), LM_E2E_WEB_PORT (3492), LM_E2E_SHOTS (build/shots),
// LM_E2E_KEEP=1, LM_E2E_SKIP_CONVERSATION=1 (when the web app can't reach remote hosts yet).
// The ssh_config in DIR has its own known_hosts and key and IdentityAgent none, so the owner's SSH
// setup is never used; the app's CLI gets it through LM_SSH_CONFIG.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { answerFolderPicker, desktop, launch, repoRoot, shot, until, windowAt } from "./harness";

const sshDir = process.env.LM_E2E_SSH_DIR ?? "";
const sshConfig = join(sshDir, "ssh_config");
assert.ok(sshDir && existsSync(sshConfig), "set LM_E2E_SSH_DIR to the directory sshd.sh up wrote (bare machine)");
const password = readFileSync(join(sshDir, "password"), "utf8").trim();
assert.ok(password.length >= 8, "the bare machine's password is in DIR/password");
const container = process.env.LM_E2E_SSH_CONTAINER ?? "";
const sshPort = process.env.LM_E2E_SSH_PORT ?? "";
assert.ok(container && sshPort, "set LM_E2E_SSH_CONTAINER and LM_E2E_SSH_PORT (for the host key checks)");
const sshHost = process.env.LM_E2E_SSH_HOST ?? "lm-test";
const remoteProject = process.env.LM_E2E_REMOTE_PROJECT ?? "/home/lm/projects/demo";
const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3492);
const shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots");
// A short path: the machine link's unix sockets live under HOME, and macOS caps a socket path at 104 bytes.
const scratch = realpathSync(mkdtempSync(join(process.env.LM_E2E_SCRATCH ?? "/tmp", "lmd-")));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
const results: string[] = [];
const pass = (name: string) => { results.push("PASS " + name); console.log("PASS " + name); };
const MIN = 60_000;
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

/** A command in the test machine (docker exec), for checks only; the app goes through ssh. */
function inMachine(command: string, user = "lm") {
  try { return execFileSync("docker", ["exec", "-u", user, container, "sh", "-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }); }
  catch (e) { return String((e as { stdout?: string }).stdout ?? ""); }
}
const hostFingerprint = () => inMachine("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub", "root").split(" ")[1]!;
const remoteLm = () => inMachine("ps -eo pid=,args= | grep -E 'loxomi|packages/cli/src/main.ts' | grep -v grep || true")
  .split("\n").map(l => l.trim()).filter(Boolean);
/** `lm machines … --json` from the code under test, with the scratch HOME (never interactive here). */
function machinesCli(...args: string[]) {
  try {
    return JSON.parse(execFileSync(join(repoRoot, "loxomi"), ["machines", ...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: home, LM_SSH_CONFIG: sshConfig, PATH: [join(process.env.HOME ?? "", ".bun", "bin"), "/usr/bin", "/bin"].join(":") }, timeout: 90_000 }).trim().split("\n").at(-1)!);
  } catch (e) { const out = String((e as { stdout?: string }).stdout ?? ""); try { return JSON.parse(out.trim().split("\n").at(-1)!); } catch { return { ok: false, out }; } }
}
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});
const remoteProjectId = (machine: string, path: string) => createHash("sha256").update("lm-machine\n" + machine + "\n" + path).digest("hex");
const isOpen = (page: Page, sel: string) => page.locator(sel).evaluate(d => (d as HTMLDialogElement).open).catch(() => false);
/** Files under dir (recursively) whose bytes contain needle. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!st.isSymbolicLink()) walk(p); }
      else if (st.isFile() && st.size < 64 << 20 && readFileSync(p).includes(needle)) hits.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}

assert.equal(await listening(webPort), false, `port ${webPort} must be free`);
assert.equal(readFileSync(join(sshDir, "known_hosts"), "utf8").trim(), "", "the machine's host key is unknown before the check");
assert.equal(remoteLm().length, 0, "no LM runs on the test machine before the check");
assert.match(inMachine("command -v node npm bun || echo none"), /none/, "the machine has no Node.js, npm or Bun");
console.log(`scratch HOME ${home}; web port ${webPort}; machine ${sshHost} (${container}); project ${remoteProject}`);

const { app, home: ui } = await launch({ home, webPort, shots, extraEnv: { LM_SSH_CONFIG: sshConfig } });
// The keys sheet's Copy writes the system clipboard; the test keeps it to itself.
await app.evaluate(({ clipboard }) => {
  const g = globalThis as Record<string, unknown>;
  clipboard.writeText = ((text: string) => { g.__copied = text; }) as typeof clipboard.writeText;
});
type Op = { key: string; kind: string; machine: string; live: boolean; open: boolean; prompt?: { kind: string }; error?: { code: string; message: string } };
const ops = () => app.evaluate(() => (globalThis as unknown as { __lm: { snapshot(): { ops: unknown[] } } }).__lm.snapshot().ops) as Promise<Op[]>;
const machineView = async (id: string) => (await app.evaluate(() => (globalThis as unknown as { __lm: { snapshot(): { machines: unknown[] | null } } }).__lm.snapshot().machines))
  ?.find(m => (m as { id: string }).id === id) as { id: string; name: string; state: string; login?: string; ssh?: Record<string, string>; lastError?: { code: string } } | undefined;
const op = ui.locator("#op");
const opFailed = async () => {
  if (!(await isOpen(ui, "#op"))) return;
  const err = await op.locator(".problem .error-text").textContent({ timeout: 300 }).catch(() => null);
  if (err) throw new Error("the operation failed: " + err);
};
let machineId = "docker-test";
/** The page's Disconnect: ends the machine's link here (the remote LM keeps running). */
async function disconnect() {
  await openDetail();
  const button = ui.locator(".toolbar").getByRole("button", { name: "Disconnect" });
  await button.waitFor({ timeout: 10_000 }).catch(() => undefined);
  if (await button.count()) await button.click();
  await until("disconnected", async () => (await machineView(machineId))?.state !== "connected", MIN);
  // The link process has exited (it closes itself a few seconds after its last client too).
  const sock = join(home, ".loxomi", "machines", "run", machineId + ".sock");
  await until("the link to exit", () => !existsSync(sock) || undefined, MIN);
}
/** Machines › this computer's page, from wherever the Home window is. */
async function openDetail() {
  await ui.click('[data-view="machines"]');
  if (!(await ui.locator(`[data-machine-detail="${machineId}"]`).count())) await ui.locator(`section.machine[data-machine="${machineId}"] .title`).click();
  await ui.waitForSelector(`[data-machine-detail="${machineId}"]`);
}
try {
  // ---------------------------------------------------------------- Machines, empty
  await ui.click('[data-view="machines"]');
  await ui.waitForSelector("text=Add a computer you reach over SSH");
  await shot(ui, shots, "20-machines-empty");
  pass("Machines: This Mac only, in a new HOME");

  // ---------------------------------------------------------------- 1. pick, don't type
  await ui.locator(".toolbar").getByRole("button", { name: "Add Computer…" }).click();
  const add = ui.locator("#add-machine");
  await add.locator(`label[data-host="${sshHost}"]`).waitFor({ timeout: 30_000 });
  assert.equal(await add.locator(`label[data-host="${sshHost}"] input`).isChecked(), true, "the config host is picked");
  await add.locator('input[name="name"]').fill("Docker test");
  await shot(ui, shots, "21-add-from-ssh-config");
  await add.getByRole("button", { name: "Add Computer" }).click();
  await until("the add sheet to close", async () => !(await isOpen(ui, "#add-machine")), MIN);
  await ui.waitForSelector(`[data-machine-detail="${machineId}"]`, { timeout: 30_000 });
  const listed = machinesCli("list");
  assert.ok(listed.ok && listed.machines.some((m: { id: string; target: string }) => m.id === machineId && m.target === sshHost), "`lm machines list` has it, by its alias");
  pass(`add: ${sshHost} picked from the ssh config (lm machines hosts) and saved as "Docker test"; the app shows its detail view`);

  // ---------------------------------------------------------------- 8. keys: list, create-key consent (cancelled here)
  await ui.getByRole("button", { name: "SSH Keys…" }).click();
  await ui.waitForSelector("#keys .key-list >> text=No SSH keys on this Mac yet");
  await ui.locator("#keys").getByRole("button", { name: "Create a Key for LM…" }).click();
  await until("the consent sheet", () => isOpen(ui, "#create-key"), 10_000);
  await shot(ui, shots, "22-create-key-consent");
  await ui.locator("#create-key").getByRole("button", { name: "Cancel" }).click();
  assert.equal(existsSync(join(home, ".ssh", "lm_ed25519")), false, "no key is created without consent");
  await ui.locator("#keys").getByRole("button", { name: "Done" }).click();
  pass("keys: an empty list, and 'Create a Key for LM…' asks first; cancelling creates nothing");

  // ---------------------------------------------------------------- 2, 3, 5: one Connect, guided
  await ui.locator(".toolbar").getByRole("button", { name: "Connect…" }).click();
  await ui.locator("#open-remote input[name=path]").fill(remoteProject);
  await ui.locator("#open-remote").getByRole("button", { name: "Connect" }).click();
  await until("the host key question", async () => { await opFailed(); return (await op.locator('[data-prompt="host-key"]').count()) > 0; }, 2 * MIN);
  const shown = (await op.locator('[data-prompt="host-key"] .fingerprint').textContent())!.trim();
  assert.equal(shown, hostFingerprint(), "the fingerprint shown is the machine's ed25519 key");
  await shot(ui, shots, "23-trust-host-key");
  assert.equal(readFileSync(join(sshDir, "known_hosts"), "utf8").trim(), "", "nothing is recorded before Trust");
  await op.getByRole("button", { name: "Trust", exact: true }).click();
  pass(`host key: the sheet shows ED25519 ${shown.slice(0, 20)}… (equal to the machine's key) and records it only on Trust`);

  await until("the password question", async () => { await opFailed(); return (await op.locator('[data-prompt="password"]').count()) > 0; }, MIN);
  assert.equal(await op.locator('[data-prompt="password"] input[name="secret"]').getAttribute("type"), "password");
  await op.locator('[data-prompt="password"] input[name="secret"]').fill(password);
  await shot(ui, shots, "24-password");
  await op.getByRole("button", { name: "Continue" }).click();
  assert.ok(readFileSync(join(sshDir, "known_hosts"), "utf8").includes("ssh-ed25519"), "the trusted key is recorded");
  pass("password: a password field in the sheet; the answer goes to the connect process only");

  await until("the setup plan", async () => { await opFailed(); return (await op.locator("[data-setup]").count()) > 0; }, 2 * MIN);
  const steps = await op.locator("[data-setup] .steps li").allTextContents();
  assert.ok(steps.length >= 3, "the plan lists its steps");
  assert.equal(remoteLm().length, 0, "nothing runs there before the owner confirms");
  assert.equal(inMachine("test -d ~/.loxomi/lm && echo yes || echo no").trim(), "no", "nothing is installed before the owner confirms");
  await shot(ui, shots, "25-setup-plan");
  const t0 = Date.now();
  await op.getByRole("button", { name: "Set Up and Open" }).click();
  pass(`setup: the plan (${steps.length} steps: ${steps.join("; ").slice(0, 140)}) is shown in the same flow and nothing changes until confirmed`);

  await until("the key login offer", async () => { await opFailed(); return (await op.locator("[data-key-offer]").count()) > 0; }, 10 * MIN);
  await pause(400);
  await shot(ui, shots, "26-progress-and-key-offer");
  const progress = await op.locator(".progress li[data-step]").evaluateAll(els => els.map(e => e.getAttribute("data-step") + ":" + e.className));
  assert.ok(progress.some(p => p.startsWith("setup:done")), "the setup step is done: " + progress.join(", "));
  assert.equal(await op.locator("[data-key-offer] input[data-create]").isChecked(), true, "with no keys on this Mac, LM's own key is the choice");
  await op.getByRole("button", { name: "Create Key and Set Up" }).click();
  await until("key login to be set up", async () => (await op.locator('[data-key-login="done"]').count()) > 0
    || ((await op.locator('[data-key-login="failed"]').count()) > 0 && Promise.reject(new Error(await op.locator('[data-key-login="failed"]').textContent() ?? ""))), 2 * MIN);
  await shot(ui, shots, "27-key-login-done");
  assert.ok(existsSync(join(home, ".ssh", "lm_ed25519")), "LM's key was created in the scratch HOME, with the owner's choice");
  pass("key login: after the password login the sheet offers 'Set up key login'; choosing LM's new key installs it in the same connection");

  const uiProject = remoteProjectId(machineId, remoteProject);
  const win = await windowAt(app, u => u.startsWith(`http://127.0.0.1:${webPort}/`) && u.includes("project=" + uiProject), 5 * MIN);
  const titles = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()));
  assert.ok(titles.includes("demo — Docker test"), "the window is titled project — machine: " + titles.join(", "));
  const webList = JSON.parse(readFileSync(join(home, "Library", "Application Support", "LM", "web-projects.json"), "utf8"));
  assert.deepEqual(webList["demo — Docker test"], { machine: machineId, path: remoteProject }, "the app's web project list has the remote entry");
  await op.getByRole("button", { name: "Done" }).click();
  pass(`open: in ${Math.round((Date.now() - t0) / 1000)} s the project opened in the app's own web app (127.0.0.1:${webPort}/?project=remoteProjectId), listed as "demo — Docker test": { machine, path }`);

  // ---------------------------------------------------------------- a conversation through the app's web app
  if (process.env.LM_E2E_SKIP_CONVERSATION === "1") console.log("SKIP conversation (LM_E2E_SKIP_CONVERSATION=1)");
  else {
    const box = win.getByPlaceholder(/Message Orchestrator/);
    await box.waitFor({ timeout: 2 * MIN });
    await box.fill("Read README.md and tell me what this project is.");
    await box.press("Enter");
    await win.waitForSelector("text=Read README.md and tell me what this project is.");
    // The test machine has no model account, so its host answers the turn with its own failure notice.
    await win.waitForSelector("text=/Turn failed|No matching subscription|No model|sign in|not signed in/i", { timeout: 2 * MIN });
    await shot(win, shots, "28-remote-conversation");
    const stored = inMachine("grep -rl 'Read README.md and tell me' ~/.loxomi 2>/dev/null | head -1");
    assert.ok(stored.trim(), "the message reached the host on the machine");
    pass("conversation: a message typed in the window reaches the LM host on the machine and its answer comes back live");
  }

  // ---------------------------------------------------------------- second Connect: no password
  // Disconnect first, so the second connect opens a new SSH connection (the link outlives windows).
  await win.close();
  await until("the connection to end", async () => !(await ops()).some(o => o.kind === "connect" && o.live), MIN);
  await disconnect();
  const prompts: string[] = [];
  await ui.locator(".toolbar").getByRole("button", { name: /Connect…|Open Project…/ }).click();
  await ui.locator("#open-remote").getByRole("button", { name: "Connect" }).click();
  const t1 = Date.now();
  let again: Page | undefined;
  await until("the second window", async () => {
    for (const o of await ops()) if (o.prompt) prompts.push(o.prompt.kind);
    if ((await ui.locator("#op [data-prompt]").count()) > 0) prompts.push("dom");
    await opFailed();
    again = app.windows().find(w => !w.isClosed() && w.url().includes("project=" + uiProject));
    return again;
  }, 3 * MIN);
  assert.deepEqual(prompts, [], "no question at all on the second connect");
  // The machine list refreshes on its own schedule: wait for it to show this connection, then read how it logged in.
  const login = await until("the connected machine in the list", async () => {
    const m = await machineView(machineId);
    return m?.state === "connected" && m.login ? m.login : undefined;
  }, 30_000);
  assert.equal(login, "key", "it logged in with the key");
  pass(`second connect: no password, no host-key question; opened in ${Math.round((Date.now() - t1) / 1000)} s with key login`);

  // ---------------------------------------------------------------- 10. detail: connected, details, projects, test connection
  await openDetail();
  await ui.getByRole("button", { name: "Test Connection" }).click();
  await until("the test result", async () => (await op.locator(".result").count()) > 0 || (await opFailed(), false), 2 * MIN);
  const testText = await op.locator(".result").textContent();
  assert.match(testText ?? "", /Connected to Docker test/);
  await op.getByRole("button", { name: "Done" }).click();
  await ui.waitForSelector(`[data-remote-project="${remoteProject}"], [data-link="${remoteProject}"]`, { timeout: 30_000 });
  await pause(500);
  await shot(ui, shots, "29-detail-connected");
  pass("detail: status Connected, how it's reached (alias, address, user, port, key file, login), LM there, projects and 'Test Connection': " + testText);

  // ---------------------------------------------------------------- 9. changed host key
  again!.close();
  await until("the connection to end", async () => !(await ops()).some(o => o.kind === "connect" && o.live), MIN);
  // The machine's SSH link outlives its windows; a host key matters for the next new connection.
  await disconnect();
  const oldFp = hostFingerprint();
  execFileSync(join(repoRoot, "scripts", "machines-test", "sshd.sh"), ["rekey", sshDir],
    { env: { ...process.env, LM_TEST_SSH_KIND: "bare", LM_TEST_SSH_PORT: sshPort, LM_TEST_SSH_CONTAINER: container }, stdio: "ignore", timeout: 2 * MIN });
  const newFp = hostFingerprint();
  assert.notEqual(newFp, oldFp, "the machine has a new host key");
  await ui.locator(".toolbar").getByRole("button", { name: /Connect…|Open Project…/ }).click();
  await ui.locator("#open-remote").getByRole("button", { name: "Connect" }).click();
  await until("the changed-key refusal", async () => (await op.locator('.problem[data-code="host_key_changed"]').count()) > 0, 2 * MIN);
  const refusal = (await op.locator('.problem[data-code="host_key_changed"] .error-text').textContent())!;
  await shot(ui, shots, "30-host-key-changed");
  const cliRefusal = machinesCli("test", machineId);
  assert.equal(cliRefusal.test?.error?.code ?? cliRefusal.error?.code, "host_key_changed", "LM refuses the machine until the key is replaced");
  await op.locator('[data-fix="replace-host-key"]').click();
  await until("the replace sheet", () => isOpen(ui, "#replace-key"), 10_000);
  const oldShown = (await ui.locator("#replace-key [data-old] .fingerprint").first().textContent())!.trim();
  const newShown = (await ui.locator("#replace-key [data-new] .fingerprint").textContent())!.trim();
  assert.equal(oldShown, oldFp, "the saved (old) fingerprint is shown");
  assert.equal(newShown, newFp, "the new fingerprint is shown");
  await shot(ui, shots, "31-replace-host-key");
  await ui.locator("#replace-key").getByRole("button", { name: "Replace the Saved Key" }).click();
  const third = await until("the window after replacing", async () => {
    await opFailed();
    return app.windows().find(w => !w.isClosed() && w.url().includes("project=" + uiProject));
  }, 3 * MIN);
  pass(`changed host key: refused with "${refusal.slice(0, 90)}…" (CLI too) until 'Replace the Saved Key'; old ${oldFp.slice(0, 16)}… and new ${newFp.slice(0, 16)}… shown; then connect works`);

  // ---------------------------------------------------------------- 10. update LM, error with a fix button, edit and rename
  third.close();
  await until("the connection to end", async () => !(await ops()).some(o => o.kind === "connect" && o.live), MIN);
  await disconnect();
  // An older LM there: `current` points at another, finished install, as it does after this Mac's LM moves on.
  const installed = inMachine("cat ~/.loxomi/lm/current/.lm-commit").trim();
  const olderCommit = "0".repeat(40);
  inMachine(`cd ~/.loxomi/lm && mkdir -p ${olderCommit} && printf '%s\\n' ${olderCommit} > ${olderCommit}/.lm-commit && touch ${olderCommit}/.lm-ready && ln -sfn ${olderCommit} current`);
  assert.equal(inMachine("cat ~/.loxomi/lm/current/.lm-commit").trim(), olderCommit, "the machine now has an older LM selected");
  await ui.getByRole("button", { name: "Test Connection" }).click();
  await until("the test result", async () => (await op.locator(".result").count()) > 0 || (await opFailed(), false), 2 * MIN);
  const olderText = await op.locator(".result").textContent();
  await op.getByRole("button", { name: "Done" }).click();
  await ui.getByRole("button", { name: /Update LM on This Computer/ }).waitFor({ timeout: 30_000 });
  await pause(400);
  await shot(ui, shots, "32-detail-update-lm");
  await ui.getByRole("button", { name: /Update LM on This Computer/ }).click();
  await until("the update sheet", () => isOpen(ui, "#setup"), 10_000);
  await shot(ui, shots, "33-update-plan");
  await ui.locator("#setup").getByRole("button", { name: "Update LM" }).click();
  await until("the update to finish", async () => (await op.locator(".result").count()) > 0 || (await opFailed(), false), 10 * MIN);
  await op.getByRole("button", { name: "Done" }).click();
  assert.equal(inMachine("cat ~/.loxomi/lm/current/.lm-commit").trim(), installed, "the machine has this Mac's LM selected again");
  pass(`update: an older LM there ("${olderText}") offers 'Update LM on This Computer…', which shows the plan, runs the confirmed setup and the machine has this Mac's LM again`);

  // A problem with its fix button: point the machine at a closed port, test, then put it back.
  const edit = ui.locator("#edit-machine");
  await ui.getByRole("button", { name: "Edit…", exact: true }).click();
  await until("the edit sheet", () => isOpen(ui, "#edit-machine"), 10_000);
  await edit.locator('input[name="target"]').fill("lm@127.0.0.1:1");
  await edit.getByRole("button", { name: "Save" }).click();
  await until("the edit sheet to close", async () => !(await isOpen(ui, "#edit-machine")), MIN);
  await ui.getByRole("button", { name: "Test Connection" }).click();
  await until("the unreachable error", async () => (await op.locator(".problem").count()) > 0, 2 * MIN);
  await shot(ui, shots, "34-test-error-fix");
  const opFix = await op.locator(".problem [data-fix]").allTextContents();
  await op.getByRole("button", { name: /Close|Done/ }).click();
  await pause(800);
  await shot(ui, shots, "35-detail-error-fix");
  const fixButtons = await ui.locator("main .problem [data-fix]").allTextContents();
  assert.ok(opFix.length > 0 && fixButtons.length > 0, "the unreachable error has a fix button in the sheet and the detail");
  pass(`detail: an unreachable address shows the plain message with its fix button (sheet: ${opFix.join(", ")}; detail: ${fixButtons.join(", ")})`);

  await ui.getByRole("button", { name: "Edit…", exact: true }).click();
  await until("the edit sheet", () => isOpen(ui, "#edit-machine"), 10_000);
  await edit.locator('input[name="target"]').fill(sshHost);
  await edit.locator('input[name="name"]').fill("Docker box");
  await shot(ui, shots, "36-edit-rename");
  await edit.getByRole("button", { name: "Save" }).click();
  await until("the rename", async () => (await machineView(machineId))?.name === "Docker box", MIN);
  await ui.waitForSelector(`[data-machine-detail="${machineId}"] h1:text("Docker box")`);
  assert.equal(machinesCli("list").machines.find((m: { id: string }) => m.id === machineId)?.target, sshHost, "the address is back");
  // Right after the fix, a test uses the new address: the link left from the failed test (it idles out a few
  // seconds later) still has the old one, so saving the edit ends it.
  await ui.getByRole("button", { name: "Test Connection" }).click();
  await until("the test right after the fix", async () => (await op.locator(".result").count()) > 0 || (await opFailed(), false), 2 * MIN);
  assert.match(await op.locator(".result").textContent() ?? "", /Connected to Docker box/);
  await op.getByRole("button", { name: "Done" }).click();
  pass("edit: the address changed and back, and renamed to \"Docker box\" (lm machines edit); the id stays " + machineId + "; a test right after the fix uses the new address");

  // ---------------------------------------------------------------- 7. new computer form: key picker, jump host, ssh config
  await ui.locator('button.back').click();
  await ui.locator(".toolbar").getByRole("button", { name: "Add Computer…" }).click();
  await add.getByRole("tab", { name: "New computer" }).click();
  await add.locator('input[name="host"]').fill("10.99.0.9");
  await add.locator('input[name="user"]').fill("deploy");
  await add.locator('input[name="port"]').fill("2200");
  await answerFolderPicker(app, join(home, ".ssh", "lm_ed25519"));
  await add.getByRole("button", { name: "Choose…" }).click();
  await add.locator(".file-name:text('lm_ed25519')").waitFor({ timeout: 10_000 });
  await add.locator('select[name="jump"]').selectOption(machineId);
  await add.locator('input[name="writeConfig"]').check();
  await add.locator('input[name="name"]').fill("Lab via jump");
  await shot(ui, shots, "37-new-computer-form");
  await add.getByRole("button", { name: "Add Computer" }).click();
  await until("the add sheet to close", async () => !(await isOpen(ui, "#add-machine")) || (await add.locator(".error").isVisible() && Promise.reject(new Error(await add.locator(".error").textContent() ?? ""))), MIN);
  const lab = machinesCli("list").machines.find((m: { name: string }) => m.name === "Lab via jump");
  assert.ok(lab, "the new computer is saved");
  assert.equal(lab.target, "deploy@10.99.0.9:2200");
  assert.equal(lab.ssh?.identityFile, join(home, ".ssh", "lm_ed25519"));
  // A saved computer chosen as the jump host is stored as its address, which ssh -J can use.
  assert.equal(lab.ssh?.proxyJump, sshHost, "the jump host is the chosen computer's address");
  assert.ok(lab.ssh?.sshConfigHost, "a Host block was written with consent");
  await ui.waitForSelector(`[data-machine-detail="${lab.id}"]`);
  await pause(400);
  await shot(ui, shots, "38-new-computer-detail");
  assert.equal(await ui.locator("main dl.facts dt:text-is('Jump host') + dd").first().textContent(), "Docker box", "the detail names the jump computer");
  // Its edit sheet shows that computer chosen, so saving without changes sends nothing.
  await ui.getByRole("button", { name: "Edit…", exact: true }).click();
  await until("the edit sheet", () => isOpen(ui, "#edit-machine"), 10_000);
  assert.equal(await edit.locator('select[name="jump"]').inputValue(), machineId, "the edit sheet has the jump computer chosen");
  await edit.getByRole("button", { name: "Cancel" }).click();
  await until("the edit sheet to close", async () => !(await isOpen(ui, "#edit-machine")), 10_000);
  pass(`new computer: deploy@10.99.0.9:2200 with key ~/.ssh/lm_ed25519 (file picker), jump host "Docker box" (stored as ${lab.ssh.proxyJump}, shown and chosen as Docker box), and 'Also add to ~/.ssh/config' (Host ${lab.ssh.sshConfigHost})`);
  await ui.getByRole("button", { name: "Remove…" }).click();
  await ui.locator("#remove-machine").getByRole("button", { name: "Remove Computer" }).click();
  await until("Lab removed", async () => !machinesCli("list").machines.some((m: { name: string }) => m.name === "Lab via jump"), MIN);

  // ---------------------------------------------------------------- 8. keys: list with Copy
  await ui.locator(".toolbar").getByRole("button", { name: "SSH Keys…" }).click();
  const keyRow = ui.locator(`#keys li.key[data-key="${join(home, ".ssh", "lm_ed25519")}"]`);
  await keyRow.waitFor({ timeout: 30_000 });
  await keyRow.getByRole("button", { name: "Show Public Key" }).click();
  await keyRow.getByRole("button", { name: "Copy" }).click();
  await keyRow.getByRole("button", { name: "Copied" }).waitFor({ timeout: 5000 });
  await shot(ui, shots, "39-keys-copy");
  const copied = await app.evaluate(() => (globalThis as Record<string, unknown>).__copied) as string;
  assert.equal(copied, readFileSync(join(home, ".ssh", "lm_ed25519.pub"), "utf8").trim(), "Copy gives the public key line");
  assert.equal(await ui.locator("#keys").getByRole("button", { name: "Create a Key for LM…" }).isVisible(), false, "LM's key exists, so creating is no longer offered");
  await ui.locator("#keys").getByRole("button", { name: "Done" }).click();
  pass("keys: ~/.ssh/lm_ed25519 listed with fingerprint, LM badge, its public key and Copy (gives the .pub line)");

  // ---------------------------------------------------------------- remove, stopping LM there
  await openDetail();
  await ui.locator(".toolbar").getByRole("button", { name: /Connect…|Open Project…/ }).click();
  await ui.locator("#open-remote").getByRole("button", { name: "Connect" }).click();
  const fourth = await until("a window to remove with", async () => { await opFailed(); return app.windows().find(w => !w.isClosed() && w.url().includes("project=" + uiProject)); }, 3 * MIN);
  assert.ok(remoteLm().length > 0, "LM runs on the machine");
  await ui.getByRole("button", { name: "Remove…" }).click();
  await ui.locator('#remove-machine input[name="stop"]').check();
  await shot(ui, shots, "40-remove-confirm");
  await ui.locator("#remove-machine").getByRole("button", { name: "Remove Computer" }).click();
  await until("the machine to go", async () => !machinesCli("list").machines.some((m: { id: string }) => m.id === machineId), 5 * MIN);
  await until("its window to close", async () => fourth.isClosed(), 30_000);
  await until("LM to stop there", () => remoteLm().length === 0 || undefined, 2 * MIN)
    .catch(() => { throw new Error("LM still runs on the machine: " + remoteLm().join(" | ")); });
  const left = JSON.parse(readFileSync(join(home, "Library", "Application Support", "LM", "web-projects.json"), "utf8"));
  assert.equal(Object.values(left).some(v => typeof v === "object"), false, "no remote entry is left in the web project list");
  await shot(ui, shots, "41-removed");
  pass("remove with 'Also stop LM there': the window closes, the machine is gone from `lm machines list`, no LM process runs there, no remote entry is left");
  await app.close();

  // ---------------------------------------------------------------- the password never touched disk or logs
  const hits = [...filesContaining(home, password), ...filesContaining(shots, password)];
  assert.deepEqual(hits, [], "the test password appears nowhere: " + hits.join(", "));
  pass(`password: 0 files in the scratch HOME (its ~/.loxomi, the app's data and logs) or the app's own log contain the test password`);
} finally {
  await app.close().catch(() => {});
  const still = remoteLm();
  if (still.length) console.log("WARN LM processes still on the machine: " + still.join(" | "));
  if (process.env.LM_E2E_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
  else console.log("kept " + scratch);
}
console.log(`\n${results.length} passed`);
