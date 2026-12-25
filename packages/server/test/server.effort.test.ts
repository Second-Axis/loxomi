// One effort choice per agent (#727): high, xhigh, max or ultra, the same
// for Claude and Codex, persisted in the agent's session, effective from the
// next turn, with older stored values read as legacy and never sent.
import { expect, test } from "bun:test";
import { AgentLoop, CapabilityBroker, failedTurn, FakeProvider, Ledger, WorkspaceManager, type Principal } from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const owner = { kind: "user", id: "owner" } as const;

function fixture(withAgents = false) {
  const ledger = new Ledger(":memory:");
  const manager = ledger.createSession();
  const worker = ledger.createSession();
  const peer = ledger.createSession();
  const managerModel = new FakeProvider([
    FakeProvider.toolCall("set", "effort", { command: "/effort @ci-agent max", _intent: "Tune CI" }),
    FakeProvider.text("done"),
  ]);
  const workerModel = new FakeProvider(Array.from({ length: 6 }, () => FakeProvider.text("done")));
  let server: HarnessServer;
  const agents = {
    control: async () => new Response(null), webhook: async () => new Response(null), ownerMessage: () => undefined, stop() {},
    effortOf: (name: string) => {
      const id = name === "ci-agent" ? worker : name === "pr-reviewer" ? peer : undefined;
      return id ? { value: server.loopFor(id)!.effortSelection.value, source: server.loopFor(id)!.effortSelection.source } : undefined;
    },
  };
  const makeServer = () => new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(), ...(withAgents ? { agents } : {}),
    makeLoop(sessionId, l, broker) {
      const name = sessionId === manager ? "orchestrator" : sessionId === worker ? "ci-agent" : "pr-reviewer";
      return new AgentLoop({
        ledger: l, broker, sessionId, agent: { kind: "agent", id: name },
        provider: sessionId === manager ? managerModel : workerModel, tools: [],
        // As the host wires a Factory role's session (main.ts).
        factoryAgent: true,
        workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected attach"); }),
      });
    },
  });
  server = makeServer();
  for (const id of [manager, worker, peer]) server.adopt(id);
  return { server, manager, worker, peer, ledger, managerModel, workerModel, makeServer };
}

test("resuming the host restores the worker's one choice and the orchestrator's control tool", async () => {
  const { server, manager, worker, ledger, makeServer, workerModel } = fixture();
  for (const id of [manager, worker]) {
    ledger.append(id, { kind: "presence.joined", author: owner, payload: { role: "owner" } });
  }
  server.effort(manager, owner, "main", "@ci-agent high");
  const restored = makeServer();
  expect(restored.resumeSessions()).toBe(2);
  await restored.loopFor(manager)!.runTurn(owner, "Set CI effort");
  await restored.loopFor(worker)!.runTurn(owner, "next");
  // The orchestrator's tool call (max) is the newest choice; nothing per provider.
  expect(workerModel.requests[0]?.effort).toBe("max");
  expect(workerModel.requests[0]?.effortOverrides).toBeUndefined();
  ledger.close();
});

test("an owner can retune just one worker without a worker turn, and the choice survives a rebuilt loop", async () => {
  const { server, manager, worker, peer, ledger, workerModel } = fixture();
  const tune = (args: string) => server.effort(manager, owner, "main", args);
  expect(tune("@ci-agent ultra")).toContain("Claude ultracode · Codex ultra · from the next turn");
  expect(workerModel.requests).toHaveLength(0);
  expect(server.effort(peer, owner, "main", "")).toContain("Claude xhigh · Codex xhigh");
  tune("@ci-agent max");
  await server.loopFor(worker)!.runTurn(owner, "run");
  expect(workerModel.requests[0]?.effort).toBe("max");
  expect(workerModel.requests[0]?.tools.some((t) => t.name === "effort")).toBe(false);
  tune("@ci-agent default");
  expect(tune("@ci-agent")).toContain("Claude xhigh · Codex xhigh");
  tune("@ci-agent high");
  const saved = new AgentLoop({
    ledger, broker: new CapabilityBroker(), sessionId: worker,
    agent: { kind: "agent", id: "ci-agent" }, provider: workerModel, tools: [], factoryAgent: true,
    workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
  });
  expect(saved.effortSelection).toEqual({ value: "high", source: "agent" });
  await saved.runTurn(owner, "after restart");
  expect(workerModel.requests[1]?.effort).toBe("high");
  ledger.close();
});

test("a guest turn cannot use the orchestrator's tool to change a worker", async () => {
  const { server, manager, worker, ledger } = fixture();
  await server.loopFor(manager)!.runTurn({ kind: "user", id: "guest" }, "Tune CI");
  expect(ledger.events(worker)).toHaveLength(0);
  expect(server.effort(manager, owner, "main", "@ci-agent")).toContain("Claude xhigh · Codex xhigh");
  ledger.close();
});

test("effort changes reject non-owners, cross-worker requests, unknown targets, per-provider forms and older levels", () => {
  const { server, manager, worker, ledger } = fixture();
  for (const actor of [{ kind: "user", id: "guest" }, { kind: "agent", id: "owner" }] as Principal[])
    expect(() => server.effort(manager, actor, "main", "@ci-agent max")).toThrow();
  expect(() => server.effort(worker, owner, "main", "@pr-reviewer high")).toThrow();
  expect(() => server.effort(manager, owner, "main", "@unknown high")).toThrow();
  expect(() => server.effort(manager, owner, "bad", "high")).toThrow();
  for (const bad of ["@ci-agent codex xhigh", "@ci-agent claude high", "@ci-agent claude ultracode", "@ci-agent ultracode",
    "@ci-agent low", "@ci-agent medium", "@ci-agent off", "@ci-agent none", "@ci-agent minimal", "@ci-agent extreme"])
    expect(() => server.effort(manager, owner, "main", bad)).toThrow(/high.{1,3}xhigh.{1,3}max.{1,3}ultra/);
  expect(ledger.events(worker)).toHaveLength(0);
  ledger.close();
});

