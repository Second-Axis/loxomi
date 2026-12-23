// Phase 3: the live tool surface. AgentLoop.addTools is what lets a hosted
// session grow tools when a member joins mid-conversation — these tests pin
// the load-bearing assumption that the loop reads its tool list fresh on
// every model request and every dispatch.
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
  type ToolDef,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };

function echoTool(name: string, onRun?: () => void): ToolDef {
  return {
    spec: {
      name,
      description: "echo back the text",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    grounded: false,
    capability: () => null,
    run: async (input) => {
      onRun?.();
      return `echo:${(input as { text?: string }).text ?? ""}`;
    },
  };
}

async function makeLoop(provider: FakeProvider) {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sax-dyn-"));
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: [...coreTools()],
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
  });
  return { loop, ledger, sessionId };
}

describe("AgentLoop.addTools", () => {
  test("a tool added between turns is offered to the model and dispatchable", async () => {
    const provider = new FakeProvider([
      FakeProvider.text("hi"),
      FakeProvider.toolCall("c1", "echo_added", { text: "world", _intent: "greet" }),
      FakeProvider.text("done"),
    ]);
    const { loop } = await makeLoop(provider);

    await loop.runTurn(aakash, "hello");
    const firstTools = provider.requests[0]!.tools.map((t) => t.name);
    expect(firstTools).not.toContain("echo_added");

    let ran = false;
    loop.addTools([echoTool("echo_added", () => (ran = true))]);

    await loop.runTurn(aakash, "use the new tool");
    const secondTools = provider.requests[1]!.tools.map((t) => t.name);
    expect(secondTools).toContain("echo_added");
    expect(ran).toBe(true);
  });

  test("an added name that already exists is skipped, never replaced", async () => {
    const provider = new FakeProvider([FakeProvider.text("hi")]);
    const { loop } = await makeLoop(provider);

    let firstRan = false;
    let secondRan = false;
    loop.addTools([echoTool("echo_x", () => (firstRan = true))]);
    loop.addTools([echoTool("echo_x", () => (secondRan = true)), echoTool("echo_y")]);

    await loop.runTurn(aakash, "hello");
    const names = provider.requests[0]!.tools.map((t) => t.name);
    expect(names.filter((n) => n === "echo_x")).toHaveLength(1);
    expect(names).toContain("echo_y");
    expect(firstRan).toBe(false); // nothing invoked it — and it was not swapped out
    expect(secondRan).toBe(false);
  });

  test("core tool names cannot be shadowed by an add", async () => {
    const provider = new FakeProvider([FakeProvider.text("hi")]);
    const { loop } = await makeLoop(provider);
    const before = provider.requests.length;
    loop.addTools([echoTool("read")]); // "read" is a core tool
    await loop.runTurn(aakash, "hello");
    const names = provider.requests[before]!.tools.map((t) => t.name);
    expect(names.filter((n) => n === "read")).toHaveLength(1);
  });
});
