// TESTING.md layers 1+2+5 meet: the loop with a scripted provider —
// zero network, zero model. The lazy-attach test IS the G1 regression test.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { MemoryStore } from "../src/memory/store";
import { HashEmbedder } from "../src/memory/embedder";
import { AgentLoop, promisesAction } from "../src/agent/loop";
import { FakeProvider, CassetteProvider, RecordingProvider } from "../src/agent/provider";
import { coreTools } from "../src/agent/tools";
import { LocalWorkspace, WorkspaceManager } from "../src/agent/workspace";
import { DEFAULT_SUBJECTS, type Principal } from "../src/types";

const alice: Principal = { kind: "user", id: "alice", name: "alice" };
const bob: Principal = { kind: "user", id: "bob", name: "bob" };
const agent = { kind: "agent" as const, id: "main" };

async function makeHarness(provider: FakeProvider | CassetteProvider | RecordingProvider, opts: {
  broker?: CapabilityBroker;
  onApprovalNeeded?: (id: string) => Promise<{ resolution: "approved" | "denied"; resolvedBy: Principal }>;
  withMemory?: boolean;
} = {}) {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-ws-"));
  const workspaces = new WorkspaceManager("lazy", async () => new LocalWorkspace(dir));
  const broker = opts.broker ?? new CapabilityBroker({ now: () => t++ });
  const memory = opts.withMemory
    ? new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS, now: () => t++ })
    : undefined;
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: coreTools(),
    broker,
    workspaces,
    sessionId,
    agent,
    ...(memory
      ? {
          memory: {
            store: memory,
            viewer: { principal: alice, org: "acme", namespaces: ["platform"] },
            namespace: { org: "acme", user: "alice" },
          },
        }
      : {}),
    ...(opts.onApprovalNeeded ? { onApprovalNeeded: opts.onApprovalNeeded } : {}),
  });
  return { ledger, sessionId, workspaces, broker, loop, memory, dir };
}

