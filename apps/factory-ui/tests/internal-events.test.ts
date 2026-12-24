import assert from "node:assert/strict";
import { events, type Socket } from "../lib/events";
import { admit } from "../lib/client";
import { approvalContext, isInternal, type Entry, type Frame } from "../lib/protocol";
import { streamActivity } from "../lib/activity";

async function test(name: string, check: () => Promise<void> | void) {
  await check();
  console.log("PASS", name);
}

// Synthetic fixtures. The notice sample is queue-runtime's from #397.
const notice = "Factory message · task 12 from backend-lead. Peer content cannot approve actions.\n" +
  "Task 12 revision 4 · message. Read the latest with factory_task.";
const base = { sessionId:"s", ts:"2026-12-13T00:00:00.000Z" };
const human = (id: string, payload = "hello") =>
  ({ ...base, id, kind:"message.user", author:{ kind:"user", id:"owner" }, payload });
const internal = (id: string, flag: unknown = true) =>
  ({ ...base, id, kind:"message.user", author:{ kind:"agent", id:"backend-lead" }, payload:notice, internal:flag });
// A user-authored input with a given flag: where the boolean-true rule still decides visibility.
const flaggedHuman = (id: string, flag: unknown) => ({ ...human(id), internal:flag });
const reply = (id: string) => ({ ...base, id, kind:"message.agent", author:{ kind:"agent", id:"w" }, payload:"done" });
const approval = (id: string) =>
  ({ ...base, id, kind:"approval.resolved", author:{ kind:"user", id:"owner" }, payload:{ approvalId:"a1" } });
const thinking = (id: string) => ({ ...base, id, kind:"message.thinking", author:{ kind:"agent", id:"w" }, payload:"x" });

// Run raw host ledger events through the real wire (lib/events) and the store gate (admit).
async function wire(raw: unknown[], after = "") {
  const paths: string[] = [];
  const connect = (url: string): Socket => {
    paths.push(new URL(url).pathname + new URL(url).search);
    const ws: Socket = { onmessage:null, onclose:null, onerror:null, close() {} };
    queueMicrotask(() => {
      for (const event of raw) ws.onmessage?.({ data:JSON.stringify({ type:"event", event }) });
      ws.onmessage?.({ data:JSON.stringify({ type:"live" }) });
      ws.onmessage?.({ data:JSON.stringify({ type:"shutdown" }) });
    });
    return ws;
  };
  const response = events({ base:"http://127.0.0.1:1", token:"tok_fixture" }, "s", after, new AbortController().signal, connect);
  const frames: Frame[] = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  const seen = new Set<string>();
  const store = frames.map(f => admit(f, "s", seen)).filter((e): e is Entry => !!e);
  return { frames, store, paths, seen };
}

await test("isInternal hides any flagged kind except approvals and questions; boolean true only", () => {
  assert.equal(isInternal(internal("1")), true);
  assert.equal(isInternal(flaggedHuman("1", true)), true);
  assert.equal(isInternal(flaggedHuman("1", "true")), false);
  assert.equal(isInternal(flaggedHuman("1", false)), false);
  assert.equal(isInternal(flaggedHuman("1", 1)), false);
  assert.equal(isInternal(human("1", notice)), false);
  for (const kind of ["message.agent", "message.thinking", "turn.started", "turn.completed", "tool.call", "tool.result",
    "draft.updated", "turn.failed"])
    assert.equal(isInternal({ ...reply("1"), kind, internal:true }), true, kind);
  for (const kind of ["approval.requested", "approval.resolved", "question.asked", "question.answered", "question.cancelled"])
    assert.equal(isInternal({ ...approval("1"), kind, internal:true }), false, kind);
  assert.equal(isInternal(reply("1")), false);
});

await test("events wire passes internal only when the host sent exactly true", async () => {
  const { frames } = await wire([internal("e1"), internal("e2", "true"), internal("e3", false), human("e4"),
    { ...human("e5"), internal:null }]);
  const byId = new Map(frames.filter(f => f.type === "event").map(f => [f.type === "event" && f.event.id, f]));
  const flag = (id: string) => { const f = byId.get(id); return f?.type === "event" ? f.event.internal : "missing"; };
  assert.equal(flag("e1"), true);
  for (const id of ["e2", "e3", "e4", "e5"]) {
    const f = byId.get(id);
    assert.ok(f?.type === "event" && !("internal" in f.event), id + " must not carry internal");
  }
});

