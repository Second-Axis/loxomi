// OpenAI-compatible adapter: ANY endpoint speaking chat.completions with a
// baseUrl + apiKey — OpenAI, OpenRouter, Groq, Together, vLLM, Ollama,
// LM Studio, llama.cpp. This single adapter is the "plug in any OpenAI-type
// API" surface.

import type { ContextMessage, ImageAttachment, Provider, ProviderEvent, ProviderRequest } from "@secondaxis/core";
import { parseSse, type FetchLike } from "./sse";

export interface OpenAICompatibleConfig {
  baseUrl: string; // e.g. https://api.openai.com/v1 or http://localhost:11434/v1
  apiKey: string;
  model: string;
  maxTokens?: number;
  fetchFn?: FetchLike;
}

function imageUrl(image: ImageAttachment) {
  return `data:${image.mediaType};base64,${image.data}`;
}

/** Codex app-server turn/start takes a list of inputs. Use inline URLs so
 * the child never needs access to the sender's local files. */
export function codexTurnInput(text: string, images: readonly ImageAttachment[] = []) {
  return [
    { type: "text" as const, text, text_elements: [] },
    ...images.map((image) => ({ type: "image" as const, url: imageUrl(image) })),
  ];
}

type OaiMessage =
  | { role: "system" | "user"; content: string }
  | { role: "user"; content: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

/** Normalized effort → reasoning_effort. "max" clamps to "high" (the wire
 *  maximum); "off" omits the field so non-reasoning models never see it. */
export function toReasoningEffort(effort: ProviderRequest["effort"]): string | undefined {
  if (!effort || effort === "off") return undefined;
  return effort === "max" ? "high" : effort;
}

/** ProviderRequest → chat.completions payload. Tool calls/results pair by id. */
export function toOpenAiPayload(req: ProviderRequest, model: string, maxTokens: number) {
  const messages: OaiMessage[] = [{ role: "system", content: req.system }];

  /**
   * A model that says something *and* calls a tool does so in ONE assistant
   * message: `{content, tool_calls}`. Our ledger records the text and the
   * call as separate events, and emitting them as two assistant messages
   * fills the transcript with text-only assistant turns — which the model
   * then imitates, ending turns on "Let me check X." with no call at all.
   * Fold the text back into the call it belonged to.
   */
  const foldIntoPreviousText = (
    toolCall: NonNullable<ContextMessage["toolCall"]>,
  ): boolean => {
    const prev = messages[messages.length - 1];
    if (!prev || prev.role !== "assistant" || prev.content === null || "tool_calls" in prev) return false;
    messages[messages.length - 1] = {
      role: "assistant",
      content: prev.content,
      tool_calls: [
        {
          id: toolCall.id,
          type: "function",
          function: { name: toolCall.tool, arguments: JSON.stringify(toolCall.input ?? {}) },
        },
      ],
    };
    return true;
  };

  for (const m of req.messages as ContextMessage[]) {
    if (m.toolCall) {
      if (foldIntoPreviousText(m.toolCall)) continue;
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: m.toolCall.id,
            type: "function",
            function: { name: m.toolCall.tool, arguments: JSON.stringify(m.toolCall.input ?? {}) },
          },
        ],
      });
    } else if (m.toolResult) {
      messages.push({ role: "tool", tool_call_id: m.toolResult.callId, content: m.toolResult.output });
    } else if (m.role === "assistant") {
      messages.push({ role: "assistant", content: m.text });
    } else if (m.role === "user" && m.images?.length) {
      messages.push({ role: "user", content: [
        { type: "text", text: m.text },
        ...m.images.map((image) => ({
          type: "image_url" as const, image_url: { url: imageUrl(image) },
        })),
      ] });
    } else {
      // user and mid-conversation system blocks both ride as ordered turns;
      // many OpenAI-compatible servers reject system messages mid-thread.
      messages.push({ role: "user", content: m.text });
    }
  }
  const reasoningEffort = req.effortOverrides?.codex ?? toReasoningEffort(req.effort);
  return {
    model,
    max_tokens: maxTokens,
    // Servers with implicit prefix caching (OpenAI, Nebius, DeepInfra, …) use
    // this for routing affinity, so successive turns of one conversation land
    // where the prefix is already warm. No effect on servers that ignore it.
    ...(req.sessionId ? { prompt_cache_key: req.sessionId } : {}),
    messages,
    tools: req.tools.map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    })),
    stream: true,
    stream_options: { include_usage: true },
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
  };
}

