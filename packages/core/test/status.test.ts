// The monitor's status engine. Derived, never stored — so these tests build
// event sequences and assert the derivation names the right state, the right
// waiter, and the right age. This is what answers "the harness is stuck and
// idk what is going on".
import { describe, expect, test } from "bun:test";
import { sessionStatus, type LedgerEvent, type Principal } from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };
const agent: Principal = { kind: "agent", id: "main" };
const T0 = 1_700_000_000_000;
const NOW = T0 + 300_000; // five minutes after the session started

let seq = 0;
function evt(kind: LedgerEvent["kind"], payload: unknown, atMs: number, o: { author?: Principal; streamId?: string } = {}): LedgerEvent {
  return {
    id: `e${seq++}`,
    parentId: null,
    sessionId: "s1",
    author: o.author ?? agent,
    ts: new Date(atMs).toISOString(),
    kind,
    payload,
    ...(o.streamId !== undefined ? { streamId: o.streamId } : {}),
  };
}

const userMsg = (atMs: number) => evt("message.user", "do the thing", atMs, { author: aakash });
const completed = (atMs: number) =>
  evt("turn.completed", { stopReason: "end", usage: { inputTokens: 100, outputTokens: 40 } }, atMs);

describe("sessionStatus", () => {
  test("no events → empty; completed turn → idle with totals", () => {
    expect(sessionStatus("s1", [], { now: NOW }).state).toBe("empty");

    const done = sessionStatus("s1", [userMsg(T0), evt("message.agent", "done", T0 + 1000), completed(T0 + 2000)], { now: NOW });
    expect(done.state).toBe("idle");
    expect(done.totals).toEqual({
      events: 3,
      turns: 1,
      inputTokens: 100,
      outputTokens: 40,
      lastEventTs: new Date(T0 + 2000).toISOString(),
    });
  });

  test("open turn with no outstanding call is thinking, aged from the last event", () => {
    const r = sessionStatus("s1", [userMsg(T0), evt("message.agent", "let me look", T0 + 10_000)], { now: NOW });
    expect(r.state).toBe("thinking");
    expect(r.sinceMs).toBe(NOW - (T0 + 10_000));
    expect(r.streams[0]!.requestedBy).toBe("aakash");
  });

  test("an outstanding tool call is running young, stuck old — with the command named", () => {
    const call = (atMs: number) =>
      evt("tool.call", { tool: "bash", callId: "c1", input: { command: "bun test --watch forever" } }, atMs);

    const young = sessionStatus("s1", [userMsg(T0), call(NOW - 30_000)], { now: NOW });
    expect(young.state).toBe("running-tool");
    expect(young.detail).toContain("bash");
    expect(young.detail).toContain("bun test --watch");

    const old = sessionStatus("s1", [userMsg(T0), call(NOW - 180_000)], { now: NOW });
    expect(old.state).toBe("stuck-tool");
    expect(old.sinceMs).toBe(180_000);

    // A result for the call clears it back to thinking.
    const resolved = sessionStatus(
      "s1",
      [userMsg(T0), call(NOW - 180_000), evt("tool.result", { callId: "c1", output: "ok" }, NOW - 5_000)],
      { now: NOW },
    );
    expect(resolved.state).toBe("thinking");
  });

  test("an unresolved approval names who it waits on; resolution clears it", () => {
    const asked = [
      userMsg(T0),
      evt("tool.call", { tool: "mcp__kabir-jira__create_issue", callId: "c1", input: {} }, T0 + 1000),
      evt("approval.requested", { approvalId: "a1", owner: { kind: "user", id: "kabir" }, tool: "mcp__kabir-jira__create_issue" }, T0 + 1500, { author: aakash }),
    ];
    const waiting = sessionStatus("s1", asked, { now: NOW });
    expect(waiting.state).toBe("waiting-approval");
    expect(waiting.detail).toContain("kabir");
    expect(waiting.sinceMs).toBe(NOW - (T0 + 1500));

    const resolved = sessionStatus(
      "s1",
      [...asked, evt("approval.resolved", { approvalId: "a1", resolution: "approved" }, T0 + 9000, { author: { kind: "user", id: "kabir" } })],
      { now: NOW },
    );
    // Approval resolved but the tool call still has no result → back to the
    // tool being the thing outstanding.
    expect(["running-tool", "stuck-tool"]).toContain(resolved.state);
  });

  test("an unanswered question names the addressee; waiting beats a dangling call", () => {
    const r = sessionStatus(
      "s1",
      [
        userMsg(T0),
        evt("tool.call", { tool: "ask_user", callId: "c1", input: {} }, T0 + 1000),
        evt("question.asked", { id: "q1", question: "prod or staging?", of: "kabir" }, T0 + 1100),
      ],
      { now: NOW },
    );
    expect(r.state).toBe("waiting-question");
    expect(r.detail).toContain("kabir");
    expect(r.detail).toContain("prod or staging?");

    const answered = sessionStatus(
      "s1",
      [
        userMsg(T0),
        evt("tool.call", { tool: "ask_user", callId: "c1", input: {} }, T0 + 1000),
        evt("question.asked", { id: "q1", question: "prod or staging?", of: "kabir" }, T0 + 1100),
        evt("question.answered", { id: "q1", answer: "staging" }, T0 + 60_000, { author: { kind: "user", id: "kabir" } }),
      ],
      { now: NOW },
    );
    expect(answered.state).not.toBe("waiting-question");
  });

  test("streams report independently and the worst one is the headline", () => {
    const r = sessionStatus(
      "s1",
      [
        // main: idle
        userMsg(T0),
        completed(T0 + 5000),
        // parallel stream: stuck on a tool
        evt("message.user", "branch task", T0 + 10_000, { author: aakash, streamId: "sa/x1" }),
        evt("tool.call", { tool: "bash", callId: "c9", input: { command: "sleep 999" } }, NOW - 200_000, { streamId: "sa/x1" }),
      ],
      { now: NOW },
    );
    expect(r.state).toBe("stuck-tool");
    expect(r.detail.startsWith("[sa/x1]")).toBe(true);
    expect(r.streams.map((s) => s.streamId).sort()).toEqual(["main", "sa/x1"]);
    expect(r.streams.find((s) => s.streamId === "main")!.state).toBe("idle");
  });

  test("a fresh user message after a completed turn reopens the session", () => {
    const r = sessionStatus("s1", [userMsg(T0), completed(T0 + 5000), userMsg(T0 + 10_000)], { now: NOW });
    expect(r.state).toBe("thinking");
  });
});