test("in-flight turns keep their snapshot; the new choice applies from the next turn", async () => {
  const { server, worker, workerModel, ledger } = fixture();
  const loop = server.loopFor(worker)!;
  server.effort(worker, owner, "main", "high");
  const first = loop.runTurn(owner, "first");
  server.effort(worker, owner, "main", "max");
  await first;
  await loop.runTurn(owner, "second", { effort: "xhigh" });
  await loop.runTurn(owner, "third");
  expect(workerModel.requests.map((r) => r.effort)).toEqual(["high", "xhigh", "max"]);
  expect(workerModel.requests.every((r) => r.effortOverrides === undefined)).toBe(true);
  ledger.close();
});

test("older stored settings read as legacy xhigh, are echoed, never sent, and are replaced by the next choice", async () => {
  const { server, worker, ledger, workerModel, makeServer } = fixture();
  // A pre-#727 host stored an old shared level plus a Codex override.
  ledger.append(worker, {
    kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
    payload: { settings: { shared: "low", codex: "none" }, changedBy: "owner" },
  });
  const restored = makeServer();
  restored.adopt(worker);
  const loop = restored.loopFor(worker)!;
  expect(loop.effortSelection).toEqual({ value: "xhigh", source: "legacy", legacy: { shared: "low", codex: "none" } });
  await loop.runTurn(owner, "legacy turn");
  expect(workerModel.requests[0]?.effort).toBe("xhigh");
  expect(workerModel.requests[0]?.effortOverrides).toBeUndefined();
  loop.selectEffort(owner, "max");
  const pref = [...ledger.events(worker)].reverse().find((e) => e.kind === "ext.effort.preference")!;
  expect(pref.payload).toEqual({ settings: { shared: "max" }, changedBy: "owner", replaced: { shared: "low", codex: "none" } });
  expect(loop.effortSelection).toEqual({ value: "max", source: "agent" });
  void server;
  ledger.close();
});

test("an engine that cannot run the choice ends the turn with code effort_unsupported and keeps the choice", async () => {
  const { server, worker, ledger, workerModel } = fixture();
  server.effort(worker, owner, "main", "ultra");
  // The direct-API FakeProvider has no Ultra Code mode.
  await server.submit(worker, owner, "go", "main").done;
  const done = [...ledger.events(worker)].reverse().find((e) => e.kind === "turn.completed")!;
  expect(done.payload).toMatchObject({ stopReason: "error", code: "effort_unsupported" });
  expect(workerModel.requests).toHaveLength(0);
  expect(server.loopFor(worker)!.effortSelection).toEqual({ value: "ultra", source: "agent" });
  ledger.close();
});

test("a turn that fails records the tokens it used", async () => {
  const { server, worker, ledger } = fixture(), usage = { inputTokens: 100, outputTokens: 40, cachedInputTokens: 0 };
  server.loopFor(worker)!.runTurn = async () => { throw failedTurn(new Error("It broke"), usage); };
  await server.submit(worker, owner, "go", "main").done;
  const done = [...ledger.events(worker)].reverse().find((e) => e.kind === "turn.completed")!;
  expect(done.payload).toMatchObject({ stopReason: "error", error: "It broke", usage });
  ledger.close();
});

test("the attached endpoints bind effort to the authenticated owner: POST /session/:id/effort and PATCH /agents/:name/effort", async () => {
  const { server, worker, ledger } = fixture(true);
  const call = async (method: string, path: string, body: unknown, token = server.ownerToken) => {
    const request = new Request("http://localhost" + path, {
      method, body: JSON.stringify(body),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    const response = await server["route"](request, { upgrade: () => false });
    return { status: response!.status, data: await response!.json() as Record<string, unknown> };
  };
  const path = "/session/" + worker;
  const change = (args: string, streamId = "main", token = server.ownerToken) =>
    call("POST", path + "/effort", { args, streamId }, token);
  const invite = server.mintInvite(worker, "driver");
  const joined = await call("POST", "/join/" + invite, { name: "guest" });
  expect(joined.status).toBe(200);
  expect((await change("high", "main", joined.data.token as string)).status).toBe(403);
  expect((await change("high", "main", "unknown")).status).toBe(401);
  expect((await change("codex xhigh")).status).toBe(400);
  expect((await change("high")).status).toBe(200);
  expect((await change("")).data.message).toContain("Claude high · Codex high");

  const patch = (name: string, value: unknown, token = server.ownerToken) => call("PATCH", "/agents/" + name + "/effort", { value }, token);
  expect(await patch("ci-agent", "ultra")).toEqual({ status: 200, data: { effort: { value: "ultra", source: "agent" } } });
  expect(server.loopFor(worker)!.effortSelection.value).toBe("ultra");
  for (const bad of ["medium", "ultracode", "", null, 3]) expect(await patch("ci-agent", bad)).toMatchObject({ status: 400, data: { code: "invalid" } });
  expect(await patch("nobody", "max")).toMatchObject({ status: 404, data: { code: "agent_not_found" } });
  expect((await patch("ci-agent", "max", joined.data.token as string)).status).toBe(403);
  expect(server.loopFor(worker)!.effortSelection.value).toBe("ultra");
  ledger.close();
});
