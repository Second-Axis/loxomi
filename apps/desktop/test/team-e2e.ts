// End-to-end check of joining a team's project from LM.app (task 993). A built LM.app as on a new Mac, under a temporary HOME with
// its own data folder, joins the factory of another HOME (packages/cli/test/team-owner-run.ts) over a relay on this Mac.
// Google and the macOS Keychain are stand-ins: a keychain of its own would make macOS ask on the screen of whoever sits here. Test windows never show, no browser opens, and nothing outside 127.0.0.1 is asked.
//
//   npm run e2e:team        (after `bun scripts/build.ts --release`)
//
// Env: LM_E2E_WEB_PORT (3601), LM_E2E_SHOTS (build/shots-team), LM_E2E_KEEP=1 keeps the scratch folder.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { answerFolderPicker, connected, desktop, hostPort, launch, repoRoot, shot, until, windowAt } from "./harness";

const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3601);
const shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots-team");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-team-e2e-"))), home = join(scratch, "home"), ownerHome = join(scratch, "owner");
const dataDir = join(home, "Library", "Application Support", "LM"), keychain = join(scratch, "keychain");
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin", started = Date.now();
let passed = 0;
const pass = (text: string) => { passed++; console.log(`PASS ${text}  [${((Date.now() - started) / 1000).toFixed(0)} s]`); };
const sh = (file: string, args: string[], env?: Record<string, string>) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 << 20, ...(env ? { env } : {}) }).trim();
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});
function project(name: string, remote?: string) {
  const dir = join(home, "projects", name), git = (...a: string[]) => sh("/usr/bin/git", ["-C", dir, "-c", "user.name=lm-e2e", "-c", "user.email=e2e@example.invalid", ...a]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), `# ${name}\n`);
  git("init", "-q"); if (remote) git("remote", "add", "origin", remote); git("add", "."); git("commit", "-qm", "Start");
  return dir;
}

// ---------------------------------------------------------------- a new Mac
mkdirSync(home, { recursive: true }); mkdirSync(ownerHome); mkdirSync(keychain);
// Like macOS's `security` for the three things LM.app asks of it, with one file per sign-in outside the teammate's HOME.
writeFileSync(join(scratch, "security"), `#!/bin/bash
at="${keychain}"
if [ "$1" = -i ]; then read -r line; set -- $(printf %s "$line" | tr -d '"'); fi
what=$1; shift; while [ $# -gt 0 ]; do case "$1" in -a) a=$2; shift;; -s) s=$2; shift;; -w) w=$2;; esac; shift; done
case "$what" in
  add-generic-password) printf %s "$w" > "$at/$s.$a";;
  find-generic-password) [ -f "$at/$s.$a" ] && cat "$at/$s.$a" && echo || exit 44;;
  delete-generic-password) rm "$at/$s.$a" 2>/dev/null || exit 44;;
  *) exit 2;;
esac
`, { mode: 0o700 });
const env: Record<string, string> = { HOME: home, PATH: SYSTEM_PATH, TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "en_US.UTF-8", SHELL: "/bin/zsh",
  LM_DESKTOP_TEST: "1", LM_DESKTOP_PORT: String(webPort), LM_DESKTOP_HOST_ARGS: "--local-only", LM_DESKTOP_TOOL_PATH: join(home, ".local", "bin") + ":" + SYSTEM_PATH };
const signIns = () => readdirSync(keychain), mine = () => sh("/usr/bin/security", ["default-keychain"]) + sh("/usr/bin/security", ["list-keychains"]);
const before = mine();
const notes = project("notes"), copy = project("atlas-copy", "git@github.com:acme/atlas.git");
for (const p of [webPort, hostPort(notes), hostPort(copy)]) assert.equal(await listening(p), false, `port ${p} must be free`);

/** Processes started from this test's own folders. */
const processes = () => sh("/bin/ps", ["-axww", "-o", "pid=,command="]).split("\n").map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(m => !!m).map(m => ({ pid: m[1]!, command: m[2]! }))
  .filter(p => p.command.includes(scratch) && !p.command.includes("team-e2e.mjs"));
const hosts = () => processes().filter(p => p.command.includes("serve --agents")).map(p => Number(/--port (\d+)/.exec(p.command)?.[1]));
/** Every file under the teammate's HOME that has these words. */
function filesWith(words: string, dir = home): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(f => {
    const path = join(dir, f.name);
    if (f.isDirectory()) return f.name === "runtime" ? [] : filesWith(words, path);
    return f.isFile() && statSync(path).size < 20_000_000 && readFileSync(path).includes(words) ? [path] : [];
  });
}

