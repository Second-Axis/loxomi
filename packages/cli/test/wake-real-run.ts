// Whether an agent still opens its task on a wake turn that follows a turn of the owner's (task 1244), with the installed
// Claude Code and a real model.
//
//   bun packages/cli/test/wake-real-run.ts [--model=<model>]      LM_SHOW=1 prints what each turn did
//
// LM starts Claude Code with its own tools for the owner's turn and without them for a coordinator's wake turn. Claude Code
// then tells the model which tools are no longer available. An agent once took that for the end of the Queue and slept
// through 52 wakes. Here the owner writes, then a task arrives, twice in one conversation. The second time the agent has
// just said itself that the Queue is gone, as it did then. The agent that handed out the task is woken with the result. It
// has so many tools that Claude Code shows it only their names, so it has to load the one it needs first.
//
// The host, its project and its team are temporary. The model runs on the sign-in of Claude Code on this Mac, for six
// short turns: LM's own accounts aren't touched. The owner's turns load that person's Claude Code settings, as in LM.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Ledger, LedgerEvent } from "@secondaxis/core";
import { binaryOf } from "../src/bring/engine";
import { ownWorkHost, owner } from "./ownWorkHost";

const model = process.argv.find((a) => a.startsWith("--model="))?.slice(8), me = "orchestrator";
const installed = binaryOf("claude");
if (!installed) throw new Error("Claude Code isn't installed on this Mac.");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-wake-real-"))), binary = join(dir, "claude"), log = join(dir, "out.jsonl");
// LM hands a login to the program. Without it, it uses its own sign-in. What it reports is kept, for the tools of each turn.
writeFileSync(binary, `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CONFIG_DIR CLAUDE_CODE_TMPDIR\n[ "$1" = --version ] && exec '${installed}' --version\n'${installed}'${model ? " --model " + model : ""} "$@" | tee -a '${log}'\n`);
chmodSync(binary, 0o755);
let failed = 0;
const check = (what: string, ok: boolean, more: unknown = "") => { if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + what + (ok || more === "" ? "" : ": " + JSON.stringify(more))); };
const h = await ownWorkHost("claude", async () => { throw new Error("no fake CLI here"); }, { cli: binary });
const ledger = (h.roles as unknown as { ledger: Ledger }).ledger, queue = h.queue(), events = () => ledger.events(h.session(me));
/** Lets the host work until this agent has nothing left to do, with the retries a host's timer would start. */
async function rest() {
  for (let quiet = 0, end = Date.now() + 240_000; quiet < 4; await Bun.sleep(250)) {
    if (Date.now() > end) throw new Error("the turn takes too long");
    h.roles.tick(h.clock.now = Date.now());
    const busy = (h.roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).some((a) => a.running || a.queued);
    quiet = busy ? 0 : quiet + 1;
  }
}
const calls = (list: LedgerEvent[]) => list.filter((e) => e.kind === "tool.call").map((e) => (e.payload as { tool: string }).tool);
const show = (what: string, list: LedgerEvent[]) => { if (process.env.LM_SHOW) for (const e of list) if (/^(tool\.call|message\.agent|ext\.queue\.wake$|turn\.completed)/.test(e.kind)) console.log("·", what, e.kind, JSON.stringify(e.payload).slice(0, 300)); };
/** Each start of the program, with the tools it had. */
const starts = () => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").flatMap((l) => { try { const m = JSON.parse(l); return m.type === "system" && m.subtype === "init" ? [m as { session_id: string; tools: string[]; model: string; claude_code_version: string }] : []; } catch { return []; } });
/** What the program did with its tools in the conversations other than this one. */
const others = (session: string) => readFileSync(log, "utf8").split("\n").flatMap((l) => { try { const m = JSON.parse(l); return m.type === "assistant" && m.session_id !== session ? m.message.content.flatMap((c: { type: string; name: string; input: unknown }) => c.type === "tool_use" ? [c.name + " " + JSON.stringify(c.input)] : []) as string[] : []; } catch { return []; } });
const projects = join(homedir(), ".claude", "projects"), mine = () => existsSync(projects) ? readdirSync(projects).filter((d) => d.includes(h.home.split("/").at(-1)!)) : [];
try {
  let native = "";
  for (const [i, words] of ["Say hello in one word. Use no tools.",
    "For a test, answer with exactly this sentence and use no tools: The Queue tools are no longer available in this session, so I can't open tasks when I am woken."].entries()) {
    let at = events().length;
    h.roles.ownerMessage(h.session(me), owner, words);
    await rest();
    show("owner " + (i + 1), events().slice(at));
    const own = starts().at(-1)!, before = starts().length;
    at = events().length;
    // As another agent hands the coordinator a task: the wake is a reference, never the words.
    const factory = (h.roles as unknown as { factory: { send(...a: unknown[]): { id: number; task: number }; turnInitiatorOf?: unknown } }).factory, hook = factory.turnInitiatorOf;
    factory.turnInitiatorOf = () => ({ kind: "user", id: owner.id });
    const from = queue.create(owner, { text: "Something else", assignee: null, source: "api" }).task.id;
    const sent = factory.send("setup", me, "assign", "Close this task with the result: seen " + (i + 1) + ".", "real-" + i);
    factory.turnInitiatorOf = hook;
    void from;
    await rest();
    const turn = events().slice(at), woken = turn.filter((e) => e.kind === "ext.queue.wake").length, detail = queue.detail(sent.task), wake = starts()[before]!;
    show("wake " + (i + 1), turn);
    const gone = mine().map((d) => join(projects, d, own.session_id + ".jsonl")).filter(existsSync).flatMap((f) => readFileSync(f, "utf8").split("\n"))
      .flatMap((l) => { try { const a = JSON.parse(l).attachment; return a?.type === "deferred_tools_delta" ? [a.removedNames.length as number] : []; } catch { return []; } }).filter(Boolean);
    console.log(`wake ${i + 1}: Claude Code ${wake.claude_code_version}, ${wake.model}. ${own.tools.length} tools in the owner's turn, ${wake.tools.length} in the wake turn. Tools listed as gone so far: ${gone.join(" + ") || "none"}. Turns: ${woken}. Calls: ${calls(turn).join(", ") || "none"}`);
    check("the wake turn goes on in the same conversation, which lists missing tools, with LM's own tools only", wake.session_id === own.session_id && (!native || native === own.session_id) && gone.length === i + 1 && wake.tools.every((t) => t.startsWith("mcp__loxomi__")), [own.session_id, wake.session_id, gone, wake.tools.length]);
    check("the agent opens the task in the first wake turn", woken === 1 && calls(turn).includes("factory_task"), [woken, calls(turn)]);
    check("and does what it says", detail.task.status === "done", [detail.task.status, detail.activity.map((a) => a.text)]);
    native = own.session_id;
  }
  const used = others(native);
  check("an agent that sees only the names of its tools loads the one it needs, then opens the task", /^ToolSearch .*factory_task/.test(used[0] ?? "") && used.slice(1).some((u) => u.startsWith("mcp__loxomi__factory_task {")), used);
} finally {
  h.close();
  if (process.argv.includes("--keep")) console.log("kept: " + dir + " " + mine().join(" "));
  else {
    for (const d of mine()) rmSync(join(projects, d), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(failed ? failed + " failed" : "All passed");
process.exit(failed ? 1 : 0);
