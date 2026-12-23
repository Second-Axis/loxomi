// TESTING.md layer 6, cassette mode: provider adapters exercised with
// synthetic wire bytes — the real chunk-boundary weeds — zero network.
import { describe, expect, test } from "bun:test";
import type { ContextMessage, ProviderEvent, ProviderRequest } from "@secondaxis/core";
import {
  bytesFrom,
  mapAnthropicStream,
  mapConverseStream,
  mapOpenAiStream,
  makeProvider,
  parseSse,
  toAnthropicPayload,
  toConverseInput,
  toOpenAiPayload,
  AnthropicProvider,
  OpenAICompatibleProvider,
  compactAtFor,
  contextWindowFor,
  DEFAULT_COMPACT_AT,
} from "../src/index";

const REQ: ProviderRequest = {
  system: "You are the Loxomi agent.",
  messages: [
    { role: "user", text: "[alice]: run the tests" },
    { role: "system", text: "<relevant-memory>tests need PYTHONPATH=/app</relevant-memory>" },
    {
      role: "assistant",
      text: "",
      toolCall: { id: "tc_1", tool: "bash", input: { command: "pytest" }, author: { kind: "agent", id: "main" } },
    },
    { role: "user", text: "", toolResult: { callId: "tc_1", output: "3 passed" } },
    { role: "assistant", text: "All green." },
  ] as ContextMessage[],
  tools: [
    { name: "bash", description: "Run a command", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
  ],
};

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("SSE parser", () => {
  test("events split across arbitrary chunk boundaries reassemble", async () => {
    const stream = bytesFrom(["event: foo\nda", "ta: {\"a\":", "1}\n\nda", "ta: second\n\n"]);
    const events = [];
    for await (const e of parseSse(stream)) events.push(e);
    expect(events).toEqual([
      { event: "foo", data: '{"a":1}' },
      { data: "second" },
    ]);
  });

  test("multi-line data joins with newlines", async () => {
    const events = [];
    for await (const e of parseSse(bytesFrom(["data: line1\ndata: line2\n\n"]))) events.push(e);
    expect(events[0]!.data).toBe("line1\nline2");
  });
});

describe("anthropic", () => {
  test("request mapping: pairing, coalescing, system separation, tool schemas", () => {
    const p = toAnthropicPayload(REQ, "claude-x", 4096);
    // System is a content block now so it can carry a cache breakpoint.
    expect(p.system).toEqual([
      { type: "text", text: "You are the Loxomi agent.", cache_control: { type: "ephemeral" } },
    ]);
    expect(p.tools[0]).toEqual({
      name: "bash",
      description: "Run a command",
      input_schema: { type: "object", properties: { command: { type: "string" } } },
    });
    // user text + memory system block coalesce into one user message.
    expect(p.messages[0]!.role).toBe("user");
    expect(p.messages[0]!.content.length).toBe(2);
    // tool_use / tool_result pair by id across assistant/user turns.
    expect(p.messages[1]!.content[0]).toEqual({
      type: "tool_use",
      id: "tc_1",
      name: "bash",
      input: { command: "pytest" },
    });
    // The tail carries a cache breakpoint now, so compare the payload fields.
    expect(p.messages[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tc_1", content: "3 passed" });
    // No consecutive same-role messages anywhere.
    for (let i = 1; i < p.messages.length; i++) {
      expect(p.messages[i]!.role).not.toBe(p.messages[i - 1]!.role);
    }
  });

  test("stream mapping: text deltas + tool_use with split input_json_delta", async () => {
    const sse = (async function* () {
      yield { event: "message_start", data: JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 42 } } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me " } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "check." } }) };
      yield { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "bash" } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"comm' } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'and":"ls"}' } }) };
      yield { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 1 }) };
      yield { event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 17 } }) };
      yield { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) };
    })();
    const events = await collect(mapAnthropicStream(sse));
    expect(events).toEqual([
      { type: "text", delta: "Let me " },
      { type: "text", delta: "check." },
      { type: "tool_call", call: { id: "toolu_9", tool: "bash", input: { command: "ls" } } },
      { type: "done", stopReason: "tool_use", usage: { inputTokens: 42, outputTokens: 17 } },
    ]);
  });

  test("HTTP errors surface with status, never hang", async () => {
    const provider = new AnthropicProvider({
      apiKey: "k",
      model: "m",
      fetchFn: async () => new Response("rate limited", { status: 429 }),
    });
    await expect(collect(provider.stream(REQ))).rejects.toThrow(/429/);
  });
});

