// One real Google sign-in in a built LM.app (task 993), for a person who signs in with their own account in their own browser.
// Everything else is as in team-e2e.ts: a temporary HOME, another HOME as the owner's Mac, and a relay on this Mac.
//
//   npm run e2e:team-google                                                every step with the stand-in for Google: run this first
//   LM_REAL_GOOGLE=<remote.local.json> npm run e2e:team-google             stops before Google: nothing opens, Google gets no name
//   LM_REAL_GOOGLE=<remote.local.json> npm run e2e:team-google -- open     opens Google in the person's browser and waits for them
//
// The person is LM_GOOGLE_PERSON, or this checkout's Git address. It is never printed or written to a file, and no screenshot is made.
// Their sign-in stays in the memory of the test app and ends with it. No keychain is used, so the macOS Keychain isn't checked here.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "playwright-core";
import { launch, repoRoot, until, windowAt } from "./harness";

const settings = process.env.LM_REAL_GOOGLE, open = process.argv.includes("open"), webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3611);
if (settings && !existsSync(settings)) throw new Error("LM_REAL_GOOGLE isn't a deployment's remote.local.json.");
let person = !settings ? "" : (process.env.LM_GOOGLE_PERSON ?? execFileSync("/usr/bin/git", ["config", "user.email"], { encoding: "utf8" })).trim().toLowerCase();
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-team-google-"))), home = join(scratch, "home"), ownerHome = join(scratch, "owner"), infoFile = join(scratch, "owner.json");
mkdirSync(home); mkdirSync(ownerHome);
const PATH = "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR = process.env.TMPDIR ?? "/tmp", hide = (s: unknown) => !person ? String(s) : String(s).replaceAll(person, "<the person>").replaceAll(encodeURIComponent(person), "<the person>");
const pass = (text: string) => console.log("PASS " + text);
const owner = spawn(join(process.env.HOME ?? "", ".bun", "bin", "bun"), [join(repoRoot, "packages", "cli", "test", "team-owner-run.ts"), infoFile], { cwd: scratch, stdio: ["ignore", "ignore", "pipe"], env: { HOME: ownerHome, PATH, TMPDIR, ...(settings ? { LM_REAL_GOOGLE: settings } : {}) } });
let said = "", app: ElectronApplication | undefined, failed = false;
owner.stderr.on("data", b => { said += b; });
try {
  await until("the owner's Mac", () => { if (owner.exitCode !== null) throw new Error("it ended: " + said.slice(-800)); return existsSync(infoFile); }, 60_000);
  const info = JSON.parse(readFileSync(infoFile, "utf8")) as { control: string; domain: string; google?: string };
  if (!settings) person = "kabir@" + info.domain;
  assert.ok(person.endsWith("@" + info.domain), "the person's address isn't in the team's Google Workspace");
  const ask = async (what: string, more: object = {}) => {
    const r = await (await fetch(info.control, { method: "POST", body: JSON.stringify({ do: what, ...more }) })).json() as Record<string, any>;
    if (r.error) throw new Error(r.error);
    return r;
  };
  let h: Page;
  ({ app, home: h } = await launch({ home, webPort, shots: join(scratch, "log"), env: { HOME: home, PATH, TMPDIR, LANG: "en_US.UTF-8", SHELL: "/bin/zsh", LM_DESKTOP_TEST: "1", LM_DESKTOP_PORT: String(webPort),
    LM_DESKTOP_HOST_ARGS: "--local-only", LM_DESKTOP_TOOL_PATH: PATH, ...(info.google ? { LM_TEAMS_GOOGLE: info.google } : {}) } }));
  const links = () => app!.evaluate(() => (globalThis as unknown as { __lm: { links(): string[] } }).__lm.links());
  const heading = (page: Page, name: string | RegExp, timeout = 20_000) => page.getByRole("heading", { level: 1, name }).waitFor({ timeout });
  await h.locator(".empty").getByRole("button", { name: "Join a Team…" }).click({ timeout: 60_000 });
  let win = await windowAt(app, u => new URL(u).pathname === "/join");
  await win.getByLabel("Code from the owner").fill((await ask("invite", { email: person })).invite);
  await win.getByRole("button", { name: "Continue" }).click();
  await heading(win, "Sign in with Google");
  await win.getByRole("link", { name: "Sign in with Google" }).click();
  const url = new URL(await until("the address of Google's page", async () => (await links())[0], 10_000));
  if (settings) {
    const real = JSON.parse(readFileSync(settings, "utf8")) as { nativeClientId: string };
    assert.deepEqual([url.origin, url.searchParams.get("client_id") === real.nativeClientId, url.searchParams.get("scope")], ["https://accounts.google.com", true, "openid email"]);
    pass("LM.app is ready for Google's own page, with the team's real client");
  }
  if (settings && !open) console.log("Stopped before Google. Nothing was opened.");
  else {
    if (settings) {
      execFileSync("/usr/bin/open", [url.href]);
      console.log("Google's page is open in the browser. Waiting for the person, up to 10 minutes.");
    } else { await ask("google", { who: person }); await (await fetch(url)).text(); }
    const end = await until("the person's sign-in", async () => {
      const text = await win.getByRole("heading", { level: 1 }).innerText();
      return /You're in/.test(text) ? "in" : /haven't joined/.test(text) ? hide(await win.getByRole("alert").first().innerText()) : undefined;
    }, 11 * 60_000);
    assert.equal(end, "in");
    pass("signed in with " + (settings ? "Google in the browser" : "the stand-in for Google") + ", back in LM.app, and joined");
    await win.getByRole("button", { name: "Just join" }).click();
    win = await windowAt(app, u => new URL(u).searchParams.has("project"));
    await heading(win, /^Orchestrator · /, 30_000);
    await win.getByRole("button", { name: "Queue", exact: true }).click();
    await win.getByText("Fix the login page").first().waitFor({ timeout: 20_000 });
    pass("the project opens on their own Orchestrator chat, and the Queue loads");
    const project = new URL(win.url()).searchParams.get("project")!;
    const now = await win.evaluate(async id => (await fetch("/api/factory", { method: "POST", headers: { "content-type": "application/json", "x-factory": "1", "x-factory-key": localStorage.getItem("lxf_key") ?? "" }, body: JSON.stringify({ op: "team-check", project: id }) })).json(), project) as { state: string };
    assert.equal(now.state, "ok", "the renewal: " + JSON.stringify(now));
    pass((settings ? "Google" : "The stand-in") + " renews the sign-in without the person");
    const removed = Date.now();
    await ask("remove", { email: person });
    await heading(win, "You're no longer in atlas");
    pass(`removed by the owner while LM.app was connected: closed ${((Date.now() - removed) / 1000).toFixed(1)} s later`);
  }
} catch (e) {
  failed = true;
  console.log("FAILED " + hide((e as Error).message).slice(0, 1500) + "\n" + hide(said).slice(-800));
} finally {
  await app?.close().catch(() => {});
  owner.kill("SIGTERM");
  await until("the owner's Mac to end", () => owner.exitCode !== null, 10_000).catch(() => owner.kill("SIGKILL"));
  // The app unpacks itself on its first start, which goes on for a moment after it closed.
  const busy = () => execFileSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 32 << 20 }).split("\n").some(l => l.includes(scratch));
  await until("the test's processes to end", () => !busy(), 60_000).catch(() => console.log("Still running from " + scratch));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(failed ? 1 : 0);
