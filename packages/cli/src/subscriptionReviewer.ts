import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidates, type Adapter, type Engine, type LedgerLike, type Pool, type Provider, type Routing,
} from "@secondaxis/core";

// One isolated attempt on the active account. No auto-engine history,
// role prompt, recall tools, model switching or provider thread resumption.
export function subscriptionReviewer(
  ledger: LedgerLike, sessionId: string, pool: Pool, route: Routing,
  adapter: (engine: Engine) => Adapter,
): Provider {
  return {
    id: "subscription-review",
    async *stream(req, signal = new AbortController().signal) {
      const started = ledger.branch(sessionId).reverse().find((event) =>
        event.kind === "ext.engine.started" && event.author.kind === "system" && event.author.id === "loxomi");
      const active = started?.payload as { provider: Engine; account: string } | undefined;
      if (signal.aborted || !active || req.tools.length || req.messages.length !== 1)
        throw new Error("No active reviewer context");
      const account = candidates(await pool.accounts(), pool, route)
        .find((a) => a.provider === active.provider && a.name === active.account);
      if (!account || signal.aborted) throw new Error("No eligible review account");
      const cwd = mkdtempSync(join(tmpdir(), "lm-review-"));
      try {
        let text = "";
        let attemptedTool = false;
        // All of it quotes the step under review, so nothing in it is a message whose files Claude Code may read.
        const prompt = req.messages[0]!.text;
        const result = await adapter(account.provider).run({
          account, cwd, prompt, prelude: prompt.length, instructions: req.system,
          tools: [], signal, effort: "low",
          call: async () => { attemptedTool = true; return "denied: review has no tools"; },
          text: (value) => { text = value; },
          usage: () => {},
          quota: (limits) => pool.record(account.name, limits),
        });
        if (result.outcome !== "end" || attemptedTool || signal.aborted)
          throw new Error("Incomplete permission review");
        yield { type: "text", delta: text };
        yield { type: "done", stopReason: "end", usage: { inputTokens: 0, outputTokens: 0 } };
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}
