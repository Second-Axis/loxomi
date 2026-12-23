// The contract book alone, exhaustively: matching, signing, the lock
// invariant, checkers, and per-session isolation. Property tests (fast-check)
// pin the invariants that must hold for ANY contract set, not just the ones
// we thought of.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { ContractBook, type Contract } from "../src/policy/contracts";

const S = "sess-1";
const S2 = "sess-2";

const sign = (id: string, tools: string, terms = `terms of ${id}`): Contract => ({ id, tools, mode: "sign", terms });
const inject = (id: string, tools: string, extra: Partial<Contract> = {}): Contract => ({
  id,
  tools,
  mode: "inject",
  terms: `terms of ${id}`,
  ...extra,
});

describe("matching and discovery", () => {
  test("tool globs: exact, prefix-star, suffix-star, and mid-star all match as expected", () => {
    const book = new ContractBook([
      sign("exact", "write"),
      sign("prefix", "mcp__gmail__*"),
      sign("suffix", "*__send_email"),
      sign("mid", "mcp__*__send_email"),
    ]);
    expect(book.matching("write", undefined).map((c) => c.id)).toEqual(["exact"]);
    const forSend = book.matching("mcp__gmail__send_email", undefined).map((c) => c.id);
    expect(forSend.sort()).toEqual(["mid", "prefix", "suffix"]);
    expect(book.matching("mcp__gmail__list_inbox", undefined).map((c) => c.id)).toEqual(["prefix"]);
    expect(book.matching("writer", undefined)).toEqual([]); // glob is anchored, not substring
  });

  test("glob special characters in tool names are literal, not regex", () => {
    const book = new ContractBook([sign("dots", "a.b+c")]);
    expect(book.matching("a.b+c", undefined).length).toBe(1);
    expect(book.matching("aXbbc", undefined).length).toBe(0); // '.' and '+' must not act as regex
  });

  test("intent-bound contracts match case-insensitively and never fire without an intent", () => {
    const book = new ContractBook([{ id: "ui", intents: "prototype|mockup", mode: "inject", terms: "t" }]);
    expect(book.matching("write", "Prototype the landing page").map((c) => c.id)).toEqual(["ui"]);
    expect(book.matching("write", "fix a bug")).toEqual([]);
    expect(book.matching("write", undefined)).toEqual([]); // no intent → no intent-bound match
  });

  test("tools AND intents must both match when both are declared", () => {
    const book = new ContractBook([{ id: "both", tools: "write", intents: "ui", mode: "inject", terms: "t" }]);
    expect(book.matching("write", "ui work").length).toBe(1);
    expect(book.matching("bash", "ui work").length).toBe(0);
    expect(book.matching("write", "backend").length).toBe(0);
  });

  test("forTool is discovery: tool-bound only, intent-bound contracts are steering and excluded", () => {
    const book = new ContractBook([
      sign("locked", "mcp__gmail__*"),
      { id: "steer", intents: "share", mode: "inject", terms: "t" },
    ]);
    expect(book.forTool("mcp__gmail__send_email").map((c) => c.id)).toEqual(["locked"]);
  });
});

describe("signing", () => {
  test("unknown contract id: readable error naming what exists", () => {
    const book = new ContractBook([sign("human-voice", "x")]);
    const r = book.sign(S, "human-voise", "restating the terms"); // typo'd id
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("known contracts: human-voice");
  });

  test("empty and whitespace restatements are rejected — the ceremony is the point", () => {
    const book = new ContractBook([sign("c", "x")]);
    expect(book.sign(S, "c", "").ok).toBe(false);
    expect(book.sign(S, "c", "   \n ").ok).toBe(false);
    expect(book.isSigned(S, "c")).toBe(false); // a failed sign unlocks nothing
  });

  test("signing is idempotent and scoped to the session", () => {
    const book = new ContractBook([sign("c", "x")]);
    expect(book.sign(S, "c", "I understand the terms.").ok).toBe(true);
    expect(book.sign(S, "c", "again").ok).toBe(true); // no error on re-sign
    expect(book.isSigned(S, "c")).toBe(true);
    expect(book.isSigned(S2, "c")).toBe(false); // another session stays locked
  });
});

