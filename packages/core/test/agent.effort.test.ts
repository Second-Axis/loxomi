// /effort mid-session: the loop's default thinking effort is switchable
// between turns without rebuilding the loop, and a per-turn override wins.
import { describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  WorkspaceManager,
  type Principal,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };

async function makeLoop(provider: FakeProvider, factoryAgent = false) {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  return new AgentLoop({
    ledger,
    provider,
    tools: [...coreTools()],
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("none", async () => { throw Error("effort must not attach a workspace"); }),
    sessionId: ledger.createSession(),
    agent: { kind: "agent", id: "main" },
    ...(factoryAgent ? { factoryAgent } : {}),
  });
}

describe("AgentLoop.setEffort", () => {
  test("changes the effort of subsequent turns, and undefined restores the provider default", async () => {
    const provider = new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b"), FakeProvider.text("c")]);
    const loop = await makeLoop(provider);

    await loop.runTurn(aakash, "one");
    expect(provider.requests[0]!.effort).toBeUndefined();
    expect(loop.effortSelection).toEqual({ value: null, source: "unset" });

    loop.setEffort("high");
    await loop.runTurn(aakash, "two");
    expect(provider.requests[1]!.effort).toBe("high");

    loop.setEffort(undefined);
    await loop.runTurn(aakash, "three");
    expect(provider.requests[2]!.effort).toBeUndefined();
  });

  test("a Factory agent: changes the effort of subsequent turns; undefined restores the xhigh default; older levels run as xhigh", async () => {
    const provider = new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b"), FakeProvider.text("c")]);
    const loop = await makeLoop(provider, true);

    await loop.runTurn(aakash, "one");
    expect(provider.requests[0]!.effort).toBe("xhigh");

    loop.setEffort("high");
    await loop.runTurn(aakash, "two");
    expect(provider.requests[1]!.effort).toBe("high");

    loop.setEffort(undefined);
    await loop.runTurn(aakash, "three");
    expect(provider.requests[2]!.effort).toBe("xhigh");
  });

  test("Ultra Code never reaches a direct API provider as another level", async () => {
    const provider = new FakeProvider([FakeProvider.text("a")]);
    const loop = await makeLoop(provider);
    loop.setEffort("ultra");
    await expect(loop.runTurn(aakash, "one")).rejects.toThrow(/Ultra Code runs on Claude Code or Codex/);
    expect(provider.requests.length).toBe(0);
  });

  test("a per-turn override still beats the session default", async () => {
    const provider = new FakeProvider([FakeProvider.text("a")]);
    const loop = await makeLoop(provider);
    loop.setEffort("low");
    await loop.runTurn(aakash, "one", { effort: "max" });
    expect(provider.requests[0]!.effort).toBe("max");
  });
});
