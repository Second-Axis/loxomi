// The command that lets an agent use LM like a person (test/person/person.ts), without a model and without building LM: the
// app here is Electron with LM's own shell and first window. Its web app and its built-in LM are empty.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { busy } from "../../../../packages/cli/test/room";
import { turnNote } from "../../../../packages/core/src/agent/turnNote";
import { bundleShell } from "../../scripts/shell";
import { begin, running, shopWebsite, start, stop } from "../person/person";

const desktop = join(import.meta.dir, "../.."), person = join(desktop, "test/person"), folders: string[] = [];
const settings = (folder: string) => join("/Users", userInfo().username, "Library/Preferences/ai.secondaxis.lm.person." + folder.slice(-6) + ".plist");
const gone = async (folder: string) => { for (const end = Date.now() + 20_000; existsSync(folder) && Date.now() < end;) await Bun.sleep(100); return !existsSync(folder); };
const text = (cmd: string[], env?: Record<string, string>) => { const r = Bun.spawnSync(cmd, { cwd: desktop, ...(env ? { env } : {}) }); return r.stdout.toString() + r.stderr.toString(); };
afterAll(async () => { if (!process.env.KEEP_RUN) for (const folder of folders) await stop(folder); });

test("start, click, type, look, and stop leaves nothing behind", async () => {
  const app = join(mkdtempSync(join(tmpdir(), "lm-desktop-person-")), "LM.app"), files = join(app, "Contents/Resources/app");
  cpSync(join(desktop, "node_modules/electron/dist/Electron.app"), app, { recursive: true, verbatimSymlinks: true });
  await bundleShell(files);
  writeFileSync(join(files, "package.json"), JSON.stringify({ name: "lm-desktop", productName: "LM", version: "0.0.0", main: "dist/main.js" }));
  mkdirSync(join(files, "web"));
  // The ids of the projects in which an agent works are in a file.
  writeFileSync(join(files, "web/server.js"), `const ids = () => { try { return require("node:fs").readFileSync(process.env.HOME + "/agents-work", "utf8"); } catch { return ""; } };
require("node:http").createServer(async (req, res) => { let b = ""; for await (const c of req) b += c;
  res.end(b && JSON.stringify({ workers: [{ running: ids().includes(JSON.parse(b).project) }] })); }).listen(process.env.PORT, "127.0.0.1");`);
  writeFileSync(join(files, "build-info.json"), JSON.stringify({ commit: "test", builtAt: "", version: "0.0.0" }));

  // A corner of the first window where things lie over each other. What a click hits is added to the last line.
  appendFileSync(join(files, "dist/home/index.html"), `<div class="lap"><button class="half">Half hidden</button><button class="all">All hidden</button><p class="under">Under a clear layer</p>
    <div class="menu">An open menu</div><button class="far">Far behind</button><div class="fog"></div><div class="ask" role="dialog">An open question</div><button class="clear" aria-label="The whole card"></button><p id="hits">Hits:</p></div>`);
  appendFileSync(join(files, "dist/home/home.css"), `.lap { position: fixed; right: 0; bottom: 0; width: 300px; height: 160px; background: #eee; } .lap > * { position: absolute; margin: 0; left: 0; height: 30px; }
    .half { top: 0; } .all { top: 40px; width: 100px; } .menu { top: 0; height: 75px; background: #fff; } .far, .fog { top: 0; left: 230px; width: 70px; } .half { width: 229px; } .menu { width: 150px; } .fog { background: rgb(0 0 0 / 0.1); } .ask { top: 40px; left: 200px; } .under { top: 80px; } .clear { top: 80px; width: 300px; border: 0; background: none; } #hits { top: 120px; }`);
  appendFileSync(join(files, "dist/home/home.js"), `;document.addEventListener("click", e => { if (e.target.closest(".lap")) document.getElementById("hits").textContent += " [" + (e.target.ariaLabel || e.target.textContent.trim()) + "]"; }, true);`);

  const lm = join(app, "Contents/Resources/lm");
  mkdirSync(join(lm, "packages/cli/src"), { recursive: true });
  writeFileSync(join(lm, "packages/cli/src/main.ts"), "");
  // It knows one other computer, devbox, which connects at once.
  const devbox = { id: "devbox", name: "devbox", kind: "ssh", target: "devbox", state: "disconnected", detail: "Not connected", setupNeeded: false, projects: null };
  const ready = { type: "ready", machine: "devbox", open: { machine: "devbox", project: { id: "x", path: "/srv/api", name: "api" }, url: "", origin: "", localPort: 0 } };
  writeFileSync(join(lm, "loxomi"), `#!/bin/sh\ncase "$*" in\n"machines list --json") echo '${JSON.stringify({ ok: true, machines: [devbox] })}';;\n"machines connect devbox"*) echo '${JSON.stringify(ready)}'; exec cat;;\n*) exit 1;;\nesac\n`, { mode: 0o755 });
  writeFileSync(join(lm, "bundle.json"), JSON.stringify({ id: "0".repeat(12) + "-" + "0".repeat(12), commit: "test", bun: "test" }));

  const folder = await begin(), home = join(folder, "home");
  folders.push(folder);
  await start(folder, "new", app, "HEAD");
  const mac = (...args: string[]) => text([join(folder, "mac"), ...args]);

  const picture = /^PICTURE (\S+\.png)  window “Projects — LM”$/m.exec(mac("look"))?.[1];
  expect(readFileSync(picture!).subarray(1, 4).toString()).toBe("PNG");
  expect(mac("read")).toMatch(/LM needs Claude Code or Codex[^]*Not installed\nInstall Codex/);
  // A click by words goes to the part that a person sees. What they can't reach isn't clicked, and nothing is hit in its place.
  mac("click", "Half hidden");
  expect(mac("click", "All hidden")).toContain("Something lies over “All hidden”: “An open menu”.");
  expect(mac("click", "Far behind")).toContain("Something lies over “Far behind”: “An open question”.");
  mac("click", "Under a clear layer");
  expect(mac("read")).toContain("Hits: [Half hidden] [The whole card]\n");
  // The installer's stand-in runs, and LM finds the Codex that it put into this person's home.
  mac("click", "Install Codex");
  for (const end = Date.now() + 20_000; !existsSync(join(home, ".local/bin/codex")) && Date.now() < end;) await Bun.sleep(200);
  mac("wait", "1");
  expect(mac("read")).not.toContain("Install Codex");
  // Words go into the box that has the cursor, and read shows what stands in it.
  mac("click", "Machines"); mac("click", ...(/^ +(\d+) (\d+)/m.exec(mac("click", "Add Computer…"))?.slice(1) ?? ["Add Computer…"]));
  mac("click", "Host name or IP address"); mac("type", "studio", "mac");
  expect(mac("read")).toContain("Host name or IP address: “studio mac”");
  mac("press", "Cmd+A"); mac("press", "Cmd+X");
  expect(mac("read")).toContain("Host name or IP address: (empty)");
  mac("press", "Cmd+V");
  expect(mac("read")).toContain("Host name or IP address: “studio mac”");
  // Enter is the form's main button, not Cancel (task 1533).
  mac("press", "Cmd+A"); mac("press", "Cmd+X"); mac("press", "Enter");
  expect(mac("read")).toContain("Enter the computer's host name or IP address.");
  mac("click", "Cancel");
  expect(mac("read")).not.toContain("Host name or IP address");
  // The Mac's own windows, and the keys of the menu bar.
  expect(mac("press", "Cmd+O")).toContain("A MAC FOLDER PICKER IS OPEN");
  expect(mac("folder", "cancel")).not.toContain("PICKER");
  expect(mac("close")).toContain("LM has no window open");
  expect(mac("start")).toContain("window “Machines — LM”");
  // Quit: LM says once that its agents go on, and only while one works (task 1577).
  mac("press", "Cmd+O"); mac("folder", "~/projects/shop"); mac("click", "Projects");
  expect(mac("read")).toContain("/home/projects/shop");
  expect(mac("quit")).toBe("LM is closed.\n");
  expect(mac("start")).toContain("window “Projects — LM”");
  const id = (text: string) => createHash("sha256").update(text).digest("hex"), here = id(join(home, "projects/shop"));
  writeFileSync(join(home, "agents-work"), here);
  expect(mac("press", "Cmd+Q")).toContain("A MAC DIALOG IS OPEN: “Your agents keep working after you quit LM” To stop them, click Cancel, then Stop Agents next to the project in the Projects window (⌘1). Buttons: [Quit] [Cancel].");
  expect(mac("dialog", "Cancel")).toMatch(/^PICTURE [^\n]+“Projects — LM”\n$/);
  expect(mac("quit")).toBe("LM is closed.\n");
  // The same with a project on another computer and one of a team: LM asks about them by the ids that its page knows.
  const data = join(home, "Library/Application Support/LM"), saved = JSON.parse(readFileSync(join(data, "settings.json"), "utf8")), team = id("team");
  expect(saved.saidAgentsGoOn).toBe(true);
  writeFileSync(join(data, "settings.json"), JSON.stringify({ ...saved, saidAgentsGoOn: undefined }));
  writeFileSync(join(data, "teams", team + ".json"), JSON.stringify({ version: 1, page: "https://team.example", relay: "https://relay.example", client: { id: "x" }, joinedAt: "2026-12-24T00:00:00Z",
    joined: { factory: { id: "f" }, owner: { name: "Kabir" }, project: { id: team, name: "Atlas", remotes: [] } } }), { mode: 0o600 });
  writeFileSync(join(home, "agents-work"), [here, id("lm-machine\ndevbox\n/srv/api"), team].join(" "));
  expect(mac("start")).toContain("window “Projects — LM”");
  mac("click", "Open Atlas"); mac("window", "1");
  mac("click", "Machines"); mac("click", "Connect…"); mac("type", "/srv/api");
  expect(mac("press", "Enter")).toContain("“api — devbox”");
  expect(mac("press", "Cmd+Q")).toContain("To stop the ones on this Mac, click Cancel, then Stop Agents next to the project in the Projects window (⌘1).\n"
    + "The agents on devbox don't run on this Mac. To stop one, click Cancel, open its chat and click Stop.\nThe agents on Kabir's Mac don't run on this Mac. Buttons: [Quit] [Cancel].");
  expect(mac("dialog", "Quit")).toContain("LM isn't running.");
  expect(mac("start")).toContain("window “Projects — LM”");
  // Whoever doesn't have this start's key gets nothing.
  const at = /http:\/\/127\.0\.0\.1:\d+\//.exec(readFileSync(join(folder, "mac"), "utf8"))![0];
  expect(await Promise.all([{ "x-key": "" }, { "x-key": "guess" }].map(async headers => (await fetch(at, { method: "POST", body: "look\0", headers })).status))).toEqual([403, 403]);
  expect([statSync(join(folder, "key")).mode & 0o77, statSync(folder).mode & 0o77]).toEqual([0, 0]);

  expect(running(folder).length).toBeGreaterThan(4);
  const programs = running(folder);
  expect(await stop(folder)).toEqual([]);
  expect([existsSync(folder), existsSync(settings(folder)), programs.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } })]).toEqual([false, false, []]);
}, 240_000);

