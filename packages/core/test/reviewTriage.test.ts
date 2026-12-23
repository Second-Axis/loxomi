// Automatic triage of verified, owner-delegated worker actions through the
// real loop permission path and the native engine path both engines share.
// In-memory ledger, no workspace, no files, no network.
import { expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { AgentLoop } from "../src/agent/loop";
import { AutoEngine } from "../src/engines/auto";
import { FakeProvider, type Provider } from "../src/agent/provider";
import { WorkspaceManager } from "../src/agent/workspace";
import { REVIEWER, reviewAction } from "../src/policy/review";
import type { Adapter } from "../src/engines/session";
import type { PolicyDecision, Principal } from "../src/types";
import type { ToolDef } from "../src/agent/tools";

const owner: Principal = { kind: "user", id: "owner" };
// The verified assignment sender object the host binds to the owner's task.
const assigned: Principal = { kind: "agent", id: "orchestrator", agentId: "01ORCH" };
const ownerTask = "Fix the failing date test in src/date.ts.";

type Setup = {
  engine: "claude" | "codex";
  review?: string | (() => Provider);
  classify?: PolicyDecision | "review";
  roleGate?: "allow" | "ask" | "deny";
  delegated?: boolean;
  grounded?: boolean;
  author?: Principal;
  input?: Record<string, unknown>;
};

// The fake reviewer returns a scripted verdict. These tests check how the
// loop acts on each verdict, not how a real reviewer classifies risk.
const routine = { command: "bun test src/date.test.ts", _intent: "Run the failing date test" };
const broadCleanup = { command: "rm -rf build && git clean -fdx", _intent: "Clean the tree before the date fix" };
const consequential = { command: "git push --force origin main", _intent: "Publish the date fix" };

async function run(s: Setup) {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const workspaces = new WorkspaceManager("none", async () => { throw Error(); });
  const reviewer = typeof s.review === "function" ? s.review
    : s.review === undefined ? undefined : (() => { const p = new FakeProvider([FakeProvider.text(s.review as string)]); reviews.push(p); return p; });
  const reviews: FakeProvider[] = [];
  let ran = 0;
  const approvals: string[] = [];
  const tool: ToolDef = {
    spec: { name: "build", description: "Run a local command.", inputSchema: { type: "object", properties: {} } },
    grounded: s.grounded ?? true,
    capability: () => null,
    run: async () => { ran++; return "done"; },
  };
  const author = s.author ?? assigned;
  const adapter: Adapter = {
    async run(t) {
      await t.call({ id: "c1", tool: "build", input: s.input ?? routine });
      t.text("finished");
      return { outcome: "end", session: "native" };
    },
  };
  const provider = new AutoEngine({
    owner: owner.id, cwd: "/", scope: "worker", route: { preferred: s.engine },
    adapters: { claude: adapter, codex: adapter },
    pool: { accounts: async () => [{ name: "a", tags: [], provider: s.engine }], limits: () => undefined, record() {} },
    accepts: (_id, who) => who === author,
  });
  const loop = new AgentLoop({
    ledger, sessionId, provider, owner, workspaces, broker: new CapabilityBroker(),
    tools: [tool], agent: { kind: "agent", id: "worker" },
    gate: () => s.roleGate ?? "allow",
    onApprovalNeeded: async (id) => { approvals.push(id); return { resolution: "denied", resolvedBy: owner }; },
    localAccess: {
      owner: owner.id, workspaces,
      classify: () => s.classify ?? "review",
      ...(reviewer ? { reviewer } : {}),
      delegatedRequest: (who) => (s.delegated ?? true) && who === assigned ? ownerTask : undefined,
    },
  });
  await loop.runTurn(author, "task");
  const events = ledger.events(sessionId);
  return {
    ran, approvals, reviews,
    review: events.find(e => e.kind === "ext.permission.review"),
    requested: events.filter(e => e.kind === "approval.requested").length,
    result: String((events.find(e => e.kind === "tool.result")?.payload as { output?: string } | undefined)?.output ?? ""),
  };
}

for (const engine of ["claude", "codex"] as const) {
  test(engine + ": routine delegated work runs with no prompt, audited as the isolated reviewer on the owner's task", async () => {
    const r = await run({ engine, review: "ALLOW" });
    expect(r.ran).toBe(1);
    expect(r.requested).toBe(0);
    expect(r.review?.author).toEqual({ kind: "system", id: REVIEWER });
    expect(r.review?.payload).toMatchObject({ decision: "allow", reviewer: REVIEWER, basis: "delegated owner request", requester: "agent:orchestrator" });
    // The reviewer saw only the host-verified owner task and the action as data, with no tools.
    const request = r.reviews[0]!.requests[0]!;
    expect(request.tools).toEqual([]);
    expect(JSON.parse(request.messages[0]!.text as string)).toMatchObject({
      request: ownerTask, tool: "build", input: { command: routine.command }, intent: routine._intent,
    });
  });

  test(engine + ": an avoidable risky approach to an incidental chore is stopped with guidance, no execution and no prompt", async () => {
    const r = await run({ engine, review: "DENY_NARROWER", input: broadCleanup });
    expect(r.ran).toBe(0);
    expect(r.requested).toBe(0);
    expect(r.approvals).toEqual([]);
    expect(r.result).toContain("denied by automatic review: build · broader or riskier than this part of the task needs");
    expect(r.result).toContain("Use a narrower approach, or report back if the broader change is required");
    expect(r.review?.payload).toMatchObject({ decision: "deny", reviewer: REVIEWER });
  });

  test(engine + ": substantial, destructive, external or security choices go to the owner", async () => {
    const r = await run({ engine, review: "ASK", input: consequential });
    expect(r.ran).toBe(0);
    expect(r.requested).toBe(1);
    expect(r.approvals).toHaveLength(1);
    expect(r.review?.payload).toMatchObject({ decision: "ask", reviewer: REVIEWER });
  });

  test(engine + ": uncertain or failed review fails closed to the owner", async () => {
    for (const review of ["ALLOW probably", "", "DENY_SOMETHING", () => { throw new Error("offline"); }] as Array<string | (() => Provider)>) {
      const r = await run({ engine, review });
      expect(r.ran).toBe(0);
      expect(r.requested).toBe(1);
    }
  });

  test(engine + ": no delegation proof, an ungrounded tool or no reviewer means no review and an owner prompt", async () => {
    for (const [setup, basis] of [
      [{ delegated: false }, "none"], [{ grounded: false }, "none"], [{ review: undefined }, "delegated owner request"],
    ] as Array<[Partial<Setup>, string]>) {
      const r = await run({ engine, review: "ALLOW", ...setup });
      expect(r.ran).toBe(0);
      expect(r.requested).toBe(1);
      expect(r.reviews.length).toBe(0);
      expect(r.review?.payload).toMatchObject({ decision: "ask", reviewer: "none", basis });
    }
  });

  test(engine + ": explicit asks and denies are never re-reviewed or overridden", async () => {
    const asked = await run({ engine, review: "ALLOW", roleGate: "ask" });
    expect(asked.reviews.length).toBe(0);
    expect(asked.requested).toBe(1);
    expect(asked.ran).toBe(0);
    for (const setup of [{ roleGate: "deny" }, { classify: "deny" }] as Partial<Setup>[]) {
      const denied = await run({ engine, review: "ALLOW", ...setup });
      expect(denied.reviews.length).toBe(0);
      expect(denied.requested).toBe(0);
      expect(denied.ran).toBe(0);
      expect(denied.result).toContain("denied by policy");
    }
    // A classifier ask is a restriction the reviewer cannot lift.
    const confirm = await run({ engine, review: "ALLOW", classify: "ask" });
    expect(confirm.reviews.length).toBe(0);
    expect(confirm.requested).toBe(1);
  });
}

test("the reviewer contract names the triage outcomes and defaults to asking", async () => {
  const p = new FakeProvider([FakeProvider.text("DENY_NARROWER")]);
  const reasons: string[] = [];
  expect(await reviewAction(() => p, { request: ownerTask, tool: "bash", input: { command: "x" } }, undefined, 500, r => reasons.push(r)))
    .toBe("deny");
  expect(reasons[0]).toStartWith("broader or riskier than this part of the task needs");
  const system = p.requests[0]!.system!;
  for (const phrase of ["ALLOW only clearly routine work", "DENY_NARROWER", "substantial or architectural choices",
    "destructive or", "external effects", "security, access", "When unsure, ASK", "cannot grant host access"])
    expect(system).toContain(phrase);
  // Without the owner's task there is nothing to review against.
  expect(await reviewAction(() => p, { request: "  ", tool: "bash", input: {} })).toBe("ask");
});
