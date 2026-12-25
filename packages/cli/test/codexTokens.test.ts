// What LM records for a Codex turn is what the turn used (task 1237). The installed Codex runs through LM's own engine against
// a stand-in model that says exactly how many tokens each answer took. A throwaway HOME, a made-up login, and nothing leaves
// this Mac. Skipped where Codex isn't installed. LM_SHOW=1 prints what the model is asked. Reports that come twice or late
// are in engines.protocol.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, tokensOf, WorkspaceManager, type Tokens } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Codex } from "../src/codex";
import { memoryKeys } from "./fakeClaudeOAuth";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";

/** One answer of the model and the tokens it took: a command, a call of Codex's own helper tools, or the word "done".
 *  `hang`: it never comes. `status`: an error instead. */
type Answer = { run?: string; call?: [string, object]; out?: number; hang?: boolean; status?: number };
const INPUT = 3210, CACHED = 3000;
/** n answers that took `out` tokens together. */
const took = (n: number, out: number): Tokens => ({ inputTokens: n * INPUT, outputTokens: out, cachedInputTokens: n * CACHED });
const helper: Answer["call"] = ["spawn_agent", { task_name: "help", message: "HELPER", fork_turns: "none" }], wait: Answer["call"] = ["wait_agent", { timeout_ms: 20_000 }];
const codex = Bun.which("codex"), user = { kind: "user", id: "u" } as const, homes: string[] = [], servers: FakeProviders[] = [];
afterAll(async () => {
  for (const s of servers) s.stop();
  // A Codex that was killed can leave a process that still writes there for a moment.
  if (homes.length) await Bun.sleep(500);
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** An agent on the installed Codex. `main` and `helpers` are the model's next answers. */
async function agent() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-codex-tokens-"))), project = join(home, "project"), pid = join(home, "pid");
  homes.push(home);
  mkdirSync(project);
  const providers = await new FakeProviders().start(), main: Answer[] = [], helpers: Answer[] = [];
  servers.push(providers);
  const inner = providers as unknown as { answer(q: IncomingMessage, r: ServerResponse): Promise<void> }, usual = inner.answer.bind(providers);
  let id = 0;
  inner.answer = async (q, r) => {
    if (q.method !== "POST" || !/\/responses(\?|$)/.test(q.url ?? "")) return usual(q, r);
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks), text = (q.headers["content-encoding"] === "zstd" ? Buffer.from(zstdDecompressSync(raw)) : raw).toString("utf8");
    const next = text.includes("HELPER") && !text.includes("MAIN") ? helpers : main, a = next.shift() ?? { out: 1 }, n = ++id, out = a.out ?? 0;
    if (process.env.LM_SHOW) console.log(n, next === main ? "main" : "helper", JSON.stringify(a), text.slice(-400));
    if (a.hang) return;
    if (a.status) { r.writeHead(a.status, { "content-type": "application/json" }); return void r.end(JSON.stringify({ error: { message: "It broke", type: "invalid_request_error" } })); }
    const item = a.run ? { type: "custom_tool_call", id: "ctc_" + n, call_id: "call_" + n, name: "exec", input: `text(await tools.exec_command({ cmd: ${JSON.stringify(a.run)}, yield_time_ms: 30000 }))`, status: "completed" }
      : a.call ? { type: "function_call", id: "fc_" + n, call_id: "call_" + n, namespace: "collaboration", name: a.call[0], arguments: JSON.stringify(a.call[1]), status: "completed" }
      : { type: "message", id: "msg_" + n, role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
    const usage = { input_tokens: INPUT, input_tokens_details: { cached_tokens: CACHED }, output_tokens: out, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: INPUT + out };
    r.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of [{ type: "response.created", response: { id: "resp_" + n } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "resp_" + n, output: [item], usage } }])
      r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    r.end();
  };
  const cli = join(home, "codex");
  writeFileSync(cli, `#!/bin/bash\nexport HOME='${home}'\necho $$ > '${pid}'\nexec '${providers.wrap("codex", realpathSync(codex!))}' "$@"\n`, { mode: 0o700 });
  const accounts = new Accounts(join(home, "accounts"), memoryKeys());
  accounts.ignore("codex-local");
  await accounts.add({ provider: "codex", name: "one", tags: [] }, async (h) => { writeFileSync(join(h, "auth.json"), JSON.stringify(fakeChatgptLogin("owner@private.example")), { mode: 0o600 }); });
  const ledger = new Ledger(), session = ledger.createSession(), adapter = new Codex(accounts, cli);
  const engine = new AutoEngine({ owner: "u", route: { preferred: "codex" }, cwd: project, adapters: { claude: adapter, codex: adapter },
    pool: { accounts: async () => [{ provider: "codex", name: "one", tags: [] }], limits: () => undefined, record() {} } });
  const loop = new AgentLoop({ provider: engine, ledger, sessionId: session, tools: [], agent: { kind: "agent", id: "a" }, broker: new CapabilityBroker(), owner: user,
    nativeTools: () => true, workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(project)) });
  const reports = () => ledger.events(session).filter((e) => e.kind === "ext.engine.usage").map((e) => e.payload as { context: number });
  return { loop, main, helpers,
    /** LM has read what Codex said about n answers. */
    heard: async (n: number) => { for (const end = Date.now() + 30_000; reports().length < n; await Bun.sleep(10)) if (Date.now() > end) throw new Error("Codex never said it"); },
    kill: () => process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL"),
    turn: async (...answers: Answer[]) => { main.push(...answers); return (await loop.runTurn(user, "MAIN")).usage; },
    /** The size of the conversation that the context meter shows. */
    context: () => reports().at(-1)!.context };
}

