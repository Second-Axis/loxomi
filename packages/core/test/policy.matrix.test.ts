// TESTING.md layer 2: the generated authz matrix + broker properties.
// The rule it pins: only the approver an approval names can resolve it, so a
// viewer can never approve the owner's tool calls or stop their runs.
import { describe, expect, test } from "bun:test";
import { CapabilityBroker, roleAllows, type SessionAction } from "../src/policy/broker";
import type { Principal, SessionRole } from "../src/types";

const alice: Principal = { kind: "user", id: "alice" };
const bob: Principal = { kind: "user", id: "bob" };
const viewerV: Principal = { kind: "user", id: "vera" };

function brokerWithJira() {
  let t = 1_700_000_000_000;
  const broker = new CapabilityBroker({ now: () => t++ });
  broker.registerCapability("jira:PROJ#write", alice);
  return broker;
}

describe("generated role × action matrix", () => {
  const roles: Array<SessionRole | null> = ["owner", "driver", "viewer", null];
  const actions: SessionAction[] = ["chat", "steer", "fork", "stop", "invite", "change-sharing", "view"];
  const expected: Record<string, boolean> = {
    // owner: everything
    ...Object.fromEntries(actions.map((a) => [`owner:${a}`, true])),
    // driver: work, not governance
    "driver:chat": true, "driver:steer": true, "driver:fork": true, "driver:view": true,
    "driver:stop": false, "driver:invite": false, "driver:change-sharing": false,
    // viewer: view only
    "viewer:view": true,
    "viewer:chat": false, "viewer:steer": false, "viewer:fork": false,
    "viewer:stop": false, "viewer:invite": false, "viewer:change-sharing": false,
    // non-member: nothing
    ...Object.fromEntries(actions.map((a) => [`null:${a}`, false])),
  };

  for (const role of roles) {
    for (const action of actions) {
      const key = `${role}:${action}`;
      test(`${key} → ${expected[key] ? "allow" : "deny"}`, () => {
        expect(roleAllows(role, action)).toBe(expected[key]!);
      });
    }
  }
});

describe("capability broker", () => {
  test("owner self-use proceeds without ceremony", () => {
    const broker = brokerWithJira();
    const d = broker.request("jira:PROJ#write", alice, "s1", { tool: "jira.createIssue", input: {} });
    expect(d.kind).toBe("proceed");
    if (d.kind === "proceed") expect(d.authorizedBy).toBe("self");
  });

  test("an agent acting onBehalfOf the owner proceeds as the owner", () => {
    const broker = brokerWithJira();
    const agent: Principal = { kind: "agent", id: "main", onBehalfOf: "alice" };
    const d = broker.request("jira:PROJ#write", agent, "s1", { tool: "jira.createIssue", input: {} });
    expect(d.kind).toBe("proceed");
  });

  test("the A/B flow: B's request routes to A; only A can resolve; then B proceeds AS A", () => {
    const broker = brokerWithJira();
    const d = broker.request("jira:PROJ#write", bob, "s1", { tool: "jira.createIssue", input: { title: "bug" } });
    expect(d.kind).toBe("pending");
    if (d.kind !== "pending") throw new Error("unreachable");

    // The approval is addressed to alice and appears in HER pending list only.
    expect(broker.pendingFor(alice).map((a) => a.id)).toEqual([d.approval.id]);
    expect(broker.pendingFor(bob)).toEqual([]);

    // A viewer with session access CANNOT resolve someone else's approval.
    expect(() => broker.resolve(d.approval.id, viewerV, "approved")).toThrow(/cannot resolve/);
    // Neither can the requester approve their own ask.
    expect(() => broker.resolve(d.approval.id, bob, "approved")).toThrow(/cannot resolve/);

    broker.resolve(d.approval.id, alice, "approved", "session");
    const retry = broker.request("jira:PROJ#write", bob, "s1", { tool: "jira.createIssue", input: {} });
    expect(retry.kind).toBe("proceed");
    if (retry.kind === "proceed") {
      expect(retry.executedAs).toEqual(alice); // executedAs ≠ author, and both recorded
      expect(retry.authorizedBy).not.toBe("self");
    }
  });

  test("session-scoped grants do not leak into other sessions", () => {
    const broker = brokerWithJira();
    const d = broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} });
    if (d.kind !== "pending") throw new Error("unreachable");
    broker.resolve(d.approval.id, alice, "approved", "session");
    expect(broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} }).kind).toBe("proceed");
    expect(broker.request("jira:PROJ#write", bob, "s2", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("once-grants are consumed by a single use", () => {
    const broker = brokerWithJira();
    const d = broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} });
    if (d.kind !== "pending") throw new Error("unreachable");
    broker.resolve(d.approval.id, alice, "approved", "once");
    expect(broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} }).kind).toBe("proceed");
    expect(broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("revocation takes effect on the next call; only the owner can revoke", () => {
    const broker = brokerWithJira();
    const g = broker.grant("jira:PROJ#write", alice, bob, "standing");
    expect(broker.request("jira:PROJ#write", bob, "sX", { tool: "t", input: {} }).kind).toBe("proceed");
    expect(() => broker.revoke(g.id, bob)).toThrow(/only the grant owner/);
    broker.revoke(g.id, alice);
    expect(broker.request("jira:PROJ#write", bob, "sX", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("expired grants are dead", () => {
    let t = 1_700_000_000_000;
    const broker = new CapabilityBroker({ now: () => t });
    broker.registerCapability("aws:staging#deploy", alice);
    broker.grant("aws:staging#deploy", alice, bob, "standing", undefined, new Date(t + 1000).toISOString());
    expect(broker.request("aws:staging#deploy", bob, "s", { tool: "t", input: {} }).kind).toBe("proceed");
    t += 10_000;
    expect(broker.request("aws:staging#deploy", bob, "s", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("double-resolution is rejected; a denial creates no grant", () => {
    const broker = brokerWithJira();
    const d = broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} });
    if (d.kind !== "pending") throw new Error("unreachable");
    expect(broker.resolve(d.approval.id, alice, "denied")).toBeNull();
    expect(() => broker.resolve(d.approval.id, alice, "approved")).toThrow(/already resolved/);
    expect(broker.request("jira:PROJ#write", bob, "s1", { tool: "t", input: {} }).kind).toBe("pending");
  });

  test("only the capability owner can mint grants for it", () => {
    const broker = brokerWithJira();
    expect(() => broker.grant("jira:PROJ#write", bob, viewerV, "standing")).toThrow(/only the capability owner/);
  });
});
