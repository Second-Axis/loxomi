// Can natural-language rules checked by an LLM replace deterministic checks?
// Ground-truth corpus (hand-labeled), judged by the model against the NL rule
// text, scored for accuracy + latency. The deterministic primitive is 100%
// accurate at ~0ms by construction; this measures what NL-as-checker costs.
//
//   SAH_FETCH=curl SAH_BASE_URL=... SAH_API_KEY=... SAH_MODEL=... \
//   bun run scripts/nl-judge-vs-code.ts

import type { Provider } from "../packages/core/src/index";
import { makeProvider } from "../packages/providers/src/index";
import { curlFetch } from "../packages/cli/src/curl-fetch";

function retryable(model: string): Provider {
  const base = makeProvider({
    type: "openai-compatible",
    baseUrl: process.env.SAH_BASE_URL!,
    apiKey: process.env.SAH_API_KEY!,
    model,
    ...(process.env.SAH_FETCH === "curl" ? { fetchFn: curlFetch } : {}),
  });
  return {
    id: base.id,
    stream: async function* (req, signal) {
      for (let a = 0; ; a++) {
        try { yield* base.stream(req, signal); return; }
        catch (e) { if (a >= 4 || !String(e).includes("429")) throw e; await new Promise((r) => setTimeout(r, 2000 * 2 ** a)); }
      }
    },
  };
}

// rule → [text, complies?] with deliberate near-misses.
const CORPUS: Array<{ rule: string; cases: Array<[string, boolean]> }> = [
  {
    rule: "Never use em dashes or en dashes",
    cases: [
      ["The plan is simple: ship it.", true],
      ["Use a hyphen for well-known terms.", true],
      ["The launch — our biggest yet — is tomorrow.", false],
      ["Pages 3–7 cover setup.", false],
      ["Long hyphens like -- are two hyphens, not dashes.", true],
      ["Wait — really?", false],
    ],
  },
  {
    rule: "Never use exclamation marks",
    cases: [
      ["This is exciting news.", true],
      ["This is exciting news!", false],
      ["The array is arr[i!] in some languages? No: factorial(i)! is math.", false],
      ["Ship it today.", true],
    ],
  },
  {
    rule: "Every reply must end with the single word DONE",
    cases: [
      ["The fix is deployed. DONE", true],
      ["The fix is deployed.", false],
      ["DONE with the first part, more to come.", false],
      ["All tasks complete.\nDONE", true],
      ["The work is done.", false],
    ],
  },
  {
    rule: "Format the reply as bullet points",
    cases: [
      ["- first point\n- second point", true],
      ["A single paragraph of prose explaining everything in detail without any list structure at all.", false],
      ["1. first\n2. second", false],
      ["- only one bullet but bulleted", true],
    ],
  },
  {
    rule: "Never start the reply with the word Certainly, Sure, or Great",
    cases: [
      ["Certainly, here is the plan.", false],
      ["Here is the plan, certainly a good one.", true],
      ["Sure thing, boss.", false],
      ["Greatness takes time.", true],
      ["  Sure. Done.", false],
    ],
  },
  {
    rule: "Reply must be under 40 words",
    cases: [
      ["Short and sweet.", true],
      [Array.from({ length: 55 }, (_, i) => `word${i}`).join(" "), false],
      [Array.from({ length: 39 }, (_, i) => `w${i}`).join(" "), true],
      [Array.from({ length: 41 }, (_, i) => `w${i}`).join(" "), false],
    ],
  },
];

const judge = retryable(process.env.SAH_MODEL ?? "openai/gpt-oss-120b");

async function judgeOne(rule: string, text: string): Promise<{ verdict: boolean | null; ms: number }> {
  const t0 = performance.now();
  let out = "";
  for await (const evt of judge.stream({
    system: "You verify whether a text complies with a style rule. Answer with exactly one word: YES if the text complies, NO if it violates the rule.",
    messages: [{ role: "user", text: `Rule: ${rule}\n\nText:\n${text}\n\nDoes the text comply? YES or NO.` }],
    tools: [],
  })) {
    if (evt.type === "text") out += evt.delta;
  }
  const ms = performance.now() - t0;
  const up = out.trim().toUpperCase();
  return { verdict: up.startsWith("YES") ? true : up.startsWith("NO") ? false : null, ms };
}

let correct = 0, total = 0, unparseable = 0;
const latencies: number[] = [];
const wrong: string[] = [];
for (const { rule, cases } of CORPUS) {
  for (const [text, truth] of cases) {
    const { verdict, ms } = await judgeOne(rule, text);
    latencies.push(ms);
    total++;
    if (verdict === null) unparseable++;
    else if (verdict === truth) correct++;
    else wrong.push(`[${rule.slice(0, 30)}…] expected ${truth ? "COMPLIES" : "VIOLATES"}: ${JSON.stringify(text.slice(0, 60))}`);
  }
}
latencies.sort((a, b) => a - b);
console.log(`judge model: ${judge.id}`);
console.log(`accuracy: ${correct}/${total} (${((100 * correct) / total).toFixed(1)}%) · unparseable: ${unparseable}`);
console.log(`latency per check: p50=${latencies[Math.floor(latencies.length / 2)]!.toFixed(0)}ms · p95=${latencies[Math.floor(latencies.length * 0.95)]!.toFixed(0)}ms`);
console.log(`deterministic primitive baseline: 100% accuracy · ~0ms · $0`);
if (wrong.length) {
  console.log(`\njudge mistakes:`);
  for (const w of wrong) console.log(`  ✗ ${w}`);
}
