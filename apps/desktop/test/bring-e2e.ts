// End-to-end check of "Bring your agents" in LM.app (tasks 981 and 993). Two built LM.apps, each under a temporary HOME with its own data
// folder: a teammate's, who joins with a code and brings agents, and the owner's, whose host, relay and connector are the ones of
// packages/cli/test/fixtures/bringStack.ts. The sessions are invented. Stand-ins: Google, Claude's sign-in, the macOS Keychain,
// the owner's agents and the teammate's Claude Code. It is signed out in Terminal, so they sign in with Claude on the screen of the study.
// Test windows never show, no browser opens, and nothing outside 127.0.0.1 is asked.
//
//   npm run e2e:bring       (after `bun scripts/build.ts --release`)
//
// Env: LM_E2E_WEB_PORT (3611, and the next one), LM_E2E_SHOTS (build/shots-bring), LM_E2E_CLAUDE=terminal (Claude Code has its own sign-in).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ElectronApplication, Page } from "playwright-core";
import { answerFolderPicker, desktop, keychainStandIn, launch, repoRoot, shot, until, windowAt } from "./harness";

const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3611), shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots-bring");
const terminal = process.env.LM_E2E_CLAUDE === "terminal", started = Date.now();
let passed = 0;
const pass = (text: string) => { passed++; console.log(`PASS ${text}  [${((Date.now() - started) / 1000).toFixed(0)} s]`); };
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});
for (const p of [webPort, webPort + 1]) assert.equal(await listening(p), false, `port ${p} must be free`);

type Stack = { mate: { root: string; home: string; path: string; checkout: string }; google: string; invite: string; owner: { base: string; token: string; cwd: string; home: string } };
type State = { agents: string[]; card: { id: number; action: string } | null };
const stack = spawn(join(process.env.HOME ?? "", ".bun", "bin", "bun"), [join(repoRoot, "packages/cli/test/bring-stack-run.ts"), "--slow=1500", ...(terminal ? [] : ["--signed-out"])], { stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: stack.stdout })[Symbol.asyncIterator]();
const next = async <T>() => { const l = await lines.next(); if (l.done) throw new Error("the owner's side ended"); return JSON.parse(l.value) as T; };
const tell = <T = object>(command: string) => { stack.stdin.write(command + "\n"); return next<T>(); };
const s = await next<Stack>(), state = () => tell<State>("state");
const home = realpathSync(s.mate.home), ownerHome = realpathSync(s.owner.home), ownerCwd = realpathSync(s.owner.cwd);

const env = (HOME: string, port: number, more: Record<string, string> = {}): Record<string, string> => ({ HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", SHELL: "/bin/zsh",
  LM_DESKTOP_TEST: "1", LM_DESKTOP_PORT: String(port), LM_DESKTOP_HOST_ARGS: "--local-only", LM_DESKTOP_TOOL_PATH: s.mate.path, ...more });
const mate = { home, webPort, shots, env: env(home, webPort, { LM_TEAMS_GOOGLE: s.google, LM_TEAMS_SECURITY: keychainStandIn(s.mate.root) }) };
/** The teammate's LM.app. Its `lm` gets the stand-ins for Claude's sign-in and the Keychain before any window asks it for something. */
async function launchMate() {
  const file = join(home, "Library", "Application Support", "LM", "lm-command.json");
  rmSync(file, { force: true });
  const l = await launch(mate), own = await until("LM.app's own command", () => existsSync(file) && JSON.parse(readFileSync(file, "utf8")) as { command: string }, 30_000);
  assert.ok(own.command.startsWith(join(home, "Library", "Application Support", "LM", "runtime") + "/"), "the lm that this LM.app brings: " + own.command);
  writeFileSync(file, JSON.stringify({ ...own, ...await tell("lm " + own.command) }), { mode: 0o600 });
  return l;
}
/** Hosts that anything started in the teammate's home. */
const hosts = () => execFileSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 32 << 20 }).split("\n").filter(c => c.includes("serve --agents") && c.includes(s.mate.root));
/** The study's own files on the teammate's computer: the step, and how many sessions the running study has opened. */
const study = () => {
  const dir = join(home, ".loxomi", "bring"), [key] = existsSync(dir) ? readdirSync(dir) : [];
  const file = <T>(name: string) => { try { return JSON.parse(readFileSync(join(dir, key!, name), "utf8")) as T; } catch { return undefined; } };
  return { step: file<{ step: string }>("state.json")?.step, phase: file<{ phase: string }>("run.json")?.phase, read: file<{ read?: number }>("run.json")?.read ?? 0 };
};

