// Model comparison matrix: run the five core live scenarios against several
// models on the same OpenAI-compatible endpoint and print a pass/latency
// table. Picks fleet-lane vs interactive-lane models with data, not vibes.
//
//   SAH_FETCH=curl SAH_BASE_URL=... SAH_API_KEY=... \
//   bun run scripts/model-matrix.ts "openai/gpt-oss-120b" "zai-org/GLM-5.2-Fast" ...

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  compactSession,
  coreTools,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Principal,
  type Provider,
} from "../packages/core/src/index";
import { makeProvider } from "../packages/providers/src/index";
import { curlFetch } from "../packages/cli/src/curl-fetch";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir", name: "kabir" };

const MODELS = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["openai/gpt-oss-120b", "zai-org/GLM-5.2-Fast", "moonshotai/Kimi-K2.7-Code", "deepseek-ai/DeepSeek-V4-Flash-0731"];

const SCENARIO_TIMEOUT_MS = 150_000;

function provider(model: string): Provider {
  return makeProvider({
    type: "openai-compatible",
    baseUrl: process.env.SAH_BASE_URL!,
    apiKey: process.env.SAH_API_KEY!,
    model,
    ...(process.env.SAH_FETCH === "curl" ? { fetchFn: curlFetch } : {}),
  });
}

async function harness(model: string) {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-matrix-"));
  const p = provider(model);
  const loop = new AgentLoop({
    ledger,
    provider: p,
    tools: coreTools(),
    broker: new CapabilityBroker(),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
    maxToolRounds: 8,
  });
  return { ledger, sessionId, dir, loop, provider: p };
}

type Scenario = { name: string; run: (model: string) => Promise<void> };

const scenarios: Scenario[] = [
  {
    name: "follow-up",
    run: async (model) => {
      const h = await harness(model);
      await h.loop.runTurn(aakash, "My favorite number is 47. Acknowledge briefly.");
      const r = await h.loop.runTurn(aakash, "What is my favorite number? One line.");
      if (!r.text.includes("47")) throw new Error(`no recall: ${r.text.slice(0, 80)}`);
    },
  },
  {
    name: "create+edit",
    run: async (model) => {
      const h = await harness(model);
      await h.loop.runTurn(aakash, 'Create config.json containing exactly {"version": 1} and nothing else.');
      await h.loop.runTurn(aakash, "In config.json change version to 2 using the edit tool (exact-match replacement).");
      const parsed = JSON.parse(await readFile(join(h.dir, "config.json"), "utf8"));
      if (parsed.version !== 2) throw new Error(`version=${parsed.version}`);
      const tools = h.ledger.events(h.sessionId).filter((e) => e.kind === "tool.call").map((e) => (e.payload as { tool: string }).tool);
      if (!tools.includes("edit")) throw new Error("edit tool not used");
    },
  },
  {
    name: "compaction",
    run: async (model) => {
      const h = await harness(model);
      await h.loop.runTurn(aakash, "The project codename is ZEBRA. Acknowledge in five words or fewer.");
      await compactSession({ ledger: h.ledger, sessionId: h.sessionId, provider: h.provider });
      const r = await h.loop.runTurn(aakash, "What is the project codename? One word.");
      if (!r.text.toUpperCase().includes("ZEBRA")) throw new Error(`lost fact: ${r.text.slice(0, 80)}`);
    },
  },
  {
    name: "multiplayer",
    run: async (model) => {
      const h = await harness(model);
      await h.loop.runTurn(aakash, "I'm Aakash. Deploy target is staging-7. Acknowledge briefly.");
      await h.loop.runTurn(kabir, "Kabir here. I own the billing bug. Acknowledge briefly.");
      const r = await h.loop.runTurn(kabir, "Who set the deploy target (name them), and are you talking to more than one person? One line.");
      const lower = r.text.toLowerCase();
      if (!lower.includes("aakash")) throw new Error(`no attribution: ${r.text.slice(0, 80)}`);
      if (!/yes|two|both|multiple/.test(lower)) throw new Error(`no multiplayer awareness: ${r.text.slice(0, 80)}`);
    },
  },
  {
    name: "steering",
    run: async (model) => {
      const h = await harness(model);
      h.loop.steer(kabir, "Kabir here — when you create the file, also include the line reviewed-by: kabir.");
      const r = await h.loop.runTurn(aakash, "Create notes.txt with the line 'owner: aakash', read it back, and report the final content.");
      const content = await readFile(join(h.dir, "notes.txt"), "utf8").catch(() => "");
      if (!(content + r.text).toLowerCase().includes("kabir")) throw new Error("steer ignored");
    },
  },
];

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);
}

interface Cell { pass: boolean; ms: number; note?: string }

const results = new Map<string, Map<string, Cell>>();
await Promise.all(
  MODELS.map(async (model) => {
    const row = new Map<string, Cell>();
    results.set(model, row);
    for (const s of scenarios) {
      const t0 = performance.now();
      try {
        await withTimeout(s.run(model), SCENARIO_TIMEOUT_MS);
        row.set(s.name, { pass: true, ms: performance.now() - t0 });
      } catch (e) {
        row.set(s.name, { pass: false, ms: performance.now() - t0, note: String(e instanceof Error ? e.message : e).slice(0, 60) });
      }
    }
  }),
);

const header = ["model", ...scenarios.map((s) => s.name), "score"];
console.log(`\n| ${header.join(" | ")} |`);
console.log(`|${header.map(() => "---").join("|")}|`);
for (const model of MODELS) {
  const row = results.get(model)!;
  let passes = 0;
  const cells = scenarios.map((s) => {
    const c = row.get(s.name)!;
    if (c.pass) passes++;
    return c.pass ? `✅ ${(c.ms / 1000).toFixed(1)}s` : `❌ ${(c.ms / 1000).toFixed(1)}s`;
  });
  console.log(`| ${model} | ${cells.join(" | ")} | ${passes}/${scenarios.length} |`);
}
for (const model of MODELS) {
  for (const [name, c] of results.get(model)!) {
    if (!c.pass) console.log(`   ✗ ${model} · ${name}: ${c.note}`);
  }
}
