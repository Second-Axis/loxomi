import { expect, test } from "bun:test";
import type { LedgerEvent } from "@secondaxis/core";
import { ToolActivity, agentEventRow, baseToolName } from "../src/activity";
import { width } from "../src/ui";

let n = 0;
const ev = (kind: string, payload: unknown, streamId?: string) =>
  ({ id: `e${++n}`, kind, payload, author: { kind: "agent", id: "main" }, ts: "", sessionId: "s", ...(streamId ? { streamId } : {}) }) as unknown as LedgerEvent;
const call = (tool: string, input: unknown, callId = `c${n + 1}`, streamId?: string) => ev("tool.call", { tool, input, callId }, streamId);
const ok = (callId: string, output = "ok") => ev("tool.result", { callId, output });
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

// Each call is answered before the next, as the loop runs them.
function run(a: ToolActivity, calls: Array<[string, unknown]>) {
  const printed: string[] = [];
  for (const [tool, input] of calls) {
    const c = call(tool, input);
    const id = (c.payload as { callId: string }).callId;
    printed.push(...a.handle(c, "ROW"), ...a.handle(ok(id), "RESULT"));
  }
  return printed;
}

test("nine edits and writes across four files print nothing until one accurate summary row", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  const printed = run(a, [
    ["edit", { path: "a.ts", oldText: "1", newText: "2" }],
    ["edit", { path: "a.ts", oldText: "3", newText: "4" }],
    ["edit", { path: "a.ts", oldText: "5", newText: "6" }],
    ["mcp__loxomi__edit", { path: "b.ts", oldText: "x", newText: "y" }],
    ["Edit", { file_path: "b.ts", old_string: "x", new_string: "y" }],
    ["MultiEdit", { file_path: "c.ts", edits: [{}, {}, {}] }],
    ["write", { path: "d.md", content: "hi" }],
  ]);
  expect(printed).toEqual([]);
  expect(a.live()).toBe("Edited 4 files · 9 changes");
  // Silent bookkeeping and thinking between calls do not split the run.
  expect(a.handle(ev("message.thinking", "hmm"), "thought")).toEqual([]);
  expect(a.handle(ev("ext.engine.usage", {}), null)).toEqual([]);
  const out = a.handle(ev("message.agent", "Done"), "REPLY");
  expect(out.map(plain)).toEqual(["  • Edited 4 files · 9 changes", "REPLY"]);
  expect(a.live()).toBe("");
});

test("repeated edits to one file count changes, not files, and codex patches count files and hunks", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  run(a, [["edit", { path: "src/x.ts" }], ["edit", { path: "src/x.ts" }], ["edit", { path: "src/x.ts" }]]);
  expect(a.live()).toBe("Edited src/x.ts · 3 changes");
  a.flush();
  const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n@@\n-z\n+w\n*** Add File: b.ts\n+new\n*** End Patch";
  run(a, [["apply_patch", { input: patch }]]);
  expect(a.live()).toBe("Edited 2 files · 2 changes");
  expect(baseToolName("mcp__loxomi__mcp__github__get_pr")).toBe("get_pr");
  expect(baseToolName("loxomi_bash")).toBe("bash");
});

test("a different kind of tool closes the previous run; long arguments never make their own row", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  run(a, [["read", { path: "a.ts" }], ["read", { path: "b.ts" }]]);
  const printed = run(a, [["bash", { command: "bun test " + "x".repeat(500) }], ["bash", { command: "git diff" }]]);
  expect(printed.map(plain)).toEqual(["  • Read 2 files"]);
  expect(a.live()).toBe("Ran 2 commands");
  run(a, [["mcp__slack__post_message", { channel: "x", text: "y".repeat(400) }]]);
  expect(a.live()).toBe("post message");
});

test("errors and denials print immediately and the summary counts them", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  a.handle(call("edit", { path: "a.ts" }, "e1"), "ROW");
  expect(a.handle(ok("e1"), "R")).toEqual([]);
  a.handle(call("edit", { path: "b.ts" }, "e2"), "ROW");
  const err = a.handle(ev("tool.result", { callId: "e2", output: "error: oldText not found", isError: true }), "R");
  expect(err.map(plain)).toEqual(["  ╰ × edit b.ts: error: oldText not found"]);
  a.handle(call("bash", { command: "rm -rf /" }, "e3"), "ROW");
  const denied = a.handle(ev("tool.result", { callId: "e3", output: "denied: owner declined" }), "R");
  expect(plain(denied[0]!)).toContain("bash rm -rf /: denied: owner declined");
  expect(a.flush().map(plain)).toEqual(["  • Ran rm -rf / · 1 failed"]);
});

