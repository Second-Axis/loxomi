// Tool rounds are uncapped by default: the old 50-round ceiling silently
// truncated long legitimate work (stopReason "max_tool_rounds"). The brakes
// are loop detection, the gates, and the user's stop — not a count. An
// explicit maxToolRounds still caps for callers who want one.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Principal,
  type ToolDef,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };

const counterTool = (onRun: () => void): ToolDef => ({
  spec: { name: "tick", description: "counts", inputSchema: { type: "object", properties: {} } },
  grounded: false,
  capability: () => null,
  intentExempt: true,
  run: async () => {
    onRun();
    return "tick";
  },
});

async function makeLoop(provider: FakeProvider, runs: { count: number }, maxToolRounds?: number) {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sax-rounds-"));
  return new AgentLoop({
    ledger,
    provider,
    tools: [counterTool(() => runs.count++)],
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
    ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
  });
}

describe("unlimited tool rounds", () => {
  test("a 60-round turn runs to completion — no silent truncation at 50", async () => {
    // Vary the input per call so loop detection sees 60 distinct calls.
    const provider = new FakeProvider([
      ...Array.from({ length: 60 }, (_, i) => FakeProvider.toolCall(`c${i}`, "tick", { n: i })),
      FakeProvider.text("all done"),
    ]);
    const runs = { count: 0 };
    const loop = await makeLoop(provider, runs);
    const result = await loop.runTurn(aakash, "tick 60 times");
    expect(runs.count).toBe(60);
    expect(result.toolRounds).toBe(60);
    expect(result.stopReason).toBe("end");
  });

  test("an explicit maxToolRounds still caps", async () => {
    const provider = new FakeProvider([
      ...Array.from({ length: 10 }, (_, i) => FakeProvider.toolCall(`c${i}`, "tick", { n: i })),
      FakeProvider.text("done"),
    ]);
    const runs = { count: 0 };
    const loop = await makeLoop(provider, runs, 5);
    const result = await loop.runTurn(aakash, "tick forever");
    expect(result.stopReason).toBe("max_tool_rounds");
    expect(runs.count).toBe(5);
  });
});