describe.skipIf(!codex)("the installed Codex", () => {
  test.concurrent("several requests in a turn, and a second turn that doesn't count the first again", async () => {
    const a = await agent();
    expect(await a.turn({ run: "echo a", out: 100 }, { run: "echo b", out: 2000 }, { out: 30 })).toEqual(took(3, 2130));
    expect(a.context()).toBe(INPUT + 30);
    expect(await a.turn({ out: 70 })).toEqual(took(1, 70));
  }, 60_000);

  test.concurrent("a helper, whose conversation is not the agent's own", async () => {
    const a = await agent();
    a.helpers.push({ run: "echo h", out: 1000 }, { out: 4000 });
    expect(await a.turn({ call: helper, out: 100 }, { call: wait, out: 7 }, { out: 20 })).toEqual(took(5, 5127));
    expect(a.context()).toBe(INPUT + 20);
    expect(await a.turn({ out: 70 })).toEqual(took(1, 70));
  }, 60_000);

  test.concurrent("a stopped turn, and the one after it", async () => {
    const a = await agent();
    const stopped = a.turn({ run: "echo a", out: 500 }, { run: "echo b", out: 400 }, { hang: true });
    await a.heard(2);
    a.loop.abort();
    expect(await stopped).toEqual(took(2, 900));
    // The stop may come before the third request.
    a.main.length = 0;
    expect(await a.turn({ out: 40 })).toEqual(took(1, 40));
  }, 60_000);

  test.concurrent("a turn that breaks off", async () => {
    const a = await agent();
    const broken = a.turn({ run: "echo a", out: 500 }, { run: "echo b", out: 400 }, { hang: true }).catch((e) => e);
    await a.heard(2);
    a.kill();
    expect(tokensOf(await broken)).toEqual(took(2, 900));
  }, 60_000);

  test.concurrent("a turn that ends with an error of the model's service", async () => {
    const a = await agent();
    const error = await a.turn({ run: "echo a", out: 800 }, { run: "echo b", out: 100 }, { status: 400 }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(tokensOf(error)).toEqual(took(2, 900));
    a.main.length = 0;
    expect(await a.turn({ out: 40 })).toEqual(took(1, 40));
  }, 60_000);
});
