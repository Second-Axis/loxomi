// The policy approval gate: "ask" rules park a real confirmation on the
// approval flow — a human OKs each matching call, even the requester's own.
// This is the "gmail send always asks first" mechanism the broker alone
// cannot provide, because self-use of your own capability rightly proceeds.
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
  type ApprovalDecision,
  type PolicyMap,
  type Principal,
  type ToolDef,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };

function sendTool(sent: string[]): ToolDef {
  return {
    spec: {
      name: "mcp__gmail__send_email",
      description: "send an email",
      inputSchema: { type: "object", properties: { to: { type: "string" }, body: { type: "string" } } },
    },
    grounded: false,
    capability: () => "mcp:gmail",
    run: async (input) => {
      sent.push((input as { to?: string }).to ?? "?");
      return "sent";
    },
  };
}

interface Rig {
  loop: AgentLoop;
  ledger: Ledger;
  sessionId: string;
  broker: CapabilityBroker;
  sent: string[];
  approvalsSeen: string[];
}

async function makeRig(
  policy: PolicyMap,
  opts: {
    resolveAs?: (broker: CapabilityBroker, id: string) => ApprovalDecision;
    noApprover?: boolean;
    registerCapabilityOwner?: Principal;
  } = {},
): Promise<Rig> {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sax-polap-"));
  const broker = new CapabilityBroker({ now: () => t++ });
  const sent: string[] = [];
  const approvalsSeen: string[] = [];
  const provider = new FakeProvider([
    FakeProvider.toolCall("c1", "mcp__gmail__send_email", { to: "client@x.com", body: "hi", _intent: "reply to client" }),
    FakeProvider.text("done"),
  ]);
  if (opts.registerCapabilityOwner) broker.registerCapability("mcp:gmail", opts.registerCapabilityOwner);
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: [sendTool(sent)],
    broker,
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent: { kind: "agent", id: "main" },
    policy,
    ...(opts.noApprover
      ? {}
      : {
          onApprovalNeeded: async (id) => {
            approvalsSeen.push(id);
            return (
              opts.resolveAs?.(broker, id) ?? {
                resolution: "approved",
                resolvedBy: aakash,
              }
            );
          },
        }),
  });
  return { loop, ledger, sessionId, broker, sent, approvalsSeen };
}

const resultsOf = (rig: Rig) =>
  rig.ledger
    .events(rig.sessionId)
    .filter((e) => e.kind === "tool.result")
    .map((e) => String((e.payload as { output?: string }).output ?? ""));