test("a Queue turn reports running for \"queue\" with no peer detail; a pending approval still names its waiter", () => {
  const peer: Principal = { kind: "agent", id: "backend-lead" };
  const notice = { ...evt("message.user", "Task 9 revision 2 · message. Read the latest with factory_task.", T0, { author: peer }), internal: true as const };
  const call = { ...evt("tool.call", { callId: "c1", tool: "bash", input: { command: "echo PEER-SECRET" } }, T0 + 1000), internal: true as const };
  const [s] = sessionStatus("s1", [notice, call], { now: NOW }).streams;
  expect(s!.requestedBy).toBe("queue");
  expect(s!.detail).toBe("working on a Queue task");
  expect(JSON.stringify(s)).not.toMatch(/PEER-SECRET|backend-lead/);
  const approval = evt("approval.requested", { approvalId: "a1", owner: aakash, tool: "bash" }, T0 + 2000);
  const [w] = sessionStatus("s1", [notice, call, approval], { now: NOW }).streams;
  expect(w!.state).toBe("waiting-approval");
  expect(w!.requestedBy).toBe("queue");
  // A human joining the turn names the human.
  const [h] = sessionStatus("s1", [notice, userMsg(T0 + 3000)], { now: NOW }).streams;
  expect(h!.requestedBy).toBe("aakash");
});
