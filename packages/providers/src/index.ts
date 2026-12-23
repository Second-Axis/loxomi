import type { Provider } from "@secondaxis/core";
import { AnthropicProvider, type AnthropicConfig } from "./anthropic";
import { OpenAICompatibleProvider, type OpenAICompatibleConfig } from "./openai";
import { BedrockProvider, type BedrockConfig } from "./bedrock";

export { AnthropicProvider, claudeUserContent, toAnthropicPayload, mapAnthropicStream, ANTHROPIC_THINKING_BUDGETS } from "./anthropic";
export type { AnthropicConfig } from "./anthropic";
export { OpenAICompatibleProvider, codexTurnInput, toOpenAiPayload, mapOpenAiStream, toReasoningEffort } from "./openai";
export type { OpenAICompatibleConfig } from "./openai";
export { BedrockProvider, toConverseInput, mapConverseStream } from "./bedrock";
export type { BedrockConfig } from "./bedrock";
export { parseSse, bytesFrom } from "./sse";
export type { SseEvent, FetchLike } from "./sse";

export type ProviderConfig =
  | ({ type: "anthropic" } & AnthropicConfig)
  | ({ type: "openai-compatible" } & OpenAICompatibleConfig)
  | ({ type: "bedrock" } & BedrockConfig);

/**
 * Known context windows, used only to *lower* the compaction threshold for
 * small-window models. Absent from this list is fine — the default applies.
 */
const CONTEXT_WINDOWS: Array<[string, number]> = [
  ["kimi-k3", 1_048_576],
  ["kimi-k2", 262_144],
  ["claude-opus", 1_000_000],
  ["claude-sonnet", 1_000_000],
  ["claude-haiku", 200_000],
  ["deepseek", 131_072],
  ["gpt-4o", 128_000],
  ["llama-3", 131_072],
  ["qwen", 131_072],
];

export function contextWindowFor(model: string): number | undefined {
  const id = model.toLowerCase();
  for (const [needle, size] of CONTEXT_WINDOWS) if (id.includes(needle)) return size;
  return undefined;
}

/** Compact once a turn's prompt passes this many tokens. */
export const DEFAULT_COMPACT_AT = 300_000;

/**
 * When to compact, for any model — known or not.
 *
 * The default is a flat token budget rather than a fraction of the context
 * window, because cost, not overflow, is what actually bites: a 1M-window
 * model would otherwise run to 900K tokens a turn before compacting. 300K is
 * what Moonshot's own harness and the Claude model cards use.
 *
 * A known window only ever *lowers* it (90% of the window, Codex's rule), so
 * a 128K model compacts at ~115K instead of overflowing at 300K. Unknown
 * models get the default — no registry to keep current.
 */
export function compactAtFor(model: string, override?: number): number {
  const budget = override ?? DEFAULT_COMPACT_AT;
  const window = contextWindowFor(model);
  return window === undefined ? budget : Math.min(budget, Math.floor(window * 0.9));
}

/** One factory for every wire: `{type, model, apiKey/baseUrl/region}` → Provider. */
export function makeProvider(config: ProviderConfig): Provider {
  switch (config.type) {
    case "anthropic":
      return new AnthropicProvider(config);
    case "openai-compatible":
      return new OpenAICompatibleProvider(config);
    case "bedrock":
      return new BedrockProvider(config);
    default: {
      const never: never = config;
      throw new Error(`unknown provider type: ${(never as { type: string }).type}`);
    }
  }
}
