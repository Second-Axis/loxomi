// Changed instructions reach a conversation that goes on, and what LM says about a turn is about that turn (task 1347). The
// installed Claude Code and Codex run through LM's own engine against a stand-in model, and what counts is the text that the
// model receives. A throwaway HOME, made-up logins, and nothing leaves this Mac. Skipped where the program isn't installed.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, TURN_LABEL, WorkspaceManager, type TurnFacts } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude, currentInstructions } from "../src/claude";
import { Codex, NEW_INSTRUCTIONS } from "../src/codex";
import { memoryKeys } from "./fakeClaudeOAuth";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";

const user = { kind: "user", id: "u" } as const, homes: string[] = [], stops: (() => void)[] = [];
afterAll(async () => {
  for (const stop of stops) stop();
  if (homes.length) await Bun.sleep(500);
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});
/** One request to the model, in the order in which the provider reads it. rank: whether it stands above what a person says. */
type Part = { rank: "instructions" | "input"; text: string };
type Tokens = { size: number };

/** Claude Code's side: its requests as parts, and a model that says "done". */
function claudeModel(seen: Part[][], next: Tokens) {
  let id = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/messages")) return new Response("{}", { status: 404 });
    type Block = { type: string; text?: string; cache_control?: unknown };
    const body = await req.json() as { model: string; system?: Block[]; tools?: object[]; messages: { role: string; content: string | Block[] }[] };
    const blocks = (c: string | Block[]) => (typeof c === "string" ? [{ type: "text", text: c }] : c).map((b) => b.type === "text" ? b.text! : JSON.stringify({ ...b, cache_control: undefined }));
    seen.push([...(body.system ?? []).map((s) => ({ rank: "instructions" as const, text: s.text! })),
      ...body.messages.flatMap((m) => blocks(m.content).map((text) => ({ rank: m.role === "system" ? "instructions" as const : "input" as const, text })))]);
    const usage = { input_tokens: next.size, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const events = [{ type: "message_start", message: { id: "msg_" + ++id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }, { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 1 } }, { type: "message_stop" }];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  stops.push(() => server.stop(true));
  return server.port;
}
/** The same for Codex. A request to shorten the conversation gets a shortened one. */
async function codexModel(seen: Part[][], next: Tokens) {
  const providers = await new FakeProviders().start();
  stops.push(() => providers.stop());
  const inner = providers as unknown as { answer(q: IncomingMessage, r: ServerResponse): Promise<void> }, usual = inner.answer.bind(providers);
  let id = 0;
  inner.answer = async (q, r) => {
    if (q.method !== "POST" || !/\/responses(\?|$)/.test(q.url ?? "")) return usual(q, r);
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks), body = JSON.parse((q.headers["content-encoding"] === "zstd" ? Buffer.from(zstdDecompressSync(raw)) : raw).toString("utf8")) as
      { instructions?: string; input: { type: string; role?: string; content?: { text?: string }[] }[] };
    const shorten = body.input.at(-1)?.type === "compaction_trigger", n = ++id;
    if (!shorten) seen.push([...(body.instructions ? [{ rank: "instructions" as const, text: body.instructions }] : []), ...body.input.flatMap((i) => i.type === "message"
      ? i.content!.map((c) => ({ rank: i.role === "developer" ? "instructions" as const : "input" as const, text: c.text ?? JSON.stringify(c) })) : [{ rank: "input" as const, text: JSON.stringify(i) }])]);
    if (shorten) next.size = 100;
    const item = shorten ? { type: "compaction", id: "cmp_" + n, encrypted_content: "SHORTENED" }
      : { type: "message", id: "msg_" + n, role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
    const usage = { input_tokens: next.size, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: next.size + 1 };
    r.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of [{ type: "response.created", response: { id: "resp_" + n } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "resp_" + n, output: [item], usage } }])
      r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    r.end();
  };
  return providers;
}

