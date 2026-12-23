// Provider abstraction (DESIGN.md §9): a thin streaming interface every
// model vendor adapts to. The FakeProvider drives the entire loop test suite
// (TESTING.md's "testable without a model"); CassetteProvider records and
// replays real provider streams so provider quirks become fixtures.

import type { EffortSettings } from "./effort";
import type { ContextMessage } from "../projection";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCallReq {
  id: string;
  tool: string;
  input: unknown;
}

/**
 * Normalized thinking-effort scale. Adapters map it to their wire format:
 * Anthropic/Bedrock → thinking token budgets, OpenAI-compatible →
 * reasoning_effort. "off" omits reasoning entirely (fast lane); undefined
 * means provider default.
 */
export type Effort = "off" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ProviderRequest {
  system: string;
  messages: ContextMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  effort?: Effort;
  /** Independent native overrides follow the engine, even on fallback. */
  effortOverrides?: Pick<EffortSettings, "claude" | "codex">;
  /** Stable per-conversation key. Servers with implicit prefix caching use it
   *  for routing affinity so successive turns land on a warm cache. */
  sessionId?: string;
}

export type StopReason = "end" | "tool_use" | "max_tokens" | "aborted";

export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; call: ToolCallReq }
  | { type: "done"; stopReason: StopReason; usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } };

export interface Provider {
  readonly id: string;
  stream(req: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}

// ---------------------------------------------------------------------------

/** One scripted assistant turn: emitted events, in order. */
export type ScriptedTurn = ProviderEvent[];

/**
 * Deterministic scripted provider. Each stream() call consumes the next turn.
 * Captures every request it receives so tests can assert exactly what the
 * model was shown ("what did the model see" is a first-class question).
 */
export class FakeProvider implements Provider {
  readonly id = "fake";
  readonly requests: ProviderRequest[] = [];
  private turns: ScriptedTurn[];

  constructor(turns: ScriptedTurn[]) {
    this.turns = [...turns];
  }

  static text(text: string, usage = { inputTokens: 10, outputTokens: 5 }): ScriptedTurn {
    return [
      { type: "text", delta: text },
      { type: "done", stopReason: "end", usage },
    ];
  }

  static toolCall(id: string, tool: string, input: unknown, usage = { inputTokens: 10, outputTokens: 5 }): ScriptedTurn {
    return [
      { type: "tool_call", call: { id, tool, input } },
      { type: "done", stopReason: "tool_use", usage },
    ];
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(structuredClone(req));
    const turn = this.turns.shift();
    if (!turn) throw new Error("FakeProvider: script exhausted");
    for (const evt of turn) yield evt;
  }
}

// ---------------------------------------------------------------------------

export interface Cassette {
  turns: ProviderEvent[][];
}

/** Wraps a real provider, recording every emitted event for later replay. */
export class RecordingProvider implements Provider {
  readonly id: string;
  readonly cassette: Cassette = { turns: [] };
  private inner: Provider;

  constructor(inner: Provider) {
    this.inner = inner;
    this.id = `recording(${inner.id})`;
  }

  async *stream(req: ProviderRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent> {
    const turn: ProviderEvent[] = [];
    this.cassette.turns.push(turn);
    for await (const evt of this.inner.stream(req, signal)) {
      turn.push(structuredClone(evt));
      yield evt;
    }
  }

  serialize(): string {
    return JSON.stringify(this.cassette, null, 2);
  }
}

/** Replays a recorded cassette — PR CI's free, deterministic "model". */
export class CassetteProvider implements Provider {
  readonly id = "cassette";
  private turns: ProviderEvent[][];

  constructor(cassette: Cassette | string) {
    const parsed: Cassette = typeof cassette === "string" ? JSON.parse(cassette) : cassette;
    this.turns = parsed.turns.map((t) => [...t]);
  }

  async *stream(_req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const turn = this.turns.shift();
    if (!turn) throw new Error("CassetteProvider: cassette exhausted");
    for (const evt of turn) yield evt;
  }
}