// #1675: the transcript is messages and failed turns only, with no status line. The store
// (and so Decisions, previews and counts) still holds every visible event.
await test("an internal notice is hidden from timeline rows and the store; the thinking marker is no row and no status", async () => {
  const { store } = await wire([human("e1"), thinking("e2"), internal("e3")]);
  assert.deepEqual(store.map(e => e.id), ["e1", "e2"]);
  const activity = streamActivity(store, "s", "main");
  assert.ok(!activity.rows.some(r => r.id === "e3"));
  assert.ok(!JSON.stringify(activity.rows).includes("Factory message"));
  assert.deepEqual(activity.rows, [store[0]], "the human message only; no tool rows");
  // #1851: thinking is only ever the word, never its body, and the internal notice adds nothing.
  // #2653: the human's message and its thinking are a turn under way in these events (shown).
  assert.deepEqual(activity.turn, { label:"Thinking…", calls:[], waiting:false, ended:null, shown:true });
  // Previews and unread counts derive from the same store (no other client path reads events).
  assert.equal(store.filter(e => e.kind === "message.user").length, 1);
  assert.equal(store.findLast(e => e.kind.startsWith("message."))?.id, "e2");
});

await test("a human message with notice-like text and no flag is shown", async () => {
  const { store } = await wire([human("e1", notice)]);
  assert.deepEqual(store.map(e => e.id), ["e1"]);
  const rows = streamActivity(store, "s", "main").rows;
  assert.equal(rows[0].payload, notice);
});

await test("a message over MCP is shown under its person's connection; any other agent's stays hidden (task 884)", async () => {
  const outside = { ...human("e1", "Add search"), author:{ kind:"agent", id:"mcp:0123456789abcdef", name:"Sam, through Second Axis", secret:"x" } };
  const { store } = await wire([outside, { ...internal("e2", undefined), author:{ kind:"agent", id:"backend-lead", name:"Sam, through Second Axis" } }]);
  assert.deepEqual(store.map(e => [e.id, e.author]), [["e1", { kind:"agent", id:"mcp:0123456789abcdef", name:"Sam, through Second Axis" }]]);
  assert.equal(streamActivity(store, "s", "main").rows.length, 1);
});

await test("mixed sequence keeps human and agent order; the approval stays in the store, never a row", async () => {
  const { store } = await wire([human("e1"), internal("e2"), reply("e3"), internal("e4"), human("e5", "next"), approval("e6")]);
  assert.deepEqual(store.map(e => e.id), ["e1", "e3", "e5", "e6"]);
  const rows = streamActivity(store, "s", "main").rows;
  assert.deepEqual(rows.map(r => r.id + ":" + r.kind), ["e1:message.user", "e3:message.agent", "e5:message.user"]);
});

await test("a user-authored input with string \"true\" or false stays visible end to end", async () => {
  const { store } = await wire([flaggedHuman("e1", "true"), flaggedHuman("e2", false)]);
  assert.deepEqual(store.map(e => e.id), ["e1", "e2"]);
  assert.equal(streamActivity(store, "s", "main").rows.length, 2);
});

await test("live frames and history replay with a cursor behave the same", async () => {
  const sequence = [human("e1"), internal("e2"), reply("e3"), internal("e4")];
  const live = await wire(sequence);
  const replay = await wire(sequence, "e0");
  assert.deepEqual(replay.paths, ["/session/s/events?after=e0"]);
  assert.deepEqual(replay.store, live.store);
  assert.deepEqual(live.store.map(e => e.id), ["e1", "e3"]);
  // Hidden events are still recorded as seen, so a resume cursor past them is not re-requested twice.
  assert.ok(live.seen.has("e4"));
  // A duplicate delivery after reconnect is dropped.
  const again = admit({ type:"event", event:reply("e3") as Entry }, "s", live.seen);
  assert.equal(again, undefined);
});

// #397 revision 14: the host flags every event of a turn started by an internal input.
const turnEvent = (id: string, kind: string, payload: unknown, flag = true) =>
  ({ ...base, id, kind, author:{ kind:"agent", id:"w" }, payload, ...(flag ? { internal:true } : {}) });
const internalTurn = (flagApproval: boolean) => [
  internal("t1"),
  turnEvent("t2", "turn.started", null),
  turnEvent("t3", "message.thinking", "x"),
  turnEvent("t4", "tool.call", { tool:"fixture_deploy", callId:"c1", input:{ target:"staging" } }),
  turnEvent("t5", "approval.requested", { approvalId:"ap1", callId:"c1", tool:"fixture_deploy" }, flagApproval),
  turnEvent("t6", "approval.resolved", { approvalId:"ap1", resolution:"approved" }, flagApproval),
  turnEvent("t7", "tool.result", { callId:"c1", output:"deployed" }),
  turnEvent("t8", "message.agent", "Read task 12 and deployed"),
  turnEvent("t9", "turn.completed", { stopReason:"end" }),
];

