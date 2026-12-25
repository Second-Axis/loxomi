// End-to-end check in the packaged LM.app of what the Orchestrator tells the owner in turns that no person started (task
// 1433). The app attaches to the iOS job's scripted test host (apps/ios/TestSupport/test-host.ts): the real HarnessServer,
// roles, queue and ledger, with a fake model. The owner orders a switch. Its agent sends the Orchestrator a note, about
// which it has nothing to say to the owner, and finishes. The report about the end shows by itself, and again after a
// reload. The note, the notices, the tool calls and the Orchestrator's own remarks never show. For a second order the
// Orchestrator's turn about the end fails, and the owner sees that.
//
//   npm run e2e:chat-report       (after `bun scripts/build.ts --package`)
//
// Env: LM_E2E_WEB_PORT (3497), LM_E2E_HOST_PORT (4695), LM_E2E_SHOTS (build/shots), LM_E2E_KEEP=1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFolderPicker, connected, desktop, launch, repoRoot, shot, until, windowAt } from "./harness";

const webPort = Number(process.env.LM_E2E_WEB_PORT ?? 3497);
const hostPort = Number(process.env.LM_E2E_HOST_PORT ?? 4695);
const shots = process.env.LM_E2E_SHOTS ?? join(desktop, "build", "shots");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "lm-desktop-chat-report-")));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });
const results: string[] = [];
const pass = (name: string) => { results.push(name); console.log("PASS " + name); };
const listening = (port: number) => new Promise<boolean>(done => {
  const s = createConnection({ port, host: "127.0.0.1" }, () => { s.destroy(); done(true); });
  s.on("error", () => done(false));
});

for (const p of [webPort, hostPort]) assert.equal(await listening(p), false, `port ${p} must be free`);
const bun = join(process.env.HOME ?? "", ".bun", "bin", "bun");
const host = spawn(bun, [join(repoRoot, "apps/ios/TestSupport/test-host.ts"), "--port", String(hostPort), "--project", "Atlas", "--no-seed"],
  { cwd: repoRoot, env: { HOME: home, PATH: [join(process.env.HOME ?? "", ".bun", "bin"), "/usr/bin", "/bin"].join(":") }, stdio: ["ignore", "pipe", "pipe"] });
let hostLog = "";
host.stdout.on("data", b => { hostLog += b; });
host.stderr.on("data", b => { hostLog += b; });
const info = await until("the scripted test host", () => {
  if (host.exitCode !== null) throw new Error("the test host exited: " + hostLog.slice(-400));
  return /Test host ready/.test(hostLog) && JSON.parse(readFileSync(join(home, "lm-test-host-Atlas.json"), "utf8")) as { base: string; cwd: string; token: string };
}, 90_000);

type Event = { kind: string; internal: number; payload: string };
const agents = await (await fetch(info.base + "/agents", { headers: { authorization: "Bearer " + info.token } })).json() as { name: string; agentId: string }[];
const chat = agents.find(a => a.name === "orchestrator")!.agentId;
/** Everything the host recorded in the Orchestrator's chat, also what it shows nobody. */
const recorded = () => JSON.parse(execFileSync("/usr/bin/sqlite3", ["-readonly", "-json", join(home, ".loxomi", "test-host-Atlas.db"),
  `SELECT kind, COALESCE(internal, 0) AS internal, payload FROM events WHERE session_id = '${chat}' ORDER BY rowid`], { encoding: "utf8" }) || "[]") as Event[];
const HIDDEN = /Noted for myself|Half of it is done|queueWake|factory_task|chat_tell|No decision is needed/;

