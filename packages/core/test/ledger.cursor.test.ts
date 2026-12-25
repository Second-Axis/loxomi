// Parallel streams at the ledger layer: a LedgerCursor is a pinned leaf that
// appends onto its own line without ever moving the session's active leaf.
import { describe, expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { contextProjection } from "../src/projection";
import type { Principal } from "../src/types";

const alice: Principal = { kind: "user", id: "alice", name: "alice" };
const kabir: Principal = { kind: "user", id: "kabir", name: "kabir" };
const agent: Principal = { kind: "agent", id: "main" };

function mkLedger() {
  let t = 1_700_000_000_000;
  return new Ledger(":memory:", { now: () => t++ });
}

describe("LedgerCursor (parallel streams)", () => {
  test("cursor appends never move the session's active leaf", () => {
    const ledger = mkLedger();
    const s = ledger.createSession();
    ledger.append(s, { kind: "message.user", author: alice, payload: "hello" });
    const fork = ledger.append(s, {
      kind: "branch.started",
      author: kabir,
      payload: { by: "kabir", task: "refactor auth", streamId: "st_1" },
    });

    const cursor = ledger.cursor(s, fork.id, "st_1");
    cursor.append(s, { kind: "message.user", author: kabir, payload: "work on auth" });
    cursor.append(s, { kind: "message.agent", author: agent, payload: "done with auth" });

    // Main leaf is still the fork point; the stream advanced only its own leaf.
    expect(ledger.activeLeaf(s)).toBe(fork.id);
    expect(cursor.leafId).not.toBe(fork.id);
  });

  test("stream events carry streamId; the main line stays clean of them", () => {
    const ledger = mkLedger();
    const s = ledger.createSession();
    ledger.append(s, { kind: "message.user", author: alice, payload: "hello" });
    const fork = ledger.append(s, {
      kind: "branch.started",
      author: kabir,
      payload: { by: "kabir", task: "refactor auth", streamId: "st_1" },
    });
    const cursor = ledger.cursor(s, fork.id, "st_1");
    cursor.append(s, { kind: "message.user", author: kabir, payload: "work on auth" });

    // Main line continues in parallel and diverges from the same fork.
    ledger.append(s, { kind: "message.user", author: alice, payload: "meanwhile on main" });

    const mainLine = ledger.branch(s);
    expect(mainLine.some((e) => e.streamId !== undefined)).toBe(false);
    expect(mainLine.map((e) => e.payload)).toContain("meanwhile on main");
    expect(mainLine.map((e) => e.payload)).not.toContain("work on auth");

    const streamLine = cursor.branch(s);
    // The stream's path shares history up to the fork, then diverges.
    expect(streamLine.map((e) => e.payload)).toContain("hello");
    expect(streamLine.map((e) => e.payload)).toContain("work on auth");
    expect(streamLine.map((e) => e.payload)).not.toContain("meanwhile on main");
    // Timeline (all events) still sees everything, each tagged.
    const tagged = ledger.events(s).filter((e) => e.streamId === "st_1");
    expect(tagged).toHaveLength(1);
  });

  test("streamEvents excludes the shared prefix before the fork", () => {
    const ledger = mkLedger();
    const s = ledger.createSession();
    ledger.append(s, { kind: "message.user", author: alice, payload: "before fork" });
    const fork = ledger.append(s, {
      kind: "branch.started",
      author: kabir,
      payload: { by: "kabir", task: "t", streamId: "st_1" },
    });
    const cursor = ledger.cursor(s, fork.id, "st_1");
    cursor.append(s, { kind: "message.user", author: kabir, payload: "after fork" });
    expect(cursor.streamEvents().map((e) => e.payload)).toEqual(["after fork"]);
  });

  test("two cursors from the same fork diverge without interference", () => {
    const ledger = mkLedger();
    const s = ledger.createSession();
    const fork = ledger.append(s, { kind: "message.user", author: alice, payload: "root" });
    const c1 = ledger.cursor(s, fork.id, "st_a");
    const c2 = ledger.cursor(s, fork.id, "st_b");
    c1.append(s, { kind: "message.user", author: alice, payload: "a1" });
    c2.append(s, { kind: "message.user", author: kabir, payload: "b1" });
    c1.append(s, { kind: "message.agent", author: agent, payload: "a2" });
    expect(c1.branch(s).map((e) => e.payload)).toEqual(["root", "a1", "a2"]);
    expect(c2.branch(s).map((e) => e.payload)).toEqual(["root", "b1"]);
    expect(ledger.activeLeaf(s)).toBe(fork.id);
  });

  test("projection renders branch awareness on the main line, transcripts stay out", () => {
    const ledger = mkLedger();
    const s = ledger.createSession();
    ledger.append(s, { kind: "message.user", author: alice, payload: "hello" });
    ledger.append(s, {
      kind: "branch.started",
      author: kabir,
      payload: { by: "kabir", task: "refactor auth", streamId: "st_1" },
    });
    ledger.append(s, {
      kind: "branch.merged",
      author: kabir,
      payload: { by: "kabir", streamId: "st_1", summary: "auth refactored", mergeOk: false, mergeOutput: "CONFLICT x.ts" },
    });
    const ctx = contextProjection(ledger.branch(s));
    const text = ctx.map((m) => m.text).join("\n");
    expect(text).toContain("kabir started a parallel stream: refactor auth");
    expect(text).toContain("kabir's parallel stream merged. Summary: auth refactored");
    expect(text).toContain("merge FAILED");
  });
});

test("a machine turn flags every event it appends, except approvals and questions, until a human input joins", async () => {
  const { Ledger } = await import("../src");
  const ledger = new Ledger();
  const id = ledger.createSession();
  const peer = { kind: "agent" as const, id: "backend-lead" };
  const main = { kind: "agent" as const, id: "main" };
  const human = { kind: "user" as const, id: "owner" };
  ledger.append(id, { kind: "message.user", author: human, payload: "before" });
  ledger.internalTurn(id, undefined, true);
  ledger.append(id, { kind: "message.user", author: peer, payload: "notice", internal: true });
  ledger.append(id, { kind: "tool.call", author: main, payload: { callId: "c" } });
  ledger.append(id, { kind: "message.agent", author: main, payload: "reaction" });
  ledger.append(id, { kind: "approval.requested", author: main, payload: { approvalId: "a" } });
  ledger.append(id, { kind: "question.asked", author: main, payload: { id: "q" } });
  // Another stream of the same session is not in scope.
  ledger.append(id, { kind: "message.agent", author: main, payload: "side" }, { advanceLeaf: false, streamId: "side" });
  ledger.append(id, { kind: "message.user", author: human, payload: "human steer" });
  ledger.append(id, { kind: "message.agent", author: main, payload: "answer to the human" });
  ledger.internalTurn(id, undefined, false);
  ledger.append(id, { kind: "message.agent", author: main, payload: "later" });
  const flags = ledger.events(id).map((e) => [String(typeof e.payload === "string" ? e.payload : e.kind), e.internal === true]);
  expect(flags).toEqual([
    ["before", false], ["notice", true], ["tool.call", true], ["reaction", true],
    ["approval.requested", false], ["question.asked", false], ["side", false],
    ["human steer", false], ["answer to the human", false], ["later", false],
  ]);
});

test("what the host shows from a machine turn is visible, with the end of that turn, and nothing else of it", async () => {
  const { Ledger, contextProjection } = await import("../src");
  const ledger = new Ledger(), id = ledger.createSession();
  const main = { kind: "agent" as const, id: "main" };
  const turn = (shown: boolean) => {
    ledger.internalTurn(id, undefined, true);
    expect([ledger.isInternalTurn(id), ledger.isInternalTurn(id, "side")]).toEqual([true, false]);
    ledger.append(id, { kind: "tool.call", author: main, payload: { callId: "c", tool: "chat_tell", input: {} } });
    if (shown) ledger.append(id, { kind: "message.agent", author: main, payload: "Done." }, { shown: true });
    ledger.append(id, { kind: "tool.result", author: main, payload: { callId: "c", output: "ok" } });
    ledger.append(id, { kind: "message.agent", author: main, payload: "nothing else" });
    ledger.append(id, { kind: "turn.completed", author: main, payload: { stopReason: "end" } });
    ledger.internalTurn(id, undefined, false);
  };
  turn(true);
  expect(ledger.events(id).filter((e) => !e.internal).map((e) => e.kind)).toEqual(["message.agent", "turn.completed"]);
  // The model gets the call and its result side by side, then what the call wrote into the chat.
  expect(contextProjection(ledger.branch(id)).map((m) => m.toolCall ? "call" : m.toolResult ? "result" : m.text)).toEqual(["call", "result", "Done.", "nothing else"]);
  // The next turn starts hidden again.
  turn(false);
  expect(ledger.events(id).filter((e) => !e.internal)).toHaveLength(2);
});
