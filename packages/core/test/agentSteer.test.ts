// Durable agent steering through the native session path that Claude Code and
// Codex share. In-memory ledger, no workspace, no network.
import { expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { AgentLoop } from "../src/agent/loop";
import { WorkspaceManager } from "../src/agent/workspace";
import type { SessionEngine, SessionRequest } from "../src/engines/session";
import type { Principal } from "../src/types";
type Steered = ReturnType<SessionRequest["steering"]>;

const owner: Principal = { kind: "user", id: "owner" };
const orchestrator: Principal = { kind: "agent", id: "orchestrator", agentId: "01ORCH" };
const result = { text: "", stopReason: "end", toolRounds: 0, autoContinues: 0,
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } };

function harness(run: (req: SessionRequest) => Promise<void>) {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const requests: SessionRequest[] = [];
  const provider: SessionEngine = {
    id: "test",
    // Only the turn's requester needs a subscription; steers never start turns.
    authorize: author => author.kind === "agent" && author.id === "orchestrator" && author !== orchestrator,
    async run(req) {
      requests.push(req);
      await run(req);
      return { ...result, stopReason: req.signal.aborted ? "aborted" : "end" };
    },
  };
  const loop = new AgentLoop({
    ledger, sessionId, provider, tools: [], broker: new CapabilityBroker(),
    agent: { kind: "agent", id: "worker" }, owner,
    workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
  });
  const inputs = () => ledger.events(sessionId).filter(e => e.kind === "message.user");
  return { ledger, sessionId, loop, requests, inputs };
}
const requester = (): Principal => ({ kind: "agent", id: "orchestrator", agentId: "01ORCH" });
const track = () => {
  const log: string[] = [];
  return { log, hooks: (name: string) => ({ consumed: () => log.push("consumed " + name), dropped: () => log.push("dropped " + name) }) };
};

test("no active turn and non-agent senders cannot steer", () => {
  const h = harness(async () => {});
  expect(h.loop.trySteerAgent(orchestrator, "early")).toBeFalse();
  expect(h.loop.trySteerAgent(owner, "owner text is not a peer steer")).toBeFalse();
});

test("steers are consumed once, in order, with the sender's agentId, and the requester is unchanged", async () => {
  const release = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  let seen: Steered = [];
  let again: Steered = [];
  const h = harness(async req => {
    blocked.resolve();
    await release.promise; // a tool is in flight
    seen = req.steering();
    again = req.steering();
  });
  const t = track();
  const turn = h.loop.runTurn(requester(), "task");
  await blocked.promise;
  expect(h.loop.trySteerAgent(orchestrator, "first", t.hooks("first"))).toBeTrue();
  expect(h.loop.trySteerAgent(orchestrator, "second, approved by the owner", t.hooks("second"))).toBeTrue();
  expect(h.loop.trySteerAgent(owner, "not this way")).toBeFalse();
  expect(t.log).toEqual([]);
  release.resolve();
  await turn;
  expect(seen.every(s => typeof s !== "string" && "agent" in s)).toBe(true); // never as the person's words
  expect(seen.map(s => JSON.parse((s as { text: string }).text))).toEqual([
    ["agent", { name: "orchestrator", agentId: "01ORCH" }, "first"],
    ["agent", { name: "orchestrator", agentId: "01ORCH" }, "second, approved by the owner"],
  ]);
  expect(again).toEqual([]);
  expect(t.log).toEqual(["consumed first", "consumed second"]);
  expect(h.inputs().map(e => [e.payload, e.author])).toEqual([
    ["task", requester()], ["first", orchestrator], ["second, approved by the owner", orchestrator],
  ]);
  // One turn, still requested by the original sender, never by the owner.
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]!.author).toEqual(requester());
});

test("a turn that ends or aborts before consuming a steer hands it back exactly once", async () => {
  for (const abort of [false, true]) {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let after: Steered | undefined;
    const h = harness(async req => {
      started.resolve();
      // The provider finishes without another steering boundary, or is aborted.
      if (abort) await new Promise<void>(done => req.signal.addEventListener("abort", () => done(), { once: true }));
      else await finish.promise;
      if (abort) after = req.steering();
    });
    const t = track();
    const turn = h.loop.runTurn(requester(), "task");
    await started.promise;
    expect(h.loop.trySteerAgent(orchestrator, "late", t.hooks("late"))).toBeTrue();
    if (abort) h.loop.abort();
    else finish.resolve();
    await turn;
    if (abort) expect(after).toEqual([]);
    expect(t.log).toEqual(["dropped late"]);
    expect(h.inputs().map(e => e.payload)).toEqual(["task"]);
    expect(h.loop.trySteerAgent(orchestrator, "after the turn")).toBeFalse();
  }
});
