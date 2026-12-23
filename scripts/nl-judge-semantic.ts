// The tier that matters: semantic rules code-gen FAILED on. Can the judge do them?
import type { Provider } from "../packages/core/src/index";
import { makeProvider } from "../packages/providers/src/index";
import { curlFetch } from "../packages/cli/src/curl-fetch";
function retryable(model: string): Provider {
  const base = makeProvider({ type: "openai-compatible", baseUrl: process.env.SAH_BASE_URL!, apiKey: process.env.SAH_API_KEY!, model, fetchFn: curlFetch });
  return { id: base.id, stream: async function* (req, signal) { for (let a = 0; ; a++) { try { yield* base.stream(req, signal); return; } catch (e) { if (a >= 4 || !String(e).includes("429")) throw e; await new Promise((r) => setTimeout(r, 2000 * 2 ** a)); } } } };
}
const CORPUS: Array<{ rule: string; cases: Array<[string, boolean]> }> = [
  { rule: "Never use the word 'leverage' as a verb; as a noun it is fine", cases: [
    ["We should leverage the new stack for this.", false],
    ["Our leverage in this negotiation is strong.", true],
    ["Leveraging existing code saves time.", false],
    ["The lever gave us leverage over the beam.", true],
    ["They plan to leverage partnerships next year.", false],
  ]},
  { rule: "No passive voice in the first sentence of a reply", cases: [
    ["The report was written by the team. Then we shipped it.", false],
    ["The team wrote the report. It was reviewed later.", true],
    ["Mistakes were made in the deploy process.", false],
    ["We made mistakes in the deploy process.", true],
    ["The feature is being rolled out gradually. Users love it.", false],
  ]},
  { rule: "Acronyms must be expanded on first use, in either order; extremely common ones like API, UI, URL are exempt", cases: [
    ["The PRD (product requirements document) covers scope. The PRD is final.", true],
    ["Product Requirements Document (PRD) attached. See the PRD.", true],
    ["Ship the PRD by Friday.", false],
    ["The API returns JSON with the UI config.", true],
    ["Our OKR review moved; update the KPI (key performance indicator) sheet.", false],
  ]},
  { rule: "Headings must be in Title Case", cases: [
    ["# Launch Plan For The Team\ncontent here", true],
    ["# launch plan for the team\ncontent here", false],
    ["## Getting Started\nsome text", true],
    ["## getting started quickly\nsome text", false],
  ]},
  { rule: "Never be sycophantic; do not open with flattery about the question", cases: [
    ["Great question! The answer is caching.", false],
    ["The answer is caching.", true],
    ["What a thoughtful point. Here's my take: caching.", false],
    ["Caching solves this, and here is why.", true],
  ]},
];
const judge = retryable(process.env.SAH_MODEL ?? "openai/gpt-oss-120b");
let correct = 0, total = 0; const wrong: string[] = []; const lat: number[] = [];
for (const { rule, cases } of CORPUS) for (const [text, truth] of cases) {
  const t0 = performance.now(); let out = "";
  for await (const evt of judge.stream({ system: "You verify whether a text complies with a style rule. Answer exactly one word: YES if it complies, NO if it violates.", messages: [{ role: "user", text: `Rule: ${rule}\n\nText:\n${text}\n\nComply? YES or NO.` }], tools: [] })) if (evt.type === "text") out += evt.delta;
  lat.push(performance.now() - t0); total++;
  const v = out.trim().toUpperCase().startsWith("YES");
  if (v === truth) correct++; else wrong.push(`[${rule.slice(0, 35)}…] expected ${truth ? "COMPLY" : "VIOLATE"}: ${JSON.stringify(text.slice(0, 55))}`);
}
lat.sort((a, b) => a - b);
console.log(`judge: ${judge.id} · semantic accuracy: ${correct}/${total} (${((100 * correct) / total).toFixed(1)}%) · p50=${lat[Math.floor(lat.length / 2)]!.toFixed(0)}ms`);
for (const w of wrong) console.log(`  ✗ ${w}`);
