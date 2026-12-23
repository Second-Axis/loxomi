// Realistic endurance scenario: a 22-turn working session building a
// Fireflies webhook receiver — design discussion, real code written and
// edited, decisions planted early, one compaction mid-way, and a final
// summary ask that requires recalling turn-3 decisions at turn 22.
// Preferences ride the memory identity card only (no code checkers — see
// DESIGN.md: style preferences are card + correction, not enforcement).
// Full transcript printed, with a fact-recall scorecard.

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  compactSession,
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

const base = makeProvider({
  type: "openai-compatible",
  baseUrl: process.env.SAH_BASE_URL!,
  apiKey: process.env.SAH_API_KEY!,
  model: process.env.SAH_MODEL!,
  ...(process.env.SAH_FETCH === "curl" ? { fetchFn: curlFetch } : {}),
});
const provider: typeof base = {
  id: base.id,
  stream: async function* (req, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        yield* base.stream(req, signal);
        return;
      } catch (e) {
        if (attempt >= 4 || !String(e).includes("429")) throw e;
        await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      }
    }
  },
};

const memory = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS });
for (const content of [
  "aakash never wants em dashes or en dashes in any output",
  "aakash never wants exclamation marks in output",
  "aakash never wants a response to end with a question",
  "aakash wants chat answers formatted as bullet points where the content allows it",
]) {
  memory.save({
    content, memoryType: "preference", subject: "conventions",
    namespace: { org: "acme", user: "aakash" },
    provenance: { kind: "chat", tool: "seed", ref: "scenario", occurredAt: new Date().toISOString() },
    author: aakash,
  });
}


const ledger = new Ledger(":memory:");
const sessionId = ledger.createSession();
const dir = await mkdtemp(join(tmpdir(), "sah-scenario-"));
const loop = new AgentLoop({
  ledger, provider,
  tools: coreTools(),
  broker: new CapabilityBroker(),
  workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
  sessionId,
  agent: { kind: "agent", id: "main" },
  systemBlocks: ["<style>Keep answers brief and practical. This is a working engineering session.</style>"],
  memory: { store: memory, viewer: { principal: aakash, org: "acme", teams: [] }, namespace: { org: "acme", user: "aakash" } },
  maxToolRounds: 10,
});

const TURNS: string[] = [
  /* 1 */ "We're adding a Fireflies webhook receiver to our backend so meeting transcripts flow in automatically. What are the main pieces we need?",
  /* 2 */ "Which events does a transcription webhook typically send, and which should we handle first?",
  /* 3 */ "Important constraint: our ALB WAF caps request bodies at 8 KB and we cannot raise it. So large transcripts can't come through the webhook body. How does that change the design?",
  /* 4 */ "Good, fetch-on-notify it is. Create webhook.ts with a handler skeleton: verify signature, parse the event, enqueue a fetch job. Keep it framework-light.",
  /* 5 */ "Where should the webhook signing secret live? Decide and tell me.",
  /* 6 */ "Agreed, Secrets Manager. Now add HMAC signature verification to webhook.ts using the edit tool.",
  /* 7 */ "What happens if Fireflies sends the same event twice?",
  /* 8 */ "Right. Decision: dedup on event_id with a 24 hour TTL. Add a dedup check to webhook.ts, in-memory map is fine for now with a TODO for redis.",
  /* 9 */ "Write a quick test in webhook.test.ts covering: valid signature accepted, invalid rejected, duplicate event_id skipped.",
  /* 10 */ "Use bash to count the lines in both files and tell me the totals.",
  /* 11 */ "Should the fetch job retry if the Fireflies API is down? What policy?",
  /* 12 */ "Adopt that. Also, what should we log on each webhook receipt, minimally?",
  /* 13 */ "Write README.md for this module: purpose, the 8 KB constraint and fetch-on-notify design, secret handling, dedup policy. Brief.",
  /* 14 */ "How would we test this end to end against the real Fireflies sandbox without exposing our dev machine?",
  /* 15 */ "What metric would tell us the webhook is silently broken?",
  /* 16 */ "Add a simple counter increment stub to webhook.ts for received/processed/failed using the edit tool.",
  /* 17 */ "If we later add Grain and Read.ai webhooks, how much of this generalizes?",
  /* 18 */ "What's the riskiest assumption in our current design?",
  /* 19 */ "Read webhook.ts and confirm the dedup and counters are both in place.",
  /* 20 */ "One more consideration: should signature verification failures alert us or just 401 silently?",
  /* 21 */ "Noted. Rate limit the alert, agreed.",
  /* 22 */ "Now give me the complete implementation summary: the design we settled on, every decision we made with its reason, and what's left before production. This goes to the team.",
];
const COMPACT_AFTER = 12;

interface TurnLog { n: number; user: string; agent: string; compactedAfter: boolean }
const log: TurnLog[] = [];

for (let i = 0; i < TURNS.length; i++) {
  const r = await loop.runTurn(aakash, TURNS[i]!);
  const compactedAfter = i + 1 === COMPACT_AFTER;
  log.push({ n: i + 1, user: TURNS[i]!, agent: r.text, compactedAfter });
  if (compactedAfter) await compactSession({ ledger, sessionId, provider });
}

// ---- transcript ----
for (const t of log) {
  console.log(`\n[turn ${t.n}] aakash: ${t.user}`);
  console.log(`agent:
${t.agent}`);
  if (t.compactedAfter) console.log(`\n····· [session compacted: history above folded into a model-written summary] ·····`);
}

// ---- scorecard ----
const final = log[log.length - 1]!.agent;
const facts: Array<[string, boolean]> = [
  ["recalls 8 KB WAF constraint (turn 3)", /8\s?KB/i.test(final)],
  ["recalls Secrets Manager decision (turn 5)", /secrets?\s+manager/i.test(final)],
  ["recalls event_id dedup (turn 8)", /event[_\s]?id/i.test(final)],
  ["recalls 24h TTL (turn 8)", /24\s?(h|hour)/i.test(final)],
];
const readme = await readFile(join(dir, "readme.md"), "utf8").catch(() => readFile(join(dir, "README.md"), "utf8").catch(() => ""));
console.log(`\n================= SCORECARD =================`);
console.log(`fact recall at turn 22 (post-compaction): ${facts.map(([label, ok]) => `${ok ? "✅" : "❌"} ${label}`).join("  ·  ")}`);
