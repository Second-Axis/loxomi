import type { LedgerLike } from "../ledger";
import type { ToolDef } from "../agent/tools";

/** Metadata only, scoped to the branch that invoked the tool. */
export function approvalHistory(ledger: LedgerLike, owner: string): ToolDef {
  return {
    spec: {
      name: "approval_history",
      description: "Show approval decisions for the last 20 tool calls in this session. No command arguments or outputs.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    grounded: false,
    intentExempt: true,
    capability: () => null,
    async run(_, ctx) {
      if (ctx.author.kind !== "user" || ctx.author.id !== owner) return "denied: session owner only";
      const rows = [];
      let count = 0;
      for (const event of ledger.branch(ctx.sessionId).reverse()) {
        if (!["tool.call", "ext.permission.review", "approval.requested", "approval.resolved"].includes(event.kind)) continue;
        const data = event.payload as Record<string, unknown>;
        if (event.kind === "tool.call" && data.tool === "approval_history") continue;
        rows.push({
          time: event.ts, kind: event.kind, tool: data.tool, callId: data.callId,
          approvalId: data.approvalId, resolution: data.resolution, decision: data.decision,
          ...(event.kind === "ext.permission.review" && data.reason ? { reason: data.reason } : {}),
        });
        if (event.kind === "tool.call" && ++count === 20) break;
      }
      return JSON.stringify(rows.reverse());
    },
  };
}