describe("agent loop", () => {
  test("G1: a pure conversational turn NEVER touches a workspace", async () => {
    const provider = new FakeProvider([FakeProvider.text("Just an answer, no tools needed.")]);
    const h = await makeHarness(provider);
    const result = await h.loop.runTurn(alice, "what is a monad?");
    expect(result.text).toContain("answer");
    expect(h.workspaces.attachCount).toBe(0);
    expect(h.workspaces.attached()).toBe(false);
    // And no workspace event in the ledger.
    const kinds = h.ledger.events(h.sessionId).map((e) => e.kind);
    expect(kinds).not.toContain("workspace.attached");
  });

  test("first grounded call attaches the workspace exactly once, visibly in the ledger", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "write", { path: "hello.txt", content: "hi" }),
      FakeProvider.toolCall("c2", "read", { path: "hello.txt" }),
      FakeProvider.text("Done: file says hi."),
    ]);
    const h = await makeHarness(provider);
    const result = await h.loop.runTurn(alice, "write then read hello.txt");
    expect(result.toolRounds).toBe(2);
    expect(h.workspaces.attachCount).toBe(1); // two grounded calls, ONE lease
    const kinds = h.ledger.events(h.sessionId).map((e) => e.kind);
    expect(kinds.filter((k) => k === "workspace.attached").length).toBe(1);
    // The tool actually worked against the real filesystem.
    const results = h.ledger
      .events(h.sessionId)
      .filter((e) => e.kind === "tool.result")
      .map((e) => (e.payload as { output: string }).output);
    expect(results[1]).toBe("hi");
  });

  test("every step lands in the ledger in order, fully attributed", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "echo hello-from-bash" }),
      FakeProvider.text("It printed hello."),
    ]);
    const h = await makeHarness(provider);
    await h.loop.runTurn(alice, "run echo");
    const events = h.ledger.events(h.sessionId);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual([
      "message.user",
      "tool.call",
      "workspace.attached",
      "tool.result",
      "message.agent",
      // Every turn closes with its own record: stop reason, rounds, tokens.
      "turn.completed",
    ]);
    const toolCall = events.find((e) => e.kind === "tool.call")!;
    expect(toolCall.author).toEqual({ kind: "agent", id: "main", onBehalfOf: "alice" });
    const result = events.find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("hello-from-bash");
  });

  test("the A/B approval flow end-to-end: B's push routes to A, approval unblocks, executedAs=A", async () => {
    let t = 1_800_000_000_000;
    const broker = new CapabilityBroker({ now: () => t++ });
    broker.registerCapability("bash:workspace", alice); // alice owns exec in this session
    const approvers: string[] = [];
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "echo deployed" }),
      FakeProvider.text("Deployed."),
    ]);
    const h = await makeHarness(provider, {
      broker,
      onApprovalNeeded: async (approvalId) => {
        approvers.push(approvalId);
        broker.resolve(approvalId, alice, "approved", "session");
        return { resolution: "approved", resolvedBy: alice };
      },
    });
    const result = await h.loop.runTurn(bob, "deploy it");
    expect(result.text).toBe("Deployed.");
    expect(approvers.length).toBe(1);
    const events = h.ledger.events(h.sessionId);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("approval.requested");
    expect(kinds).toContain("approval.resolved");
    const toolResult = events.find((e) => e.kind === "tool.result")!;
    const payload = toolResult.payload as { executedAs: Principal; authorizedBy: string };
    expect(payload.executedAs).toEqual(alice); // ran with ALICE's authority
    expect(payload.authorizedBy).not.toBe("self"); // via a grant, in the audit chain
    // approval.requested is attributed to the REQUESTER (bob).
    const req = events.find((e) => e.kind === "approval.requested")!;
    expect(req.author).toEqual(bob);
  });

  test("a denied approval blocks the tool and the agent hears about it", async () => {
    let t = 1_800_000_000_000;
    const broker = new CapabilityBroker({ now: () => t++ });
    broker.registerCapability("bash:workspace", alice);
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "rm -rf /prod" }),
      FakeProvider.text("Understood, not doing that."),
    ]);
    const h = await makeHarness(provider, {
      broker,
      onApprovalNeeded: async (approvalId) => {
        broker.resolve(approvalId, alice, "denied");
        return { resolution: "denied", resolvedBy: alice };
      },
    });
    await h.loop.runTurn(bob, "clean up prod");
    const result = h.ledger.events(h.sessionId).find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("denied by user:alice");
    expect(h.workspaces.attachCount).toBe(0); // denied before any workspace lease
  });

  test("no approver reachable = deny, never hang, never silently allow", async () => {
    let t = 1_800_000_000_000;
    const broker = new CapabilityBroker({ now: () => t++ });
    broker.registerCapability("bash:workspace", alice);
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "echo x" }),
      FakeProvider.text("Could not run it."),
    ]);
    const h = await makeHarness(provider, { broker }); // no onApprovalNeeded
    await h.loop.runTurn(bob, "run it");
    const result = h.ledger.events(h.sessionId).find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("requires approval");
  });

  test("multi-user attribution reaches the model verbatim", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command: "echo ok" }),
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider);
    h.loop.steer(bob, "also check the tests please");
    await h.loop.runTurn(alice, "fix the bug");
    // Second provider request (after the tool round) must show both voices, attributed.
    const secondReq = provider.requests[1]!;
    const texts = secondReq.messages.map((m) => m.text);
    expect(texts).toContain("[alice]: fix the bug");
    expect(texts).toContain("[bob]: also check the tests please");
  });

  test("identity card and retrieved memory reach the model; injection is a ledger event", async () => {
    const provider = new FakeProvider([FakeProvider.text("Using tabs, as you prefer.")]);
    const h = await makeHarness(provider, { withMemory: true });
    h.memory!.save({
      content: "alice prefers tabs over spaces",
      memoryType: "preference",
      subject: "conventions",
      namespace: { org: "acme", user: "alice" },
      provenance: { kind: "chat", tool: "t", ref: "r", occurredAt: "2026-08-01T00:00:00Z" },
      author: alice,
    });
    h.memory!.save({
      content: "the formatter config lives in .editorconfig at repo root",
      memoryType: "runbook",
      subject: "conventions",
      namespace: { org: "acme", user: "alice" },
      provenance: { kind: "chat", tool: "t", ref: "r", occurredAt: "2026-08-01T00:00:00Z" },
      author: alice,
    });
    await h.loop.runTurn(alice, "set up the formatter config for this repo");
    const req = provider.requests[0]!;
    // Identity card is standing context: in the SYSTEM prompt, not turn-N transcript.
    expect(req.system).toContain("identity-card");
    expect(req.system).toContain("prefers tabs"); // pinned preference
    const allText = req.messages.map((m) => m.text).join("\n");
    expect(allText).toContain(".editorconfig"); // retrieved runbook, per-turn
    // The injection is in the ledger: "what did the model see" is answerable.
    const kinds = h.ledger.events(h.sessionId).map((e) => e.kind);
    expect(kinds).toContain("memory.injected");
  });

  test("memory retrieval failure emits memory.retrieval_failed and the turn continues", async () => {
    const provider = new FakeProvider([FakeProvider.text("answered anyway")]);
    const h = await makeHarness(provider, { withMemory: true });
    h.memory!.close(); // sabotage: store unusable
    const result = await h.loop.runTurn(alice, "hello there friend");
    expect(result.text).toBe("answered anyway");
    const kinds = h.ledger.events(h.sessionId).map((e) => e.kind);
    expect(kinds).toContain("memory.retrieval_failed"); // never a silent empty block
  });

  test("memory_save through the loop lands in the store with session provenance", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "memory_save", {
        content: "This repo's tests need PYTHONPATH set to /app",
        memoryType: "runbook",
        subject: "testing",
      }),
      FakeProvider.text("Noted for next time."),
    ]);
    const h = await makeHarness(provider, { withMemory: true });
    await h.loop.runTurn(alice, "remember how to run these tests");
    expect(h.workspaces.attachCount).toBe(0); // memory tools are PURE
    const { results } = h.memory!.search("how to run the tests PYTHONPATH", {
      principal: alice,
      org: "acme",
      namespaces: [],
    });
    expect(results.length).toBeGreaterThan(0);
    const top = results[0]!.memory as { content: string; provenance: { ref: string } };
    expect(top.content).toContain("PYTHONPATH");
    expect(top.provenance.ref).toBe(h.sessionId); // provenance points at the session
  });

  test("cassette round-trip: a recorded run replays identically with no live provider", async () => {
    const script = [
      FakeProvider.toolCall("c1", "write", { path: "a.txt", content: "42" }),
      FakeProvider.text("Wrote it."),
    ];
    const recorder = new RecordingProvider(new FakeProvider(script));
    const h1 = await makeHarness(recorder);
    const r1 = await h1.loop.runTurn(alice, "write 42 to a.txt");

    const replay = new CassetteProvider(recorder.serialize());
    const h2 = await makeHarness(replay);
    const r2 = await h2.loop.runTurn(alice, "write 42 to a.txt");

    expect(r2.text).toBe(r1.text);
    expect(h2.ledger.events(h2.sessionId).map((e) => e.kind)).toEqual(
      h1.ledger.events(h1.sessionId).map((e) => e.kind),
    );
  });

  test("unknown tool from the model is an in-band error, not a crash", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "launch_missiles", { target: "prod" }),
      FakeProvider.text("That tool does not exist."),
    ]);
    const h = await makeHarness(provider);
    const result = await h.loop.runTurn(alice, "do the thing");
    expect(result.stopReason).toBe("end");
    const toolResult = h.ledger.events(h.sessionId).find((e) => e.kind === "tool.result")!;
    expect((toolResult.payload as { output: string }).output).toContain("unknown tool");
  });

  test("max tool rounds is a clean stop, not an infinite loop", async () => {
    const turns = Array.from({ length: 10 }, (_, i) =>
      FakeProvider.toolCall(`c${i}`, "bash", { command: "echo again" }),
    );
    const provider = new FakeProvider(turns);
    const h = await makeHarness(provider);
    const loop = new AgentLoop({
      ledger: h.ledger,
      provider,
      tools: coreTools(),
      broker: h.broker,
      workspaces: h.workspaces,
      sessionId: h.sessionId,
      agent,
      maxToolRounds: 3,
    });
    const result = await loop.runTurn(alice, "loop forever");
    expect(result.stopReason).toBe("max_tool_rounds");
    expect(result.toolRounds).toBe(3);
  });
});

