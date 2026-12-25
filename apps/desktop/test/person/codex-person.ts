// A stand-in for Codex that behaves like a small team would, without a model and without the network:
// the setup agent studies the project and adds one agent, the orchestrator answers questions and hands out work,
// and a worker does it. person.ts compiles it for each run, with the home of the person in it.
//
// In a project with Git, the worker commits its change. The real Codex can't write into .git by itself, so it asks the person
// before each commit, and so does this one.
//
// The plan runs out when <folder>/plan-empty holds a time in epoch seconds, also in the middle of a turn, and has room
// again after that time:  echo $(($(date +%s) + 600)) > <folder>/plan-empty
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2), cmd = args.join(" ");
const home = process.env.LM_PERSON_HOME!, folder = join(home, ".."), auth = join(process.env.CODEX_HOME || join(home, ".codex"), "auth.json");
const trace = (t: string) => { try { appendFileSync(join(folder, "logs", "codex.log"), new Date().toISOString() + " " + process.pid + " " + t + "\n"); } catch { /* no log */ } };
const out = (m: unknown) => void process.stdout.write(JSON.stringify(m) + "\n");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
if (args[0] === "--version") { console.log("codex-cli 0.141.0"); process.exit(0); }
if (cmd.startsWith("login status")) { console.log(existsSync(auth) ? "Logged in using ChatGPT" : "Not logged in"); process.exit(existsSync(auth) ? 0 : 1); }
if (cmd.startsWith("login --device-auth")) {
  // driver.ts makes this file when the person enters the code on OpenAI's page.
  const done = join(folder, "signed-in");
  rmSync(done, { force: true });
  console.log("Open https://auth.openai.com/codex/device and enter ABCD-EFGHJ");
  for (let i = 0; i < 9000 && !existsSync(done); i++) await sleep(100);
  if (!existsSync(done)) process.exit(1);
  writeFileSync(auth, '{"stub":true}\n', { mode: 0o600 }); console.log("Successfully logged in"); process.exit(0);
}
if (args[0] !== "app-server") process.exit(2);