describe("openai-compatible", () => {
  test("request mapping: system head, tool_calls/tool pairing by id, function schemas", () => {
    const p = toOpenAiPayload(REQ, "gpt-x", 4096);
    expect(p.messages[0]).toEqual({ role: "system", content: "You are the Loxomi agent." });
    const assistantCall = p.messages.find((m) => "tool_calls" in m && m.tool_calls) as {
      tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
    expect(assistantCall.tool_calls[0]!.id).toBe("tc_1");
    expect(JSON.parse(assistantCall.tool_calls[0]!.function.arguments)).toEqual({ command: "pytest" });
    const toolMsg = p.messages.find((m) => m.role === "tool") as unknown as Record<string, string>;
    expect(toolMsg).toEqual({ role: "tool", tool_call_id: "tc_1", content: "3 passed" });
    expect(p.tools[0]!.function.name).toBe("bash");
    expect(p.stream_options).toEqual({ include_usage: true });
  });

  test("stream mapping: tool-call arguments fragmented across chunks, usage in trailing chunk", async () => {
    const chunk = (o: unknown) => ({ data: JSON.stringify(o) });
    const sse = (async function* () {
      yield chunk({ choices: [{ delta: { content: "Sure" } }] });
      yield chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_A", function: { name: "bash", arguments: "" } }] } }] });
      yield chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"comma' } }] } }] });
      yield chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'nd":"pwd"}' } }] } }] });
      yield chunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      yield chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      yield { data: "[DONE]" };
    })();
    const events = await collect(mapOpenAiStream(sse));
    expect(events).toEqual([
      { type: "text", delta: "Sure" },
      { type: "tool_call", call: { id: "call_A", tool: "bash", input: { command: "pwd" } } },
      { type: "done", stopReason: "tool_use", usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 } },
    ]);
  });

  test("finish_reason length maps to max_tokens", async () => {
    const sse = (async function* () {
      yield { data: JSON.stringify({ choices: [{ delta: { content: "trunca" } }] }) };
      yield { data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] }) };
      yield { data: "[DONE]" };
    })();
    const events = await collect(mapOpenAiStream(sse));
    expect(events[events.length - 1]).toMatchObject({ type: "done", stopReason: "max_tokens" });
  });
});

describe("bedrock", () => {
  test("converse input: coalescing, toolUse/toolResult pairing, inputSchema.json", () => {
    const p = toConverseInput(REQ, "us.anthropic.claude-x", 4096);
    expect(p.system).toEqual([{ text: "You are the Loxomi agent." }]);
    expect(p.messages[0]!.content.length).toBe(2); // user text + memory coalesced
    expect(p.messages[1]!.content[0]).toEqual({
      toolUse: { toolUseId: "tc_1", name: "bash", input: { command: "pytest" } },
    });
    expect(p.messages[2]!.content[0]).toEqual({
      toolResult: { toolUseId: "tc_1", content: [{ text: "3 passed" }] },
    });
    expect(p.toolConfig!.tools[0]!.toolSpec.inputSchema).toEqual({
      json: { type: "object", properties: { command: { type: "string" } } },
    });
    for (let i = 1; i < p.messages.length; i++) {
      expect(p.messages[i]!.role).not.toBe(p.messages[i - 1]!.role);
    }
  });

  test("converse stream mapping: fragmented toolUse input, stopReason + usage on trailing events", async () => {
    const events = await collect(
      mapConverseStream(
        (async function* () {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Working on it." } } };
          yield { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: "bdrk_1", name: "bash" } } } };
          yield { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"command"' } } } };
          yield { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: ':"whoami"}' } } } };
          yield { contentBlockStop: { contentBlockIndex: 1 } };
          yield { messageStop: { stopReason: "tool_use" } };
          yield { metadata: { usage: { inputTokens: 55, outputTokens: 9 } } };
        })(),
      ),
    );
    expect(events).toEqual([
      { type: "text", delta: "Working on it." },
      { type: "tool_call", call: { id: "bdrk_1", tool: "bash", input: { command: "whoami" } } },
      { type: "done", stopReason: "tool_use", usage: { inputTokens: 55, outputTokens: 9 } },
    ]);
  });
});

describe("makeProvider factory", () => {
  test("builds each type from plain config", () => {
    expect(makeProvider({ type: "anthropic", apiKey: "k", model: "claude-x" }).id).toBe("anthropic:claude-x");
    expect(
      makeProvider({ type: "openai-compatible", baseUrl: "http://localhost:11434/v1", apiKey: "k", model: "llama3" }).id,
    ).toBe("openai-compatible:llama3");
    expect(makeProvider({ type: "bedrock", model: "us.anthropic.claude-x" }).id).toBe("bedrock:us.anthropic.claude-x");
  });
});

