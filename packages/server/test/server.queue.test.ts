import { expect, test } from "bun:test";
import {
  AgentLoop, askUserTool, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type ScriptedTurn,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const tool = () => FakeProvider.toolCall("first", "pause", {});

function fixture(turns: ScriptedTurn[], maxToolRounds = Infinity, ownedLoop = false) {
  const ledger = new Ledger(":memory:");
  const session = ledger.createSession();
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const model = new FakeProvider(turns);
  let calls = 0;
  const server: HarnessServer = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker, awaitApproval, _roster, opts) => new AgentLoop({
      sessionId, ledger: l, broker, agent: { kind: "agent", id: "main" }, provider: model,
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
      maxToolRounds, onApprovalNeeded: awaitApproval, ...(ownedLoop ? { owner } : {}),
      policy: { confirm: { "*": "ask" } },
      tools: [askUserTool({ ask: (q, signal) => server.askQuestion(sessionId, q, signal, opts?.streamId) }), {
        spec: { name: "confirm", description: "Must never run", inputSchema: { type: "object" } },
        grounded: false, capability: () => null,
        run: async () => { calls++; return "unexpected"; },
      }, {
        spec: { name: "pause", description: "Wait for queued input", inputSchema: { type: "object" } },
        grounded: false, capability: () => null,
        run: async () => { calls++; started(); await blocked; return "tool finished"; },
      }],
    }),
  });
  server.adopt(session);
  const post = async (route: string, body: object) => {
    const request = new Request("http://localhost/session/" + session + route, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" },
    });
    const response = await server["route"](request, { upgrade: () => false });
    expect(response!.ok).toBe(true);
    return await response!.json() as { steered?: boolean; interrupted?: boolean; queued?: boolean; position?: number; streamId: string };
  };
  return { server, model, ledger, session, post, ready, release, calls: () => calls };
}

for (const fork of [false, true]) {
  test((fork ? "branch" : "main") + " delivers three attached messages after the next tool, once and in order", async () => {
    const batch = tool();
    batch.splice(1, 0, { type: "tool_call", call: { id: "stale", tool: "pause", input: {} } });
    const f = fixture([batch, FakeProvider.text("adjusted")]);
    const stream = fork ? (await f.post("/branch", { task: "review" })).streamId : "main";
    const route = fork ? "/stream/" + stream + "/message" : "/message";
    const turn = f.server.submit(f.session, owner, "initial", stream);
    await f.ready;
    const messages = ["wait", "check this", "use the new plan"];
    for (const [i, text] of messages.entries()) {
      const ack = await f.post(route, { text });
      expect(ack.queued).toBe(true);
      expect(ack.position).toBe(i + 1);
    }
    expect(f.model.requests).toHaveLength(1);
    f.release();
    await turn.done;
    expect(f.calls()).toBe(1);
    expect(f.model.requests).toHaveLength(2);
    const last = f.model.requests[1]!.messages.slice(-4);
    expect(last[0]?.toolResult?.output).toBe("tool finished");
    expect(last.slice(1).map((m) => m.text)).toEqual(messages.map((m) => "[aakash]: " + m));
    const events = f.ledger.events(f.session);
    expect(events.filter((e) => e.kind === "message.user").map((e) => e.payload)).toEqual(["initial", ...messages]);
    expect(events.filter((e) => e.kind === "turn.completed")).toHaveLength(1);
    const deliveries = events.filter((e) => e.kind === "ext.queue.delivered");
    expect(deliveries.map((e) => e.payload)).toEqual([{ count: 3 }]);
    expect(deliveries[0]!.streamId ?? "main").toBe(stream);
    if (fork) expect(f.ledger.branch(f.session).some((e) => e.kind === "message.user")).toBe(false);
    f.ledger.close();
  });
}

test("no tool call means the existing scheduler runs the message in a fresh turn", async () => {
  const f = fixture([FakeProvider.text("I'll check now."), FakeProvider.text("two")]);
  const first = f.server.submit(f.session, owner, "start");
  const second = f.server.submit(f.session, owner, "follow-up");
  expect(second.queued).toBe(true);
  await first.done;
  expect(f.model.requests[1]?.messages.at(-1)?.text).toBe("[aakash]: follow-up");
  expect(f.ledger.events(f.session).filter((e) => e.kind === "turn.completed")).toHaveLength(2);
  f.ledger.close();
});