const emptyUntil = () => { try { const t = Number(readFileSync(join(folder, "plan-empty"), "utf8")); return t * 1000 > Date.now() ? t : 0; } catch { return 0; } };
class PlanEmpty extends Error {}
/** Work that takes a while. The plan can run out in the middle of it, as it does with the real Codex. */
const work = async (ms: number) => { for (let i = 0; i < ms / 500; i++) { await sleep(500); if (emptyUntil()) throw new PlanEmpty(); } };
/** Each turn is a program of its own. The plan's times have to be the same in all of them, so they count from the start of the run. */
const began = (() => { try { return Math.floor(JSON.parse(readFileSync(join(folder, "run.json"), "utf8")).since / 1000); } catch { return Math.floor(Date.now() / 1000); } })();
const figures = () => { const until = emptyUntil(); return { primary: { usedPercent: until ? 100 : 12, windowDurationMins: 300, resetsAt: until || began + 9_000 }, secondary: { usedPercent: 41, windowDurationMins: 10_080, resetsAt: began + 400_000 } }; };
const email = () => { try { return JSON.parse(readFileSync(auth, "utf8")).email ?? "dana@example.com"; } catch { return "dana@example.com"; } };
/** Shortened as a person would: after a part of the sentence, or else after a word. */
const short = (text: string, most: number) => {
  if (text.length <= most) return text;
  const words = text.slice(0, most).replace(/\s+\S*$/, ""), part = /^.{20,}(?=[,;:.]\s)/.exec(words)?.[0];
  return part ?? words + "…";
};
const waiting = new Map<number, (v: any) => void>();
let calls = 900, instructions = "", cwd = process.cwd(), stopped = false;
/** Why LM let a step go on without an answer. It says so in a message into the turn, just before it declines the step. */
let unanswered = "";
async function turn(id: string, threadId: string, text: string) {
  const say = (t: string) => out({ method: "item/completed", params: { threadId, turnId: id, item: { id: "m" + ++calls, type: "agentMessage", text: t } } });
  const call = (tool: string, input: object) => new Promise<string>(done => {
    const rid = ++calls; waiting.set(rid, r => { const t = r.contentItems?.[0]?.text ?? ""; trace("  " + tool + " -> " + t.slice(0, 300)); done(t); });
    out({ method: "item/tool/call", id: rid, params: { threadId, turnId: id, tool: "loxomi_" + tool, arguments: { _intent: "Go on with the work", ...input }, callId: "c" + rid } });
  });
  /** A step of Codex itself, which LM shows in the agent's chat. */
  const step = (type: string, fields: object) => {
    const item = { id: "i" + ++calls, type, ...fields }, send = (when: string, status: string) => out({ method: "item/" + when, params: { threadId, turnId: id, item: { ...item, status } } });
    send("started", "inProgress");
    return { id: item.id, end: (ok: boolean) => send("completed", ok ? "completed" : "failed") };
  };
  /** Runs a command that Codex may not run by itself. False: the person said no. */
  const allowed = async (itemId: string, command: string, reason: string) => {
    const rid = ++calls;
    unanswered = "";
    const yes = await new Promise<boolean>(done => {
      waiting.set(rid, r => done(r.decision === "accept"));
      out({ method: "item/commandExecution/requestApproval", id: rid, params: { threadId, turnId: id, itemId, startedAtMs: Date.now(), reason, command, cwd } });
    });
    trace("  asked for " + command + " -> " + (yes ? "yes" : unanswered || "no"));
    return yes;
  };
  const who = /persistent LM identity is (.+?) \((.+?)\)/.exec(instructions)?.[2] ?? "";
  const lines = text.trim().split("\n").filter(l => l.trim()), last = lines.at(-1) ?? "", wake = /"queueWake":\s*(\{[^}]*\})/.exec(lines.slice(-4).join("\n"))?.[1];
  // LM names the turn's task in a line of its own (turnNote.ts). Versions before 2be6e2ea had it in the instructions.
  const about = /^LM about this turn: (\{.*\})$/m.exec(text + "\n" + instructions)?.[1];
  const task = Number(/"task":(\d+)/.exec(wake ?? "")?.[1] ?? (about ? JSON.parse(about).task : /shared queue task (\d+)/i.exec(instructions + text)?.[1]) ?? NaN);
  trace(who + " task " + task + " wake " + (wake ?? "-") + " last: " + last.slice(0, 300));
  const read = async (n: number) => { try { return JSON.parse(await call("factory_task", { task: n })); } catch { return undefined; } };
  if (who === "setup" && Number.isFinite(task)) {
    const t = await read(task);
    if (!t || ["done", "cancelled"].includes(t.task.status)) { say("Nothing is left to do."); return; }
    await call("factory_task_update", { task, status: "in_progress", ownerText: "I am reading your project to find out which agents it needs." });
    say("I read the project's files first.");
    await sleep(25_000);
    await call("factory_spawn", { id: "shop-prices", name: "Shop prices", instructions: "Look after prices.csv. Once a day, check that every price in index.html equals the one in prices.csv. Report a difference as a task.", role: "watcher",
      monitors: [{ every: "1d", reason: "Compare the prices on the page with the price list" }] });
    await call("factory_task_update", { task, status: "done", result: "Created one agent: Shop prices. It compares the prices on the page with the price list once a day. A small project needs no more.",
      ownerText: "Your team is ready. I added one agent, Shop prices: once a day it checks that the prices on your page match your price list. Everything else, the orchestrator hands out as it comes." });
    say("The team is ready.");
    return;
  }
  if (/orchestrator/.test(who)) {
    if (wake) {
      const w = JSON.parse(wake), t = await read(w.task);
      if (!/^(result|untold)$/.test(w.reason) || !t?.result) { say("Noted."); return; }
      const report = "Done: " + (typeof t.result === "string" ? t.result : t.result.text ?? "the change is in.");
      // The person sees nothing of a turn like this but what chat_tell says. Versions before c466dee9 don't have that tool.
      if (!/\bchat_tell\b/.test(instructions) || /^Not sent/.test(await call("chat_tell", { text: report }))) say(report);
      return;
    }
    let words = last; try { const row = JSON.parse(last); if (Array.isArray(row)) words = String(row.at(-1)); } catch { /* plain words */ }
    await sleep(2500);
    if (/^(hi|hello|hey)\b/i.test(words) && words.length < 30) { say("Hello. What should the team do in this project?"); return; }
    if (/\?\s*$/.test(words) || /^(what|how|who|where|which|why|when|is|are|does|do|can)\b/i.test(words)) {
      const files = readdirSync(cwd).filter(f => !f.startsWith(".")).sort();
      say("This project has " + files.length + " files: " + files.join(", ") + ". It is a small web shop: `index.html` is the page and `prices.csv` the price list.");
      return;
    }
    if (/queueWake|factory_task works in this turn/.test(text.slice(-1500))) { say("Noted."); return; }
    const title = short(words.replace(/[.!\s]+$/, "").replace(/^please\s+/i, ""), 58);
    const got = await call("factory_dispatch", { request: "job-" + crypto.randomUUID(), jobs: [{ title: title.length < 12 ? "Do this: " + title : title[0]!.toUpperCase() + title.slice(1), outcome: words, history: "None.", coordination: "None.", verify: "Open the page and look.", candidates: [],
      ownerText: "You asked for this: " + short(words, 160) }] });
    say(/^(error|denied)/i.test(got) ? "I couldn't hand this out: " + got.slice(0, 200) : "I gave this to a worker. You find it on the Queue, and I tell you here when it is done.");
    return;
  }
  if (Number.isFinite(task)) {
    const t = await read(task);
    if (!t || ["done", "cancelled"].includes(t.task.status)) { say("Nothing is left to do."); return; }
    // The turn after the person's late answer finds the change in the page already.
    const page = join(cwd, "index.html"), mark = "<!-- Task " + task + ": " + t.task.title.replace(/-->/g, "") + " -->\n", now = () => { try { return readFileSync(page, "utf8"); } catch { return ""; } };
    const late = /^The owner's answer to your tool call .*"decision":"(\w+)"/m.exec(text)?.[1];
    await call("factory_task_update", { task, status: "in_progress", ownerText: late ? "I have your answer and go on." : "I am changing the page now. After that I open it once and look." });
    if (!now().includes(mark)) {
      say("I look at index.html first.");
      await work(30_000);
      const change = step("fileChange", { changes: [{ path: page, kind: { type: "update", move_path: null }, diff: "@@\n+" + mark }] });
      try { appendFileSync(page, mark); change.end(true); } catch { change.end(false); }
    }
    let saved = "", told = "";
    if (existsSync(join(cwd, ".git"))) {
      const commit = `git commit -qm "Task ${task}" index.html`, command = "/bin/zsh -lc '" + commit + "'", run = step("commandExecution", { command, cwd });
      const yes = late !== "denied" && await allowed(run.id, command, "May I save this change in the project's Git history?");
      const git = (...a: string[]) => Bun.spawnSync(a, { cwd, stderr: "pipe" }), did = yes ? git("/bin/zsh", "-lc", commit) : undefined;
      run.end(did?.exitCode === 0);
      if (!yes && unanswered) {
        await call("factory_task_update", { task, status: "blocked", note: "The change is made. Its commit waits for the owner's approval.", ownerText: "The page is changed. I only need your yes to save the change in the project's Git history." });
        say("I go on when the commit is approved.");
        return;
      }
      saved = !did ? " It isn't committed, because you said no to that." : did.exitCode ? " The commit failed: " + did.stderr.toString().trim().slice(0, 200)
        : " It is commit " + git("git", "rev-parse", "--short", "HEAD").stdout.toString().trim() + " on the branch " + git("git", "branch", "--show-current").stdout.toString().trim() + ".";
      // LM takes no commit id in its words for the owner.
      told = !did ? saved : did.exitCode ? " Saving it in the project's Git history failed." : " It is saved in the project's Git history.";
    }
    await call("factory_task_update", { task, status: "done", result: "“" + t.task.title + "” is in index.html." + saved + " I opened the page and it looks right.", ownerText: "This is done, and I opened the page to check it." + told });
    say("Done.");
    return;
  }
  say("I'm here. The orchestrator gives me my work.");
}
for await (const line of createInterface({ input: process.stdin })) {
  let m: any; try { m = JSON.parse(line); } catch { continue; }
  if (!m.method && waiting.has(m.id)) { waiting.get(m.id)!(m.result ?? {}); waiting.delete(m.id); continue; }
  const { id, method = "", params: p = {} } = m;
  if (id === undefined || id === null) continue;
  if (method === "initialize") out({ id, result: {} });
  else if (method === "account/read") out({ id, result: { account: existsSync(auth) ? { type: "chatgpt", email: email(), planType: "plus" } : null } });
  else if (method === "account/rateLimits/read") out({ id, result: { rateLimits: figures() } });
  else if (method === "model/list") out({ id, result: { data: [{ model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"].map(reasoningEffort => ({ reasoningEffort })) }] } });
  else if (/^thread\/(start|resume)$/.test(method)) { if (p.cwd) cwd = p.cwd; instructions = p.developerInstructions ?? ""; out({ id, result: { thread: { id: p.threadId ?? "thread-" + crypto.randomUUID() }, model: p.model ?? "gpt-6.3-astra" } }); }
  else if (method === "turn/start") {
    const turnId = "turn-" + process.pid + "-" + ++calls;
    out({ id, result: { turn: { id: turnId } } });
    const text = (p.input ?? []).filter((i: any) => i.type === "text").map((i: any) => i.text).join("\n");
    void turn(turnId, p.threadId, text).then(() => undefined, e => { trace("turn failed " + e); return e; }).then(e => {
      // The real Codex sends the full window's figures before it ends the turn.
      if (e instanceof PlanEmpty) out({ method: "account/rateLimits/updated", params: { rateLimits: figures() } });
      if (!stopped) out({ method: "turn/completed", params: { threadId: p.threadId, turn: { id: turnId,
      ...(e instanceof PlanEmpty ? { status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } } : { status: "completed" }) } } }); });
  } else if (method === "turn/interrupt") { stopped = true; out({ id, result: {} }); }
  else if (method === "turn/steer") {
    unanswered = /^(waiting for the owner's approval|error: ).*/m.exec((p.input ?? []).map((i: any) => i.text ?? "").join("\n"))?.[0] ?? unanswered;
    out({ id, result: { turnId: p.expectedTurnId } });
  }
  else out({ id, error: { code: -32601, message: "stand-in" } });
}