let app: ElectronApplication | undefined, owner: ElectronApplication | undefined;
const size = (a: ElectronApplication, page: Page, width: number, height: number) => a.evaluate(({ BrowserWindow }, o) => {
  BrowserWindow.getAllWindows().find(w => w.webContents.getURL().split("#")[0] === o.url)!.setSize(o.width, o.height);
}, { url: page.url().split("#")[0]!, width, height });
/** The screen as it opens, and in the narrowest window that LM.app allows. */
async function shoot(a: ElectronApplication, page: Page, name: string) {
  for (const [w, h, n] of [[1320, 860, name], [720, 480, name + "-narrow"]] as const) {
    await size(a, page, w, h);
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, n + ": nothing is cut off at the side");
    await shot(page, shots, n);
  }
  await size(a, page, 1320, 860);
}
const links = () => app!.evaluate(() => (globalThis as unknown as { __lm: { links(): string[] } }).__lm.links());
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
const at = (page: Page, step: string, timeout = 30_000) => page.locator(`[data-step=${step}]`).waitFor({ timeout });
const project = (id: string) => (u: string) => new URL(u).searchParams.get("project") === id;

try {
  // ---------------------------------------------------------------- 1. joined, and the choice
  let h: Page;
  ({ app, home: h } = await launchMate());
  await h.getByRole("button", { name: "Join a Team…" }).first().click();
  let win = await windowAt(app, u => new URL(u).pathname === "/join");
  await win.getByLabel("Code from the owner").fill(s.invite);
  await button(win, "Continue").click();
  const google = win.getByRole("link", { name: /Sign in with Google/ });
  await google.waitFor({ timeout: 20_000 });
  await google.click();
  assert.match(await (await fetch(await until("the browser", async () => (await links())[0], 10_000))).text(), /LM/);
  await button(win, "Just join").waitFor({ timeout: 20_000 });
  await shoot(app, win, "1-joined");
  const people = () => fetch(s.owner.base + "/factories", { headers: { authorization: "Bearer " + s.owner.token } }).then(r => r.json());
  assert.ok(await people());
  pass("1. joining with the code offers Just join and Bring your agents");

  // ---------------------------------------------------------------- 2. before the study
  await button(win, "Bring your agents").click();
  await at(win, "start");
  await button(win, "Start").waitFor({ timeout: 20_000 });
  if (terminal) await win.getByText("greta@example.invalid").waitFor();
  else {
    await win.getByText("Claude Code: sign in here.").waitFor();
    assert.equal(await button(win, "Start").isDisabled(), true, "Start waits for an account");
    await shoot(app, win, "2a-signed-out");
    await button(win, "Sign in with Claude").click();
    const dialog = win.getByRole("dialog");
    await dialog.getByLabel("Name").fill("Greta Max");
    await button(win, "Start sign-in").click();
    await dialog.getByRole("link", { name: "Open Claude sign-in" }).click({ timeout: 30_000 });
    const url = await until("the browser with Claude's page", async () => (await links()).find(u => new URL(u).hostname === "claude.com"), 10_000);
    await shoot(app, win, "2b-signing-in");
    const { back } = await tell<{ back: string }>("claude greta@home.example " + url);
    assert.match(await (await fetch(back)).text(), /Signed in to Claude/);
    await dialog.waitFor({ state: "hidden", timeout: 15_000 });
    await win.getByRole("radio", { name: /Claude Code.*Greta Max/, checked: true }).waitFor({ timeout: 20_000 });
    pass("2a. signed out in Terminal: they sign in with Claude on this screen, the browser comes back by itself, and that account is chosen");
  }
  assert.ok((await win.locator("[data-step=start]").textContent())!.includes("They stay on this Mac."));
  await win.getByLabel(/What should it focus on/).fill("My forms and imports. Leave out my experiments.");
  await shoot(app, win, "2-start");
  pass("2. the folder LM found, the person's own account, a field for instructions, and what is read");

  // ---------------------------------------------------------------- 3. the study, with LM closed in the middle
  await button(win, "Start").click();
  await at(win, "studying");
  await until("the first sessions", () => study().read >= 1, 20_000);
  await win.waitForTimeout(2200);
  await shoot(app, win, "3-studying");
  await app.close();
  const before = study();
  assert.deepEqual([before.step, before.phase], ["studying", "read"], "LM.app closed in the middle of the study");
  await until("the study to go on without LM.app", () => study().read > before.read || study().phase === "done", 20_000);
  ({ app, home: h } = await launchMate());
  await h.getByRole("button", { name: "Open Shop" }).click();
  const id = (await until("the team's window", () => app!.windows().map(w => new URL(w.url()).searchParams.get("project")).find(Boolean), 30_000))!;
  win = await windowAt(app, project(id));
  const teammates = async () => {
    await button(win, "Settings").click();
    await win.getByRole("tab", { name: "Teammates" }).click();
  };
  await teammates();
  await win.getByText("Agents from your work are ready for you to look at.").waitFor({ timeout: 60_000 });
  await shoot(app, win, "3b-ready");
  await win.getByRole("region", { name: "Your agents" }).getByRole("button", { name: "Open" }).click();
  pass("3. LM.app was closed during the study: it went on, and Settings › Teammates opens its result");

  // ---------------------------------------------------------------- 4. the result
  await at(win, "review");
  const card = (name: string) => win.getByRole("listitem").filter({ has: win.getByRole("heading", { name, exact: true }) });
  assert.equal(await card("Form accessibility").count(), 1);
  assert.ok((await card("Release notes").textContent())!.includes("Your agent"));
  await shoot(app, win, "4-result");
  await card("Price import").getByRole("button", { name: "Read or edit" }).click();
  const sheet = win.locator("[data-slot=sheet-content]");
  await sheet.getByLabel("What it does").fill("Keeps the nightly price import complete, and stops it when a price can't be read or is missing.");
  await shoot(app, win, "4b-edit");
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.waitFor({ state: "hidden" });
  await card("Form accessibility").getByRole("button", { name: "Ask for a change" }).click();
  await card("Form accessibility").getByLabel(/What should be different/).fill("It should read the changelog first.");
  await card("Form accessibility").getByRole("button", { name: "Send to the setup agent" }).click();
  await win.getByText("It reads the changelog first now.").waitFor({ timeout: 40_000 });
  // One agent and one skill that Greta had before.
  await win.getByRole("switch", { name: "Bring Release notes" }).click();
  await win.getByRole("switch", { name: /Bring Label check/ }).click();
  await win.getByText(/4 of \d selected/).waitFor();
  await shoot(app, win, "4c-changed");
  pass("4. a card for each agent, own ones marked: read, edited, changed by the setup agent, chosen");

  // ---------------------------------------------------------------- 5. what leaves the computer
  await button(win, "Bring these agents to the factory").click();
  const dialog = win.getByRole("dialog");
  await dialog.getByText("Your past sessions stay here").waitFor({ timeout: 20_000 });
  assert.equal(await dialog.getByRole("list", { name: "Agents that are sent" }).getByRole("listitem").count(), 4);
  await dialog.getByRole("button", { name: /Price import/ }).click();
  await shoot(app, win, "5-send");
  assert.deepEqual((await state()).card, null, "nothing was sent before the click");
  const team = (await state()).agents;
  await tell("offline");
  await dialog.getByRole("button", { name: "Bring these agents to the factory" }).click();
  await dialog.getByText(/Your agents are kept on this Mac/).waitFor({ timeout: 30_000 });
  await tell("online");
  await until("the owner's Mac to be back", async () => {
    // The button goes away the moment the agents are sent.
    await dialog.getByRole("button", { name: "Try again" }).click({ timeout: 500 }).catch(() => {});
    return await win.locator("[data-step=sent]").count() > 0;
  }, 30_000);
  pass("5. the four chosen agents are shown word for word, and only then sent; with the owner's Mac away nothing was lost");

  // ---------------------------------------------------------------- 6. waiting for the owner, whose LM.app has the card
  await shoot(app, win, "6-sent");
  await win.getByText(/has one yes or no to give/).waitFor({ timeout: 30_000 });
  await shoot(app, win, "6b-waiting");
  assert.deepEqual((await state()).agents, team, "nothing is active before the yes");
  mkdirSync(join(ownerHome, ".loxomi", "servers"), { recursive: true, mode: 0o700 });
  writeFileSync(join(ownerHome, ".loxomi", "servers", createHash("sha256").update(ownerCwd).digest("hex") + ".json"), JSON.stringify({ base: s.owner.base, token: s.owner.token }), { mode: 0o600 });
  let oh: Page;
  ({ app: owner, home: oh } = await launch({ home: ownerHome, webPort: webPort + 1, shots, env: env(ownerHome, webPort + 1) }));
  await answerFolderPicker(owner, ownerCwd);
  await oh.getByRole("button", { name: "Open Folder…" }).first().click();
  const o = await windowAt(owner, u => new URL(u).searchParams.has("project"));
  await button(o, /^Queue/).click();
  await o.getByText(/Greta brings/).first().waitFor({ timeout: 30_000 });
  await shoot(owner, o, "7-owner-queue");
  await o.locator("[data-task-card]").filter({ hasText: "Greta brings" }).click();
  const ticket = o.locator("[data-slot=sheet-content]");
  await ticket.getByRole("heading", { name: "What Greta brings" }).waitFor({ timeout: 20_000 });
  await shoot(owner, o, "7b-owner-card");
  await ticket.getByRole("tab", { name: "What changes" }).evaluate(e => e.scrollIntoView({ block: "start" }));
  await shoot(owner, o, "7c-owner-changes");
  await ticket.getByRole("button", { name: /^Approve/ }).click();
  const after = await until("the agents", async () => { const a = (await state()).agents; return a.length > team.length && a; }, 20_000);
  assert.ok(after.includes("price-import"));
  await o.keyboard.press("Escape");
  // Both lists of agents, live: neither window was opened again.
  const listed = (page: Page) => page.getByRole("complementary", { name: "Workspace navigation" }).getByText("Price import", { exact: true }).waitFor({ timeout: 20_000 });
  await Promise.all([listed(o), listed(win)]);
  await o.getByRole("button", { name: "Queue", exact: true }).waitFor({ timeout: 20_000 });
  await shoot(owner, o, "7d-owner-after");
  pass("the owner says yes once, on one card with the full text, and the new agents are in the team without a restart: " + after.filter(a => !team.includes(a)).join(", "));

  await win.getByText("What became of your agents").waitFor({ timeout: 30_000 });
  await shoot(app, win, "6c-done");
  assert.match((await win.locator("[data-step=sent]").textContent())!, /Merged into Checkout helper/);
  assert.match((await win.locator("[data-step=sent]").textContent())!, /Left out\. Release writer does this already/);
  await button(win, "Back to Teammates").click();
  await win.getByRole("region", { name: "Your agents" }).waitFor();
  pass("6. the teammate sees what became of each: in the team, merged into another agent, or left out with the reason");

  const { logins } = await tell<{ logins: { email: string | null; own: boolean; seen: boolean }[] }>("logins");
  assert.deepEqual(logins.map(l => [l.email, l.own, l.seen]), logins.map(() => terminal ? [null, true, false] : ["greta@home.example", false, false]));
  assert.equal(logins.length, 2, "the study and one change");
  pass("both runs of Claude Code were on " + (terminal ? "its own sign-in" : "the account from this screen, and nothing on this Mac could read its login on the way"));
  assert.deepEqual(hosts(), [], "no host on the teammate's Mac");
  const own = readdirSync(join(home, ".loxomi"));
  assert.deepEqual(own.filter(f => /factor|agents|servers|\.db/.test(f)), [], "no factory, agents or Queue there");
  pass("the teammate's Mac has no factory of its own: " + own.join(", "));
  console.log(`\n${passed} passed. Screenshots: ${shots}`);
} catch (e) {
  console.error("\nFAILED", e);
  for (const [a, n] of [[app, "mate"], [owner, "owner"]] as const) for (const [i, w] of (a?.windows() ?? []).entries()) await shot(w, shots, `failed-${n}-${i}`).catch(() => {});
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  await owner?.close().catch(() => {});
  stack.stdin.end(); // It ends the owner's side and removes both homes.
  await new Promise(done => { stack.once("exit", done); setTimeout(done, 5000); });
  process.exit(process.exitCode ?? 0);
}