/** An agent of LM on the installed program. What it is told can change between two turns. */
async function agent(engine: "claude" | "codex") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-changed-"))), project = join(home, "project"), bin = join(home, engine), seen: Part[][] = [], next = { size: 100 };
  homes.push(home);
  mkdirSync(project);
  const accounts = new Accounts(join(home, "accounts"), memoryKeys());
  accounts.ignore("codex-local");
  if (engine === "claude") {
    const port = claudeModel(seen, next);
    writeFileSync(bin, `#!/bin/bash\nexport HOME='${home}' CLAUDE_CONFIG_DIR='${home}/config' ANTHROPIC_BASE_URL=http://127.0.0.1:${port}\nexec '${Bun.which("claude")}' "$@"\n`, { mode: 0o700 });
    await accounts.add({ provider: "claude", name: "one", tags: [] }, "sk-ant-oat01-" + "dummy".repeat(10)); // gitleaks:allow (fake)
  } else {
    const providers = await codexModel(seen, next);
    writeFileSync(bin, `#!/bin/bash\nexport HOME='${home}'\nexec '${providers.wrap("codex", realpathSync(Bun.which("codex")!))}' "$@"\n`, { mode: 0o700 });
    await accounts.add({ provider: "codex", name: "one", tags: [] }, async (h) => { writeFileSync(join(h, "auth.json"), JSON.stringify(fakeChatgptLogin("owner@private.example")), { mode: 0o600 }); });
  }
  const ledger = new Ledger(), session = ledger.createSession(), adapter = engine === "claude" ? new Claude(accounts, bin) : new Codex(accounts, bin);
  const says = { rule: "RULE-ONE", facts: {} as TurnFacts };
  const loop = new AgentLoop({ ledger, sessionId: session, tools: [], agent: { kind: "agent", id: "a" }, broker: new CapabilityBroker(), owner: user, nativeTools: () => true,
    roleInstructions: () => says.rule, turnFacts: () => says.facts, workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(project)),
    provider: new AutoEngine({ owner: "u", route: { preferred: engine }, cwd: project, adapters: { claude: adapter, codex: adapter },
      pool: { accounts: async () => [{ provider: engine, name: "one", tags: [] }], limits: () => undefined, record() {} } }) });
  const events = (kind: string) => ledger.events(session).filter((e) => e.kind === kind).map((e) => e.payload as Record<string, unknown>);
  return { says, next, events,
    /** Runs a turn and returns what the model received for it. */
    turn: async (text: string) => { const before = seen.length; await loop.runTurn(user, text); expect(seen.length).toBeGreaterThan(before); return seen.at(-1)!; } };
}
/** The rules above the person's words, in the order in which the model reads them. */
const rules = (parts: Part[]) => parts.filter((p) => p.rank === "instructions").flatMap((p) => p.text.match(/RULE-\w+/g) ?? []);
/** What LM's own lines say, from the first turn that the model still sees to this one. */
const lines = (parts: Part[]) => parts.filter((p) => p.rank === "input" && p.text.startsWith(TURN_LABEL)).map((p) => JSON.parse(p.text.slice(TURN_LABEL.length).split("\n")[0]!) as object);
/** The provider reads everything from its cache up to the first difference. */
const continues = (now: Part[], before: Part[]) => before.every((p, i) => p.text === now[i]?.text);

for (const engine of ["claude", "codex"] as const) describe.skipIf(!Bun.which(engine))("the installed " + engine, () => {
  test.concurrent("an unchanged text costs nothing new, a changed one is in the next request of the same conversation, and each turn names its own task", async () => {
    const a = await agent(engine);
    a.says.facts = { task: 11, queue: { rows: [[11, 1, "queued"], [12, 1, "queued"]], open: [11, 12] } };
    const first = await a.turn("message one");
    expect(rules(first)).toEqual(["RULE-ONE"]);
    a.says.facts = { task: 12, queue: { rows: [[12, 3, "queued"]], open: [12] } };
    const second = await a.turn("message two");
    expect(continues(second, first)).toBe(true);
    expect(lines(second)).toEqual([{ task: 11, queue: [[11, 1, "queued"], [12, 1, "queued"]] }, { task: 12, queue: [[12, 3, "queued"]], closed: [11] }]);
    a.says.rule = "RULE-TWO";
    a.says.facts = { queue: { rows: [[12, 3, "queued"]], open: [12] } };
    const third = await a.turn("message three");
    // Codex can't take back what a thread began with, so the new text says that it replaces the old one.
    expect(rules(third)).toEqual(engine === "claude" ? ["RULE-TWO"] : ["RULE-ONE", "RULE-TWO"]);
    if (engine === "codex") {
      expect(third.find((p) => p.text.includes("RULE-TWO"))!.text).toStartWith(NEW_INSTRUCTIONS);
      expect(continues(third, second)).toBe(true);
    }
    expect(lines(third).at(-1)).toEqual({});
    const fourth = await a.turn("message four");
    expect(continues(fourth, third)).toBe(true);
    expect(rules(fourth)).toEqual(rules(third));
    // One conversation all the time.
    expect(new Set(a.events("ext.engine.saved").map((s) => s.session)).size).toBe(1);
    expect(a.events("ext.engine.started").map((s) => s.instructions ?? null)).toEqual([null, null, "changed", null]);
  }, 60_000);

  test.concurrent("after the program shortened the conversation, the current text is there and LM says everything again", async () => {
    const a = await agent(engine), all = { rows: [[11, 1, "queued"]], open: [11] } as TurnFacts["queue"] & object;
    a.says.facts = { task: 11, queue: all };
    await a.turn("message one");
    a.says.rule = "RULE-TWO";
    a.next.size = 2_000_000;
    const second = await a.turn("message two");
    a.next.size = engine === "claude" ? 100 : 2_000_000;
    // The conversation is too long now, so this turn starts with a shorter one.
    const third = await a.turn("message three");
    expect(continues(third, second)).toBe(false);
    expect(rules(third)).toEqual(["RULE-TWO"]);
    const fourth = await a.turn("message four");
    expect(rules(fourth)).toEqual(["RULE-TWO"]);
    expect(lines(fourth).at(-1)).toEqual({ task: 11, queue: all.rows });
    expect(lines(await a.turn("message five")).at(-1)).toEqual({ task: 11 });
  }, 60_000);
});

test("only a Claude Code that knows the option gets it", () => {
  expect([[2, 1, 264], null, [2, 1, 265], [2, 2, 0], [3, 0, 0]].map((v) => currentInstructions(v).length)).toEqual([0, 0, 2, 2, 2]);
});
