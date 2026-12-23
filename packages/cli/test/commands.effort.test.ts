import { describe, expect, spyOn, test } from "bun:test";
import { AnthropicProvider, OpenAICompatibleProvider } from "@secondaxis/providers";
import { HarnessServer } from "@secondaxis/server";
import { effort } from "../src/attach";
import { commandsFor, hintFor, matching } from "../src/commands";
import { AgentLoop, CapabilityBroker, Ledger, nativeEffort, parseEffort, updateEffort, WorkspaceManager } from "@secondaxis/core";

describe("/effort", () => {
  for (const mode of ["chat", "attach"] as const) {
    test(mode + " offers exactly the four choices and keeps worker targets in autocomplete", () => {
      expect(matching(mode, "eff").map((c) => c.name)).toContain("effort");
      const values = commandsFor(mode).find((c) => c.name === "effort")!.variants!.map((v) => v.arg);
      expect(values).toEqual(["high", "xhigh", "max", "ultra", "default"]);
      expect(hintFor(mode, "/effort @ci-agent ul").map((r) => r.value)).toEqual(["/effort @ci-agent ultra"]);
    });
  }

  test("one choice for both engines; Ultra Code translates per engine; older forms are refused", () => {
    expect(nativeEffort(updateEffort({}, parseEffort("max")))).toEqual({ claude: "max", codex: "max" });
    expect(nativeEffort(updateEffort({}, parseEffort("xhigh")))).toEqual({ claude: "xhigh", codex: "xhigh" });
    expect(nativeEffort(updateEffort({}, parseEffort("ultra")))).toEqual({ claude: "ultracode", codex: "ultra" });
    // A choice replaces older per-provider keys entirely.
    expect(updateEffort({ shared: "max", codex: "minimal" }, parseEffort("high"))).toEqual({ shared: "high" });
    expect(updateEffort({ shared: "max" }, parseEffort("default"))).toEqual({});
    for (const bad of ["claude none", "claude ultracode", "codex xhigh", "codex extreme", "ultracode", "low", "medium",
      "off", "minimal", "unknown", "@../main max", "high more"])
      expect(() => parseEffort(bad)).toThrow();
  });
});


test("attached owner settings reach the same worker after a provider switch", async () => {
  const owner = { kind: "user", id: "owner" } as const;
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const worker = ledger.createSession();
  const requests: Array<{ thinking?: { budget_tokens: number }; reasoning_effort?: string }> = [];
  const claude = new AnthropicProvider({
    model: "test", apiKey: "unused",
    fetchFn: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    },
  });
  const codex = new OpenAICompatibleProvider({
    model: "test", apiKey: "unused", baseUrl: "https://example.invalid",
    fetchFn: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    },
  });
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(),
    makeLoop: (id, l, broker) => new AgentLoop({
      sessionId: id, ledger: l, broker, tools: [], provider: claude,
      agent: { kind: "agent", id: id === worker ? "ci-agent" : "orchestrator" },
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected attach"); }),
    }),
  });
  server.adopt(sessionId);
  server.adopt(worker);
  const client = { base: "http://localhost", token: server.ownerToken, sessionId, me: owner, role: "owner" };
  const localFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    const response = await server["route"](new Request(url, init), { upgrade: () => false });
    if (!response) throw Error("unexpected upgrade");
    return response;
  };
  const http = spyOn(globalThis, "fetch").mockImplementation(Object.assign(localFetch, { preconnect() {} }));
  try {
    await effort(client, "main", "@ci-agent xhigh");
    expect(requests).toHaveLength(0);
    const loop = server.loopFor(worker)!;
    await loop.runTurn(owner, "first");
    loop.setProvider(codex);
    await loop.runTurn(owner, "second");
    await effort(client, "main", "@ci-agent high");
    await loop.runTurn(owner, "third");
    expect(requests).toHaveLength(3);
    // The same choice reaches whichever provider runs the turn.
    expect(requests[0]?.thinking?.budget_tokens).toBe(24576);
    expect(requests[0]?.reasoning_effort).toBeUndefined();
    expect(requests[1]?.reasoning_effort).toBe("xhigh");
    expect(requests[1]?.thinking).toBeUndefined();
    expect(requests[2]?.reasoning_effort).toBe("high");
  } finally {
    http.mockRestore();
    ledger.close();
  }
});