describe("policy 'ask' — confirmation approvals", () => {
  test("the requester's own send parks a confirmation; approval executes it exactly once", async () => {
    const rig = await makeRig({ "mcp__gmail__send_email": { "*": "ask" } }, {
      resolveAs: (broker, id) => {
        broker.resolve(id, aakash, "approved");
        return { resolution: "approved", resolvedBy: aakash };
      },
    });
    await rig.loop.runTurn(aakash, "send the reply");

    expect(rig.sent).toEqual(["client@x.com"]);
    const events = rig.ledger.events(rig.sessionId);
    const requested = events.find((e) => e.kind === "approval.requested");
    expect((requested?.payload as { capability?: string }).capability).toBe("policy:mcp__gmail__send_email");
    expect((requested?.payload as { owner?: Principal }).owner).toEqual(aakash); // asked of the requester themself
    expect((requested?.payload as { intent?: string }).intent).toBe("reply to client");
    expect(events.some((e) => e.kind === "approval.resolved")).toBe(true);

    // The approval was a confirmation: it is recorded as such and minted no
    // grant — so the identical call in the same session parks a NEW approval.
    const approval = rig.broker.getApproval(rig.approvalsSeen[0]!)!;
    expect(approval.confirmation).toBe(true);
    const again = rig.broker.requestConfirmation("policy:mcp__gmail__send_email", aakash, aakash, rig.sessionId, {
      tool: "mcp__gmail__send_email",
      input: {},
    });
    expect(again.id).not.toBe(approval.id);
  });

  test("a denied confirmation refuses the call, tells the model it is final, and nothing sends", async () => {
    const rig = await makeRig({ "mcp__gmail__send_email": { "*": "ask" } }, {
      resolveAs: (broker, id) => {
        broker.resolve(id, aakash, "denied");
        return { resolution: "denied", resolvedBy: aakash };
      },
    });
    await rig.loop.runTurn(aakash, "send the reply");
    expect(rig.sent).toEqual([]);
    expect(resultsOf(rig).some((o) => o.includes("denied by user:aakash") && o.includes("do not retry"))).toBe(true);
  });

  test("each matching call asks again — approving once is not a standing grant", async () => {
    let t = 1_700_000_000_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sax-polap2-"));
    const broker = new CapabilityBroker({ now: () => t++ });
    const sent: string[] = [];
    let asks = 0;
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__gmail__send_email", { to: "a@x.com", _intent: "first" }),
      FakeProvider.toolCall("c2", "mcp__gmail__send_email", { to: "b@x.com", _intent: "second" }),
      FakeProvider.text("done"),
    ]);
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: [sendTool(sent)],
      broker,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
      policy: { "mcp__gmail__send_email": { "*": "ask" } },
      onApprovalNeeded: async () => {
        asks++;
        return { resolution: "approved", resolvedBy: aakash };
      },
    });
    await loop.runTurn(aakash, "send both");
    expect(sent).toEqual(["a@x.com", "b@x.com"]);
    expect(asks).toBe(2);
  });

  test("with no approver reachable, ask degrades to a refusal, not an execution", async () => {
    const rig = await makeRig({ "mcp__gmail__send_email": { "*": "ask" } }, { noApprover: true });
    await rig.loop.runTurn(aakash, "send the reply");
    expect(rig.sent).toEqual([]);
    expect(resultsOf(rig).some((o) => o.includes("no approver is reachable"))).toBe(true);
  });
});

describe("policy 'deny' and 'route-to-owner'", () => {
  test("deny refuses without creating an approval", async () => {
    const rig = await makeRig({ "mcp__gmail__send_email": { "*": "deny" } });
    await rig.loop.runTurn(aakash, "send the reply");
    expect(rig.sent).toEqual([]);
    expect(rig.approvalsSeen).toEqual([]);
    expect(rig.ledger.events(rig.sessionId).some((e) => e.kind === "approval.requested")).toBe(false);
    expect(resultsOf(rig).some((o) => o.includes("denied by policy"))).toBe(true);
  });

  test("route-to-owner parks the confirmation on the capability's owner, not the requester", async () => {
    const rig = await makeRig({ "mcp__gmail__send_email": { "*": "route-to-owner" } }, {
      registerCapabilityOwner: kabir,
      resolveAs: (broker, id) => {
        broker.resolve(id, kabir, "approved");
        return { resolution: "approved", resolvedBy: kabir };
      },
    });
    await rig.loop.runTurn(kabir, "send from my account");
    const requested = rig.ledger.events(rig.sessionId).find((e) => e.kind === "approval.requested");
    expect((requested?.payload as { owner?: Principal }).owner).toEqual(kabir);
    expect(rig.sent).toEqual(["client@x.com"]);
  });

  test("unmentioned tools pass untouched — the fallback is allow", async () => {
    const rig = await makeRig({ "mcp__slack__*": { "*": "ask" } });
    await rig.loop.runTurn(aakash, "send the reply");
    expect(rig.sent).toEqual(["client@x.com"]);
    expect(rig.approvalsSeen).toEqual([]);
  });
});

describe("confirmation approvals persist", () => {
  test("a pending confirmation survives a broker restart and still mints no grant", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-polap3-"));
    const path = join(dir, "broker.db");
    const b1 = new CapabilityBroker({ persistPath: path });
    const parked = b1.requestConfirmation("policy:mcp__gmail__send_email", aakash, aakash, "s1", {
      tool: "mcp__gmail__send_email",
      input: { to: "x" },
    });

    const b2 = new CapabilityBroker({ persistPath: path });
    expect(b2.pendingFor(aakash).map((a) => a.id)).toEqual([parked.id]);
    const grant = b2.resolve(parked.id, aakash, "approved");
    expect(grant).toBeNull(); // confirmations never mint grants
    expect(b2.getApproval(parked.id)?.resolution).toBe("approved");
  });
});