describe("end-to-end through a fake wire", () => {
  test("AnthropicProvider drives a full tool round-trip against fake fetch", async () => {
    // Two HTTP calls: first returns a tool_use stream, second a text stream.
    let call = 0;
    const bodies = [
      [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "bash" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"echo e2e"}' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ],
      [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "echoed." } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ],
    ];
    const capturedPayloads: unknown[] = [];
    const provider = new AnthropicProvider({
      apiKey: "k",
      model: "claude-x",
      fetchFn: async (_url, init) => {
        capturedPayloads.push(JSON.parse(String(init!.body)));
        return new Response(bytesFrom(bodies[call++]!), { status: 200 });
      },
    });

    const { AgentLoop, CapabilityBroker, coreTools, Ledger, LocalWorkspace, WorkspaceManager } = await import("@secondaxis/core");
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    let t = 1_700_000_000_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sah-e2e-"));
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: coreTools(),
      broker: new CapabilityBroker({ now: () => t++ }),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
    });
    const result = await loop.runTurn({ kind: "user", id: "alice" }, "echo e2e please");
    expect(result.text).toBe("echoed.");
    // The second request carried the tool_result paired to the first call's id.
    const second = capturedPayloads[1] as { messages: Array<{ content: Array<Record<string, unknown>> }> };
    const flat = second.messages.flatMap((m) => m.content);
    const toolResult = flat.find((c) => c.type === "tool_result") as { tool_use_id: string; content: string };
    expect(toolResult.tool_use_id).toBe("t1");
    expect(toolResult.content).toContain("e2e");
  });

  test("OpenAICompatibleProvider round-trips the same loop (any baseUrl + key)", async () => {
    let call = 0;
    const bodies = [
      [
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c9", function: { name: "bash", arguments: '{"command":"echo oai"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ],
      [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "oai done" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ],
    ];
    const provider = new OpenAICompatibleProvider({
      baseUrl: "http://fake.local/v1",
      apiKey: "sk-anything",
      model: "any-model",
      fetchFn: async () => new Response(bytesFrom(bodies[call++]!), { status: 200 }),
    });
    const { AgentLoop, CapabilityBroker, coreTools, Ledger, LocalWorkspace, WorkspaceManager } = await import("@secondaxis/core");
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    let t = 1_700_000_000_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sah-oai-"));
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: coreTools(),
      broker: new CapabilityBroker({ now: () => t++ }),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
    });
    const result = await loop.runTurn({ kind: "user", id: "alice" }, "echo oai please");
    expect(result.text).toBe("oai done");
    const toolResult = ledger.events(sessionId).find((e) => e.kind === "tool.result")!;
    expect((toolResult.payload as { output: string }).output).toContain("oai");
  });
});

// Regression: Kimi (via Nebius) mints its own `<tool>:<n>` call ids and then
// omits `function.name` as redundant. A nameless call was silently dropped,
// so the turn ended with no tool call and looked like the model had stopped
// mid-task — see the stalled session that surfaced this.
describe("tool calls that arrive without a function name", () => {
  async function* deltas(id: string) {
    yield {
      data: JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, id, function: { arguments: '{"command":"echo hi"}' } }] } }],
      }),
    };
    yield { data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) };
  }

  test("recovers the tool name from the call id", async () => {
    const out = [];
    for await (const e of mapOpenAiStream(deltas("bash:23"), { toolNames: ["bash", "read"] })) out.push(e);
    const call = out.find((e) => e.type === "tool_call");
    expect(call).toBeDefined();
    expect((call as { call: { tool: string } }).call.tool).toBe("bash");
    expect((call as { call: { input: unknown } }).call.input).toEqual({ command: "echo hi" });
  });

  test("refuses to invent a tool that was never offered", async () => {
    const out = [];
    for await (const e of mapOpenAiStream(deltas("rm_rf:1"), { toolNames: ["bash"] })) out.push(e);
    expect(out.some((e) => e.type === "tool_call")).toBe(false);
    // Surfaced, never silent — the old behaviour was an invisible no-op.
    expect(out.some((e) => e.type === "text" && String(e.delta).includes("dropped a tool call"))).toBe(true);
  });

  test("an explicit name still wins over the id", async () => {
    async function* named() {
      yield {
        data: JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "bash:1", function: { name: "read", arguments: "{}" } }] } }],
        }),
      };
      yield { data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) };
    }
    const out = [];
    for await (const e of mapOpenAiStream(named(), { toolNames: ["bash", "read"] })) out.push(e);
    expect((out.find((e) => e.type === "tool_call") as { call: { tool: string } }).call.tool).toBe("read");
  });
});