test("a start that breaks off is cleaned up, and so is a run that nobody stops", async () => {
  const broken = text([process.execPath, "-e", `const { begin } = await import(${JSON.stringify(join(person, "person.ts"))}); console.log(await begin()); process.kill(process.pid, "SIGKILL");`]).trim();
  expect(broken).toMatch(/^\/private\/tmp\/lm-person-\w{6}$/);
  folders.push(broken);
  const folder = await begin(), file = join(folder, "run.json"), run = JSON.parse(readFileSync(file, "utf8"));
  folders.push(folder);
  expect(run.until - Date.now()).toBeGreaterThan(119 * 60_000);
  expect(await gone(broken)).toBe(true);
  expect(existsSync(folder)).toBe(true);
  writeFileSync(file, JSON.stringify({ ...run, ready: true, until: Date.now() }));
  expect(await gone(folder)).toBe(true);
}, 60_000);

test("stop takes only the folder of a run", async () => {
  await expect(stop("/private/tmp/lm-person-tools-1282")).rejects.toThrow("Not the folder of a run");
  await expect(stop("/private/tmp/lm-person-abcdef/..")).rejects.toThrow("Not the folder of a run");
});

test("no start while the Mac is busy", () => {
  const limit = { load: 2, memory: 40, charge: 30 };
  expect(busy(limit, { load: 2, memory: 40 })).toBeUndefined();
  expect(busy(limit, { load: 2.4, memory: 80 })).toBe("The Mac is busy: 2.4 programs want each processor. The limit is 2.");
  expect(busy(limit, { load: 1, memory: 39 })).toBe("Only 39% of the memory is free. It takes 40%.");
  expect(busy(limit, { load: 1, memory: 80, charge: 12 })).toBe("The Mac runs on its battery, which is at 12%. It takes 30%.");
});

