// End-to-end check of approvals in the packaged LM.app. With no model account, no real agent can
// raise an approval, so the app attaches to the iOS job's scripted test host (apps/ios/TestSupport/
// test-host.ts): the real HarnessServer, roles, queue and approval flow, with a fake model. Asked to
// publish, its orchestrator hands the job to frontend-lead, whose approval-gated call waits for the
// owner. The check opens that project in the app, sees the request under "Waiting on you", approves
// it there, and confirms the host recorded the decision.
//
//   npm run e2e:approvals       (after `bun scripts/build.ts --package`)
//
// Env: LM_E2E_WEB_PORT (3493), LM_E2E_HOST_PORT (4691), LM_E2E_SHOTS (build/shots), LM_E2E_KEEP=1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFolderPicker, connected, desktop, launch, repoRoot, shot, until, windowAt } from "./harness";

const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3493);
const hostPort = Number(process.env.LM_E2E_HOST_PORT ?? 4691);
const shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots");
// The real path: the host's workspace id comes from its folder, and the app opens folders by real path.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-desktop-approvals-")));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
const results: string[] = [];
const pass = (name: string) => { results.push("PASS " + name); console.log("PASS " + name); };
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});

for (const p of [webPort, hostPort]) assert.equal(await listening(p), false, `port ${p} must be free`);
const bun = join(process.env.HOME ?? "", ".bun", "bin", "bun");
const host = spawn(bun, [join(repoRoot, "apps/ios/TestSupport/test-host.ts"), "--port", String(hostPort), "--project", "Atlas"],
  { cwd: repoRoot, env: { HOME: home, PATH: [join(process.env.HOME ?? "", ".bun", "bin"), "/usr/bin", "/bin"].join(":") }, stdio: ["ignore", "pipe", "pipe"] });
let hostLog = "";
host.stdout.on("data", b => { hostLog += b; });
host.stderr.on("data", b => { hostLog += b; });
const info = await until("the scripted test host", () => {
  if (host.exitCode !== null) throw new Error("the test host exited: " + hostLog.slice(-400));
  return /Test host ready/.test(hostLog) && JSON.parse(readFileSync(join(home, "lm-test-host-Atlas.json"), "utf8")) as { base: string; cwd: string };
}, 90_000);
console.log(`scratch HOME ${home}; web port ${webPort}; scripted host ${info.base}`);

const { app, home: homeWin } = await launch({ home, webPort, shots });
try {
  await answerFolderPicker(app, info.cwd);
  await homeWin.click("text=Open Folder…");
  const win = await windowAt(app, u => u.startsWith(`http://127.0.0.1:${webPort}/?project=`));
  // The scripted host has no GET /host/stats, so the footer shows no CPU/RAM; it must not say disconnected.
  await connected(win);
  pass("open: the app attaches to the project's running host instead of starting another");

  const box = win.getByPlaceholder(/Message Orchestrator/);
  await box.fill("Please publish the docs site to staging.");
  await box.press("Enter");
  const panel = win.locator("section.approvals");
  await panel.getByText("Waiting on you").waitFor({ timeout: 90_000 });
  const row = panel.locator("li").first();
  await row.getByRole("button", { name: "Approve" }).waitFor();
  const asked = (await row.textContent()) ?? "";
  await new Promise(r => setTimeout(r, 800));
  await shot(win, shots, "08-approval-waiting");
  pass("approvals: frontend-lead's approval-gated call shows under \"Waiting on you\" in the orchestrator view (" + asked.replace(/\s+/g, " ").trim().slice(0, 120) + ")");

  await row.getByRole("button", { name: "Approve" }).click();
  // Until the next list comes, the row says it too.
  const approved = panel.getByText(/^Approved .+ for /);
  await approved.waitFor({ timeout: 30_000 });
  const confirmation = (await approved.textContent()) ?? "";
  await shot(win, shots, "09-approval-approved");
  // The host's list, through the app's own bridge.
  let last: unknown;
  await until("the host to have nothing waiting", async () => {
    const list = await win.evaluate(async () => {
      const res = await fetch("/api/factory", { method: "POST", headers: { "content-type": "application/json", "x-factory": "1", "x-factory-key": localStorage.getItem("lxf_key") ?? "" },
        body: JSON.stringify({ op: "approvals", project: new URLSearchParams(location.search).get("project") }) });
      return res.json() as Promise<{ status?: string; approvals?: unknown[] }>;
    });
    last = list;
    return list.status === "ok" && list.approvals?.length === 0;
  }, 30_000).catch(e => { throw new Error((e as Error).message + ": " + JSON.stringify(last).slice(0, 600)); });
  pass("approve: Approve in the window settles it (\"" + confirmation.trim() + "\") and the host lists nothing waiting");
  await app.close();
} finally {
  await app.close().catch(() => {});
  host.kill("SIGTERM");
  await until("the test host to exit", () => host.exitCode !== null || host.signalCode !== null, 15_000).catch(() => host.kill("SIGKILL"));
  if (process.env.LM_E2E_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
}
console.log(`\n${results.length} passed`);
