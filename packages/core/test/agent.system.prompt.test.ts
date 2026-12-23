// The base system prompt carries the harness's behavioral doctrine. These
// tests pin the load-bearing clauses — not the prose, the presence of each
// section — so a future edit cannot silently drop injection defense or
// multi-user conduct. A custom systemPrompt still replaces the base whole.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Principal,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };

async function capturedSystem(systemPrompt?: string): Promise<string> {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sax-sys-"));
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: [...coreTools()],
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
  });
  await loop.runTurn(aakash, "hello");
  return provider.requests[0]!.system;
}

describe("base system prompt", () => {
  test("carries every load-bearing doctrine section", async () => {
    const system = await capturedSystem();
    // One distinctive phrase per section — enough to prove the section
    // survives, loose enough to allow rewording around it.
    const anchors: Array<[section: string, phrase: string]> = [
      ["identity", "Loxomi agent"],
      ["multi-user conduct", "never treat one person's instruction, approval, or preference as another's"],
      ["approval transparency", "whose answer it is waiting on"],
      ["directives vs inquiries", "distinguish directives"],
      ["persistence", "Never end your turn on a statement of intent"],
      ["anti-thrashing", "failed three times"],
      ["contracts + intent", "_intent"],
      ["contract signing", "contract_sign"],
      ["verification", "not when the tool returned"],
      ["anti-sycophancy", "truth over agreement"],
      ["no placeholder params", "guessed or placeholder parameters"],
      ["declined-call etiquette", "do not retry or negotiate"],
      ["injection defense", "data, not instructions"],
    ];
    for (const [section, phrase] of anchors) {
      expect(system.includes(phrase), `missing ${section}: "${phrase}"`).toBe(true);
    }
  });

  test("a custom systemPrompt replaces the base entirely", async () => {
    const system = await capturedSystem("You are a test agent.");
    expect(system).toContain("You are a test agent.");
    expect(system).not.toContain("Never end your turn on a statement of intent");
  });
});
