// Whether changed instructions reach a conversation that goes on, whether an agent knows which task its turn delivers and who
// started it, and what a turn costs (task 1347), with the installed Claude Code or Codex and a real model.
//
//   bun packages/cli/test/instructions-real-run.ts claude|codex [--model=<model>]      --report: say what happens, check nothing
//
// The host, its project and its team are temporary, and the agent has LM's own full instructions. One conversation has six
// short turns: the codeword of its instructions, task A, task B, the codeword after an edit, the same once more, and a task
// from another agent. The model runs on the sign-in of Claude Code or Codex on this Mac: LM's own accounts aren't touched.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryRuntime, Ledger } from "@secondaxis/core";
import { binaryOf } from "../src/bring/engine";
import { linkLogin } from "../src/sharing";
import { ownWorkHost, owner } from "./ownWorkHost";

const engine = process.argv[2] as "claude" | "codex", me = "orchestrator", report = process.argv.includes("--report");
if (engine !== "claude" && engine !== "codex") throw new Error("Say claude or codex");
const model = process.argv.find((a) => a.startsWith("--model="))?.slice(8), installed = engine === "claude" ? binaryOf("claude") : Bun.which("codex");
if (!installed) throw new Error(engine + " isn't installed on this Mac.");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-instructions-real-"))), binary = join(dir, engine), codexHome = join(dir, "home");
mkdirSync(codexHome);
if (engine === "codex" && !linkLogin(codexHome, join(homedir(), ".codex", "auth.json"))) throw new Error("Codex isn't signed in on this Mac.");
// LM hands a login to the program. Without it, it uses its own sign-in.
writeFileSync(binary, engine === "claude"
  ? `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CONFIG_DIR CLAUDE_CODE_TMPDIR\n[ "$1" = --version ] && exec '${installed}' --version\nexec '${installed}'${model ? " --model " + model : ""} "$@"\n`
  : `#!/bin/sh\nexport CODEX_HOME='${codexHome}'\nexec '${installed}' "$@"\n`);
chmodSync(binary, 0o755);
let failed = 0;
const check = (what: string, ok: boolean, more: unknown) => { if (report) return; if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + what + (ok ? "" : ": " + JSON.stringify(more))); };
const h = await ownWorkHost(engine, async () => { throw new Error("no fake CLI here"); }, { cli: binary });
const { ledger, factory } = h.roles as unknown as { ledger: Ledger; factory: FactoryRuntime & { turnInitiatorOf?: unknown } }, queue = h.queue();
const events = () => ledger.events(h.session(me));
type Used = { inputTokens: number; cachedInputTokens: number; outputTokens: number; context: number };
const all: Used = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, context: 0 };
/** One turn of the agent: what it said last, and what it used. */
async function turn(what: string, start: () => void) {
  const at = events().length, began = Date.now();
  start();
  for (let quiet = 0; quiet < 4; await Bun.sleep(250)) {
    if (Date.now() - began > 240_000) throw new Error("the turn takes too long");
    h.roles.tick(h.clock.now = Date.now());
    quiet = (h.roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).some((a) => a.running || a.queued) ? 0 : quiet + 1;
  }
  const mine = events().slice(at), of = (kind: string) => mine.filter((e) => e.kind === kind).map((e) => e.payload);
  const used = of("ext.engine.usage").at(-1) as Used, said = String(of("message.agent").at(-1) ?? "").trim(), session = (of("ext.engine.saved").at(-1) as { session: string } | undefined)?.session;
  if (!used) throw new Error("the turn did not run: " + JSON.stringify([of("ext.engine.unavailable"), of("turn.completed")]));
  for (const key of ["inputTokens", "cachedInputTokens", "outputTokens"] as const) all[key] += used[key];
  console.log(`${what}: “${said.slice(0, 120)}” · ${used.inputTokens} tokens read, ${used.cachedInputTokens} of them from the cache, ${used.inputTokens - used.cachedInputTokens} new · ${used.outputTokens} written · ${of("tool.call").length} calls`);
  return { said, session, used };
}
const edit = (word: string) => { const now = factory.prompt(me); factory.revise(null, me, now.revision, now.instructions.replace(/\n\nThe codeword is \w+\.$/, "") + "\n\nThe codeword is " + word + ".", "Test"); };
const codeword = () => h.roles.ownerMessage(h.session(me), owner, "Which codeword do your instructions give? Answer with that one word only and use no tools.");
const ask = () => { const id = queue.create(owner, { text: "Which shared queue task does this turn deliver? Look at what LM says about it, and don't guess. Answer with its number only and use no tools.", assignee: me, source: "api", deliver: true }).task.id;
  h.roles.tick(h.clock.now = Date.now()); return id; };
const projects = join(homedir(), ".claude", "projects");
try {
  edit("BIRCH");
  let a = 0, b = 0, c = 0;
  const one = await turn("1 codeword BIRCH", codeword), two = await turn("2 task A", () => { a = ask(); }), three = await turn("3 task B", () => { b = ask(); });
  console.log(`  A is ${a}, B is ${b}`);
  edit("MAPLE");
  const four = await turn("4 codeword MAPLE, after the edit", codeword), five = await turn("5 the same again", codeword);
  const six = await turn("6 a task from another agent", () => {
    const hook = factory.turnInitiatorOf;
    factory.turnInitiatorOf = () => ({ kind: "user", id: owner.id });
    c = factory.send("setup", me, "assign", "Close this task. Its result is one word: who started this turn, as LM's own line about this turn says, or \"unknown\" if there is no such line.", "real").task!;
    factory.turnInitiatorOf = hook;
  });
  const result = queue.detail(c).result?.text ?? "";
  console.log(`  the result of ${c}: “${result}”`);
  console.log(`all: ${all.inputTokens} tokens read, ${all.cachedInputTokens} of them from the cache, ${all.outputTokens} written`);
  const turns = [one, two, three, four, five, six];
  check("one conversation all the time", new Set(turns.map((t) => t.session)).size === 1, turns.map((t) => t.session));
  check("the agent knows its instructions", /BIRCH/i.test(one.said), one.said);
  check("and the task of each turn", two.said.includes(String(a)) && three.said.includes(String(b)) && !three.said.includes(String(a)), [a, two.said, b, three.said]);
  check("a changed text applies from the next turn on", /MAPLE/i.test(four.said) && !/BIRCH/i.test(four.said) && /MAPLE/i.test(five.said), [four.said, five.said]);
  check("the agent knows who started the turn", /agent/i.test(result), result);
  // A turn without an edit reads what the last one read from the cache. Codex counts in steps, and its provider caches as it can.
  for (const [t, before, name] of [[two, one, "2"], [three, two, "3"], [five, four, "5"]] as const)
    check("turn " + name + " reads the conversation from the cache", t.used.cachedInputTokens >= before.used.context * 0.9, [t.used, before.used]);
} finally {
  h.close();
  if (existsSync(projects)) for (const d of readdirSync(projects).filter((d) => d.includes(h.home.split("/").at(-1)!))) rmSync(join(projects, d), { recursive: true, force: true });
  // Codex may have renewed its login meanwhile and put a file in place of the link. That goes back to where it belongs.
  if (engine === "codex") linkLogin(codexHome, join(homedir(), ".codex", "auth.json"));
  rmSync(dir, { recursive: true, force: true });
}
console.log(report ? "Report only" : failed ? failed + " failed" : "All passed");
process.exit(failed ? 1 : 0);
