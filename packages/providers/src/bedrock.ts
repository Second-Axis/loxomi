// AWS Bedrock adapter via the Converse API — model-agnostic (Anthropic, Meta,
// Mistral... anything Bedrock serves through Converse). Auth comes from the
// standard AWS credential chain (env vars, profile, IMDS), matching how
// Bedrock is actually deployed. The SDK client is imported lazily so
// installations that never touch Bedrock pay nothing at startup; the stream
// mapping is a pure function over the event shapes and fully unit-tested.

import type { ContextMessage, Provider, ProviderEvent, ProviderRequest } from "@secondaxis/core";

export interface BedrockConfig {
  model: string; // e.g. us.anthropic.claude-sonnet-4-6
  region?: string;
  maxTokens?: number;
}

type BedrockContent =
  | { text: string }
  | { image: { format: string; source: { bytes: Uint8Array } } }
  | { toolUse: { toolUseId: string; name: string; input: unknown } }
  | { toolResult: { toolUseId: string; content: Array<{ text: string }> } };

interface BedrockMessage {
  role: "user" | "assistant";
  content: BedrockContent[];
}

/** ProviderRequest → ConverseStream input. Adjacent same-role turns coalesce
 *  (Converse rejects consecutive same-role messages). */
export function toConverseInput(req: ProviderRequest, model: string, maxTokens: number) {
  const messages: BedrockMessage[] = [];
  const push = (role: "user" | "assistant", content: BedrockContent) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(content);
    else messages.push({ role, content: [content] });
  };

  for (const m of req.messages as ContextMessage[]) {
    if (m.toolCall) {
      push("assistant", {
        toolUse: { toolUseId: m.toolCall.id, name: m.toolCall.tool, input: m.toolCall.input ?? {} },
      });
    } else if (m.toolResult) {
      push("user", {
        toolResult: { toolUseId: m.toolResult.callId, content: [{ text: m.toolResult.output }] },
      });
    } else if (m.role === "assistant") {
      push("assistant", { text: m.text });
    } else {
      if (m.role === "user") for (const image of m.images ?? []) {
        push("user", { image: {
          format: image.mediaType.slice("image/".length), source: { bytes: Buffer.from(image.data, "base64") },
        } });
      }
      push("user", { text: m.text }); // user + mid-thread system blocks
    }
  }

  const budgets: Record<string, number> = { low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 };
  const effort = req.effortOverrides?.claude ?? req.effort;
  const budget = effort && effort !== "off" ? budgets[effort] : undefined;
  return {
    modelId: model,
    system: [{ text: req.system }],
    messages,
    inferenceConfig: { maxTokens: budget !== undefined ? Math.max(maxTokens, budget + 4096) : maxTokens },
    ...(budget !== undefined
      ? { additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: budget } } }
      : {}),
    ...(req.tools.length > 0
      ? {
          toolConfig: {
            tools: req.tools.map((t) => ({
              toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.inputSchema } },
            })),
          },
        }
      : {}),
  };
}

/** ConverseStream events → ProviderEvents. Pure and unit-testable: toolUse
 *  input arrives as string fragments per contentBlockIndex, JSON-parsed at
 *  block stop; stopReason and usage arrive on separate trailing events. */
export async function* mapConverseStream(
  events: AsyncIterable<Record<string, unknown>>,
): AsyncIterable<ProviderEvent> {
  const usage = { inputTokens: 0, outputTokens: 0 };
  let stopReason: "end" | "tool_use" | "max_tokens" = "end";
  const toolAcc = new Map<number, { id: string; name: string; json: string }>();

  for await (const evt of events) {
    if (evt.contentBlockStart) {
      const s = evt.contentBlockStart as {
        contentBlockIndex: number;
        start?: { toolUse?: { toolUseId: string; name: string } };
      };
      const tu = s.start?.toolUse;
      if (tu) toolAcc.set(s.contentBlockIndex, { id: tu.toolUseId, name: tu.name, json: "" });
    } else if (evt.contentBlockDelta) {
      const d = evt.contentBlockDelta as {
        contentBlockIndex: number;
        delta?: { text?: string; toolUse?: { input?: string }; reasoningContent?: { text?: string } };
      };
      const reasoning = d.delta?.reasoningContent?.text;
      if (reasoning) yield { type: "thinking", delta: reasoning };
      if (d.delta?.text) yield { type: "text", delta: d.delta.text };
      const frag = d.delta?.toolUse?.input;
      if (frag !== undefined) {
        const acc = toolAcc.get(d.contentBlockIndex);
        if (acc) acc.json += frag;
      }
    } else if (evt.contentBlockStop) {
      const s = evt.contentBlockStop as { contentBlockIndex: number };
      const acc = toolAcc.get(s.contentBlockIndex);
      if (acc) {
        toolAcc.delete(s.contentBlockIndex);
        yield {
          type: "tool_call",
          call: { id: acc.id, tool: acc.name, input: acc.json.length > 0 ? JSON.parse(acc.json) : {} },
        };
      }
    } else if (evt.messageStop) {
      const s = evt.messageStop as { stopReason?: string };
      if (s.stopReason === "tool_use") stopReason = "tool_use";
      else if (s.stopReason === "max_tokens") stopReason = "max_tokens";
    } else if (evt.metadata) {
      const m = evt.metadata as { usage?: { inputTokens?: number; outputTokens?: number } };
      usage.inputTokens = m.usage?.inputTokens ?? usage.inputTokens;
      usage.outputTokens = m.usage?.outputTokens ?? usage.outputTokens;
    }
  }
  yield { type: "done", stopReason, usage };
}

export class BedrockProvider implements Provider {
  readonly id: string;
  private c: Required<BedrockConfig>;
  private clientPromise: Promise<{
    client: { send: (cmd: unknown) => Promise<{ stream?: AsyncIterable<Record<string, unknown>> }> };
    ConverseStreamCommand: new (input: unknown) => unknown;
  }> | null = null;

  constructor(config: BedrockConfig) {
    this.c = {
      region: config.region ?? process.env.AWS_REGION ?? "us-east-1",
      maxTokens: config.maxTokens ?? 8192,
      model: config.model,
    };
    this.id = `bedrock:${config.model}`;
  }

  private loadClient() {
    if (!this.clientPromise) {
      this.clientPromise = import("@aws-sdk/client-bedrock-runtime").then((sdk) => ({
        client: new sdk.BedrockRuntimeClient({ region: this.c.region }) as unknown as {
          send: (cmd: unknown) => Promise<{ stream?: AsyncIterable<Record<string, unknown>> }>;
        },
        ConverseStreamCommand: sdk.ConverseStreamCommand as unknown as new (input: unknown) => unknown,
      }));
    }
    return this.clientPromise;
  }

  async *stream(req: ProviderRequest, _signal?: AbortSignal): AsyncIterable<ProviderEvent> {
    const { client, ConverseStreamCommand } = await this.loadClient();
    const res = await client.send(new ConverseStreamCommand(toConverseInput(req, this.c.model, this.c.maxTokens)));
    if (!res.stream) throw new Error("bedrock: no stream in response");
    yield* mapConverseStream(res.stream);
  }
}
