// Effort/thinking wiring: one normalized scale, three wire formats, and
// thinking streamed back as first-class events. All offline.
import { describe, expect, test } from "bun:test";
import type { ContextMessage, ProviderEvent, ProviderRequest } from "@secondaxis/core";
import {
  ANTHROPIC_THINKING_BUDGETS,
  mapAnthropicStream,
  mapConverseStream,
  mapOpenAiStream,
  toAnthropicPayload,
  toConverseInput,
  toOpenAiPayload,
  toReasoningEffort,
} from "../src/index";

const req = (effort?: ProviderRequest["effort"]): ProviderRequest => ({
  system: "s",
  messages: [{ role: "user", text: "[alice]: hi" }] as ContextMessage[],
  tools: [],
  ...(effort !== undefined ? { effort } : {}),
});

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("effort → wire mapping", () => {
  test("only the override for this provider reaches its wire format", () => {
    const input: ProviderRequest = { ...req("low"), effortOverrides: { claude: "max", codex: "xhigh" } };
    expect(toOpenAiPayload(input, "m", 8192).reasoning_effort).toBe("xhigh");
    expect(toAnthropicPayload(input, "m", 8192).thinking?.budget_tokens).toBe(32768);
    expect(toConverseInput(input, "m", 8192).additionalModelRequestFields?.thinking.budget_tokens).toBe(32768);
    expect(toOpenAiPayload({ ...req(), effortOverrides: { codex: "none" } }, "m", 8192).reasoning_effort).toBe("none");
  });
  test("anthropic: budgets per level; max_tokens raised to fit; off/undefined omit thinking", () => {
    const high = toAnthropicPayload(req("high"), "m", 8192) as Record<string, unknown>;
    expect(high.thinking).toEqual({ type: "enabled", budget_tokens: ANTHROPIC_THINKING_BUDGETS.high });
    expect(high.max_tokens).toBe(ANTHROPIC_THINKING_BUDGETS.high! + 4096); // room for the answer
    const low = toAnthropicPayload(req("low"), "m", 8192) as Record<string, unknown>;
    expect((low.thinking as { budget_tokens: number }).budget_tokens).toBeLessThan(
      (high.thinking as { budget_tokens: number }).budget_tokens,
    );
    expect(low.max_tokens).toBe(8192); // budget fits, maxTokens untouched
    expect("thinking" in (toAnthropicPayload(req("off"), "m", 8192) as Record<string, unknown>)).toBe(false);
    expect("thinking" in (toAnthropicPayload(req(), "m", 8192) as Record<string, unknown>)).toBe(false);
  });

  test("openai-compatible: reasoning_effort low/medium/high; max clamps to high; off omits", () => {
    expect(toReasoningEffort("low")).toBe("low");
    expect(toReasoningEffort("medium")).toBe("medium");
    expect(toReasoningEffort("max")).toBe("high"); // wire maximum
    expect(toReasoningEffort("off")).toBeUndefined();
    expect(toReasoningEffort(undefined)).toBeUndefined();
    const p = toOpenAiPayload(req("medium"), "m", 4096) as Record<string, unknown>;
    expect(p.reasoning_effort).toBe("medium");
    expect("reasoning_effort" in (toOpenAiPayload(req(), "m", 4096) as Record<string, unknown>)).toBe(false);
  });

  test("bedrock: additionalModelRequestFields thinking budget; off omits", () => {
    const p = toConverseInput(req("medium"), "m", 4096) as Record<string, unknown>;
    expect(p.additionalModelRequestFields).toEqual({ thinking: { type: "enabled", budget_tokens: 8192 } });
    expect((p.inferenceConfig as { maxTokens: number }).maxTokens).toBe(8192 + 4096);
    expect(
      "additionalModelRequestFields" in (toConverseInput(req("off"), "m", 4096) as Record<string, unknown>),
    ).toBe(false);
  });
});

describe("thinking in the stream", () => {
  test("anthropic thinking_delta chunks become thinking events, interleaved before text", async () => {
    const sse = (async function* () {
      yield { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me reason… " } }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "47 is prime? no." } }) };
      yield { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }) };
      yield { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "The answer." } }) };
      yield { event: "message_stop", data: JSON.stringify({ type: "message_stop" }) };
    })();
    const events = await collect(mapAnthropicStream(sse));
    expect(events).toEqual([
      { type: "thinking", delta: "Let me reason… " },
      { type: "thinking", delta: "47 is prime? no." },
      { type: "text", delta: "The answer." },
      { type: "done", stopReason: "end", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
  });

  test("openai reasoning_content and reasoning variants both become thinking events", async () => {
    const sse = (async function* () {
      yield { data: JSON.stringify({ choices: [{ delta: { reasoning_content: "hmm, " } }] }) };
      yield { data: JSON.stringify({ choices: [{ delta: { reasoning: "let me check" } }] }) };
      yield { data: JSON.stringify({ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }) };
      yield { data: "[DONE]" };
    })();
    const events = await collect(mapOpenAiStream(sse));
    expect(events.slice(0, 3)).toEqual([
      { type: "thinking", delta: "hmm, " },
      { type: "thinking", delta: "let me check" },
      { type: "text", delta: "answer" },
    ]);
  });

  test("bedrock reasoningContent deltas become thinking events", async () => {
    const events = await collect(
      mapConverseStream(
        (async function* () {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "thinking hard" } } } };
          yield { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "the answer" } } };
          yield { messageStop: { stopReason: "end_turn" } };
        })(),
      ),
    );
    expect(events.slice(0, 2)).toEqual([
      { type: "thinking", delta: "thinking hard" },
      { type: "text", delta: "the answer" },
    ]);
  });
});