describe("local workspace driver", () => {
  test("read/write/edit/ls against the real filesystem; edit requires unique oldText", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sah-lws-"));
    const ws = new LocalWorkspace(dir);
    await ws.writeFile("src/app.ts", "const x = 1;\nconst y = 1;\n");
    expect(await ws.readFile("src/app.ts")).toContain("const x = 1;");
    await expect(ws.editFile("src/app.ts", "const", "let")).rejects.toThrow(/not unique/);
    await ws.editFile("src/app.ts", "const x = 1;", "const x = 2;");
    expect(await ws.readFile("src/app.ts")).toContain("const x = 2;");
    expect(await ws.ls("src")).toEqual(["app.ts"]);
  });

  test("path confinement: .. escapes are refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sah-conf-"));
    const ws = new LocalWorkspace(dir);
    await expect(ws.readFile("../../etc/passwd")).rejects.toThrow(/escapes root/);
    await expect(ws.writeFile("../outside.txt", "x")).rejects.toThrow(/escapes root/);
  });

  test("bash exec captures exit codes and stderr", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sah-exec-"));
    const ws = new LocalWorkspace(dir);
    const ok = await ws.exec("echo out && echo err 1>&2");
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe("out");
    expect(ok.stderr.trim()).toBe("err");
    const bad = await ws.exec("exit 3");
    expect(bad.code).toBe(3);
  });
});

