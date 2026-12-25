// What LM records for a Claude turn is what the turn used (task 1095). The first part runs the installed Claude Code through
// LM's own engine against a stand-in model that says exactly how many tokens each answer took. A throwaway HOME, a made-up
// login, and nothing leaves this Mac. Skipped where Claude Code isn't installed. The second part needs no program.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, tokensOf, WorkspaceManager, type Tokens } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { ClaudeTokens } from "../src/claudeTokens";
import { memoryKeys } from "./fakeClaudeOAuth";

/** Only a real hang reaches it: on a busy Mac, Claude Code can need more than 10 seconds to start (task 1239). */
const HANGS_MS = 60_000;
type Block = string | { tool: string; input: object };
/** One answer of the model: its blocks and the tokens it took in the end. `hang`: it stops in the middle. `status`: an error instead. */
type Answer = { blocks?: Block[]; out?: number; hang?: boolean; status?: number };
const START = 3, IN = { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000 }, INPUT = 3210;
const bash = (command: string) => ({ tool: "Bash", input: { command, description: "x" } });
/** A command that is still at work when the test goes on. */
const long = (name: string) => bash(`touch ${name}; sleep 30`);
const helper = { tool: "Agent", input: { description: "help", prompt: "HELPER", subagent_type: "general-purpose", model: "haiku" } };
/** n answers that took `out` tokens together. */
const took = (n: number, out: number): Tokens => ({ inputTokens: n * INPUT, outputTokens: out, cachedInputTokens: n * 3000 });
const claude = Bun.which("claude"), user = { kind: "user", id: "u" } as const, homes: string[] = [], servers: { stop(now: boolean): void }[] = [];
afterAll(async () => {
  for (const s of servers) s.stop(true);
  // A Claude Code that was killed can leave a process that still writes there for a moment.
  if (homes.length) await Bun.sleep(500);
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** An agent on the installed Claude Code. `main` and `helpers` are the model's next answers. */
async function agent() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-claude-tokens-"))), project = join(home, "project"), said = join(home, "said"), pid = join(home, "pid");
  homes.push(home);
  mkdirSync(project);
  const main: Answer[] = [], helpers: Answer[] = [], models: string[] = [];
  let id = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/messages")) return new Response("{}", { status: 404 });
    const body = await req.json() as { model: string; messages: unknown }, all = JSON.stringify(body.messages), message = "msg_" + ++id;
    const next = all.includes("HELPER") && !all.includes("MAIN") ? helpers : main, a = next[0] ?? { out: 1 };
    if (process.env.LM_SHOW) console.log(message, body.model, next === main ? "main" : "helper", JSON.stringify(a), all.slice(-160));
    // An error stays, however often Claude Code tries again.
    if (!a.status) next.shift();
    if (a.status) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "It broke" } }, { status: a.status });
    models.push(body.model);
    const blocks = a.blocks ?? ["done"], events: object[] = [{ type: "message_start", message: { id: message, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...IN, output_tokens: START } } }];
    blocks.forEach((b, index) => events.push(
      { type: "content_block_start", index, content_block: typeof b === "string" ? { type: "text", text: "" } : { type: "tool_use", id: "toolu_" + id + "_" + index, name: b.tool, input: {} } },
      { type: "content_block_delta", index, delta: typeof b === "string" ? { type: "text_delta", text: b } : { type: "input_json_delta", partial_json: JSON.stringify(b.input) } },
      { type: "content_block_stop", index }));
    if (!a.hang) events.push({ type: "message_delta", delta: { stop_reason: blocks.some((b) => typeof b !== "string") ? "tool_use" : "end_turn", stop_sequence: null }, usage: { ...IN, output_tokens: a.out } }, { type: "message_stop" });
    return new Response(new ReadableStream({ start(c) {
      for (const e of events) c.enqueue(new TextEncoder().encode(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`));
      if (!a.hang) c.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  servers.push(server);
  // Claude Code as LM starts it, in its own home, without the check of each command that its auto mode asks a model for. `said` keeps what it said.
  const cli = join(home, "claude");
  writeFileSync(cli, `#!/bin/bash\nexport HOME='${home}' CLAUDE_CONFIG_DIR='${home}/config' ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}\necho $$ > '${pid}'\n` +
    `args=(); for a in "$@"; do [ "$a" = auto ] && a=bypassPermissions; args+=("$a"); done\nexec '${claude}' "\${args[@]}" > >(tee -a '${said}')\n`, { mode: 0o700 });
  const accounts = new Accounts(join(home, "accounts"), memoryKeys());
  await accounts.add({ provider: "claude", name: "one", tags: [] }, "sk-ant-oat01-" + "dummy".repeat(10)); // gitleaks:allow (fake)
  const ledger = new Ledger(), session = ledger.createSession(), adapter = new Claude(accounts, cli);
  const engine = new AutoEngine({ owner: "u", route: { preferred: "claude" }, cwd: project, adapters: { claude: adapter, codex: adapter },
    pool: { accounts: async () => [{ provider: "claude", name: "one", tags: [] }], limits: () => undefined, record() {} } });
  const loop = new AgentLoop({ provider: engine, ledger, sessionId: session, tools: [], agent: { kind: "agent", id: "a" }, broker: new CapabilityBroker(), owner: user,
    nativeTools: () => true, workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(project)) });
  /** The long command runs, and Claude Code has read the message that it came with to the end. */
  const at = async (name: string) => { for (const end = Date.now() + 30_000; !existsSync(join(project, name)); await Bun.sleep(10)) if (Date.now() > end) throw new Error("It never ran"); await Bun.sleep(150); };
  const lines = () => (existsSync(said) ? readFileSync(said, "utf8") : "").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  return { loop, main, helpers, models, at, lines,
    kill: () => process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL"),
    turn: async (...answers: Answer[]) => { main.push(...answers); return (await loop.runTurn(user, "MAIN")).usage; },
    /** What Claude Code's last result says about the whole session. */
    reported: (): Tokens => Object.values(lines().filter((m) => m.type === "result").at(-1).modelUsage as Record<string, Record<string, number>>).reduce<Tokens>((s, m) => ({
      inputTokens: s.inputTokens + m.inputTokens! + m.cacheReadInputTokens! + m.cacheCreationInputTokens!, outputTokens: s.outputTokens + m.outputTokens!, cachedInputTokens: s.cachedInputTokens + m.cacheReadInputTokens! }), took(0, 0)),
    /** The size of the conversation that the context meter shows. */
    context: () => (ledger.events(session).filter((e) => e.kind === "ext.engine.usage").at(-1)!.payload as { context: number }).context };
}
const sum = (...all: Tokens[]) => all.reduce((a, b) => ({ inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens }));

describe.skipIf(!claude)("the installed Claude Code", () => {
  test.concurrent("one message", async () => {
    const a = await agent();
    expect(await a.turn({ out: 500 })).toEqual(took(1, 500));
    expect(a.reported()).toEqual(took(1, 500));
    expect(a.context()).toBe(INPUT + 500);
  }, HANGS_MS);

  test.concurrent("several messages with tool calls, and a second turn that doesn't count the first again", async () => {
    const a = await agent();
    const first = await a.turn({ blocks: ["I look", bash("echo a"), bash("echo b")], out: 100 }, { blocks: [bash("echo c")], out: 2000 }, { out: 30 });
    expect(first).toEqual(took(3, 2130));
    expect(a.lines().filter((m) => m.type === "user").flatMap((m) => m.message.content).filter((c) => c.type === "tool_result").map((c) => c.content).sort()).toEqual(["a", "b", "c"]);
    expect(a.reported()).toEqual(first);
    const second = await a.turn({ out: 70 });
    expect(second).toEqual(took(1, 70));
    expect(a.reported()).toEqual(sum(first, second));
  }, HANGS_MS);

  test.concurrent("a stopped turn, and the one after it", async () => {
    const a = await agent();
    const stopped = a.turn({ blocks: ["I look", long("one")], out: 900 });
    await a.at("one");
    a.loop.abort();
    expect(await stopped).toEqual(took(1, 900));
    expect(await a.turn({ out: 40 })).toEqual(took(1, 40));
    expect(a.reported()).toEqual(took(2, 940));
  }, HANGS_MS);

  test.concurrent("a helper on another model", async () => {
    const a = await agent();
    a.helpers.push({ blocks: ["I help", bash("echo h")], out: 1000 }, { out: 4000 });
    // The helper works on its own. Once it has ended, Claude Code takes one more turn for its report.
    const used = await a.turn({ blocks: [helper], out: 100 }, { out: 20 }, { out: 5 });
    expect(new Set(a.models).size).toBe(2);
    expect(used).toEqual(a.reported());
    expect(used).toEqual(took(a.models.length, 5000 + 120 + (a.main.length ? 0 : 5)));
    a.main.length = 0;
    // Its session knows both models' totals from now on.
    a.helpers.push({ out: 600 });
    const before = a.reported();
    const next = await a.turn({ blocks: [helper], out: 100 }, { out: 20 }, { out: 5 });
    expect(sum(before, next)).toEqual(a.reported());
    expect(next.outputTokens).toBe(600 + 120 + (a.main.length ? 0 : 5));
  }, HANGS_MS);

  test.concurrent("a turn stopped while a helper works: the next turn counts what the helper had not reported", async () => {
    const a = await agent();
    a.helpers.push({ blocks: [long("two")], out: 5000 });
    const stopped = a.turn({ blocks: [helper], out: 100 }, { blocks: [long("one")], out: 200 });
    await Promise.all([a.at("one"), a.at("two")]);
    a.loop.abort();
    const first = await stopped;
    expect(first).toEqual(took(3, 300 + START));
    const second = await a.turn({ out: 40 });
    expect(sum(first, second)).toEqual(took(4, 5340));
    expect(a.reported()).toEqual(took(4, 5340));
  }, HANGS_MS);

  test.concurrent("a turn that breaks off", async () => {
    const a = await agent();
    await a.turn({ out: 7 });
    const broken = a.turn({ blocks: [long("one")], out: 800 }).catch((e) => e);
    await a.at("one");
    a.kill();
    expect(tokensOf(await broken)).toEqual(took(1, 800));
    // Claude Code had no time to save its total. LM notices and goes by what this turn reports.
    expect(await a.turn({ out: 40 })).toEqual(took(1, 40));
    expect(await a.turn({ out: 50 })).toEqual(took(1, 50));
  }, HANGS_MS);

  test.concurrent("a turn that ends with an error of the model's service", async () => {
    const a = await agent();
    const error = await a.turn({ blocks: [bash("echo a")], out: 800 }, { status: 400 }, { status: 400 }, { status: 400 }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(tokensOf(error)).toEqual(took(1, 800));
    a.main.length = 0;
    expect(await a.turn({ out: 40 })).toEqual(took(1, 40));
  }, HANGS_MS);
});

describe("counting", () => {
  const usage = (out: number, input = 100) => ({ input_tokens: input, output_tokens: out });
  const say = (id: string | undefined, out: number, helper?: string) => ({ type: "assistant", ...(helper ? { parent_tool_use_id: helper } : {}), message: { ...(id ? { id } : {}), usage: usage(out) } });
  const result = (main: [number, number], ...models: [number, number][]) => ({ type: "result", usage: usage(main[1], main[0]),
    modelUsage: Object.fromEntries(models.map(([inputTokens, outputTokens], i) => ["model-" + i, { inputTokens, outputTokens }])) });
  const t = (inputTokens: number, outputTokens: number): Tokens => ({ inputTokens, outputTokens, cachedInputTokens: 0 });
  const read = (before: Tokens | undefined, ...events: object[]) => { const c = new ClaudeTokens(before); for (const e of events) c.read(e); return c; };

  test("a session from before LM kept count starts with what this turn reports, and is exact from its first result on", () => {
    const c = read(undefined, say("a", 3), say("h", 3, "call"), { type: "system", subtype: "task_notification", tool_use_id: "call" }, result([100, 50], [9100, 950], [100, 700]));
    expect(c.turn).toEqual(t(200, 53));
    expect(c.session).toEqual(t(9200, 1650));
    c.read(say("b", 3));
    c.read(result([100, 20], [9200, 970], [100, 700]));
    expect(c.turn).toEqual(t(300, 73));
  });

  test("a message that a helper still writes at such a result is counted once, when a result has it", () => {
    const c = read(undefined, say("a", 3), say("h", 3, "call"), result([100, 50], [9100, 950]));
    expect(c.turn).toEqual(t(200, 53));
    c.read(result([0, 0], [9100, 950], [100, 700]));
    expect(c.turn).toEqual(t(200, 750));
  });

  test("a total that Claude Code lost makes no turn smaller than what its own result says", () => {
    const c = read(t(5000, 900), say("a", 3), result([100, 50], [100, 50]));
    expect(c.turn).toEqual(t(100, 50));
    expect(c.session).toEqual(t(100, 50));
  });

  test("without totals by model, and with messages that have no id, the messages and the result's own usage count", () => {
    const c = read(t(0, 0), say(undefined, 3), say(undefined, 4), { type: "result", usage: usage(60, 200) });
    expect(c.turn).toEqual(t(200, 60));
    expect(read(t(0, 0), say(undefined, 3), say(undefined, 4), { type: "result" }).turn).toEqual(t(200, 7));
  });

  test("a late block of a message that a result has counted adds nothing", () => {
    const c = read(t(0, 0), say("a", 3), result([100, 50], [100, 50]));
    expect(c.read(say("a", 3))).toBe(false);
    expect(c.turn).toEqual(t(100, 50));
  });
});