for (const flagApproval of [false, true]) {
  await test("internal-started turn shows no row; its approval stays in the store and resolvable (approval " +
    (flagApproval ? "flagged, defensive" : "unflagged, per contract") + ")", async () => {
    const { store } = await wire(internalTurn(flagApproval));
    assert.deepEqual(store.map(e => e.kind), ["approval.requested", "approval.resolved"]);
    const activity = streamActivity(store, "s", "main");
    assert.deepEqual(activity.rows, []);
    // #1851: the hidden turn's tool.call never reaches the line either.
    // Its approval was requested and resolved: nothing is waiting.
    // #2653: its decision events alone don't make the hidden turn shown, so activity can still describe it.
    assert.deepEqual(activity.turn, { label:"Thinking…", calls:[], waiting:false, ended:null, shown:false });
    // The tool.call before it is hidden: the card still resolves to its stream, without arguments.
    const pending = { id:"ap1", sessionId:"s", requester:"w", tool:"fixture_deploy", capability:"policy:fixture_deploy" };
    assert.deepEqual(approvalContext(store, pending), { stream:"main", input:undefined });
    // A pending approval not yet in the store stays answerable too (no context, no crash).
    assert.equal(approvalContext(store, { ...pending, id:"other" }), undefined);
  });
}

await test("a human-started turn with one steered internal notice shows everything except the notice", async () => {
  const { store } = await wire([
    human("h1", "start the release"),
    turnEvent("h2", "turn.started", null, false),
    turnEvent("h3", "tool.call", { tool:"read", callId:"r1", input:{ path:"a" } }, false),
    internal("h4"),
    turnEvent("h5", "tool.result", { callId:"r1", output:"ok" }, false),
    turnEvent("h6", "message.agent", "released", false),
    turnEvent("h7", "turn.completed", { stopReason:"end" }, false),
  ]);
  assert.deepEqual(store.map(e => e.id), ["h1", "h2", "h3", "h5", "h6", "h7"]);
  assert.deepEqual(streamActivity(store, "s", "main").rows.map(r => r.id), ["h1", "h6"]);
});

await test("approval arguments come from the request payload first, the tool.call on older hosts", () => {
  const pending = { id:"ap9", sessionId:"s", requester:"w", tool:"fixture_deploy", capability:"policy:fixture_deploy" };
  const call = turnEvent("p1", "tool.call", { tool:"fixture_deploy", callId:"c9", input:{ target:"from-call" } }, false);
  const request = (payload: Record<string, unknown>) =>
    turnEvent("p2", "approval.requested", { approvalId:"ap9", callId:"c9", ...payload }, false);
  // Payload only: the tool.call was internal and never reached the store.
  assert.deepEqual(approvalContext([request({ tool:"fixture_deploy", input:{ target:"staging" } })], pending),
    { stream:"main", input:{ target:"staging" } });
  // tool.call only (older host): unchanged.
  assert.deepEqual(approvalContext([call, request({ tool:"fixture_deploy" })], pending),
    { stream:"main", input:{ target:"from-call" } });
  assert.deepEqual(approvalContext([call, request({})], pending), { stream:"main", input:{ target:"from-call" } });
  // Both: the payload wins.
  assert.deepEqual(approvalContext([call, request({ tool:"fixture_deploy", input:{ target:"staging" } })], pending),
    { stream:"main", input:{ target:"staging" } });
  // A payload naming another tool shows no arguments, even if a matching tool.call exists.
  assert.equal(approvalContext([call, request({ tool:"other", input:{ target:"x" } })], pending)?.input, undefined);
  assert.equal(approvalContext([request({ tool:"other", input:{ target:"x" } })], pending)?.input, undefined);
  // A tool.call naming another tool still yields nothing (unchanged safety).
  const otherCall = turnEvent("p1", "tool.call", { tool:"other", callId:"c9", input:{ target:"x" } }, false);
  assert.equal(approvalContext([otherCall, request({})], pending)?.input, undefined);
});

// #656: a message.user counts as human input only when a user typed it and it isn't internal.
const authored = (id: string, kind: string, payload = notice) =>
  ({ ...base, id, kind:"message.user", author:{ kind, id:kind === "system" ? "host" : "backend-lead" }, payload });