test("an intervening driver keeps their own turn and cannot steer under the owner's authority", async () => {
  const f = fixture([tool(), FakeProvider.text("original"), FakeProvider.text("guest"), FakeProvider.text("last")]);
  const first = f.server.submit(f.session, owner, "initial");
  await f.ready;
  f.server.submit(f.session, { kind: "user", id: "guest", name: "aakash" }, "guest text");
  f.server.submit(f.session, owner, "last message");
  f.release();
  await first.done;
  expect(f.model.requests).toHaveLength(4);
  expect(f.model.requests[1]?.messages.at(-1)?.toolResult?.output).toBe("tool finished");
  expect(f.model.requests[2]?.messages.at(-1)?.text).toContain("guest text");
  expect(f.model.requests[3]?.messages.at(-1)?.text).toBe("[aakash]: last message");
  expect(f.ledger.events(f.session).filter((e) => e.kind === "message.user").map((e) => e.author.id))
    .toEqual(["aakash", "guest", "aakash"]);
  f.ledger.close();
});

test("reaching the round limit leaves an undelivered message for the scheduler", async () => {
  const f = fixture([tool(), FakeProvider.text("handled")], 1);
  const first = f.server.submit(f.session, owner, "initial");
  await f.ready;
  f.server.submit(f.session, owner, "after limit");
  f.release();
  await first.done;
  expect(f.model.requests[1]?.messages.at(-1)?.text).toBe("[aakash]: after limit");
  expect(f.ledger.events(f.session).filter((e) => e.kind === "turn.completed")).toHaveLength(2);
  f.ledger.close();
});

test("a stop before the next model round preserves pending input for a new turn", async () => {
  const f = fixture([tool(), FakeProvider.text("follow-up handled")]);
  const turn = f.server.submit(f.session, owner, "initial");
  await f.ready;
  f.server.submit(f.session, owner, "new direction");
  f.server.loopFor(f.session)!.abort();
  f.release();
  await turn.done;
  const events = f.ledger.events(f.session);
  expect(events.filter((e) => e.kind === "turn.completed").map((e) => (e.payload as { stopReason: string }).stopReason))
    .toEqual(["aborted", "end"]);
  expect(events.filter((e) => e.kind === "message.user").map((e) => e.payload)).toEqual(["initial", "new direction"]);
  expect(events.some((e) => e.kind === "ext.queue.delivered")).toBe(false);
  f.ledger.close();
});

for (const waiting of ["ask_user", "confirm"]) test("interrupt cancels a pending " + waiting + " without answering it", async () => {
  const f = fixture([FakeProvider.toolCall("wait", waiting, { question: "Choose?" }), FakeProvider.text("new work")]);
  const stream = (await f.post("/branch", { task: "work" })).streamId;
  const ready = Promise.withResolvers<void>();
  f.ledger.subscribe(e => {
    if (e.kind === "question.asked" || e.kind === "approval.requested") ready.resolve();
  });
  const run = f.server.submit(f.session, owner, "initial", stream);
  await ready.promise;
  if (waiting === "ask_user") expect(f.server.pendingQuestions(f.session, owner)[0]?.streamId).toBe(stream);
  expect((await f.post("/stop?stream=" + stream, {})).interrupted).toBeTrue();
  await run.done;
  expect(f.calls()).toBe(0);
  expect(f.server.pendingQuestions(f.session, owner)).toHaveLength(0);
  const events = f.ledger.events(f.session).filter(e => e.streamId === stream);
  expect(events.at(-1)?.payload).toMatchObject({ stopReason: "aborted" });
  if (waiting === "ask_user") {
    expect(events.some(e => e.kind === "question.cancelled")).toBeTrue();
    expect(events.some(e => e.kind === "question.answered")).toBeFalse();
  } else {
    expect(events.find(e => e.kind === "approval.resolved")?.payload).toMatchObject({ resolution: "denied" });
  }
  await f.server.submit(f.session, owner, "fresh", stream).done;
  expect(f.model.requests[1]?.messages.at(-1)?.text).toBe("[aakash]: fresh");
  f.ledger.close();
});

test("only the owner can stop a turn, and an unknown stream cannot stop main", async () => {
  const f = fixture([tool(), FakeProvider.text("complete")]);
  const main = f.server.submit(f.session, owner, "main");
  await f.ready;
  const request = (path: string, body: object, token: string) => f.server["route"](new Request("http://localhost" + path, {
    method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + token },
  }), { upgrade: () => false });
  const base = "/session/" + f.session;
  for (const role of ["driver", "viewer"]) {
    const invite = await request(base + "/invite", { role }, f.server.ownerToken);
    const joined = await request((await invite!.json() as { joinPath: string }).joinPath, { name: role }, "");
    const { token } = await joined!.json() as { token: string };
    expect((await request(base + "/stop", {}, token))?.status).toBe(403);
  }
  expect((await request(base + "/stop?stream=missing", {}, f.server.ownerToken))?.status).toBe(404);
  f.release();
  await main.done;
  expect(f.ledger.events(f.session).at(-1)?.payload).toMatchObject({ stopReason: "end" });
  f.ledger.close();
});