describe("thinking effort", () => {
  test("per-turn effort reaches the provider request; loop default applies otherwise", async () => {
    const provider = new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b")]);
    const h = await makeHarness(provider);
    const loop = new AgentLoop({
      ledger: h.ledger,
      provider,
      tools: [],
      broker: h.broker,
      workspaces: h.workspaces,
      sessionId: h.sessionId,
      agent,
      effort: "low",
    });
    await loop.runTurn(alice, "quick one");
    await loop.runTurn(alice, "hard one", { effort: "high" });
    expect(provider.requests[0]!.effort).toBe("low"); // loop default
    expect(provider.requests[1]!.effort).toBe("high"); // per-turn override wins
  });

  test("a Factory agent's older loop level runs as xhigh; a per-turn choice still wins (#727)", async () => {
    const provider = new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b")]);
    const h = await makeHarness(provider);
    const loop = new AgentLoop({
      ledger: h.ledger,
      provider,
      tools: [],
      broker: h.broker,
      workspaces: h.workspaces,
      sessionId: h.sessionId,
      agent,
      effort: "low",
      factoryAgent: true,
    });
    await loop.runTurn(alice, "quick one");
    await loop.runTurn(alice, "hard one", { effort: "high" });
    expect(provider.requests[0]!.effort).toBe("xhigh"); // "low" is no longer a choice: one effective selection
    expect(provider.requests[1]!.effort).toBe("high"); // per-turn override wins
  });

  test("thinking deltas land as one message.thinking event, visible in timeline but NOT in model context", async () => {
    const provider = new FakeProvider([
      [
        { type: "thinking", delta: "step 1… " },
        { type: "thinking", delta: "step 2." },
        { type: "text", delta: "the answer" },
        { type: "done", stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } },
      ],
      FakeProvider.text("follow-up answer"),
    ]);
    const h = await makeHarness(provider);
    await h.loop.runTurn(alice, "think about it");
    const thinking = h.ledger.events(h.sessionId).filter((e) => e.kind === "message.thinking");
    expect(thinking.length).toBe(1);
    expect(thinking[0]!.payload).toBe("step 1… step 2.");
    // Next turn's context must not carry the thinking back to the model.
    await h.loop.runTurn(alice, "and now?");
    const texts = provider.requests[1]!.messages.map((m) => m.text).join("\n");
    expect(texts).not.toContain("step 1");
    expect(texts).toContain("the answer");
  });
});

// Regression: Kimi ended turns on "Building it all now. Starting with the
// backend models." with zero tool calls and a clean stop_reason, so the loop
// exited and the task was abandoned silently. The loop now nudges once.
describe("stalled turns", () => {
  test("recognises a promise to act, but never a question", () => {
    expect(promisesAction("Building it all now. Starting with the backend models.")).toBe(true);
    expect(promisesAction("Let me check the integrations constants.")).toBe(true);
    expect(promisesAction("I'll gather the last few files, then write everything.")).toBe(true);
    // The agent legitimately waiting on the user must never be overridden.
    expect(promisesAction("Want me to scaffold the backend implementation?")).toBe(false);
    expect(promisesAction("The workspaces field is a single-entry array.")).toBe(false);
    expect(promisesAction("")).toBe(false);
  });

  test("nudges a stalled turn back into motion, then stops nudging", async () => {
    // Two stalls in a row, then real work: the loop should push through both.
    const provider = new FakeProvider([
      FakeProvider.text("Building it all now. Starting with the backend models."),
      FakeProvider.text("Let me write the files."),
      FakeProvider.toolCall("c1", "bash", { command: "echo done" }),
      FakeProvider.text("Finished."),
    ]);
    const h = await makeHarness(provider);
    const result = await h.loop.runTurn(alice, "lets build this");
    expect(result.autoContinues).toBe(2);
    expect(result.toolRounds).toBe(1);
    expect(result.text).toBe("Finished.");
    // Each nudge is on the ledger, so the intervention is auditable.
    const nudges = h.ledger.events(h.sessionId).filter((e) => e.kind === "message.system");
    expect(nudges).toHaveLength(2);
  });

  test("respects the budget instead of looping forever", async () => {
    const provider = new FakeProvider([
      FakeProvider.text("Let me start."),
      FakeProvider.text("Let me start."),
      FakeProvider.text("Let me start."),
      FakeProvider.text("Let me start."),
    ]);
    const h = await makeHarness(provider);
    const result = await h.loop.runTurn(alice, "go");
    expect(result.autoContinues).toBe(2);
    expect(result.toolRounds).toBe(0);
  });
});