// Regression: text and a tool call from the SAME model response were emitted
// as two assistant messages. The transcript then modelled "assistant says
// something, turn ends" 16 times in a real session, and the model imitated
// it — replaying that session stalled 3/3 with split messages and called a
// tool 3/3 once merged.
describe("assistant text is folded into the tool call it accompanied", () => {
  const tools = [{ name: "bash", description: "", inputSchema: { type: "object" } }];
  const build = (messages: unknown[]) =>
    toOpenAiPayload({ system: "sys", messages, tools } as never, "m", 1024) as unknown as {
      messages: Array<{ role: string; content: string | null; tool_calls?: Array<{ function: { name: string } }> }>;
    };

  test("one assistant message carries both the text and the call", () => {
    const { messages } = build([
      { role: "user", text: "go" },
      { role: "assistant", text: "I'll check that." },
      { toolCall: { id: "bash:1", tool: "bash", input: { command: "ls" } } },
      { toolResult: { callId: "bash:1", output: "ok" } },
    ]);
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.content).toBe("I'll check that.");
    expect(assistants[0]!.tool_calls).toHaveLength(1);
    expect(assistants[0]!.tool_calls![0]!.function.name).toBe("bash");
    // No text-only assistant turn is left behind to imitate.
    expect(messages.some((m) => m.role === "assistant" && m.content && !m.tool_calls)).toBe(false);
  });

  test("a tool call with no preceding text still stands alone", () => {
    const { messages } = build([
      { role: "user", text: "go" },
      { toolCall: { id: "bash:1", tool: "bash", input: {} } },
    ]);
    const a = messages.filter((m) => m.role === "assistant");
    expect(a).toHaveLength(1);
    expect(a[0]!.content).toBeNull();
    expect(a[0]!.tool_calls).toHaveLength(1);
  });

  test("a genuine text-only turn is preserved — folding must not eat real replies", () => {
    const { messages } = build([
      { role: "user", text: "hi" },
      { role: "assistant", text: "Hello." },
    ]);
    const a = messages.filter((m) => m.role === "assistant");
    expect(a).toHaveLength(1);
    expect(a[0]!.content).toBe("Hello.");
    expect(a[0]!.tool_calls).toBeUndefined();
  });

  test("text is not stolen across an intervening tool result", () => {
    const { messages } = build([
      { role: "assistant", text: "First." },
      { toolResult: { callId: "x", output: "r" } },
      { toolCall: { id: "bash:2", tool: "bash", input: {} } },
    ]);
    // The text belongs to its own turn; the later call must not absorb it.
    const withText = messages.find((m) => m.content === "First.");
    expect(withText?.tool_calls).toBeUndefined();
  });
});