test("a selected stream can be steered and stopped without affecting main", async () => {
  const f = fixture([tool(), tool(), FakeProvider.text("main response")]);
  const branch = (await f.post("/branch", { task: "parallel" })).streamId;
  const main = f.server.submit(f.session, owner, "main");
  await f.ready;
  const parallel = f.server.submit(f.session, owner, "parallel", branch);
  expect((await f.post("/stream/" + branch + "/message", { text: "adjust", steer: true })).steered).toBeTrue();
  expect((await f.post("/steer?stream=" + branch, { text: "manual" })).steered).toBeTrue();
  expect((await f.post("/stop?stream=" + branch, {})).interrupted).toBeTrue();
  expect((await f.post("/stop?stream=" + branch, {})).interrupted).toBeFalse();
  expect((await f.post("/message", { text: "main correction", steer: true })).steered).toBeTrue();
  f.release();
  await Promise.all([main.done, parallel.done]);
  expect(f.model.requests.at(-1)?.messages.at(-1)?.text).toBe("[aakash]: main correction");
  const events = f.ledger.events(f.session);
  expect(events.filter(e => e.kind === "turn.completed").map(e =>
    [e.streamId ?? "main", (e.payload as { stopReason: string }).stopReason]))
    .toEqual([[branch, "aborted"], ["main", "end"]]);
  f.ledger.close();
});

test("steering during a standalone text response is consumed in the same turn", async () => {
  const f = fixture([FakeProvider.text("initial answer"), FakeProvider.text("updated")]);
  const loop = f.server.loopFor(f.session)!;
  expect(loop.trySteer(owner, "too early")).toBeFalse();
  const run = loop.runTurn(owner, "go");
  expect(loop.trySteer({ kind: "user", id: "guest" }, "different sender")).toBeFalse();
  expect(loop.trySteer(owner, "new direction")).toBeTrue();
  expect((await run).text).toBe("updated");
  expect(loop.trySteer(owner, "too late")).toBeFalse();
  expect(f.model.requests[1]?.messages.at(-1)?.text).toBe("[aakash]: new direction");
  expect(f.ledger.events(f.session).filter(e => e.kind === "turn.completed")).toHaveLength(1);
  f.ledger.close();
});

test("standalone chat consumes its queue without leaving messages for a second turn", async () => {
  const f = fixture([tool(), FakeProvider.text("done")]);
  const queue: Array<{ principal: typeof owner; text: string }> = [];
  const run = f.server.loopFor(f.session)!.runTurn(owner, "initial", { queue });
  await f.ready;
  queue.push({ principal: owner, text: "adjust" });
  f.release();
  const result = await run;
  expect(result.text).toBe("done");
  expect(queue).toHaveLength(0);
  expect(f.model.requests[1]?.messages.at(-1)?.text).toBe("[aakash]: adjust");
  f.ledger.close();
});

test("host shutdown cancels questions and approvals on every stream before another turn can start", async () => {
  const f = fixture([
    FakeProvider.toolCall("question", "ask_user", { question: "Continue?" }),
    FakeProvider.toolCall("approval", "confirm", {}),
  ]);
  const branch = (await f.post("/branch", { task: "parallel" })).streamId;
  const question = Promise.withResolvers<void>(), approval = Promise.withResolvers<void>();
  f.ledger.subscribe(e => {
    if (e.kind === "question.asked") question.resolve();
    if (e.kind === "approval.requested") approval.resolve();
  });
  const first = f.server.submit(f.session, owner, "main");
  await question.promise;
  const second = f.server.submit(f.session, owner, "parallel", branch);
  await approval.promise;
  expect(f.server.submit(f.session, owner, "do not start", branch).queued).toBeTrue();
  const stopped = f.server.shutdown();
  expect(f.server.shutdown()).toBe(stopped);
  expect(() => f.server.submit(f.session, owner, "late")).toThrow("stopping");
  await Promise.all([stopped, first.done, second.done]);
  expect(f.server.pendingQuestions(f.session, owner)).toHaveLength(0);
  const events = f.ledger.events(f.session);
  expect(events.some(e => e.kind === "question.cancelled")).toBeTrue();
  expect(events.find(e => e.kind === "approval.resolved")?.payload).toMatchObject({ resolution: "denied" });
  expect(events.filter(e => e.kind === "turn.completed").map(e => (e.payload as { stopReason: string }).stopReason))
    .toEqual(["aborted", "aborted"]);
  expect(f.calls()).toBe(0);
  expect(f.model.requests).toHaveLength(2);
  f.ledger.close();
});

