import type { Adapter } from "../src";

/** A scripted adapter whose model always answers, so its turn counts as done even when the script says
 *  nothing. A real model reports output tokens for every answer. */
export const speaking = (adapter: Adapter): Adapter => ({
  async run(turn) {
    let spoke = false;
    const result = await adapter.run({
      ...turn,
      text(value) { spoke ||= !!value; turn.text(value); },
      usage(meter) { spoke ||= meter.outputTokens > 0; turn.usage(meter); },
    });
    if (result.outcome === "end" && !spoke)
      turn.usage({ context: 1, window: 1, inputTokens: 0, outputTokens: 1, cachedInputTokens: 0 });
    return result;
  },
});