const { app, home: homeWin } = await launch({ home, webPort, shots });
try {
  await answerFolderPicker(app, info.cwd);
  await homeWin.click("text=Open Folder…");
  const win = await windowAt(app, u => u.startsWith(`http://127.0.0.1:${webPort}/?project=`));
  await connected(win);
  const box = win.getByPlaceholder(/Message Orchestrator/), paper = win.locator(".timeline .paper");
  /** Each message in the chat with who wrote it, without the line below it. */
  const said = () => paper.locator("article").evaluateAll(all => all.map(e => (e.classList.contains("human") ? "owner: " : "agent: ") +
    [...e.childNodes].filter(c => c.nodeName !== "FOOTER").map(c => c.textContent).join(" ").replace(/\s+/g, " ").trim()));
  const send = async (text: string) => { await box.fill(text); await box.press("Enter"); };
  /** All that the page has said since it opened, also for a moment. A reload empties it. */
  const watch = () => win.evaluate(() => {
    const w = window as unknown as { seen: string };
    w.seen = "";
    const note = () => { w.seen += "\n" + (document.querySelector(".timeline")?.textContent ?? ""); };
    new MutationObserver(note).observe(document.body, { childList: true, subtree: true, characterData: true });
    note();
  });
  const seen = () => win.evaluate(() => (window as unknown as { seen?: string }).seen);

  await watch();
  await send("Please add a switch for dark mode.");
  await paper.getByText("I tell you here when it's done.").waitFor({ timeout: 30_000 });
  await until("the Orchestrator's turn about the note", () => recorded().filter(e => e.kind === "message.agent" && e.internal && e.payload.includes("Noted for myself")).length >= 1, 40_000);
  const before = await said();
  assert.deepEqual(before, ["owner: Please add a switch for dark mode.", "agent: backend-lead builds the switch for dark mode. I tell you here when it's done."]);
  await shot(win, shots, "20-report-nothing-to-say");
  pass("a turn with nothing to say leaves no trace: the host recorded its remark, and the chat has only the order and its answer");

  const report = paper.getByText("The switch for dark mode is in. You find it in Settings › Look.");
  await report.waitFor({ timeout: 40_000 });
  const during = await seen();
  assert.equal(typeof during, "string", "the page was not loaded again");
  assert.doesNotMatch(during!, HIDDEN);
  const after = [...before, "agent: The switch for dark mode is in. You find it in Settings › Look."];
  assert.deepEqual(await said(), after);
  await shot(win, shots, "21-report-live");
  pass("the report about the finished job shows by itself, without a reload and once");

  await until("the end of the report's turn", () => recorded().filter(e => e.kind === "message.agent" && e.internal && e.payload.includes("Noted for myself")).length >= 2, 20_000);
  const all = recorded(), calls = all.filter(e => e.kind === "tool.call");
  assert.ok(all.some(e => e.kind === "ext.queue.wake" && e.payload.includes('"result"')), "the notice about the end is recorded");
  assert.ok(calls.some(e => e.payload.includes("chat_tell") && e.internal), "and so is the hidden call");
  assert.equal(await win.locator("p.turnActivity").count(), 0, "no turn still seems to run");
  await win.reload();
  await report.waitFor({ timeout: 60_000 });
  await new Promise(r => setTimeout(r, 1500));
  assert.deepEqual(await said(), after);
  assert.doesNotMatch((await win.locator(".timeline").textContent()) ?? "", HIDDEN);
  await shot(win, shots, "22-report-after-reload");
  pass("after a reload the report is still there, and the notices, tool calls and remarks still aren't");

  await watch();
  await send("Please add a switch for sounds.");
  const failure = paper.getByRole("alert").or(paper.locator('[data-slot="alert"]')).first();
  await failure.waitFor({ timeout: 60_000 });
  const words = ((await failure.textContent()) ?? "").replace(/\s+/g, " ").trim();
  assert.match(words, /Turn failed.*“Add a switch for sounds” has ended, but the Orchestrator's turn about it failed/);
  assert.doesNotMatch((await seen())!, HIDDEN);
  await shot(win, shots, "23-report-failed");
  await win.reload();
  await paper.getByText("“Add a switch for sounds” has ended").waitFor({ timeout: 60_000 });
  pass("when the turn about an ordered job fails, the owner sees which job and that it failed, also after a reload (\"" + words + "\")");

  await send("Say The chat goes on.");
  await paper.locator("article.agent").getByText("The chat goes on.", { exact: true }).waitFor({ timeout: 30_000 });
  pass("the chat goes on after it");
  await app.close();
} finally {
  await app.close().catch(() => {});
  host.kill("SIGTERM");
  await until("the test host to exit", () => host.exitCode !== null || host.signalCode !== null, 15_000).catch(() => host.kill("SIGKILL"));
  if (process.env.LM_E2E_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
}
console.log(`\n${results.length} passed`);
