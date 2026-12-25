// Task 648: every job that a restart cuts off goes on by itself, once. Real LM hosts, one after the other, in one
// throwaway HOME, with a stub `claude` that works in steps and writes down each one.
//
//   bun packages/cli/test/restart-run.ts [--stop=SIGTERM|SIGKILL|crash|agents] [--times=N] [--unknown] [--from=<checkout>] [--to=<checkout>]
//
// SIGTERM stops the host. SIGKILL kills only the host, so its CLIs go on. crash kills the host and all it started. agents
// uses `lm agents stop` and `lm agents start`. --from and --to are LM checkouts and default to this one, so an update is
// tested by naming the old one. --times=4 cuts the same work off until the host gives it up. --unknown (with SIGKILL) takes
// the start time of two CLIs off the record, so the next host can't tell what they are. Beside each run, a host of another
// project is at work and a `claude` that was started by hand waits. Neither may be touched. Prints what each job did, then
// PASS or FAIL lines. No provider, no real credential, no Keychain: a preload in the project keeps keys in files and refuses
// every address but this Mac's.
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { processes } from "../src/protocol";
import { alive, checks, freePort, HERE, option, realHosts, rows, until } from "./realHosts";

const times = Number(option("times") ?? 1);
const unknown = process.argv.includes("--unknown");
const how = option("stop") ?? (unknown ? "SIGKILL" : "SIGTERM"), from = resolve(option("from") ?? HERE), to = resolve(option("to") ?? HERE);

