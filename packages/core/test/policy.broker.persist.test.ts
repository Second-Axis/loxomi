// Phase 5: the broker survives restarts. A pending approval waits out a
// reboot, a consumed once-grant can never be spent twice, and capability
// ownership is standing state — the org server forgetting who owns what
// would be an authorization bug, not an inconvenience.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityBroker, type Principal } from "../src";

const kabir: Principal = { kind: "user", id: "kabir" };
const aakash: Principal = { kind: "user", id: "aakash" };

async function dbPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "sax-broker-")), "broker.db");
}

describe("CapabilityBroker persistence", () => {
  test("capability ownership survives a restart", async () => {
    const path = await dbPath();
    new CapabilityBroker({ persistPath: path }).registerCapability("mcp:kabir/jira", kabir);
    expect(new CapabilityBroker({ persistPath: path }).ownerOf("mcp:kabir/jira")).toEqual(kabir);
  });

  test("a pending approval waits out a reboot and resolves after it", async () => {
    const path = await dbPath();
    const b1 = new CapabilityBroker({ persistPath: path });
    b1.registerCapability("mcp:kabir/jira", kabir);
    const decision = b1.request("mcp:kabir/jira", aakash, "s1", { tool: "create_issue", input: {} });
    expect(decision.kind).toBe("pending");
    const approvalId = decision.kind === "pending" ? decision.approval.id : "";

    // Server restarts. Kabir answers the approval that was pending before it.
    const b2 = new CapabilityBroker({ persistPath: path });
    expect(b2.pendingFor(kabir).map((a) => a.id)).toEqual([approvalId]);
    const grant = b2.resolve(approvalId, kabir, "approved", "once");
    expect(grant).not.toBeNull();

    // The minted grant authorizes the retry, exactly once.
    const retry = b2.request("mcp:kabir/jira", aakash, "s1", { tool: "create_issue", input: {} });
    expect(retry.kind).toBe("proceed");
    if (retry.kind === "proceed") expect(retry.authorizedBy).toBe(grant!.id);
  });

  test("a consumed once-grant stays consumed across a restart", async () => {
    const path = await dbPath();
    const b1 = new CapabilityBroker({ persistPath: path });
    b1.registerCapability("mcp:kabir/jira", kabir);
    b1.grant("mcp:kabir/jira", kabir, aakash, "once", "s1");
    expect(b1.request("mcp:kabir/jira", aakash, "s1", { tool: "t", input: {} }).kind).toBe("proceed");

    // Restart. The same grant must NOT be spendable again — a second request
    // parks a fresh approval instead.
    const b2 = new CapabilityBroker({ persistPath: path });
    expect(b2.request("mcp:kabir/jira", aakash, "s1", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("a session grant and a revocation both survive", async () => {
    const path = await dbPath();
    const b1 = new CapabilityBroker({ persistPath: path });
    b1.registerCapability("mcp:kabir/jira", kabir);
    const g = b1.grant("mcp:kabir/jira", kabir, aakash, "session", "s1");

    const b2 = new CapabilityBroker({ persistPath: path });
    expect(b2.request("mcp:kabir/jira", aakash, "s1", { tool: "t", input: {} }).kind).toBe("proceed");
    b2.revoke(g.id, kabir);

    const b3 = new CapabilityBroker({ persistPath: path });
    expect(b3.request("mcp:kabir/jira", aakash, "s1", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("a resolved approval cannot be replayed after a restart", async () => {
    const path = await dbPath();
    const b1 = new CapabilityBroker({ persistPath: path });
    b1.registerCapability("mcp:kabir/jira", kabir);
    const d = b1.request("mcp:kabir/jira", aakash, "s1", { tool: "t", input: {} });
    const id = d.kind === "pending" ? d.approval.id : "";
    b1.resolve(id, kabir, "approved", "once");

    const b2 = new CapabilityBroker({ persistPath: path });
    expect(() => b2.resolve(id, kabir, "approved")).toThrow(/already resolved/);
    expect(b2.pendingFor(kabir)).toEqual([]);
  });

  test("without a persistPath nothing changes: state is in-memory only", async () => {
    const path = await dbPath();
    const b1 = new CapabilityBroker();
    b1.registerCapability("mcp:kabir/jira", kabir);
    expect(new CapabilityBroker({ persistPath: path }).ownerOf("mcp:kabir/jira")).toBeUndefined();
  });
});