export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private c: Required<Omit<OpenAICompatibleConfig, "fetchFn">> & { fetchFn: FetchLike };

  constructor(config: OpenAICompatibleConfig) {
    this.c = {
      maxTokens: config.maxTokens ?? 8192,
      fetchFn: config.fetchFn ?? fetch,
      baseUrl: config.baseUrl.replace(/\/$/, ""),
      apiKey: config.apiKey,
      model: config.model,
    };
    this.id = `openai-compatible:${config.model}`;
  }

  async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent> {
    const res = await this.c.fetchFn(`${this.c.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.c.apiKey}`,
      },
      body: JSON.stringify(toOpenAiPayload(req, this.c.model, this.c.maxTokens)),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok || !res.body) {
      throw new Error(`openai-compatible: HTTP ${res.status} ${await res.text().catch(() => "")}`);
    }
    yield* mapOpenAiStream(parseSse(res.body), { toolNames: req.tools.map((t) => t.name) });
  }
}

/** chat.completions SSE chunks → ProviderEvents. Tool-call arguments arrive
 *  as string fragments across chunks, keyed by index — accumulated here and
 *  emitted complete at finish. Pure over any SSE iterable. */
export async function* mapOpenAiStream(
  sse: AsyncIterable<{ event?: string | undefined; data: string }>,
  opts: { toolNames?: readonly string[] } = {},
): AsyncIterable<ProviderEvent> {
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let stopReason: "end" | "tool_use" | "max_tokens" = "end";
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let sawFinish = false;

  /**
   * Some models mint their own call ids shaped `<tool>:<n>` (Kimi does) and
   * then omit the now-redundant `function.name`. The call arrives with
   * arguments and an id but no name, and a nameless call is silently
   * unrunnable — the turn ends looking like the model just stopped.
   * Recover the name from the id, but only when it names a real tool.
   */
  const nameFromId = (id: string): string | undefined => {
    const prefix = id.includes(":") ? id.slice(0, id.lastIndexOf(":")) : id;
    if (prefix.length === 0) return undefined;
    if (opts.toolNames && !opts.toolNames.includes(prefix)) return undefined;
    return prefix;
  };

  const flushTools = function* (): Generator<ProviderEvent> {
    for (const [, t] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      const tool = t.name.length > 0 ? t.name : (nameFromId(t.id) ?? "");
      if (tool.length === 0) {
        // Better a visible error than a vanished turn.
        yield { type: "text", delta: `\n[harness: dropped a tool call with no resolvable name (id ${t.id})]\n` };
        continue;
      }
      yield {
        type: "tool_call",
        call: { id: t.id, tool, input: t.args.length > 0 ? JSON.parse(t.args) : {} },
      };
    }
    toolAcc.clear();
  };

  for await (const evt of sse) {
    if (evt.data === "[DONE]") break;
    const chunk = JSON.parse(evt.data) as {
      choices?: Array<{
        delta?: {
          content?: string | null;
          /** DeepSeek/vLLM spell it reasoning_content; some gateways use reasoning. */
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number } | null;
      } | null;
    };
    if (chunk.usage) {
      usage.inputTokens = chunk.usage.prompt_tokens ?? usage.inputTokens;
      usage.outputTokens = chunk.usage.completion_tokens ?? usage.outputTokens;
      // Most OpenAI-compatible servers cache prefixes automatically and report
      // the hit here. Recording it is the only way to know whether the harness
      // is actually benefiting rather than paying full price every turn.
      usage.cachedInputTokens =
        chunk.usage.prompt_tokens_details?.cached_tokens ?? usage.cachedInputTokens;
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta;
    const reasoning = delta?.reasoning_content ?? delta?.reasoning;
    if (reasoning) yield { type: "thinking", delta: reasoning };
    if (delta?.content) yield { type: "text", delta: delta.content };
    for (const tc of delta?.tool_calls ?? []) {
      let acc = toolAcc.get(tc.index);
      if (!acc) toolAcc.set(tc.index, (acc = { id: tc.id ?? `call_${tc.index}`, name: "", args: "" }));
      if (tc.id) acc.id = tc.id;
      if (tc.function?.name) acc.name += tc.function.name;
      if (tc.function?.arguments) acc.args += tc.function.arguments;
    }
    if (choice.finish_reason) {
      sawFinish = true;
      if (choice.finish_reason === "tool_calls") stopReason = "tool_use";
      else if (choice.finish_reason === "length") stopReason = "max_tokens";
      yield* flushTools();
    }
  }
  if (!sawFinish) yield* flushTools(); // servers that drop finish_reason
  yield { type: "done", stopReason, usage };
}