// The stub works through "PLAN <name> <steps> <ms> [command]". It finds its plan in the task it was woken for, or in the
// words it was given. Before each step it looks at what is done already, as the host's note asks. "CALLS <base64>" makes
// it call LM's tools. No plan gets past step 3 before the first host is gone, however slow this Mac is. A resumed run
// first closes a turn of its own for the command that was cut off, as Claude Code does.
const claude = (notes: string) => `const dir = ${JSON.stringify(notes)};
if (process.argv.includes("--by-hand")) await Bun.sleep(10 * 60_000);
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const read = (file) => { try { return fs.readFileSync(dir + "/" + file, "utf8").trim().split("\\n").filter(Boolean); } catch { return []; } };
const note = (file, line) => fs.appendFileSync(dir + "/" + file, line + "\\n");
const resume = arg("--resume"), session = resume ?? "s-" + process.pid;
// Like the real CLI, it goes on when nobody reads it any more.
const send = (x) => { try { fs.writeSync(1, JSON.stringify({ session_id: session, ...x }) + "\\n"); } catch {} };
const lm = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers.loxomi;
let calls = 0;
async function call(name, args) {
  const res = await fetch(lm.url, { method: "POST", headers: { ...lm.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++calls, method: "tools/call", params: { name, arguments: args } }) });
  const { result } = await res.json();
  note("tools.log", JSON.stringify({ name, args, text: result.content[0].text.slice(0, 300) }));
  return result.content[0].text;
}
if (resume && !fs.existsSync(dir + "/" + resume)) {
  send({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID" });
  process.exit(1);
}
const cutCommand = resume && fs.readFileSync(dir + "/" + resume, "utf8").includes("command open");
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.type !== "user") continue;
  const content = m.message.content, text = typeof content === "string" ? content : content.map((c) => c.text ?? "").join("\\n");
  const life = (state) => send({ type: "command_lifecycle", command_uuid: m.uuid, state });
  if (cutCommand) {
    send({ type: "system", subtype: "task_notification", task_id: "one", status: "stopped" });
    life("queued"); send({ type: "system", subtype: "init", model: "stub" });
    send({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", origin: { kind: "task-notification" }, usage: { output_tokens: 0 } });
  }
  life("started"); send({ type: "system", subtype: "init", model: "stub" });
  fs.writeFileSync(dir + "/" + session, "");
  const wake = /"task":(\\d+)/.exec(text), task = wake ? Number(wake[1]) : null;
  const request = task === null ? text : await call("factory_task", { task });
  const asked = /CALLS ([\\w+/=]+)/.exec(text);
  // News about somebody else's task is only read, and so is LM's question about one that is closed (untold).
  const plan = asked || /"reason":"(result|blocked|stuck|untold)"/.test(text) ? null : /PLAN (\\w+) (\\d+) (\\d+)( command)?/.exec(request);
  if (/HOLD/.test(request) && /"reason":"assigned"/.test(text)) await call("factory_task_update", { task, status: "in_progress", note: "Paused behind task A on purpose.", _intent: "wait" });
  note("turns.log", JSON.stringify({ pid: process.pid, resume: resume ?? null, session, task, plan: plan?.[1] ?? null, cut: text.includes("cut off your last turn"), text }));
  const said = [];
  if (!plan) {
    for (const [name, args] of asked ? JSON.parse(Buffer.from(asked[1], "base64").toString()) : []) {
      // "in": so many ms from the call, not from when the test asked for it. A call that arrives later than that is made again.
      const { in: soon, ...rest } = args, make = () => call(name, soon ? { ...rest, at: new Date(Date.now() + soon).toISOString() } : args);
      let answer = await make();
      while (soon && answer.includes("in the future")) answer = await make();
      said.push(answer.slice(0, 60));
    }
  } else {
    const [, name, steps, ms, command] = plan;
    if (task !== null) await call("factory_task_update", { task, status: "in_progress", _intent: "start" });
    let child;
    if (command) {
      // It ends by itself once the folder of the run is gone, also if this process is killed before it wrote the number down.
      child = Bun.spawn(["/bin/sh", "-c", "while echo tick >> '" + dir + "/command-" + name + ".log'; do sleep 0.1; done"]);
      started(child.pid);
      note("commands.log", String(child.pid));
      process.on("SIGTERM", () => { child.kill(); process.exit(143); }); // as Claude Code does
      fs.writeFileSync(dir + "/" + session, "command open");
      send({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "one", task_type: "local_bash" }] });
    }
    for (let i = 1; i <= Number(steps); i++) {
      if (read("steps.log").some((l) => l.startsWith(name + " " + i + " "))) continue;
      while (i > 3 && !fs.existsSync(dir + "/host-gone")) await Bun.sleep(25);
      await Bun.sleep(Number(ms));
      note("steps.log", name + " " + i + " " + process.pid);
      send({ type: "assistant", message: { content: [{ type: "text", text: name + " " + i }], usage: { input_tokens: 10, output_tokens: 5 } } });
    }
    if (child) { child.kill(); send({ type: "system", subtype: "background_tasks_changed", tasks: [] }); }
    fs.writeFileSync(dir + "/" + session, "");
    if (task !== null) await call("factory_task_update", { task, status: "done", result: name + " finished", _intent: "finish" });
    said.push(name + " finished");
  }
  const result = said.join(" ") || "Noted.";
  send({ type: "assistant", message: { content: [{ type: "text", text: result }], usage: { input_tokens: 10, output_tokens: 5 } } });
  send({ type: "result", subtype: "success", is_error: false, num_turns: 1, result, origin: { kind: "unclassified" } });
  process.exit(0);
}
process.exit(0); // Its input ended without a message, as when a host that only wanted the list of models is gone.
`;
const h = await realHosts(how, ["project", "elsewhere"], claude);
const { agentsDb, bin, cwd, env, http, ledgerDb, lines, lm, say } = h, elsewhere = h.dirs[1]!, start = h.start;
const stop = (checkout: string) => h.stop(checkout, [...turns().filter((t) => t.plan !== "Z").map((t) => t.pid), ...lines("commands.log").map(Number)]);
/** An LM host of another project and a `claude` started by hand, both at work for the whole run. */
const bystanders: number[] = [];
async function others(checkout: string) {
  const hand = Bun.spawn([join(bin, "claude"), "-p", "--by-hand", "--input-format", "stream-json"], { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const host = lm(checkout, ["serve", "--agents", "--mode", "claude", "--local-only", "--port", String(freePort())], elsewhere);
  bystanders.push(hand.pid, host.pid);
  await until("the other project's host", async () => (await http("GET", "/agents", undefined, elsewhere).catch(() => null))?.status === 200);
  await say("orchestrator", "PLAN Z 400 500", undefined, elsewhere);
  await until("the other project's agent", () => steps("Z").length);
  bystanders.push(turns().find((t) => t.plan === "Z")!.pid);
}
type Turn = { pid: number; resume: string | null; session: string; task: number | null; plan: string | null; cut: boolean; text: string };
const turns = () => lines("turns.log").map((l) => JSON.parse(l) as Turn);
const steps = (name: string) => lines("steps.log").filter((l) => l.startsWith(name + " "));
const calls = (list: unknown[]) => "CALLS " + Buffer.from(JSON.stringify(list)).toString("base64");
const assign = (title: string, assignee: string, text: string) => ["factory_task_create", { title, text, assignee, request: title, _intent: "delegate" }];
type Task = { id: number; title: string; status: string; activity: { kind: string; actor: { id: string }; text?: string; to?: string }[] };
let path = "";
const tasks = async (): Promise<Task[]> => {
  const list = (await http("GET", path + "?scope=all")).json.tasks as Task[];
  return Promise.all(list.map(async (t) => { const d = (await http("GET", path + "/" + t.id)).json; return { ...t, ...(d.task ?? {}), activity: d.activity }; }));
};
const named = (all: Task[], name: string) => all.find((t) => t.title.startsWith("Task " + name + " "))!;
/** No turn has run or waited for 1.5 seconds, also none that only reads news. A host that stops earlier rightly goes on with it. */
let busy = 0;
const quiet = () => {
  if (rows(agentsDb, "SELECT 1 FROM jobs WHERE status IN ('queued','cut','running','steering')").length) busy = Date.now();
  return Date.now() - busy > 1500;
};
const wakes = () => rows<{ sessionId: string; payload: string; at: string }>(ledgerDb, "SELECT * FROM events WHERE kind='ext.queue.wake' ORDER BY rowid");
const wokenForBlocked = () => wakes().map((w) => JSON.parse(w.payload)).filter((w) => w.reason === "blocked").map((w) => w.task as number);

const { check, finish } = checks();
/** A CLI that nobody ends has to be at work for long enough to be seen beside the next host. */
const pace = unknown ? 1500 : 500;
const JOBS = { A: 8, B: 8, C: 3, M: 8, U: 8, K: 20 } as Record<string, number>;
/** Each of these is cut off in the middle of its steps. C waits behind B. */
const CUT = ["A", "B", "M", "U", "K"];
/** A host from before task 648 closes these itself when it is stopped, so a newer one never sees them open. */
const LOST = existsSync(join(from, "packages/cli/src/resume.ts")) || how === "SIGKILL" || how === "crash" ? [] : ["U", "K"];
/** With --unknown, the agents whose CLI the next host can't identify. */
const UNKNOWN = unknown ? ["backend-lead", "orchestrator"] : [];
try {
  await others(to);
  await start(from);
  path = "/factories/" + (await http("GET", "/factories")).json.factories[0].id + "/tasks";
  // One worker with one task and one that it holds on purpose, one worker with two tasks and a command that runs, two
  // messages of the owner, with and without a key, and a scheduled check.
  await say("ci-management", calls([["monitors", { action: "create", reason: "PLAN K 20 500", in: 1000 }]]));
  await until("the scheduled check", () => steps("K").length);
  await say("orchestrator", calls([
    assign("Task W waits on purpose", "backend-lead", "HOLD"),
    assign("Task A of the first worker", "backend-lead", "PLAN A 8 " + pace),
    assign("Task B with a background command", "frontend-lead", "PLAN B 8 500 command"),
    assign("Task C of the same worker", "frontend-lead", "PLAN C 3 200"),
  ]));
  await until("the assignments", () => lines("tools.log").filter((l) => l.includes("factory_task_create")).length === 4);
  await until("the coordinator to finish", () => !rows(agentsDb, "SELECT 1 FROM jobs WHERE target='orchestrator' AND status<>'done'").length);
  await say("orchestrator", "PLAN M 8 " + pace, "owner-message-1");
  await say("pr-review", "PLAN U 8 500");
  await until("every job to be at work", () => CUT.every((n) => steps(n).length === 3));
  const before = await tasks(), held = named(before, "W");
  for (let i = 1; i <= times; i++) {
    const had = turns().length, done = lines("steps.log").length;
    await stop(i === 1 ? from : to);
    const goOn = () => writeFileSync(join(h.stub, "host-gone"), "");
    if (times === 1 && !unknown) goOn();
    console.log("     " + how + " after " + done + " steps, " + turns().length + " turns; CLIs left running: " + turns().filter((t) => alive(t.pid)).length);
    if (existsSync(join(from, "packages/cli/src/resume.ts"))) {
      // The number of the `claude` that was started by hand once belonged to a CLI of this project.
      const db = new Database(agentsDb), born = processes(bystanders[0]).get(bystanders[0]!)!.born;
      db.query("INSERT OR REPLACE INTO engines(pid,started,born,host,agent) VALUES(?,?,?,?,'pr-review')").run(bystanders[0]!, born - 1500, born - 2000, h.pid);
      for (const agent of UNKNOWN) db.query("UPDATE engines SET born=NULL WHERE agent=?").run(agent);
      db.close();
    }
    const kept = turns().filter((t) => unknown && ["A", "M"].includes(t.plan!));
    await start(to);
    if (unknown) {
      check("the two CLIs that LM can't identify are still at work", kept.length === 2 && kept.every((t) => alive(t.pid)));
      goOn();
      // Its turns are read before it is looked for, so a second one of a CLI that is still there was started beside it.
      const beside = new Set<string>();
      await until("both of them to end", () => {
        const now = turns(), left = kept.filter((t) => alive(t.pid));
        for (const t of left) if (now.filter((x) => x.plan === t.plan).length > 1) beside.add(t.plan!);
        return !left.length;
      });
      check("nothing was started beside them", !beside.size, [...beside]);
      check("the host's log names them", kept.every((t) => h.said().includes("Left process " + t.pid + " of the last LM host alone")), h.said());
      const note = (pid: number) => "LM restarted, and this job waits for process " + pid;
      check("the task and the owner's chat say why", named(await tasks(), "A").activity.some((a) => a.text?.startsWith(note(kept.find((t) => t.plan === "A")!.pid))) &&
        rows<{ payload: string }>(ledgerDb, "SELECT payload FROM events WHERE kind='turn.completed'").some((e) => e.payload.includes(note(kept.find((t) => t.plan === "M")!.pid))));
    }
    if (i < times) await until("the jobs to go on", () => turns().length >= had + CUT.length);
  }
  const settled = async () => { const all = await tasks(); return ["A", "B", "C"].every((n) => ["done", "blocked"].includes(named(all, n).status)); };
  const went = await until("", async () => await settled() && (times > 1 || CUT.every((n) => LOST.includes(n) || steps(n).length >= JOBS[n]!)), 150_000);
  if (times > 1) await until("", () => new Set(wokenForBlocked()).size >= 2);
  busy = Date.now();
  await until("every turn to end", quiet);
  const all = await tasks(), seen = turns().filter((t) => t.plan !== "Z");
  check("the other project's host and agent and the claude started by hand were not touched", bystanders.length === 3 && bystanders.every(alive) &&
    turns().filter((t) => t.plan === "Z").length === 1, bystanders.map(alive));
  for (const n of Object.keys(JOBS)) console.log("     " + n + ": " + steps(n).length + " steps by " + new Set(steps(n).map((l) => l.split(" ")[2])).size + " processes; turns " +
    seen.filter((t) => t.plan === n).map((t) => (t.resume ? "resumed" : "new") + (t.cut ? " with the note" : "")).join(", ") + (["A", "B", "C"].includes(n) ? "; task " + named(all, n).status : ""));
  for (const n of ["A", "B", "C", "W"]) for (const a of named(all, n).activity) if (a.actor.id === "loxomi") console.log("     task " + n + ", host: " + (a.text ?? a.kind + " " + (a.to ?? "")));
  const toOrchestrator = wokenForBlocked();
  console.log("     coordinator woken for blocked tasks: " + JSON.stringify(toOrchestrator));
  console.log("     jobs: " + rows<{ id: number; target: string; delivery: string | null; status: string }>(agentsDb, "SELECT id,target,delivery,status FROM jobs ORDER BY id")
    .map((j) => [j.id, j.target, j.delivery ?? "message", j.status].join(" ")).join(" | "));
  if (times === 1) {
    check("every job went on by itself and finished", went && ["A", "B", "C"].every((n) => named(all, n).status === "done"));
    for (const n of LOST) check(n + ": closed by the older host, so it is not started again", seen.filter((t) => t.plan === n).length === 1);
    for (const [n, count] of Object.entries(JOBS)) {
      if (LOST.includes(n)) continue;
      const mine = seen.filter((t) => t.plan === n), cut = CUT.includes(n);
      check(n + ": every step once", steps(n).length === count && new Set(steps(n).map((l) => l.split(" ")[1])).size === count, steps(n));
      check(n + (cut ? ": one turn before and one after, in the same conversation" : ": one turn, and it started after the restart"), cut
        ? mine.length === 2 && !mine[0]!.cut && mine[1]!.cut && mine[1]!.resume === mine[0]!.session : mine.length === 1 && !mine[0]!.cut, mine);
    }
    const w = named(all, "W");
    check("the task that waits on purpose is untouched", w.status === held.status && w.activity.length === held.activity.length, w);
    check("nobody was woken for a blocked task", !toOrchestrator.length);
    const said = rows<{ payload: string }>(ledgerDb, "SELECT payload FROM events WHERE kind='message.agent'").map((e) => String(JSON.parse(e.payload)));
    check("the owner's messages have one answer each", ["M", "U"].every((n) => LOST.includes(n) || said.filter((t) => t === n + " finished").length === 1), said);
    const left = [...seen.map((t) => t.pid), ...lines("commands.log").map(Number)].filter(alive);
    check("no CLI or command is left running", !left.length, left);
    const had = turns().length;
    await stop(to); await start(to); await Bun.sleep(2500);
    check("one more restart starts nothing again", turns().length === had, turns().slice(had));
  } else {
    check("the host gave up after " + (times - 1) + " tries", ["A", "B"].every((n) => named(all, n).status === "blocked" &&
      named(all, n).activity.some((a) => a.kind === "note" && a.text?.startsWith("LM stopped or restarted"))), all);
    check("the coordinator was woken once for each", ["A", "B"].every((n) => toOrchestrator.filter((id) => id === named(all, n).id).length === 1), toOrchestrator);
  }
} finally {
  check("no process of this run is left", await h.end());
}
finish();
