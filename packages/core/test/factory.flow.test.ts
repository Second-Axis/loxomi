import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  FactoryRuntime,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  loadFactory,
} from "../src";

const root = join(import.meta.dir, "./fixtures/lead-team");

// Simulate independent model tool calls through the real agent loop. No native
// sessions, paid calls, checkout writes or external services are needed.
test("two leads negotiate a contract, a new worker reads the guide and reports through its lead", async () => {
  const r = new FactoryRuntime(loadFactory(root), ":memory:");
  const ledger = new Ledger(":memory:");
  const sessions = new Map<string, string>();
  let sequence = 0;
  function session(id: string) {
    if (!sessions.has(id)) sessions.set(id, ledger.createSession());
    return sessions.get(id)!;
  }
  const tool = (name: string, input: object) =>
    FakeProvider.toolCall(String(++sequence), "factory_" + name, { ...input, _intent: "Work on replay handling" });
  const send = (to: string, kind: string, text: string) =>
    tool("send", { to, kind, text, request: "item-" + sequence });
  const update = (task: number, state: string, text: string) => tool("update", { task, state, text });
  async function run(id: string, ...calls: ReturnType<typeof tool>[]) {
    const sessionId = session(id);
    const { roleInstructions, tools, turnPolicy } = r.bind(id, sessionId);
    const provider = new FakeProvider([...calls, FakeProvider.text("done")]);
    const loop = new AgentLoop({
      ledger,
      sessionId,
      provider,
      roleInstructions,
      turnPolicy,
      tools,
      agent: { kind: "agent", id },
      broker: new CapabilityBroker(),
      workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(root)),
    });
    if (id === "orchestrator") {
      await loop.runTurn({ kind: "user", id: "owner" }, "Prevent repeated notifications from losing a draft.");
    } else {
      const delivered = await r.deliverNext(id, async (event) => {
        await loop.runTurn({ kind: "agent", id: event.sender, agentId: session(event.sender) }, event.text);
      });
      expect(delivered).toBe(true);
    }
    const errors = ledger
      .events(sessionId)
      .filter((event) => event.kind === "tool.result" && (event.payload as { isError: boolean }).isError);
    expect(errors).toEqual([]);
    return provider.requests.at(-1)!;
  }
  try {
    await run(
      "orchestrator",
      send("frontend-lead", "assign", "Keep a draft intact during repeated notifications"),
      send("backend-lead", "assign", "Establish event identity"),
    );
    const front = r.openTasks("frontend-lead")[0]!.id;
    const back = r.openTasks("backend-lead")[0]!.id;
    await run(
      "backend-lead",
      update(back, "accepted", "Checking producer"),
      send("frontend-lead", "message", "eventId is stable on replay"),
      update(back, "completed", "Producer contract verified"),
    );
    const view = await run(
      "frontend-lead",
      tool("inbox", {}),
      update(front, "accepted", "Own integration"),
      tool("spawn", { id: "draft-editor", name: "Editor", instructions: "Own draft preservation" }),
      send("draft-editor", "assign", "Apply design-guide.md and test replay"),
    );
    expect(JSON.stringify(view.messages)).toContain("eventId is stable");
    const sub = r.openTasks("draft-editor")[0]!.id;
    const worker = await run(
      "draft-editor",
      update(sub, "accepted", "Testing"),
      tool("file", { name: "design-guide.md" }),
      tool("skill", { name: "apply-design-guide" }),
      update(sub, "completed", "Draft preserved in fixture"),
    );
    expect(JSON.stringify(worker.messages)).toContain("Keep unfinished input");
    expect(worker.system).toContain("Own draft preservation");
    expect(r.inbox("frontend-lead").events.at(-1)!.sender).toBe("draft-editor");
    expect(r.inbox("orchestrator").events.some((e) => e.sender === "draft-editor")).toBe(false);
    await run("frontend-lead", update(front, "completed", "Checked the combined interaction"));
    expect(
      r
        .inbox("orchestrator")
        .events.filter((e) => e.kind === "completed")
        .map((e) => e.sender),
    ).toEqual(["backend-lead", "frontend-lead"]);
    expect(r.openTasks("orchestrator")).toEqual([]);
    expect(new Set(sessions.values()).size).toBe(4);
  } finally {
    r.close();
  }
});
