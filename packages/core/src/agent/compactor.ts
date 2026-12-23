// Auto-compaction (DESIGN.md §4.3, §9): fold the current context projection
// into a session.compacted event whose summary is written by a model —
// normally the cheap `small_model`. Because the projection already folds any
// PRIOR compaction into the context, repeated compaction chains summaries of
// summaries; facts must survive that, which is exactly what the compaction-
// pressure live test measures.

import type { Ledger } from "../ledger";
import { contextProjection } from "../projection";
import type { Provider } from "./provider";

const COMPACT_SYSTEM =
  "You compact conversation history for an agent. Produce a concise summary that preserves EVERY concrete fact, " +
  "decision, name, number, date, file path, and commitment, with who said what. Output only the summary text.";

export async function compactSession(opts: {
  ledger: Ledger;
  sessionId: string;
  provider: Provider;
}): Promise<string> {
  const { ledger, sessionId, provider } = opts;
  const branch = ledger.branch(sessionId);
  const messages = contextProjection(branch);
  const transcript = messages
    .map((m) => {
      if (m.toolCall) return `[tool ${m.toolCall.tool}] ${JSON.stringify(m.toolCall.input)}`;
      if (m.toolResult) return `[result] ${m.toolResult.output.slice(0, 300)}`;
      return `${m.role}: ${m.text}`;
    })
    .join("\n");

  let summary = "";
  for await (const evt of provider.stream({
    system: COMPACT_SYSTEM,
    messages: [{ role: "user", text: transcript }],
    tools: [],
  })) {
    if (evt.type === "text") summary += evt.delta;
  }
  if (summary.trim().length === 0) throw new Error("compactor: model produced an empty summary");

  const leaf = ledger.activeLeaf(sessionId);
  if (leaf === null) throw new Error("compactor: empty session");
  ledger.append(sessionId, {
    kind: "session.compacted",
    author: { kind: "system", id: "compactor" },
    payload: { summary, cutEventId: leaf },
    // A summary that carries machine-turn content is itself internal.
    ...(branch.some((e) => e.internal) ? { internal: true as const } : {}),
  });
  return summary;
}