const infoFile = join(scratch, "owner.json"), bun = join(process.env.HOME ?? "", ".bun", "bin", "bun");
const owner = spawn(bun, [join(repoRoot, "packages", "cli", "test", "team-owner-run.ts"), infoFile], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], env: { HOME: ownerHome, PATH: SYSTEM_PATH, TMPDIR: process.env.TMPDIR ?? "/tmp" } });
let ownerLog = "";
for (const s of [owner.stdout, owner.stderr]) s.on("data", b => { ownerLog += b; });
let app: ElectronApplication | undefined;
try {
  await until("the owner's Mac", () => { if (owner.exitCode !== null) throw new Error("it ended: " + ownerLog.slice(-1500)); return existsSync(infoFile); }, 60_000);
  const info = JSON.parse(readFileSync(infoFile, "utf8")) as { control: string; google: string; mcp: string; domain: string; page: string };
  const ask = async <T = Record<string, any>>(what: string, more: object = {}): Promise<T> => {
    const r = await (await fetch(info.control, { method: "POST", body: JSON.stringify({ do: what, ...more }) })).json() as T & { error?: string };
    if (r.error) throw new Error(r.error);
    return r;
  };
  const KABIR = "kabir@" + info.domain, RIYA = "riya@" + info.domain, invite = async (email = KABIR) => (await ask<{ invite: string }>("invite", { email })).invite;
  const isolated = { home, webPort, shots, env: { ...env, LM_TEAMS_GOOGLE: info.google, LM_TEAMS_SECURITY: join(scratch, "security") } };

  const size = (page: Page, width: number, height: number) => app!.evaluate(({ BrowserWindow }, o) => {
    const w = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().split("#")[0] === o.url.split("#")[0]);
    if (!w) throw new Error("no window at " + o.url);
    w.setSize(o.width, o.height);
  }, { url: page.url(), width, height });
  /** The screen as it opens, and in the narrowest window the app allows. */
  async function shoot(page: Page, name: string, narrow: false | [number, number] = [720, 480]) {
    await new Promise(r => setTimeout(r, 400));
    await shot(page, shots, name);
    if (!narrow) return;
    await size(page, ...narrow);
    await new Promise(r => setTimeout(r, 400));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name + ": nothing is cut off at the side");
    await shot(page, shots, name + "-narrow");
    await size(page, 1320, 860);
  }
  type Snap = { teams: { id: string; name: string; owner: string; open: boolean; ended?: string }[]; projects: { id: string; name: string; path: string; open: boolean; team?: { name: string }; host?: { state: string } }[]; settings: { lmSource: string } };
  const lm = () => app!.evaluate(() => (globalThis as unknown as { __lm: { snapshot(): unknown } }).__lm.snapshot()) as Promise<Snap>;
  const links = () => app!.evaluate(() => (globalThis as unknown as { __lm: { links(): string[] } }).__lm.links());
  const titles = () => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()));
  const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { level: 1, name }).waitFor({ timeout: 20_000 });
  /** The person's browser: opens the page LM.app sent there, signs in at the stand-in, and follows it back to LM.app. */
  async function browser(page: Page, who?: string) {
    await ask("google", { who });
    const n = (await links()).length;
    await page.getByRole("link", { name: /Sign in with Google|Open Google again/ }).click();
    const url = await until("the browser", async () => (await links())[n], 10_000);
    return (await fetch(url)).text();
  }
  async function code(page: Page, text: string) {
    await page.getByLabel("Code from the owner").fill(text);
    await page.getByRole("button", { name: "Continue" }).click();
  }
  const atJoin = (u: string) => new URL(u).pathname === "/join", at = (id: string) => (u: string) => new URL(u).searchParams.get("project") === id;

  let h: Page;
  ({ app, home: h } = await launch(isolated));

  // ---------------------------------------------------------------- the first screen, and a code
  await h.getByRole("heading", { name: "Open a project to start" }).waitFor({ timeout: 60_000 });
  assert.equal((await lm()).settings.lmSource, "builtin", "a release app, as the teammate downloads it");
  assert.equal(await h.getByRole("button", { name: "Join a Team…" }).count(), 2);
  await shoot(h, "01-first-screen", [760, 520]);
  await h.locator(".empty").getByRole("button", { name: "Join a Team…" }).click();
  let win = await windowAt(app, atJoin);
  await heading(win, "Join a team");
  assert.ok((await titles()).includes("Join a Team"));
  await shoot(win, "02-code");
  pass("a new Mac: the first screen has Join a Team, which opens the place for the code");

  await code(win, "see you on Monday");
  await win.getByRole("alert").filter({ hasText: "isn't a whole code" }).waitFor();
  await shoot(win, "03-wrong-code");
  const first = await invite();
  await code(win, "Hi Kabir, here is your code:\n\n" + first.replace(/(.{60})/g, "$1\n") + "\n\nSee you there, Sam");
  await heading(win, "Sign in with Google");
  assert.ok(await win.getByText(KABIR).isVisible() && await win.getByText(new URL(info.page).host).isVisible());
  await shoot(win, "04-google");
  assert.match(await browser(win, RIYA), /<h1>/);
  await win.getByRole("alert").filter({ hasText: `You signed in as ${RIYA}` }).waitFor();
  await shoot(win, "05-wrong-google-account");
  pass("a text that is no code and the wrong Google account are refused in plain words, and the code still works");

  await win.getByRole("button", { name: "Try again" }).click();
  await heading(win, "Sign in with Google");
  const back = await browser(win, KABIR);
  assert.match(back, /LM/);
  await heading(win, /You're in/);
  await shoot(win, "06-joined");
  const id = (await lm()).teams[0]!.id;
  assert.ok(await win.getByRole("button", { name: "Bring your agents" }).isVisible());
  await win.getByRole("button", { name: "Just join" }).click();
  win = await windowAt(app, at(id));
  const box = () => win.getByPlaceholder(/Message Orchestrator/);
  await box().waitFor({ timeout: 30_000 });
  await heading(win, "Orchestrator · Kabir");
  assert.ok(await win.getByText("Team project on Sam's Mac").isVisible() && await win.getByText("Signed in as " + KABIR).isVisible());
  assert.ok((await titles()).includes("atlas"));
  pass("code, Google in the browser, in: the project opens in LM.app on their own Orchestrator chat, marked as a team project on Sam's Mac");

  // ---------------------------------------------------------------- working there, on their own account and tools
  await win.getByRole("button", { name: "Settings" }).click();
  await win.getByRole("tab", { name: "Accounts" }).click();
  for (const words of ["Remote access", "Sign in as a member"]) assert.equal(await win.getByText(words).count(), 0, words + " is for the owner's Mac");
  await win.getByRole("button", { name: /Connect a Codex account/ }).click();
  await win.getByRole("dialog").getByLabel("Label").fill("kabir-plus");
  await win.getByRole("dialog").getByRole("button", { name: "Get sign-in code" }).click();
  await win.getByText("Connected kabir-plus.").waitFor({ timeout: 30_000 });
  await win.keyboard.press("Escape");
  await win.getByRole("dialog").waitFor({ state: "hidden" });
  await win.getByRole("button", { name: "Sign in with Claude" }).click();
  await win.getByRole("button", { name: "I understand, continue" }).click();
  await win.getByRole("dialog").getByLabel("Name").fill("Kabir Max");
  await win.getByRole("dialog").getByRole("button", { name: "Start sign-in" }).click();
  await win.getByRole("link", { name: "Open Claude sign-in" }).click();
  const claude = await until("Claude in the browser", async () => (await links()).find(l => l.startsWith("https://claude.ai/")), 10_000);
  await win.getByRole("dialog").getByLabel("Paste code").fill((await ask("claude", { url: claude, email: "kabir@home.example" })).code);
  await win.getByRole("dialog").getByRole("button", { name: "Submit" }).click();
  await win.getByText("Connected Kabir Max.").waitFor({ timeout: 20_000 });
  await win.getByRole("dialog").waitFor({ state: "hidden" });
  await shoot(win, "07-accounts");
  await win.getByRole("tab", { name: "MCP servers" }).click();
  await win.getByRole("button", { name: "Add server" }).click();
  await win.getByRole("dialog").getByLabel("Name").fill("linear");
  await win.getByRole("dialog").getByLabel("Web address").fill(info.mcp);
  await win.getByRole("dialog").getByRole("button", { name: "Add server" }).click();
  await win.getByText("Added linear with 1 tool.").waitFor({ timeout: 20_000 });
  await shoot(win, "08-mcp-servers");
  const say = async (text: string, replies: number) => {
    await box().fill(text);
    await until("Send to be ready", () => win.getByRole("button", { name: "Send message" }).isEnabled(), 60_000); // the live connection is up
    await box().press("Enter");
    await until("reply " + replies, async () => await win.getByText("Hi kabir, this is the Orchestrator on Sam's Mac.", { exact: false }).count() >= replies, 40_000);
  };
  const open = async () => { await win.goto(`http://127.0.0.1:${webPort}/?project=${id}`); await box().waitFor({ timeout: 30_000 }); await heading(win, "Orchestrator · Kabir"); };
  await open();
  await say("What is going on in the project?", 1);
  await shoot(win, "09-chat");
  const turns = (await ask<{ turns: { agent: string; by: string; account: string }[] }>("state")).turns;
  assert.deepEqual(turns.map(t => [t.agent, t.by, t.account.replace(/-.*/, "")]), [["orchestrator-kabir", "kabir", "sub"]], "their Orchestrator answered, on their account");
  pass("their own Orchestrator answers in LM.app, on the account they added there; their own MCP server is added too");

  // The owner's own Orchestrator chat (task 1336): in no list here, and refused to whoever asks for it by its id.
  const { ownersChat } = await ask<{ ownersChat: string }>("state");
  const list = await win.locator("nav button.navItem .mantine-NavLink-label").allTextContents();
  assert.ok(list.includes("Orchestrator · Kabir") && list.includes("Backend Lead") && !list.includes("Orchestrator"), list.join(", "));
  const like = await win.waitForRequest(r => r.url().endsWith("/api/factory") && !!r.postData()?.includes('"directory"'));
  const headers = Object.fromEntries(Object.entries(like.headers()).filter(([k]) => k.startsWith("x-") || k === "content-type"));
  const asked = (op: string, session: string) => win.evaluate(async ([headers, body]) => {
    const r = await fetch("/api/factory", { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, text: r.ok ? "" : await r.text() };
  }, [headers, { ...JSON.parse(like.postData()!), op, session }] as const);
  assert.match(ownersChat, /./);
  for (const op of ["detail", "events"]) {
    const r = await asked(op, ownersChat);
    assert.deepEqual([op, r.status, JSON.parse(r.text)], [op, 403, { error: "This is the owner's own chat with the Orchestrator. Only the owner can open it.", code: "owner_chat" }]);
  }
  pass("the owner's own Orchestrator chat is in no list in LM.app, and is refused with the reason when it is asked for");

  await win.getByRole("button", { name: "Queue", exact: true }).click();
  await win.getByText("Fix the login page").first().waitFor({ timeout: 20_000 });
  await win.getByRole("button", { name: "New task" }).click();
  await win.getByRole("dialog").getByLabel("Request").fill("Say on the login page which browsers work.");
  await win.getByRole("dialog").getByLabel("Title").fill("Name the browsers that work");
  await win.getByRole("dialog").getByLabel("Assign to").click();
  await win.getByRole("option", { name: "Frontend Lead" }).click();
  await win.getByRole("dialog").getByRole("button", { name: "Queue task" }).click();
  await win.getByRole("dialog").getByRole("heading", { name: "Name the browsers that work" }).waitFor({ timeout: 20_000 }); // the new task opens beside the Queue
  await win.keyboard.press("Escape");
  await win.getByRole("dialog").waitFor({ state: "hidden" });
  await win.getByText("Name the browsers that work").first().waitFor({ timeout: 20_000 });
  await shoot(win, "10-queue");
  assert.ok((await ask<{ tasks: { title: string; by: string }[] }>("state")).tasks.some(t => t.title === "Name the browsers that work" && t.by === KABIR), "it is on the owner's Queue, as theirs");
  await open();
  await win.getByRole("button", { name: "Message board", exact: true }).click();
  await heading(win, "Message board");
  await shoot(win, "11-message-board");
  pass("the Queue and the message board are the owner's, live: a task the teammate writes is on the owner's Queue as theirs");

  assert.deepEqual(hosts(), [], "no host on the teammate's Mac");
  assert.deepEqual(existsSync(join(home, ".loxomi")) ? readdirSync(join(home, ".loxomi")).filter(f => /factor|agents|servers|\.db/.test(f)) : [], [], "no factory, agents or Queue there");
  pass("LM.app started no factory, agents or Queue on the teammate's Mac");
  await shoot(h, "12-home", [760, 520]);

  // ---------------------------------------------------------------- the app closed and opened again
  await app.close();
  assert.deepEqual(signIns(), ["dev.loxomi.team-signin." + id]);
  const secret = readFileSync(join(keychain, signIns()[0]!), "utf8");
  assert.ok(secret.length > 20);
  assert.deepEqual(filesWith(secret), [], "the Google sign-in is in the keychain and in no file");
  ({ app, home: h } = await launch(isolated));
  await h.getByText("Team project on Sam's Mac").waitFor({ timeout: 30_000 });
  await h.getByRole("button", { name: "Open atlas" }).click();
  win = await windowAt(app, at(id));
  await box().waitFor({ timeout: 30_000 });
  await win.getByText("Hi kabir, this is the Orchestrator", { exact: false }).first().waitFor({ timeout: 20_000 });
  assert.equal((await links()).length, 0, "no new sign-in");
  await say("Still here after a restart.", 2);
  pass("still joined after LM.app was closed and opened: the chat is there and answers, without signing in again; the sign-in is only in the keychain");

  // ---------------------------------------------------------------- the network, and the owner's Mac
  await ask("network", { up: false });
  await win.getByText("The team can't be reached", { exact: false }).first().waitFor({ timeout: 40_000 });
  await shoot(win, "13-no-network");
  await ask("network", { up: true });
  await until("the project to come back", async () => await win.getByText("The team can't be reached", { exact: false }).count() === 0, 60_000);
  await say("Back after the network dropped.", 3);
  pass("a dropped network: the project says so, and goes on by itself when the network is back");
  await ask("mac", { up: false });
  await win.getByText("Sam's Mac is off or not connected", { exact: false }).first().waitFor({ timeout: 40_000 });
  await shoot(win, "14-owner-away");
  await ask("mac", { up: true });
  await until("the project to come back", async () => await win.getByText("Sam's Mac is off or not connected", { exact: false }).count() === 0, 60_000);
  await say("Sam's Mac is back.", 4);
  pass("the owner's Mac off: the project says so in plain words, and goes on by itself when it is back");

  // ---------------------------------------------------------------- their own project beside it
  await answerFolderPicker(app, notes);
  await h.getByRole("button", { name: "Open Folder…" }).click();
  await h.getByRole("button", { name: "Open It Without One" }).click({ timeout: 30_000 });
  const own = await until("the project notes", () => app!.windows().find(w => w.url().includes("?project=") && !at(id)(w.url())), 120_000);
  await connected(own);
  assert.deepEqual(hosts(), [hostPort(notes)], "one host, for their own project");
  assert.equal(await own.getByText("Team project on").count(), 0);
  await shoot(own, "15-own-project", false);
  await answerFolderPicker(app, copy);
  const windows = app.windows().length;
  await h.getByRole("button", { name: "Open Folder…" }).click();
  await new Promise(r => setTimeout(r, 2500));
  assert.deepEqual([hosts(), app.windows().length, (await lm()).projects.map(p => p.name)], [[hostPort(notes)], windows, ["notes"]], "a checkout of the team's project shows the team's window and gets no host");
  await shoot(h, "16-home-both", [760, 520]);
  pass("an own project runs on this Mac beside the team's; a folder with the team's project opens the team's and starts no second factory");

  // ---------------------------------------------------------------- removed by the owner
  const removed = Date.now();
  await ask("remove", { email: KABIR });
  await heading(win, "You're no longer in atlas");
  const seconds = ((Date.now() - removed) / 1000).toFixed(1);
  assert.equal(await box().count(), 0);
  await shoot(win, "17-removed");
  assert.match((await until("Home to know", async () => (await lm()).teams[0]!.ended, 10_000)), /Sam removed you/);
  await shoot(h, "18-home-removed", [760, 520]);
  await connected(own);
  pass(`removed by the owner: ${seconds} s later the project is gone from the window with the reason, and the own project goes on`);

  await win.getByRole("link", { name: "Enter a new code" }).click();
  win = await windowAt(app, atJoin);
  await heading(win, "Join a team");
  await code(win, first);
  await heading(win, "Sign in with Google");
  await browser(win, KABIR);
  await win.getByRole("alert").filter({ hasText: "used already" }).waitFor({ timeout: 20_000 });
  await shoot(win, "19-used-code");
  await win.getByRole("button", { name: "Use another code" }).click();
  await ask("newer", { on: true });
  const second = await invite();
  await code(win, second);
  await heading(win, "Sign in with Google");
  await browser(win, KABIR);
  await win.getByRole("alert").filter({ hasText: "uses a newer LM" }).waitFor({ timeout: 20_000 });
  await shoot(win, "20-app-too-old");
  await ask("newer", { on: false });
  await win.getByRole("button", { name: "Try again" }).click();
  await heading(win, "Sign in with Google");
  await browser(win, KABIR);
  await heading(win, /You're in/);
  await win.getByRole("button", { name: "Just join" }).click();
  win = await windowAt(app, at(id));
  await box().waitFor({ timeout: 30_000 });
  pass("a used code is refused, an LM.app that is too old is told so and keeps the code, and a new code lets the person back in");

  // ---------------------------------------------------------------- leaving
  await h.getByRole("listitem").filter({ hasText: "Team project on Sam's Mac" }).hover();
  await h.getByRole("button", { name: "Leave atlas" }).click();
  await win.getByRole("dialog").getByText("Leave atlas?").waitFor({ timeout: 30_000 });
  await shoot(win, "21-leave");
  await win.getByRole("dialog").getByRole("button", { name: "Leave team" }).click();
  await until("the team to be gone", async () => (await lm()).teams.length === 0, 20_000);
  await until("its window to close", () => !app!.windows().some(w => at(id)(w.url())), 10_000);
  assert.deepEqual((await ask<{ members: { principal: string; status: string }[] }>("state")).members.filter(m => m.status === "active").map(m => m.principal), ["user:sam"], "the owner's list no longer has them");
  assert.deepEqual(signIns(), [], "the sign-in is gone from the keychain");
  assert.deepEqual((await lm()).projects.map(p => [p.name, p.open]), [["notes", true]]);
  await connected(own);
  await shoot(h, "22-home-left", [760, 520]);
  pass("leaving from LM.app: off the owner's list, gone from this Mac with its sign-in, and the own project is as it was");

  // ---------------------------------------------------------------- the owner's side: what to send a new person
  // Remote access as `lm remote setup` leaves it. There is no secret, so nothing connects.
  const remote = join(home, ".loxomi", "remote");
  mkdirSync(remote, { recursive: true, mode: 0o700 });
  writeFileSync(join(remote, "connector.json"), JSON.stringify({ version: 1, enabled: true, relayUrl: "wss://127.0.0.1:9/v1/connect", connectorId: "home", workspaces: [new URL(own.url()).searchParams.get("project")],
    googleClientId: "1-page.apps.googleusercontent.com", nativeClientId: "7-desktop.apps.googleusercontent.com", pageUrl: "https://lm.corp.example.com", workspaceDomain: info.domain }), { mode: 0o600 });
  await own.getByRole("button", { name: "Settings" }).click();
  await own.getByRole("tab", { name: "Teammates" }).click();
  await own.getByRole("button", { name: "Add teammate" }).click();
  await own.getByRole("dialog").getByLabel("Name or email").fill(RIYA);
  await own.getByRole("dialog").getByRole("button", { name: "Add teammate" }).click();
  const message = await own.getByRole("region", { name: "Message for " + RIYA }).innerText({ timeout: 20_000 });
  assert.match(message, /https:\/\/github\.com\/Second-Axis\/loxomi\/releases\/latest/);
  assert.match(message, /^Join notes in LM:/);
  assert.match(message, /lm1_/);
  await shoot(own, "23-owner-message");
  await own.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  pass("the owner's Settings › Teammates gives the message to send: where to get LM for Mac, and the code");
  await app.close();
  app = undefined;
} catch (e) {
  for (const [i, w] of (app?.windows() ?? []).entries()) await w.screenshot({ path: join(shots, `failed-${i}.png`) }).catch(() => {});
  console.log("The owner's Mac said: " + ownerLog.slice(-1500));
  throw e;
} finally {
  await app?.close().catch(() => {});
  // Only what this run started: hosts of the projects in its own HOME, by pid.
  for (const p of processes().filter(p => p.command.includes(home))) try { process.kill(Number(p.pid), "SIGTERM"); } catch { /* gone */ }
  owner.kill("SIGTERM");
  await until("everything to end", () => owner.exitCode !== null && !processes().length, 15_000).catch(() => { owner.kill("SIGKILL"); for (const p of processes()) console.log("still running: " + p.pid + " " + p.command.slice(0, 160)); });
  assert.equal(mine(), before, "this Mac's keychains are as before");
  if (process.env.LM_E2E_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
}
console.log(`\n${passed} passed in ${((Date.now() - started) / 1000).toFixed(0)} s; screenshots in ${shots}`);
