// Anthropic Messages API adapter (streaming). Works against api.anthropic.com
// or any Anthropic-compatible baseUrl. Mapping functions are exported pure so
// the request shape is unit-testable without a network.

import type { ContextMessage, ImageAttachment, Provider, ProviderEvent, ProviderRequest } from "@secondaxis/core";
import { parseSse, type FetchLike } from "./sse";

export interface AnthropicConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
  version?: string;
  fetchFn?: FetchLike;
}

/** Claude Code stream-json message.content and the Messages API share user blocks. */
export function claudeUserContent(text: string, images: readonly ImageAttachment[] = []) {
  return [
    ...images.map(({ mediaType, data }) => ({
      type: "image" as const, source: { type: "base64" as const, media_type: mediaType, data },
    })),
    { type: "text" as const, text },
  ];
}

type AnthropicContent =
  | ReturnType<typeof claudeUserContent>[number]
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContent[];
}

/** Normalized effort → Anthropic extended-thinking token budgets. */
export const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

/** ProviderRequest → Anthropic Messages payload. Adjacent same-role content
 *  coalesces into one message; tool results pair by tool_use_id; effort maps
 *  to a thinking budget (max_tokens is raised to leave room for the answer). */
export function toAnthropicPayload(req: ProviderRequest, model: string, maxTokens: number) {
  const messages: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", content: AnthropicContent) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(content);
    else messages.push({ role, content: [content] });
  };

  for (const m of req.messages as ContextMessage[]) {
    if (m.toolCall) {
      push("assistant", { type: "tool_use", id: m.toolCall.id, name: m.toolCall.tool, input: m.toolCall.input ?? {} });
    } else if (m.toolResult) {
      push("user", { type: "tool_result", tool_use_id: m.toolResult.callId, content: m.toolResult.output });
    } else if (m.role === "system") {
      // Mid-conversation system blocks (memory injections, summaries) ride as
      // user-turn text so ordering is preserved; Anthropic has no system role
      // inside messages.
      push("user", { type: "text", text: m.text });
    } else if (m.role === "user") {
      for (const block of claudeUserContent(m.text, m.images)) push("user", block);
    } else {
      push("assistant", { type: "text", text: m.text });
    }
  }

  // ── Prompt caching ────────────────────────────────────────────────────
  // Anthropic caching is opt-in, capped at 4 breakpoints, and the prefix
  // renders tools -> system -> messages. This follows the layout Claude Code
  // and opencode both converge on:
  //
  //   • ONE breakpoint on the system block. It subsumes the tools, because
  //     they render before it — marking tools separately would just spend a
  //     slot for nothing.
  //   • A TWO-WIDE sliding window over the message tail.
  //
  // The sliding pair is the part that matters and the part a single trailing
  // breakpoint gets wrong. On turn N the marks sit at [n-2, n-1]; on turn
  // N+1 the array has grown and they sit at [n-1, n]. Index n-1 is
  // byte-identical to a position cached last turn, so it is a guaranteed read
  // hit, while n extends the cache. With only one trailing mark there is no
  // such overlap, and in an agentic loop — where one turn appends many
  // tool_use/tool_result messages at once — the last cached position can fall
  // outside the API's ~20-block lookback and the whole history re-bills.
  const CACHE_BREAKPOINT = { type: "ephemeral" as const };
  messages.forEach((msg, i) => {
    if (i <= messages.length - 3) return;
    // Thinking blocks are not a valid breakpoint carrier; mark the last block
    // that is.
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const block = msg.content[j] as { type?: string; cache_control?: unknown };
      if (block.type === "thinking" || block.type === "redacted_thinking") continue;
      block.cache_control = CACHE_BREAKPOINT;
      return;
    }
  });

  const effort = req.effortOverrides?.claude ?? req.effort;
  const budget = effort && effort !== "off" ? ANTHROPIC_THINKING_BUDGETS[effort] : undefined;
  return {
    model,
    max_tokens: budget !== undefined ? Math.max(maxTokens, budget + 4096) : maxTokens,
    system: [{ type: "text", text: req.system, cache_control: CACHE_BREAKPOINT }],
    messages,
    tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
    ...(budget !== undefined ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
  };
}