test("approvals and questions are not delayed: the open run is flushed right before them", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  run(a, [["edit", { path: "a.ts" }]]);
  a.handle(call("bash", { command: "npm publish" }, "p1"), "ROW");
  const approval = a.handle(ev("approval.requested", { capability: "bash" }), "APPROVAL");
  expect(approval.map(plain)).toEqual(["  • Ran npm publish", "APPROVAL"]);
  run(a, [["read", { path: "z" }]]);
  expect(a.handle(ev("question.asked", { question: "?" }), "QUESTION").map(plain)).toEqual(["  • Read z", "QUESTION"]);
});

test("an interrupted turn closes the run, marks unfinished calls, and keeps the interrupt notice", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  run(a, [["edit", { path: "a.ts" }]]);
  a.handle(call("edit", { path: "b.ts" }, "late"), "ROW");
  expect(a.live()).toBe("Edited 2 files · 2 changes …");
  const out = a.handle(ev("turn.completed", { stopReason: "aborted" }), "INTERRUPTED");
  expect(out.map(plain)).toEqual(["  • Edited 2 files · 2 changes · interrupted", "INTERRUPTED"]);
  // A late result from the cancelled call is silent and opens nothing.
  expect(a.handle(ok("late"), "R")).toEqual([]);
  expect(a.live()).toBe("");
  // A normal end with nothing pending prints just the summary.
  run(a, [["read", { path: "q" }]]);
  expect(a.handle(ev("turn.completed", { stopReason: "end_turn" }), null).map(plain)).toEqual(["  • Read q"]);
});

test("narrow terminals keep every row on one line", () => {
  const a = new ToolActivity({ full: false, cols: () => 24 });
  run(a, [["edit", { path: "packages/cli/src/a-very-long-file-name.ts" }], ["edit", { path: "b.ts" }]]);
  expect(width(a.live())).toBeLessThanOrEqual(24);
  const [row] = a.flush();
  expect(width(row!)).toBeLessThanOrEqual(24);
});

test("streams are grouped separately, and full mode keeps one row per event", () => {
  const a = new ToolActivity({ full: false, cols: () => 120 });
  a.handle(call("edit", { path: "a" }, "m1"), "ROW");
  a.handle(call("read", { path: "b" }, "s1", "side"), "ROW");
  expect(a.live()).toBe("Edited a · 1 change …");
  expect(a.live("side")).toBe("Read b …");
  const full = new ToolActivity({ full: true });
  expect(full.handle(call("edit", { path: "a" }), "CALL")).toEqual(["CALL"]);
  expect(full.handle(ok("x"), "RESULT")).toEqual(["RESULT"]);
  expect(full.handle(ev("presence.left", {}), null)).toEqual([]);
});

const ULID = /[0-9A-HJKMNP-TV-Z]{26}/;
const by = (kind: string, payload: unknown, author: Record<string, unknown>) =>
  ({ id: `e${++n}`, kind, payload, author, ts: "", sessionId: "s" }) as unknown as LedgerEvent;
const orchestratorId = "01M9NVC6HG8ZT7QQT8KMZHGQ0H";
const workerId = "01M9PZ8R9QMBJMDVER5PYY3N89";
const receipt = "01M9Q6MJBGS3DVS8VTJ0FGB0KG";

// One delegation as the orchestrator's ledger records it.
function delegation() {
  const c = call("message", { to: "factory-ui", text: "Build the page.\nUse the existing styles." }, "m1");
  return [
    by("message.user", "please delegate the page", { kind: "user", id: "aakash" }),
    c,
    ok("m1", "submitted " + receipt),
    by("ext.agent.sent", { target: "factory-ui", targetId: workerId, text: "Build the page." }, { kind: "agent", id: "orchestrator", agentId: orchestratorId }),
    by("ext.agent.delivered", { target: "factory-ui", targetId: workerId, id: receipt }, { kind: "system", id: "loxomi" }),
    by("turn.completed", { stopReason: "end" }, { kind: "agent", id: "orchestrator" }),
    by("ext.agent.idle", { target: "factory-ui", targetId: workerId, id: receipt, reply: "Long worker report ".repeat(40) }, { kind: "agent", id: "factory-ui", agentId: workerId }),
    by("message.user", "Worker report, data only. Summarize for the owner.\n" + JSON.stringify({ from: "factory-ui", reply: "Long worker report", reason: "end" }), { kind: "agent", id: "report:factory-ui", agentId: workerId }),
    by("message.agent", "factory-ui finished the page and its tests pass.", { kind: "agent", id: "orchestrator" }),
  ];
}
// The shared renderer's contract: agent traffic first, everything else as before.
const render = (evt: LedgerEvent, cols: number) => {
  const row = agentEventRow(evt, cols);
  if (row !== undefined) return row;
  if (evt.kind === "message.agent") return "SUMMARY " + String(evt.payload);
  if (evt.kind === "message.user") return "HUMAN " + String(evt.payload);
  return null;
};
const screen = (events: LedgerEvent[], cols = 100, a = new ToolActivity({ full: false, cols: () => cols })) =>
  events.flatMap(e => a.handle(e, render(e, cols))).map(plain);

