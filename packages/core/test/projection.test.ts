// TESTING.md layer 1: compaction safety + injection presence.
import { describe, expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { contextProjection } from "../src/projection";

function build(): { ledger: Ledger; s: string } {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++, random: () => 0.5 });
  return { ledger, s: ledger.createSession() };
}

const alice = { kind: "user" as const, id: "alice", name: "alice" };
const agent = { kind: "agent" as const, id: "main" };

describe("context projection", () => {
  test("multi-user messages are attributed", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "message.user", author: alice, payload: "do the thing" });
    ledger.append(s, { kind: "message.user", author: { kind: "user", id: "bob" }, payload: "and mine" });
    const ctx = contextProjection(ledger.branch(s));
    expect(ctx[0]!.text).toBe("[alice]: do the thing");
    expect(ctx[1]!.text).toBe("[bob]: and mine");
  });

  test("compaction folds history but NEVER cuts between a tool call and its result", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "message.user", author: alice, payload: "start" });
    const call = ledger.append(s, {
      kind: "tool.call",
      author: agent,
      payload: { tool: "bash", input: "ls" },
    });
    ledger.append(s, { kind: "tool.result", author: agent, payload: "files..." });
    ledger.append(s, { kind: "message.agent", author: agent, payload: "done" });
    // Cut lands exactly on the tool.call — projection must retreat the cut.
    ledger.append(s, {
      kind: "session.compacted",
      author: { kind: "system", id: "compactor" },
      payload: { summary: "we started", cutEventId: call.id },
    });
    const ctx = contextProjection(ledger.branch(s));
    const calls = ctx.filter((m) => m.toolCall);
    const results = ctx.filter((m) => m.toolResult !== undefined);
    expect(calls.length).toBe(1);
    expect(results.length).toBe(1);
    expect(ctx[0]!.text).toContain("we started");
  });

  test("identity cards are re-emitted after compaction (pins survive by construction)", () => {
    const { ledger, s } = build();
    for (let i = 0; i < 10; i++) {
      ledger.append(s, { kind: "message.user", author: alice, payload: `m${i}` });
    }
    const cut = ledger.branch(s)[7]!;
    ledger.append(s, {
      kind: "session.compacted",
      author: { kind: "system", id: "compactor" },
      payload: { summary: "long conversation", cutEventId: cut.id },
    });
    ledger.append(s, { kind: "message.user", author: alice, payload: "after" });
    const card = "<identity-card>alice prefers tabs</identity-card>";
    const ctx = contextProjection(ledger.branch(s), { identityCards: [card] });
    expect(ctx.some((m) => m.text === card)).toBe(true);
    // And it appears AFTER the summary, so it cannot be summarized away.
    const summaryIdx = ctx.findIndex((m) => m.text.includes("long conversation"));
    const cardIdx = ctx.findIndex((m) => m.text === card);
    expect(cardIdx).toBeGreaterThan(summaryIdx);
  });

  test("memory.injected events are visible context — 'what did the model see' is answerable", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "memory.injected", author: { kind: "system", id: "memory" }, payload: "<user-memory>...</user-memory>" });
    ledger.append(s, { kind: "message.user", author: alice, payload: "hi" });
    const ctx = contextProjection(ledger.branch(s));
    expect(ctx[0]!.role).toBe("system");
    expect(ctx[0]!.text).toContain("user-memory");
  });

  test("timeline-only events (grants, drafts) never reach the model", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "grant.created", author: alice, payload: { capability: "jira" } });
    ledger.append(s, { kind: "message.user", author: alice, payload: "hi" });
    const ctx = contextProjection(ledger.branch(s));
    expect(ctx.length).toBe(1);
  });

  // Session 01KZFQ6T2J: kabir joined as a driver, and 44 seconds later the
  // agent refused ask_user(of: "Kabir") with "nobody called 'Kabir' is in
  // this session" — twice, once AFTER kabir had answered a question. Presence
  // was timeline-only, so the model reasoned from a roster frozen at its last
  // turn. Who is in the room is context, not decoration.
  test("a join is context: the model is told who arrived and how to address them", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "message.user", author: alice, payload: "hi" });
    ledger.append(s, { kind: "presence.joined", author: { kind: "user", id: "kabir" }, payload: { role: "driver" } });
    const ctx = contextProjection(ledger.branch(s));
    expect(ctx.length).toBe(2);
    expect(ctx[1]!.role).toBe("system");
    expect(ctx[1]!.text).toContain("kabir joined the session as driver");
    expect(ctx[1]!.text).toContain('ask_user(of: "kabir")');
  });

  test("a leave is context too — asking someone who left should not happen", () => {
    const { ledger, s } = build();
    ledger.append(s, { kind: "presence.left", author: { kind: "user", id: "kabir" }, payload: {} });
    const ctx = contextProjection(ledger.branch(s));
    expect(ctx[0]!.text).toContain("kabir left the session");
  });
});