test("LM's programs reach this Mac, also through a socket file, and nothing else", () => {
  const folder = mkdtempSync(join(tmpdir(), "lm-desktop-person-"));
  expect(text([process.execPath, "--define", "PERSON_FOLDER=" + JSON.stringify(folder), "--preload", join(person, "guard.ts"), "-e", `
    const answer = { fetch: () => new Response("here") }, sock = ${JSON.stringify(join(folder, "s"))}, port = Bun.serve({ ...answer, hostname: "127.0.0.1", port: 0 }).port;
    Bun.serve({ ...answer, unix: sock });
    const ask = (url, o) => fetch(url, o).then(r => r.text(), e => e.code);
    console.log(await ask("http://127.0.0.1:" + port), await ask("http://link/status", { unix: sock }), await ask("http://192.0.2.1/"));
    process.exit();`]).trim()).toBe("here here ConnectionRefused");
}, 20_000);

/** The stand-in for Codex, with one turn of this agent. answer: what LM says to its calls. decide: what LM says when it asks
 *  for approval, with the message that LM puts into the turn when nobody answered. */
async function standIn(instructions: string, input: string, answer: (tool: string) => string | undefined, o: { home?: string; cwd?: string; decide?: { yes: boolean; note?: string } } = {}) {
  const home = o.home ?? personHome();
  const codex = Bun.spawn([process.execPath, join(person, "codex-person.ts"), "app-server"], { env: { PATH: "/usr/bin:/bin", HOME: home, LM_PERSON_HOME: home }, stdin: "pipe", stdout: "pipe" });
  const send = (m: object) => { codex.stdin.write(JSON.stringify(m) + "\n"); codex.stdin.flush(); };
  send({ id: 3, method: "account/rateLimits/read" });
  send({ id: 1, method: "thread/start", params: { developerInstructions: instructions, cwd: o.cwd } });
  send({ id: 2, method: "turn/start", params: { threadId: "t", input: [{ type: "text", text: input }] } });
  const calls: { tool: string; arguments: any }[] = [], said: string[] = [], asked: any[] = [];
  let rest = "", plan: any;
  read: for await (const chunk of codex.stdout as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + new TextDecoder().decode(chunk)).split("\n");
    rest = lines.pop()!;
    for (const m of lines.map(l => JSON.parse(l))) {
      if (m.id === 3) plan = m.result.rateLimits;
      if (m.method === "item/completed" && m.params.item.text) said.push(m.params.item.text);
      if (m.method === "turn/completed") break read;
      if (m.method === "item/commandExecution/requestApproval") {
        asked.push(m.params);
        if (o.decide?.note) send({ id: 100, method: "turn/steer", params: { input: [{ type: "text", text: o.decide.note }] } });
        send({ id: m.id, result: { decision: o.decide?.yes ? "accept" : "decline" } });
      }
      if (m.method !== "item/tool/call") continue;
      calls.push(m.params);
      const text = answer(m.params.tool);
      if (text === undefined) break read;
      send({ id: m.id, result: { contentItems: [{ type: "inputText", text }], success: true } });
    }
  }
  codex.kill();
  return { calls, said, asked, plan };
}
const personHome = () => { const home = join(mkdtempSync(join(tmpdir(), "lm-desktop-person-")), "home"); mkdirSync(home); return home; };
const agentText = async (id: string, name: string, role: string) => (await import(join(desktop, "../../packages/core/src/factory/definition.ts")))
  .composeInstructions({ shared: "" }, { id, name, role, purpose: "", files: new Map(), skills: new Map() }, "") as string;