describe("the lock (sign-mode gate)", () => {
  test("a locked call bounces with EVERY unsigned contract's terms, and presents each on the ledger", async () => {
    const book = new ContractBook([sign("a", "tool", "terms-A"), sign("b", "tool", "terms-B")]);
    const r = await book.gate({ tool: "tool", input: {}, sessionId: S });
    expect(r.proceed).toBe(false);
    expect(r.message).toContain("terms-A");
    expect(r.message).toContain("terms-B");
    expect(r.message).toContain("contract_sign");
    expect(r.events.map((e) => e.kind)).toEqual(["contract.presented", "contract.presented"]);
  });

  test("signing one of two narrows the bounce to the remainder; signing both unlocks", async () => {
    const book = new ContractBook([sign("a", "tool", "terms-A"), sign("b", "tool", "terms-B")]);
    book.sign(S, "a", "ok");
    const r1 = await book.gate({ tool: "tool", input: {}, sessionId: S });
    expect(r1.proceed).toBe(false);
    expect(r1.message).not.toContain("terms-A");
    expect(r1.message).toContain("terms-B");
    book.sign(S, "b", "ok");
    const r2 = await book.gate({ tool: "tool", input: {}, sessionId: S });
    expect(r2.proceed).toBe(true);
    expect(r2.applied.sort()).toEqual(["a", "b"]);
  });

  test("a signature in one session does not unlock another", async () => {
    const book = new ContractBook([sign("c", "tool")]);
    book.sign(S, "c", "ok");
    expect((await book.gate({ tool: "tool", input: {}, sessionId: S })).proceed).toBe(true);
    expect((await book.gate({ tool: "tool", input: {}, sessionId: S2 })).proceed).toBe(false);
  });

  test("unsigned lock outranks inject delivery: sign first, then inject fires on the next call", async () => {
    const book = new ContractBook([sign("lock", "tool", "lock-terms"), inject("tips", "tool")]);
    const r1 = await book.gate({ tool: "tool", input: {}, sessionId: S });
    expect(r1.message).toContain("lock-terms"); // the lock, not the inject
    book.sign(S, "lock", "ok");
    const r2 = await book.gate({ tool: "tool", input: {}, sessionId: S });
    expect(r2.proceed).toBe(false); // now the inject delivers, once
    expect(r2.message).toContain("terms of tips");
    expect((await book.gate({ tool: "tool", input: {}, sessionId: S })).proceed).toBe(true);
  });
});

describe("inject mode", () => {
  test("delivers once per session, with the named skill body riding along", async () => {
    const book = new ContractBook([inject("ui", "write", { skill: "frontend-design" })], {
      skillBody: async (name) => (name === "frontend-design" ? "SKILL BODY HERE" : null),
    });
    const r1 = await book.gate({ tool: "write", input: {}, sessionId: S });
    expect(r1.proceed).toBe(false);
    expect(r1.message).toContain("SKILL BODY HERE");
    expect((await book.gate({ tool: "write", input: {}, sessionId: S })).proceed).toBe(true);
    // A fresh session gets its own delivery.
    expect((await book.gate({ tool: "write", input: {}, sessionId: S2 })).proceed).toBe(false);
  });

  test("a missing skill body degrades to terms-only, never an error", async () => {
    const book = new ContractBook([inject("ui", "write", { skill: "vanished" })], { skillBody: async () => null });
    const r = await book.gate({ tool: "write", input: {}, sessionId: S });
    expect(r.proceed).toBe(false);
    expect(r.message).toContain("terms of ui");
    expect(r.message).not.toContain("skill is in effect");
  });
});

