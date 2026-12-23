// Phase 4: the org's allow/ask/deny layer, enforced at the tool boundary.
// policyMiddleware wires the long-unwired patterns.ts into the loop's
// middleware spine: deny blocks, ask blocks with a review instruction, and a
// getter-backed policy updates live sessions without a rebuild.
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
  policyMiddleware,
  WorkspaceManager,
  type PolicyMap,
  type Principal,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };
const ctx = { sessionId: "s1", author: aakash };
const invoke = (tool: string, input: unknown) => ({ tool, input, requester: aakash });
const proceed = async () => "ran";

describe("policyMiddleware (unit)", () => {
  test("deny blocks; allow and unmentioned tools pass", async () => {
    const mw = policyMiddleware({
      bash: { "rm *": "deny", "git status": "allow" },
      "mcp__org-snowflake__*": { "*": "deny" },
    });

    await expect(mw.wrapToolCall!(invoke("bash", { command: "rm -rf /tmp/x" }), proceed, ctx)).rejects.toThrow(/denies/);
    expect(await mw.wrapToolCall!(invoke("bash", { command: "git status" }), proceed, ctx)).toBe("ran");
    await expect(mw.wrapToolCall!(invoke("mcp__org-snowflake__query", { sql: "select 1" }), proceed, ctx)).rejects.toThrow(/denies/);
    expect(await mw.wrapToolCall!(invoke("read", { path: "a.txt" }), proceed, ctx)).toBe("ran");
  });

  test("a compound bash command is judged per segment — the worst decision wins", async () => {
    const mw = policyMiddleware({ bash: { "rm *": "deny" } });
    await expect(
      mw.wrapToolCall!(invoke("bash", { command: "git status && rm -rf /" }), proceed, ctx),
    ).rejects.toThrow(/denies/);
    // A deny pattern quoted inside an argument is not a deny.
    expect(await mw.wrapToolCall!(invoke("bash", { command: 'git commit -m "rm -rf"' }), proceed, ctx)).toBe("ran");
  });

  test("ask and route-to-owner block with a review instruction, not an execution", async () => {
    const mw = policyMiddleware({ bash: { "curl *": "ask" }, "mcp__org-jira__*": { "*": "route-to-owner" } });
    await expect(mw.wrapToolCall!(invoke("bash", { command: "curl http://x" }), proceed, ctx)).rejects.toThrow(/review/);
    await expect(mw.wrapToolCall!(invoke("mcp__org-jira__create_issue", {}), proceed, ctx)).rejects.toThrow(/review/);
  });

  test("a getter-backed policy changes behavior live", async () => {
    let policy: PolicyMap = {};
    const mw = policyMiddleware(() => policy);
    expect(await mw.wrapToolCall!(invoke("bash", { command: "rm -rf /" }), proceed, ctx)).toBe("ran");
    policy = { bash: { "rm *": "deny" } };
    await expect(mw.wrapToolCall!(invoke("bash", { command: "rm -rf /" }), proceed, ctx)).rejects.toThrow(/denies/);
  });
});

describe("policyMiddleware (in the loop)", () => {
  test("a denied call lands as the tool result the model reads, and the tool never runs", async () => {
    let t = 1_700_000_000_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sax-pol-"));
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "rm -rf /", _intent: "clean up" }),
      FakeProvider.text("understood"),
    ]);
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: [...coreTools()],
      broker: new CapabilityBroker({ now: () => t++ }),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
      middleware: [policyMiddleware({ bash: { "rm *": "deny" } })],
    });
    await loop.runTurn(aakash, "delete everything");

    const results = ledger.events(sessionId).filter((e) => e.kind === "tool.result");
    expect(results).toHaveLength(1);
    const payload = results[0]!.payload as { output?: string; error?: string };
    expect(JSON.stringify(payload)).toContain("org policy denies");
    // No workspace lease, no execution side effects: the deny preceded the tool.
    expect(ledger.events(sessionId).some((e) => e.kind === "workspace.attached")).toBe(false);
  });
});