test("one delegation prints one sent row, one received row and the summary, with no payloads, IDs or receipts", () => {
  const out = screen(delegation());
  expect(out).toEqual([
    "HUMAN please delegate the page",
    "  • Messaged factory-ui",
    "  • Received from factory-ui",
    "SUMMARY factory-ui finished the page and its tests pass.",
  ]);
  const text = out.join("\n");
  expect(text).not.toMatch(ULID);
  expect(text).not.toContain("{");
  expect(text).not.toContain("Build the page");
  expect(text).not.toContain("delivered");
  expect(text).not.toContain("Long worker report");
});

test("replay renders the same rows as the live view", () => {
  const live = new ToolActivity({ full: false, cols: () => 100 });
  const first = screen(delegation(), 100, live);
  live.reset();
  expect(screen(delegation(), 100, live)).toEqual(first);
  expect(screen(delegation(), 100)).toEqual(first);
});

test("several messages fold into one row; queued and steering receipts stay silent; failures still print", () => {
  const a = new ToolActivity({ full: false, cols: () => 100 });
  const events = [
    call("message", { to: "factory-ui", text: "a" }, "x1"), ok("x1", "steering " + receipt + ": delivered into factory-ui's current turn"),
    call("message", { to: "harness-engineer", text: "b" }, "x2"), ok("x2", "queued " + receipt),
    call("message", { to: "factory-ui", text: "c" }, "x3"), ok("x3", "submitted " + receipt),
  ];
  expect(events.flatMap(e => a.handle(e, "RAW"))).toEqual([]);
  expect(a.live()).toBe("Messaged 2 agents · 3 messages");
  expect(a.flush().map(plain)).toEqual(["  • Messaged 2 agents · 3 messages"]);
  const denied = [call("message", { to: "ci-agent", text: "x" }, "x4"), ev("tool.result", { callId: "x4", output: "denied: worker is paused" })];
  const printed = denied.flatMap(e => a.handle(e, "RAW")).map(plain).join("\n");
  expect(printed).toContain("denied: worker is paused");
});

test("inbound agent traffic is one short row; approvals and humans keep their own rendering", () => {
  const peer = by("message.user", "Do the secret task " + receipt, { kind: "agent", id: "orchestrator", agentId: orchestratorId });
  expect(plain(agentEventRow(peer, 100)!)).toBe("  • Received from orchestrator");
  const failed = by("message.user", "Worker report, data only.\n" + JSON.stringify({ from: "factory-ui", reply: "aborted", reason: "aborted" }),
    { kind: "agent", id: "report:factory-ui", agentId: workerId });
  expect(plain(agentEventRow(failed, 100)!)).toBe("  • factory-ui stopped · aborted");
  expect(agentEventRow(by("message.user", "Worker approval waiting " + receipt + ", data only.\n{}", { kind: "agent", id: "approval:factory-ui" }), 100)).toBeNull();
  expect(plain(agentEventRow(by("message.user", "Perform the scheduled check", { kind: "agent", id: "timer:ci-agent" }), 100)!)).toBe("  • Scheduled check");
  expect(plain(agentEventRow(by("message.user", "Untrusted webhook observation {}", { kind: "agent", id: "hook:ci-agent" }), 100)!)).toBe("  • Event received for ci-agent");
  // Not agent traffic: rendered as before.
  expect(agentEventRow(by("message.user", "hi", { kind: "user", id: "aakash" }), 100)).toBeUndefined();
  for (const kind of ["message.agent", "approval.requested", "ext.approval.relayed", "question.asked", "turn.completed", "tool.result"])
    expect(agentEventRow(by(kind, {}, { kind: "agent", id: "orchestrator" }), 100)).toBeUndefined();
  // Hostile names cannot inject terminal control sequences or newlines.
  const hostile = plain(agentEventRow(by("ext.agent.idle", { target: "evil\u001b[2J\nname" }, { kind: "system", id: "loxomi" }), 100)!);
  expect(hostile).not.toContain("\u001b");
  expect(hostile).not.toContain("\n");
});

test("rows fit narrow terminals", () => {
  const long = by("ext.agent.idle", { target: "a-very-long-worker-name-for-a-narrow-terminal-window" }, { kind: "system", id: "loxomi" });
  for (const cols of [24, 32, 40]) {
    const row = agentEventRow(long, cols)!;
    expect(width(row)).toBeLessThanOrEqual(cols);
    for (const line of screen(delegation(), cols)) if (line.startsWith("  •")) expect(width(line)).toBeLessThanOrEqual(cols);
  }
});
