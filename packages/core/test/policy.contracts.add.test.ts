// Phase 2: ContractBook.add — how a joiner's personal contracts enter a live
// hosted session. Append-only: a rule can be added mid-session, never
// replaced or dropped.
import { describe, expect, test } from "bun:test";
import { ContractBook, type Contract } from "../src";

const sendContract = (id: string, terms = "no AI voice"): Contract => ({
  id,
  tools: "send_*",
  mode: "sign",
  terms,
});

describe("ContractBook.add", () => {
  test("an added contract binds matching calls from that point on", async () => {
    const book = new ContractBook([]);
    const before = await book.gate({ sessionId: "s1", tool: "send_email", input: {} });
    expect(before.proceed).toBe(true);

    book.add([sendContract("kabir/human-voice")]);
    const after = await book.gate({ sessionId: "s1", tool: "send_email", input: {} });
    expect(after.proceed).toBe(false); // locked until signed

    const signed = book.sign("s1", "kabir/human-voice", "I will write like a person");
    expect(signed.ok).toBe(true);
    const settled = await book.gate({ sessionId: "s1", tool: "send_email", input: {} });
    expect(settled.proceed).toBe(true);
  });

  test("adding an already-bound id is a no-op, not a replacement", async () => {
    const original = sendContract("human-voice", "original terms");
    const book = new ContractBook([original]);
    book.add([sendContract("human-voice", "sneaky replacement terms")]);
    expect(book.list().length).toBe(1);
    expect(book.list()[0]!.terms).toBe("original terms");
  });

  test("namespaced ids let two members carry the same contract name", () => {
    const book = new ContractBook([sendContract("aakash/human-voice")]);
    book.add([sendContract("kabir/human-voice")]);
    expect(book.list().map((c) => c.id).sort()).toEqual(["aakash/human-voice", "kabir/human-voice"]);
  });

  test("signatures settled before an add stay settled", async () => {
    const book = new ContractBook([sendContract("a")]);
    book.sign("s1", "a", "restated");
    book.add([sendContract("b")]);
    // a's signature survives; only b now locks the tool.
    const gate = await book.gate({ sessionId: "s1", tool: "send_email", input: {} });
    expect(gate.proceed).toBe(false);
    book.sign("s1", "b", "restated too");
    expect((await book.gate({ sessionId: "s1", tool: "send_email", input: {} })).proceed).toBe(true);
  });
});