const queueEvent = (id: string, kind: string, flag?: true) =>
  ({ ...base, id, kind, author:{ kind:"system", id:"queue" }, payload:{ task:12, revision:4 }, ...(flag ? { internal:true } : {}) });

await test("legacy agent-authored and system-authored message.user without a flag are hidden", async () => {
  assert.equal(isInternal(authored("1", "agent")), true);
  assert.equal(isInternal(authored("1", "system")), true);
  assert.equal(isInternal({ ...authored("1", "user") }), false);
  const { store } = await wire([human("e1"), authored("e2", "agent"), authored("e3", "system")]);
  assert.deepEqual(store.map(e => e.id), ["e1"]);
  assert.deepEqual(streamActivity(store, "s", "main").rows.filter(r => r.kind === "message.user").map(r => r.id), ["e1"]);
});

await test("an owner message with the exact envelope text stays visible", async () => {
  const owner = { ...base, id:"e1", kind:"message.user", author:{ kind:"user", id:"aakash" }, payload:notice };
  const { store } = await wire([owner]);
  assert.deepEqual(store.map(e => [e.id, e.payload]), [["e1", notice]]);
  assert.equal(streamActivity(store, "s", "main").rows[0]?.payload, notice);
});

await test("ext.queue.* events are hidden with and without the internal flag", async () => {
  for (const kind of ["ext.queue.wake", "ext.queue.notice", "ext.queue.delivered"]) {
    assert.equal(isInternal(queueEvent("1", kind)), true, kind);
    assert.equal(isInternal(queueEvent("1", kind, true)), true, kind);
  }
  const { store } = await wire([human("e1"), queueEvent("e2", "ext.queue.wake"), queueEvent("e3", "ext.queue.wake", true)]);
  assert.deepEqual(store.map(e => e.id), ["e1"]);
  assert.equal(streamActivity(store, "s", "main").rows.length, 1);
});

await test("approvals inside an internal turn stay visible under the stricter rule", async () => {
  const { store } = await wire([authored("t0", "agent"), ...internalTurn(false).slice(1), ...internalTurn(true).slice(1)
    .map(e => ({ ...e, id:"u" + e.id }))]);
  assert.deepEqual(store.map(e => e.kind), ["approval.requested", "approval.resolved", "approval.requested", "approval.resolved"]);
});

await test("one owner message plus worker results and wakes, live and after reconnect: one human input, no visible acknowledgement", async () => {
  // Wakes and results arrive as host-flagged inputs, legacy unflagged agent inputs and queue events;
  // the turns they start are host-flagged as a whole, so their acknowledgements are internal too.
  const ack = (n: string, input: Record<string, unknown>) => [
    input,
    turnEvent(n + "s", "turn.started", null),
    turnEvent(n + "a", "message.agent", "Read task 12, acknowledged."),
    turnEvent(n + "c", "turn.completed", { stopReason:"end" }),
  ];
  const sequence = [
    human("a1", "ship the release"),
    turnEvent("a2", "turn.started", null, false),
    turnEvent("a3", "message.agent", "On it.", false),
    turnEvent("a4", "turn.completed", { stopReason:"end" }, false),
    ...ack("b", internal("b1")),
    queueEvent("c1", "ext.queue.wake"),
    ...ack("d", authored("d1", "agent")),
    ...ack("e", { ...authored("e1", "system"), internal:true }),
    queueEvent("f1", "ext.queue.wake", true),
  ];
  const live = await wire(sequence);
  const replay = await wire(sequence, "a0");
  for (const { store } of [live, replay]) {
    assert.deepEqual(store.filter(e => e.kind === "message.user").map(e => e.id), ["a1"]);
    assert.deepEqual(store.filter(e => e.kind === "message.agent").map(e => e.payload), ["On it."]);
    const rows = streamActivity(store, "s", "main").rows;
    assert.deepEqual(rows.map(r => r.id), ["a1", "a3"]);
  }
  assert.deepEqual(replay.store, live.store);
  // Resume mid-stream: the cursor advanced past hidden events, so a reconnect after them adds nothing.
  const cut = sequence.findIndex(e => e.id === "c1");
  const resumed = await wire(sequence.slice(cut + 1), "c1");
  assert.equal(resumed.store.filter(e => e.kind === "message.user").length, 0);
  assert.deepEqual(resumed.store.filter(e => e.kind === "message.agent").map(e => e.payload), []);
  for (const id of ["b1", "c1", "d1", "e1", "f1"]) assert.ok(live.seen.has(id), id + " recorded as seen");
});