test("the stand-in for Codex knows its agent and its task from what LM writes today", async () => {
  const { calls } = await standIn(await agentText("setup", "Setup", "setup"), turnNote({ task: 7, queue: { rows: [], open: [] } }) + "\nStudy this project.", () => undefined);
  expect(calls).toMatchObject([{ tool: "loxomi_factory_task", arguments: { task: 7 } }]);
}, 20_000);

test("the stand-in for Codex tells the person that a job is done, in the way that its version of LM has", async () => {
  const { CHAT_TELL_RULE } = await import(join(desktop, "../../packages/cli/src/chatTell.ts"));
  const rules = await agentText("orchestrator", "Orchestrator", "orchestrator"), wake = turnNote({ chat: "hidden", task: 7, waiting: true }) + '\n{"queueWake":{"task":7,"revision":4,"reason":"result","from":"worker-1"}}';
  const answers = (told: string) => (tool: string) => tool === "loxomi_factory_task" ? JSON.stringify({ task: { id: 7, status: "done" }, result: { text: "The soap costs $7." } }) : told;
  const now = await standIn(rules + "\n" + CHAT_TELL_RULE, wake, answers("It is in the chat now."));
  expect([now.calls.at(-1), now.said]).toMatchObject([{ tool: "loxomi_chat_tell", arguments: { text: "Done: The soap costs $7." } }, []]);
  // A person's message joined the turn, so they see its words.
  expect((await standIn(rules + "\n" + CHAT_TELL_RULE, wake, answers("Not sent: the person sees what you write in this turn."))).said).toEqual(["Done: The soap costs $7."]);
  const before = await standIn(rules, wake, answers(""));
  expect([before.calls.length, before.said]).toEqual([1, ["Done: The soap costs $7."]]);
}, 20_000);

