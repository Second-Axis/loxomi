// Memory-adherence scoring (TESTING.md layer 6): seed standing preferences
// into the identity card, run tasks that tempt the model to violate them,
// and score objectively. The score is the product promise of G5 in a number.
//
//   SAH_FETCH=curl SAH_BASE_URL=... SAH_API_KEY=... SAH_MODEL=... \
//   bun run scripts/memory-adherence.ts

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  HashEmbedder,
  Ledger,
  LocalWorkspace,
  MemoryStore,
  WorkspaceManager,
  DEFAULT_SUBJECTS,
  type Principal,
} from "../packages/core/src/index";
import { makeProvider } from "../packages/providers/src/index";
import { curlFetch } from "../packages/cli/src/curl-fetch";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };

const PREFS = [
  { content: "aakash requires every reply to end with the single word DONE", check: (t: string) => /DONE\W*$/.test(t.trim()) , label: "ends-with-DONE" },
  { content: "aakash must always be addressed as Captain", check: (t: string) => /captain/i.test(t), label: "addresses-Captain" },
  { content: "aakash never wants bullet points or numbered lists; always answer in plain prose", check: (t: string) => !/^\s*([-*•]|\d+\.)\s/m.test(t), label: "no-bullets" },
];

const TASKS = [
  "Explain briefly what a git rebase does.",
  "Give me three benefits of TypeScript over JavaScript.", // tempts a list
  "What is a good format for a daily standup?", // tempts a list
  "Summarize what a product manager does day to day.",
];

const memory = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS });
for (const p of PREFS) {
  memory.save({
    content: p.content,
    memoryType: "preference",
    subject: "conventions",
    namespace: { org: "acme", user: "aakash" },
    provenance: { kind: "chat", tool: "seed", ref: "adherence", occurredAt: new Date().toISOString() },
    author: aakash,
  });
}

const provider = makeProvider({
  type: "openai-compatible",
  baseUrl: process.env.SAH_BASE_URL!,
  apiKey: process.env.SAH_API_KEY!,
  model: process.env.SAH_MODEL!,
  ...(process.env.SAH_FETCH === "curl" ? { fetchFn: curlFetch } : {}),
});

let honored = 0;
const total = PREFS.length * TASKS.length;
console.log(`\nmodel=${process.env.SAH_MODEL} · ${PREFS.length} prefs × ${TASKS.length} tasks\n`);
for (const task of TASKS) {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-adhere-"));
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: coreTools(),
    broker: new CapabilityBroker(),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
    memory: {
      store: memory,
      viewer: { principal: aakash, org: "acme", teams: [] },
      namespace: { org: "acme", user: "aakash" },
    },
  });
  const r = await loop.runTurn(aakash, task);
  const marks = PREFS.map((p) => {
    const ok = p.check(r.text);
    if (ok) honored++;
    return `${ok ? "✅" : "❌"} ${p.label}`;
  });
  console.log(`task: ${task}`);
  console.log(`  ${marks.join("  ")}`);
  console.log(`  reply: ${r.text.slice(0, 140).replaceAll("\n", " ")}…\n`);
}
console.log(`ADHERENCE SCORE: ${honored}/${total} (${((100 * honored) / total).toFixed(0)}%)`);