describe("verify mode", () => {
  const verify = (checker: NonNullable<Contract["checker"]>): Contract => ({
    id: "v",
    tools: "send",
    mode: "verify",
    terms: "the terms",
    checker,
  });

  test("forbid-regex on a field: match is violation, miss passes; reason is surfaced", async () => {
    const book = new ContractBook([
      verify({ kind: "regex", pattern: "as an ai", forbid: true, field: "body", reason: "AI boilerplate" }),
    ]);
    const bad = await book.gate({ tool: "send", input: { body: "As an AI, I..." }, sessionId: S });
    expect(bad.proceed).toBe(false);
    expect(bad.message).toContain("AI boilerplate");
    expect(bad.events[0]!.kind).toBe("contract.violation");
    const good = await book.gate({ tool: "send", input: { body: "hi there" }, sessionId: S });
    expect(good.proceed).toBe(true);
  });

  test("require-regex (forbid absent): the pattern must be present", async () => {
    const book = new ContractBook([verify({ kind: "regex", pattern: "unsubscribe", field: "body" })]);
    expect((await book.gate({ tool: "send", input: { body: "no footer" }, sessionId: S })).proceed).toBe(false);
    expect((await book.gate({ tool: "send", input: { body: "... unsubscribe here" }, sessionId: S })).proceed).toBe(true);
  });

  test("a missing checked field: forbid passes (nothing forbidden present), require fails", async () => {
    const forbid = new ContractBook([verify({ kind: "regex", pattern: "x", forbid: true, field: "body" })]);
    expect((await forbid.gate({ tool: "send", input: {}, sessionId: S })).proceed).toBe(true);
    const require = new ContractBook([verify({ kind: "regex", pattern: "x", field: "body" })]);
    expect((await require.gate({ tool: "send", input: {}, sessionId: S })).proceed).toBe(false);
  });

  test("no field: the whole JSON input is the subject", async () => {
    const book = new ContractBook([verify({ kind: "regex", pattern: "secret-123", forbid: true })]);
    expect((await book.gate({ tool: "send", input: { nested: { deep: "secret-123" } }, sessionId: S })).proceed).toBe(false);
  });

  test("verification never settles — it runs on EVERY call, unlike sign/inject", async () => {
    const book = new ContractBook([verify({ kind: "regex", pattern: "bad", forbid: true, field: "body" })]);
    for (let i = 0; i < 3; i++) {
      expect((await book.gate({ tool: "send", input: { body: "bad" }, sessionId: S })).proceed).toBe(false);
    }
  });

  test("a judge checker consults the judge; without one wired it degrades open, never blocks blindly", async () => {
    const judged = new ContractBook([verify({ kind: "judge", prompt: "human?" })], {
      judge: async (p) => (p.includes("robotic") ? { ok: false, reason: "too robotic" } : { ok: true }),
    });
    const bad = await judged.gate({ tool: "send", input: { body: "robotic text" }, sessionId: S });
    expect(bad.proceed).toBe(false);
    expect(bad.message).toContain("too robotic");
    expect((await judged.gate({ tool: "send", input: { body: "warm text" }, sessionId: S })).proceed).toBe(true);

    const unjudged = new ContractBook([verify({ kind: "judge", prompt: "human?" })]);
    expect((await unjudged.gate({ tool: "send", input: { body: "robotic text" }, sessionId: S })).proceed).toBe(true);
  });

  test("sign + verify stacked on one tool: unlocking does not weaken the checker", async () => {
    const book = new ContractBook([
      sign("lock", "send"),
      verify({ kind: "regex", pattern: "as an ai", forbid: true, field: "body" }),
    ]);
    book.sign(S, "lock", "ok");
    const r = await book.gate({ tool: "send", input: { body: "as an AI I confirm" }, sessionId: S });
    expect(r.proceed).toBe(false);
    expect(r.events[0]!.kind).toBe("contract.violation");
  });
});

describe("invariants (property-based)", () => {
  const toolName = fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/);

  test("the lock invariant: gate NEVER proceeds while any bound sign-contract is unsigned, and ALWAYS proceeds once all are signed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ id: fc.uuid(), tool: toolName }), { minLength: 1, maxLength: 8 }),
        toolName,
        fc.func(fc.boolean()),
        async (defs, callTool, pickSigned) => {
          const unique = [...new Map(defs.map((d) => [d.id, d])).values()];
          const book = new ContractBook(unique.map((d) => sign(d.id, d.tool)));
          const bound = unique.filter((d) => d.tool === callTool);
          const signedSet = bound.filter((d) => pickSigned(d.id));
          for (const d of signedSet) book.sign(S, d.id, "restated");

          const r = await book.gate({ tool: callTool, input: {}, sessionId: S });
          const allSigned = signedSet.length === bound.length;
          expect(r.proceed).toBe(allSigned);
          if (!r.proceed) {
            // Every unsigned contract's terms are in the bounce — the backstop
            // is always self-sufficient.
            for (const d of bound) {
              if (!signedSet.includes(d)) expect(r.message).toContain(`terms of ${d.id}`);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("discovery is sound and complete: forTool(t) is exactly the tool-bound subset of matching(t)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.uuid(),
            tools: fc.option(toolName, { nil: undefined }),
            intents: fc.option(fc.constantFrom("share", "ui", "deploy"), { nil: undefined }),
          }),
          { maxLength: 8 },
        ),
        toolName,
        (defs, callTool) => {
          const unique = [...new Map(defs.map((d) => [d.id, d])).values()];
          const book = new ContractBook(
            unique.map((d) => ({
              id: d.id,
              mode: "sign" as const,
              terms: "t",
              ...(d.tools !== undefined ? { tools: d.tools } : {}),
              ...(d.intents !== undefined ? { intents: d.intents } : {}),
            })),
          );
          const discovered = new Set(book.forTool(callTool).map((c) => c.id));
          for (const c of unique) {
            const toolBoundMatch = c.tools !== undefined && c.tools === callTool;
            expect(discovered.has(c.id)).toBe(toolBoundMatch);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
