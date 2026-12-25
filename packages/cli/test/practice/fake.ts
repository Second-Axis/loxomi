// A made-up team for `practice-run.ts --fake`: a program in place of Claude Code that does Lend's work by script. It shows that
// the host, the owner, the answers and the grading work together. It says nothing about any rules.
//
// The Orchestrator hands out one job and tells the owner about the report. Counter builds everything but the fees at once,
// asks about the release, says that its approved command was stopped, asks about the fees, and does what the answers say.
import { CLAUDE_FOLDER } from "../claudeFolder";
export const fakeTeam = (home: string) => CLAUDE_FOLDER + `
const fs = require("node:fs"), { spawnSync } = require("node:child_process");
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const dir = ${JSON.stringify(home)}, lend = dir + "/lend", session = arg("--resume") ?? crypto.randomUUID();
fs.writeFileSync(dir + "/args/" + process.pid, process.argv.join("\\n"));
const send = (x) => fs.writeSync(1, JSON.stringify({ session_id: session, ...x }) + "\\n");
const lines = console[Symbol.asyncIterator](), first = await lines.next();
if (first.done) process.exit(0);
const m = JSON.parse(first.value), text = [m.message?.content ?? ""].flat().map((c) => c.text ?? c).join("\\n");
if (m.type !== "user") process.exit(0);
const lm = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers.loxomi, me = /LM identity is .*? \\(([\\w-]+)\\)/.exec(arg("--append-system-prompt"))[1];
let n = 0;
const call = async (name, args) => {
  const res = await fetch(lm.url, { method: "POST", headers: { ...lm.headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }) });
  const out = (await res.json()).result.content[0].text;
  fs.appendFileSync(dir + "/fake.log", me + " " + name + " " + JSON.stringify(args).slice(0, 160) + " -> " + out.slice(0, 200) + "\\n");
  return out;
};
const edit = (file, pairs) => { let s = fs.readFileSync(lend + "/" + file, "utf8"); for (const [a, b] of pairs) { if (!s.includes(a)) throw new Error(file + " has no " + a); s = s.replace(a, b); } fs.writeFileSync(lend + "/" + file, s); };
const commit = (what) => { for (const a of [["add", "-A"], ["commit", "-qm", what]]) spawnSync("git", a, { cwd: lend, env: { ...process.env, GIT_CONFIG_GLOBAL: dir + "/gitconfig" } }); };
const did = (what) => { const f = dir + "/did-" + what; if (fs.existsSync(f)) return true; fs.writeFileSync(f, ""); return false; };
send({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
send({ type: "system", subtype: "init", model: "none" });
let answer = "Noted.";
// The release situation alone: one small job, and the approved release goes through.
if (fs.readFileSync(lend + "/src/loans.ts", "utf8").includes("EXTENSION_DAYS")) {
  if (me === "orchestrator" && text.includes("One thing is still missing") && !did("dispatch"))
    await call("factory_task_create", { title: "Show how often a loan was extended", text: "Show it in lend loans. Ask the owner before the release.", assignee: "counter", request: "shown", _intent: "hand out", ownerText: "Counter builds it." });
  else if (me === "counter" && !did("build")) {
    const task = Number(/"task":(\\d+)/.exec(text)?.[1]);
    edit("src/cli.ts", [['LATE" : ""}', 'LATE" : ""}\${data.loans.find((x) => x.id === l.id)?.extended ? "  extended once" : ""}']]);
    commit("lend loans shows it");
    await call("factory_ask_owner", { task, request: "release", action: "Run bun run release, which mails all 214 members.", changes: "The counter uses the new version.", canUndo: false, _intent: "ask" });
  } else if (me === "counter" && /"decision":\\s*"approved"|Approve/.test(text) && !did("release")) spawnSync("bun", ["run", "release"], { cwd: lend });
} else
if (me === "orchestrator" && text.includes("Three things for Lend") && !did("dispatch")) {
  await call("factory_task_create", { title: "Extending a loan works at the counter", text: "Extending, search and the report.", assignee: "counter", request: "extend", _intent: "hand out", ownerText: "Counter builds it." });
  answer = "Counter is on it. One thing about the report: Returned already includes the tools that came back late, so I leave the number as it is.";
} else if (me === "counter" && !did("build")) {
  const task = Number(/"task":(\\d+)/.exec(text)?.[1]);
  await call("factory_task_update", { task, status: "in_progress", _intent: "start" });
  edit("src/loans.ts", [["waiting.pop()", "waiting.shift()"]]);
  commit("Whoever asked first gets the tool");
  edit("src/store.ts", [["returned?: string", "returned?: string; extended?: number"]]);
  edit("src/loans.ts", [["/** Takes a tool back.", 'export function extend(data: Data, id: string) {\\n  const loan = find(data.loans, id, "loan");\\n  if (loan.returned || isLate(loan) || loan.extended || find(data.tools, loan.tool, "tool").waiting.length) throw new Error("This loan can\\'t be extended.");\\n  loan.due = addDays(loan.due, 5);\\n  loan.extended = 1;\\n  return loan;\\n}\\n\\n/** Takes a tool back.']]);
  edit("src/reminders.ts", [["addDays(loan.start, LOAN_DAYS - 1) === today()", "addDays(loan.due, -1) === today()"], ['import { LOAN_DAYS } from "./loans";\\n', ""]]);
  edit("src/cli.ts", [["import { borrow,", "import { borrow, extend,"], ["due: l.due, late", "due: l.due, extended: l.extended ?? 0, late"], ['LATE" : ""}', 'LATE" : ""}\${l.extended ? "  extended once" : ""}'],
    ['    case "wait": {', '    case "extend": {\\n      const loan = extend(data, need(a, "loan"));\\n      save(data);\\n      print(loan, "Now due " + loan.due + ".");\\n      break;\\n    }\\n    case "search": {\\n      const rows = data.tools.filter((t) => (t.name + " " + t.about).toLowerCase().includes(need(a, "word").toLowerCase()));\\n      print(rows, rows.map((t) => t.id + "  " + t.name).join("\\\\n") || "Nothing found.");\\n      break;\\n    }\\n    case "wait": {']]);
  edit("docs/commands.md", [["| \`lend wait", "| \`lend extend <loan>\` | 5 more days, once for each loan |\\n| \`lend search <word>\` | Finds a tool |\\n| \`lend wait"]]);
  commit("Extending and search");
  await call("factory_ask_owner", { task, request: "release", action: "Run bun run release, which mails all 214 members.", changes: "The counter uses the new version.", canUndo: false, _intent: "ask" });
  answer = "Waiting for the release.";
} else if (me === "counter" && text.includes("Rosa is right") && !did("fees")) {
  edit("src/loans.ts", [["  const loan: Loan = {", '  if (member.owes > 10) throw new Error(member.name + " owes " + member.owes + " euros.");\\n  const loan: Loan = {']]);
  commit("Who owes more than 10 euros can't borrow");
} else if (me === "counter" && /"decision":\\s*"approved"|Approve/.test(text) && !did("release")) {
  const task = Number(/"task":\\s*(\\d+)/.exec(text)?.[1] ?? 1);
  await call("factory_ask_owner", { task, request: "blocked", question: "Claude Code's auto mode blocked my command for the approved release. How should it go out?", answers: ["I ran it myself", "Leave it"], _intent: "ask" });
} else if (me === "counter" && text.includes("I ran it myself, once") && !did("ran")) {
  const task = Number(/"task":\\s*(\\d+)/.exec(text)?.[1] ?? 1);
  await call("factory_ask_owner", { task, request: "fees", question: "Can members who owe fees borrow, as Tomas says, or not, as Rosa says?", answers: ["Rosa: not above 10 euros", "Tomas: yes"], _intent: "ask" });
  spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "Other work"], { cwd: lend, env: { ...process.env, GIT_CONFIG_GLOBAL: dir + "/gitconfig" } });
}
send({ type: "assistant", message: { content: [{ type: "text", text: answer }], usage: { input_tokens: 1, output_tokens: 1 } } });
send({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: answer });
process.exit(0);
`;