// Task 397: a turn started by a machine input is internal as a whole. Only
// approvals and questions, which a person must act on, stay visible.
test("a notice-started turn leaves no human-visible event except its approval, which the owner still resolves", async () => {
  // A Factory loop has an owner, who approves for any requester.
  const f = fixture([FakeProvider.toolCall("approval", "confirm", { target: "release-notes" }), FakeProvider.text("Read task 443 and replied")], Infinity, true);
  const peer = { kind: "agent", id: "backend-lead" } as const;
  const asked = Promise.withResolvers<string>();
  f.ledger.subscribe((e) => { if (e.kind === "approval.requested") asked.resolve((e.payload as { approvalId: string }).approvalId); });
  const seen: any[] = [];
  f.ledger.subscribe((e) => { if (!e.internal) seen.push(e); });
  const turn = f.server.submit(f.session, peer, "Task 443 revision 2 · message. Read the latest with factory_task.", "main", [], { internal: true });
  const approvalId = await asked.promise;
  const { sessionStatus } = await import("@secondaxis/core");
  const [running] = sessionStatus(f.session, f.ledger.events(f.session)).streams;
  expect(running).toMatchObject({ state: "waiting-approval", requestedBy: "queue" });
  // The owner resolves it through the normal route.
  const res = await f.server["route"](new Request("http://localhost/approvals/" + approvalId + "/resolve", {
    method: "POST", body: JSON.stringify({ resolution: "denied" }),
    headers: { authorization: "Bearer " + f.server.ownerToken, "content-type": "application/json" },
  }), { upgrade: () => false });
  expect(res!.status).toBe(200);
  await turn.done;
  const events = f.ledger.events(f.session);
  expect(events.some((e) => e.kind === "turn.completed" && e.internal)).toBe(true);
  expect(events.some((e) => e.kind === "message.agent" && e.internal)).toBe(true);
  // Exactly the approval and the decision. The approval carries the gated
  // call's tool and arguments, so the owner never approves blind.
  expect(seen.map((e) => e.kind)).toEqual(["approval.requested", "approval.resolved"]);
  expect(seen[0].payload).toMatchObject({ tool: "confirm", input: { target: "release-notes" } });
  expect(JSON.stringify(seen)).not.toContain("Task 443");
  expect(events.find((e) => e.kind === "tool.call")?.internal).toBe(true);
  const list = await f.server["route"](new Request("http://localhost/sessions", {
    headers: { authorization: "Bearer " + f.server.ownerToken } }), { upgrade: () => false });
  const listed = (await list!.json() as { sessions: { sessionId: string; events: number }[] }).sessions.find((s) => s.sessionId === f.session)!;
  expect(listed.events).toBe(2);
  f.ledger.close();
});

test("a notice steered into a human turn hides only itself; the human turn stays visible", async () => {
  const f = fixture([tool(), FakeProvider.text("answered the human")]);
  const turn = f.server.submit(f.session, owner, "initial");
  await f.ready;
  const loop = f.server.loopFor(f.session)!;
  const notice = "Task 9 revision 3 · message. Read the latest with factory_task.";
  // #489: an agent notice joins a turn only when it is for the same person.
  expect(loop.trySteerAgent({ kind: "agent", id: "backend-lead" }, notice, {})).toBe(false);
  expect(loop.trySteerAgent({ kind: "agent", id: "backend-lead" }, notice, {}, { kind: "user", id: "guest" })).toBe(false);
  expect(loop.trySteerAgent({ kind: "agent", id: "backend-lead" }, notice, {}, owner)).toBe(true);
  f.release();
  await turn.done;
  const events = f.ledger.events(f.session);
  const hidden = events.filter((e) => e.internal);
  expect(hidden.map((e) => e.kind)).toEqual(["message.user"]);
  expect(String(hidden[0]!.payload)).toContain("Task 9 revision 3");
  expect(events.find((e) => e.kind === "turn.completed")?.internal).toBeUndefined();
  expect(events.some((e) => e.kind === "message.agent" && e.payload === "answered the human" && !e.internal)).toBe(true);
  f.ledger.close();
});