// Anthropic caching is opt-in: without breakpoints every turn re-reads the
// whole history at full price. Two breakpoints — tools+system, and the tail
// of the conversation — are what make a long session affordable.
describe("anthropic prompt caching", () => {
  test("marks the system block and the newest message content", () => {
    const p = toAnthropicPayload(REQ, "claude-x", 4096) as unknown as {
      system: Array<{ cache_control?: unknown }>;
      messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };
    expect(p.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    const last = p.messages[p.messages.length - 1]!;
    expect(last.content[last.content.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    // Anthropic allows at most 4 breakpoints; we must stay well under.
    const marks =
      p.system.filter((b) => b.cache_control).length +
      p.messages.reduce((n, m) => n + m.content.filter((c) => c.cache_control).length, 0);
    expect(marks).toBeLessThanOrEqual(4);
  });
});

// Caching layout, following what Claude Code and opencode actually do:
// one breakpoint on the system block (which subsumes tools, since the prefix
// renders tools -> system -> messages) plus a TWO-WIDE sliding window on the
// message tail. The sliding pair is what makes a growing conversation cheap:
// each turn one mark re-hits the position cached last turn while the other
// extends the cache.
describe("anthropic prompt caching layout", () => {
  const build = (messages: unknown[]) =>
    toAnthropicPayload({ system: "sys", messages, tools: [] } as never, "claude-x", 4096) as unknown as {
      system: Array<{ cache_control?: unknown }>;
      messages: Array<{ role: string; content: Array<{ type?: string; cache_control?: unknown }> }>;
    };

  const turns = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      i % 2 === 0 ? { role: "user", text: `u${i}` } : { role: "assistant", text: `a${i}` },
    );

  test("marks the system block and exactly the last two messages", () => {
    const p = build(turns(8));
    expect(p.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    const marked = p.messages
      .map((m, i) => (m.content.some((c) => c.cache_control) ? i : -1))
      .filter((i) => i >= 0);
    expect(marked).toEqual([p.messages.length - 2, p.messages.length - 1]);
  });

  test("stays within Anthropic's 4-breakpoint cap", () => {
    const p = build(turns(40));
    const total =
      p.system.filter((b) => b.cache_control).length +
      p.messages.reduce((n, m) => n + m.content.filter((c) => c.cache_control).length, 0);
    expect(total).toBeLessThanOrEqual(4);
    expect(total).toBe(3);
  });

  test("the window slides, and overlaps the previous turn — the guaranteed read hit", () => {
    const before = build(turns(8));
    const after = build(turns(9));
    const markedIn = (p: ReturnType<typeof build>) =>
      p.messages.map((m, i) => (m.content.some((c) => c.cache_control) ? i : -1)).filter((i) => i >= 0);
    const prev = markedIn(before);
    const next = markedIn(after);
    expect(next).not.toEqual(prev);
    // The overlap is the point: one mark lands where the cache already is.
    expect(prev.some((i) => next.includes(i))).toBe(true);
  });

  test("never puts a breakpoint on a thinking block", () => {
    const p = toAnthropicPayload(
      { system: "s", messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "yo" }], tools: [] } as never,
      "claude-x",
      4096,
    ) as unknown as { messages: Array<{ content: Array<{ type?: string; cache_control?: unknown }> }> };
    for (const m of p.messages) {
      for (const c of m.content) {
        if (c.type === "thinking" || c.type === "redacted_thinking") expect(c.cache_control).toBeUndefined();
      }
    }
  });
});

// opencode sets prompt_cache_key to the session id so successive turns of one
// conversation keep routing affinity to an already-warm prefix.
describe("openai-compatible cache key", () => {
  test("sends the session id as prompt_cache_key when present", () => {
    const withId = toOpenAiPayload(
      { system: "s", messages: [], tools: [], sessionId: "sesh-1" } as never, "m", 100,
    ) as unknown as { prompt_cache_key?: string };
    expect(withId.prompt_cache_key).toBe("sesh-1");
    const without = toOpenAiPayload({ system: "s", messages: [], tools: [] } as never, "m", 100) as unknown as {
      prompt_cache_key?: string;
    };
    expect(without.prompt_cache_key).toBeUndefined();
  });
});

// Compaction must work for any model a user picks, not a curated list.
describe("compaction threshold", () => {
  test("defaults to a flat budget for unknown models", () => {
    expect(compactAtFor("some-vendor/brand-new-model-9")).toBe(DEFAULT_COMPACT_AT);
    expect(compactAtFor("")).toBe(DEFAULT_COMPACT_AT);
  });

  test("a big window does not raise the budget — cost bites before overflow", () => {
    // 1M window: 90% would be 900k tokens a turn. The flat budget wins.
    expect(compactAtFor("moonshotai/Kimi-K3")).toBe(DEFAULT_COMPACT_AT);
    expect(compactAtFor("claude-opus-5")).toBe(DEFAULT_COMPACT_AT);
  });

  test("a small window lowers it, so we compact instead of overflowing", () => {
    // 128k model must never wait for a 300k budget it can't reach.
    expect(compactAtFor("gpt-4o")).toBe(Math.floor(128_000 * 0.9));
    expect(compactAtFor("deepseek-ai/DeepSeek-V3")).toBe(Math.floor(131_072 * 0.9));
    expect(compactAtFor("claude-haiku-4-5")).toBe(Math.floor(200_000 * 0.9));
  });

  test("an explicit override is honoured, still clamped by a small window", () => {
    expect(compactAtFor("moonshotai/Kimi-K3", 50_000)).toBe(50_000);
    expect(compactAtFor("unknown-model", 50_000)).toBe(50_000);
    // Override above a small model's ceiling still gets clamped.
    expect(compactAtFor("gpt-4o", 900_000)).toBe(Math.floor(128_000 * 0.9));
  });

  test("matching is case- and prefix-insensitive so vendor-prefixed ids resolve", () => {
    expect(compactAtFor("MoonshotAI/KIMI-K3")).toBe(compactAtFor("kimi-k3"));
    expect(contextWindowFor("openrouter/qwen-3-max")).toBe(131_072);
  });
});