export class AnthropicProvider implements Provider {
  readonly id: string;
  private c: Required<Omit<AnthropicConfig, "fetchFn">> & { fetchFn: FetchLike };

  constructor(config: AnthropicConfig) {
    this.c = {
      baseUrl: config.baseUrl ?? "https://api.anthropic.com",
      maxTokens: config.maxTokens ?? 8192,
      version: config.version ?? "2023-06-01",
      fetchFn: config.fetchFn ?? fetch,
      apiKey: config.apiKey,
      model: config.model,
    };
    this.id = `anthropic:${config.model}`;
  }

  async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent> {
    const res = await this.c.fetchFn(`${this.c.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.c.apiKey,
        "anthropic-version": this.c.version,
      },
      body: JSON.stringify({ ...toAnthropicPayload(req, this.c.model, this.c.maxTokens), stream: true }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok || !res.body) {
      throw new Error(`anthropic: HTTP ${res.status} ${await res.text().catch(() => "")}`);
    }
    yield* mapAnthropicStream(parseSse(res.body));
  }
}

/** Anthropic SSE events → ProviderEvents. Pure over any SSE iterable. */
export async function* mapAnthropicStream(
  sse: AsyncIterable<{ event?: string | undefined; data: string }>,
): AsyncIterable<ProviderEvent> {
  let usage = { inputTokens: 0, outputTokens: 0 };
  let stopReason: "end" | "tool_use" | "max_tokens" = "end";
  // tool_use inputs stream as partial JSON per content block index.
  const toolAcc = new Map<number, { id: string; name: string; json: string }>();

  for await (const evt of sse) {
    if (evt.data === "[DONE]") break;
    const data = JSON.parse(evt.data) as Record<string, unknown>;
    const type = (evt.event ?? data.type) as string;

    switch (type) {
      case "message_start": {
        const u = (data.message as { usage?: { input_tokens?: number } }).usage;
        if (u?.input_tokens) usage.inputTokens = u.input_tokens;
        break;
      }
      case "content_block_start": {
        const idx = data.index as number;
        const block = data.content_block as { type: string; id?: string; name?: string };
        if (block.type === "tool_use") {
          toolAcc.set(idx, { id: block.id ?? `tool_${idx}`, name: block.name ?? "", json: "" });
        }
        break;
      }
      case "content_block_delta": {
        const idx = data.index as number;
        const delta = data.delta as { type: string; text?: string; partial_json?: string };
        if (delta.type === "text_delta" && delta.text) {
          yield { type: "text", delta: delta.text };
        } else if (delta.type === "thinking_delta") {
          const thinking = (delta as { thinking?: string }).thinking;
          if (thinking) yield { type: "thinking", delta: thinking };
        } else if (delta.type === "input_json_delta") {
          const acc = toolAcc.get(idx);
          if (acc) acc.json += delta.partial_json ?? "";
        }
        break;
      }
      case "content_block_stop": {
        const idx = data.index as number;
        const acc = toolAcc.get(idx);
        if (acc) {
          toolAcc.delete(idx);
          yield {
            type: "tool_call",
            call: { id: acc.id, tool: acc.name, input: acc.json.length > 0 ? JSON.parse(acc.json) : {} },
          };
        }
        break;
      }
      case "message_delta": {
        const d = data.delta as { stop_reason?: string };
        const u = (data.usage as { output_tokens?: number } | undefined);
        if (u?.output_tokens) usage.outputTokens = u.output_tokens;
        if (d.stop_reason === "tool_use") stopReason = "tool_use";
        else if (d.stop_reason === "max_tokens") stopReason = "max_tokens";
        break;
      }
      case "message_stop":
        yield { type: "done", stopReason, usage };
        return;
      case "error":
        throw new Error(`anthropic stream error: ${evt.data}`);
      default:
        break; // ping etc.
    }
  }
  yield { type: "done", stopReason, usage };
}