test("the stand-in for Codex shortens a job's title after a part of the sentence or a word", async () => {
  const rules = await agentText("orchestrator", "Orchestrator", "orchestrator");
  const title = async (words: string) => (await standIn(rules, words, () => undefined)).calls[0]!.arguments.jobs[0].title;
  expect(await title("The price list says that Lavender soap costs $7, but on the page it still says $6.")).toBe("The price list says that Lavender soap costs $7");
  expect(await title("Please make the opening hours on the page easier to find for people on a phone")).toBe("Make the opening hours on the page easier to find for…");
  expect(await title("Please change the price of Lavender soap to $7.")).toBe("Change the price of Lavender soap to $7");
}, 30_000);

test("the plan of the stand-in for Codex is full again at one time, whenever somebody looks", async () => {
  const home = personHome(), since = Date.now() - 45 * 60_000;
  writeFileSync(join(home, "../run.json"), JSON.stringify({ since }));
  const { plan } = await standIn("", "Hello", () => undefined, { home });
  expect([plan.primary.resetsAt, plan.secondary.resetsAt]).toEqual([9_000, 400_000].map(s => Math.floor(since / 1000) + s));
}, 20_000);

test("in a project with Git, the stand-in for Codex commits only what the person allows", async () => {
  const { APPROVAL_ANSWER_LABEL } = await import(join(desktop, "../../packages/core/src/agent/wake.ts")), { waitingForOwner } = await import(join(desktop, "../../packages/core/src/policy/desk.ts"));
  const { ownerText } = await import(join(desktop, "../../packages/core/src/factory/ownerMessage.ts"));
  const home = personHome(), cwd = join(home, "projects/shop-website");
  shopWebsite(home);
  const git = (...args: string[]) => text(["/usr/bin/git", "-C", cwd, ...args], { HOME: home, PATH: "/usr/bin:/bin" }).trim();
  expect([git("log", "--format=%s"), git("status", "--short")]).toEqual(["Add the cedar candle\nAdd the price list\nThe first page", ""]);
  // The page has the change already, as it does when the person's answer comes late. So nothing waits half a minute here.
  appendFileSync(join(cwd, "index.html"), "<!-- Task 7: Change the price -->\n");
  const worker = await agentText("worker-1", "Heron", "worker"), wake = turnNote({ task: 7, queue: { rows: [], open: [] } }) + '\n{"queueWake":{"task":7,"revision":4,"reason":"assigned","from":"orchestrator"}}';
  const turn = async (decide: { yes: boolean; note?: string }, more = "") => {
    const { calls, asked } = await standIn(worker, wake + more, tool => tool === "loxomi_factory_task" ? JSON.stringify({ task: { id: 7, title: "Change the price", status: "queued" } }) : "{}", { home, cwd, decide });
    const { status, result } = calls.at(-1)!.arguments, commit = /commit (\w+) on/.exec(result)?.[1];
    // LM refuses some words for the owner, and with them the whole update.
    for (const { arguments: a } of calls.filter(c => c.tool === "loxomi_factory_task_update")) { expect(ownerText(a.ownerText)).toBe(a.ownerText); if (commit) expect(a.ownerText).not.toContain(commit); }
    return { asked: asked.map(a => a.command), status, result };
  };
  const command = `/bin/zsh -lc 'git commit -qm "Task 7" index.html'`, late = (decision: string) => "\n" + APPROVAL_ANSWER_LABEL + JSON.stringify({ ownerAnswer: { task: 7, action: command, decision } });
  expect(await turn({ yes: false, note: waitingForOwner("commandExecution") })).toEqual({ asked: [command], status: "blocked", result: undefined });
  expect(await turn({ yes: false })).toMatchObject({ asked: [command], status: "done", result: expect.stringContaining("because you said no") });
  expect(await turn({ yes: true }, late("denied"))).toMatchObject({ asked: [], status: "done", result: expect.stringContaining("because you said no") });
  expect(git("log", "-1", "--format=%s")).toBe("Add the cedar candle");
  const { result } = await turn({ yes: true }, late("approved"));
  expect(git("log", "-1", "--format=%s %an")).toBe("Task 7 Sam");
  expect(result).toContain("It is commit " + git("rev-parse", "--short", "HEAD") + " on the branch main.");
  expect(git("status", "--short")).toBe("");
}, 60_000);
