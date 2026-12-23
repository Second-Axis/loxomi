// The audit chain, event by event: exact ordering, exact attribution, exact
// payloads for the intent + contract + approval machinery — and the
// guarantees around it: session isolation for signatures and the emit
// channel, callId correlation, and projections that digest the new event
// kinds without choking. If the ledger is the product's memory of conduct,
// these tests are its spot-checks.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { ContractBook, type Contract } from "../src/policy/contracts";
import { AgentLoop } from "../src/agent/loop";
import { FakeProvider, type ScriptedTurn } from "../src/agent/provider";
import { coreTools } from "../src/agent/tools";
import { contractTools } from "../src/agent/contractTools";
import { contextProjection, timelineProjection } from "../src/projection";
import { LocalWorkspace, WorkspaceManager } from "../src/agent/workspace";
import type { LedgerEvent, Principal } from "../src/types";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir", name: "kabir" };
const agent = { kind: "agent" as const, id: "main" };

const HUMAN_VOICE: Contract = {
  id: "human-voice",
  tools: "write",
  mode: "sign",
  terms: "Write like a person.",
  owner: "aakash",
};

interface Rig {
  ledger: Ledger;
  book: ContractBook;
  broker: CapabilityBroker;
  loopFor: (sessionId: string, provider: FakeProvider, opts?: { onApprovalNeeded?: ConstructorParameters<typeof AgentLoop>[0]["onApprovalNeeded"] }) => AgentLoop;
  s1: string;
  s2: string;
}

/** One ledger, one book, one broker — TWO sessions, like one server process. */
async function makeRig(contracts: Contract[] = [HUMAN_VOICE]): Promise<Rig> {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const s1 = ledger.createSession();
  const s2 = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-audit-"));
  const book = new ContractBook(contracts);
  const broker = new CapabilityBroker({ now: () => t++ });
  const loopFor: Rig["loopFor"] = (sessionId, provider, opts = {}) =>
    new AgentLoop({
      ledger,
      provider,
      tools: [...coreTools(), ...contractTools(book)],
      broker,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent,
      contracts: book,
      ...(opts.onApprovalNeeded ? { onApprovalNeeded: opts.onApprovalNeeded } : {}),
    });
  return { ledger, book, broker, loopFor, s1, s2 };
}

const SIGN_THEN_WRITE: ScriptedTurn[] = [
  FakeProvider.toolCall("t1", "contract_sign", { contract: "human-voice", restatement: "I'll write like a person." }),
  FakeProvider.toolCall("t2", "write", { path: "note.md", content: "hey", _intent: "draft the note" }),
  FakeProvider.text("done"),
];

const kinds = (evts: LedgerEvent[]) => evts.map((e) => e.kind);

describe("the audit chain, in order", () => {
  test("sign → gated write: the exact event sequence, no gaps, no extras", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "write the note");
    expect(kinds(rig.ledger.events(rig.s1))).toEqual([
      "message.user",
      "tool.call", // contract_sign
      "contract.signed", // emitted DURING the sign tool, before its result
      "tool.result",
      "tool.call", // write, now unlocked
      "workspace.attached",
      "tool.result",
      "message.agent",
      "turn.completed",
    ]);
  });

  test("every event is attributed to the right author class", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(kabir, "write the note");
    const evts = rig.ledger.events(rig.s1);
    const by = (k: string) => evts.filter((e) => e.kind === k);
    // Tool calls: the agent, on behalf of the human who asked.
    for (const call of by("tool.call")) expect(call.author).toEqual({ kind: "agent", id: "main", onBehalfOf: "kabir" });
    // The signature record: the contracts system, not the model, not the user.
    expect(by("contract.signed")[0]!.author).toEqual({ kind: "system", id: "contracts" });
    expect(by("tool.result")[0]!.author).toEqual({ kind: "system", id: "tools" });
    expect(by("message.user")[0]!.author).toEqual(kabir);
  });

  test("callId correlation: every tool.result answers exactly one tool.call, in order", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    const evts = rig.ledger.events(rig.s1);
    const callIds = evts.filter((e) => e.kind === "tool.call").map((e) => (e.payload as { callId: string }).callId);
    const resultIds = evts.filter((e) => e.kind === "tool.result").map((e) => (e.payload as { callId: string }).callId);
    expect(callIds).toEqual(["t1", "t2"]);
    expect(resultIds).toEqual(callIds);
  });

  test("intent is ledgered verbatim on the call; the input the tool saw is clean; the signature carries the restatement", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    const evts = rig.ledger.events(rig.s1);
    const write = evts.filter((e) => e.kind === "tool.call")[1]!;
    const p = write.payload as { intent?: string; input: Record<string, unknown> };
    expect(p.intent).toBe("draft the note");
    expect(Object.keys(p.input).sort()).toEqual(["content", "path"]); // _intent stripped
    const signed = evts.find((e) => e.kind === "contract.signed")!;
    expect(signed.payload).toEqual({ contract: "human-voice", ack: "I'll write like a person." });
  });

  test("an unsigned attempt leaves contract.presented and a result WITHOUT executedAs — nothing ran", async () => {
    const rig = await makeRig();
    const provider = new FakeProvider([
      FakeProvider.toolCall("t1", "write", { path: "x", content: "y", _intent: "skip the ceremony" }),
      FakeProvider.text("blocked, ok"),
    ]);
    await rig.loopFor(rig.s1, provider).runTurn(aakash, "go");
    const evts = rig.ledger.events(rig.s1);
    expect(kinds(evts)).toContain("contract.presented");
    const result = evts.find((e) => e.kind === "tool.result")!;
    const p = result.payload as Record<string, unknown>;
    expect(String(p.output)).toContain("locked");
    expect(p.executedAs).toBeUndefined(); // a bounce is not an execution
    expect(kinds(evts)).not.toContain("workspace.attached"); // and nothing touched the workspace
  });
});

describe("session isolation on one shared book and ledger", () => {
  test("a signature in session 1 does not unlock session 2", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");

    const provider2 = new FakeProvider([
      FakeProvider.toolCall("u1", "write", { path: "x", content: "y", _intent: "write in s2" }),
      FakeProvider.text("hm"),
    ]);
    await rig.loopFor(rig.s2, provider2).runTurn(aakash, "go");
    const out2 = rig.ledger.events(rig.s2).find((e) => e.kind === "tool.result")!;
    expect((out2.payload as { output: string }).output).toContain("locked");
  });

  test("the emit channel is session-scoped: signing in s1 writes zero events into s2", async () => {
    const rig = await makeRig();
    const before2 = rig.ledger.events(rig.s2).length;
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    expect(rig.ledger.events(rig.s2).length).toBe(before2);
    expect(kinds(rig.ledger.events(rig.s1))).toContain("contract.signed");
  });

  test("two sessions sign independently; each ledger carries its own ceremony", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    await rig.loopFor(rig.s2, new FakeProvider(SIGN_THEN_WRITE)).runTurn(kabir, "go");
    for (const s of [rig.s1, rig.s2]) {
      expect(kinds(rig.ledger.events(s)).filter((k) => k === "contract.signed").length).toBe(1);
    }
  });
});

describe("intent through the approval machinery", () => {
  test("the ApprovalRequest parked in the broker carries the model's intent — visible to /approvals from any client", async () => {
    const rig = await makeRig([]);
    rig.broker.registerCapability("fs:workspace#write", aakash);
    let parked: string | undefined;
    const provider = new FakeProvider([
      FakeProvider.toolCall("t1", "write", { path: "x", content: "y", _intent: "publish kabir's draft" }),
      FakeProvider.text("done"),
    ]);
    const loop = rig.loopFor(rig.s1, provider, {
      onApprovalNeeded: async (approvalId) => {
        parked = rig.broker.getApproval(approvalId)?.toolCall.intent;
        rig.broker.resolve(approvalId, aakash, "approved");
        return { resolution: "approved", resolvedBy: aakash };
      },
    });
    await loop.runTurn(kabir, "publish it");
    expect(parked).toBe("publish kabir's draft"); // pendingFor/getApproval expose the why
    const req = rig.ledger.events(rig.s1).find((e) => e.kind === "approval.requested")!;
    expect((req.payload as { intent?: string }).intent).toBe("publish kabir's draft");
  });

  test("contract ceremony precedes approval; the grant is asked for exactly once", async () => {
    const rig = await makeRig();
    rig.broker.registerCapability("fs:workspace#write", aakash);
    let approvals = 0;
    const loop = rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE), {
      onApprovalNeeded: async (approvalId) => {
        approvals++;
        rig.broker.resolve(approvalId, aakash, "approved");
        return { resolution: "approved", resolvedBy: aakash };
      },
    });
    await loop.runTurn(kabir, "go");
    expect(approvals).toBe(1);
    const seq = kinds(rig.ledger.events(rig.s1));
    expect(seq.indexOf("contract.signed")).toBeLessThan(seq.indexOf("approval.requested"));
    const result = rig.ledger.events(rig.s1).filter((e) => e.kind === "tool.result").at(-1)!;
    expect((result.payload as { executedAs: Principal }).executedAs).toEqual(aakash);
  });
});

describe("projections digest the new event kinds", () => {
  test("contextProjection over a contract-heavy session yields a valid transcript with the tool exchanges intact", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "write the note");
    const messages = contextProjection(rig.ledger.branch(rig.s1));
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]!.role).toBe("user");
    const toolMsgs = messages.filter((m) => m.toolCall || m.toolResult);
    expect(toolMsgs.length).toBeGreaterThanOrEqual(4); // both calls and both results survived
    // Contract system events must not masquerade as speech.
    for (const m of messages) {
      if (m.role === "assistant" && !m.toolCall) expect(m.text).not.toContain("contract.signed");
    }
  });

  test("timelineProjection resumes cleanly from a cursor inside the ceremony", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    const evts = rig.ledger.events(rig.s1);
    const signedIdx = evts.findIndex((e) => e.kind === "contract.signed");
    const after = timelineProjection(evts, evts[signedIdx]!.id);
    expect(after.length).toBe(evts.length - signedIdx - 1);
    expect(kinds(after)).toContain("tool.result"); // everything after the cursor, nothing before
    expect(kinds(after)).not.toContain("message.user");
  });

  test("replay is stable: reading the session twice yields identical event streams", async () => {
    const rig = await makeRig();
    await rig.loopFor(rig.s1, new FakeProvider(SIGN_THEN_WRITE)).runTurn(aakash, "go");
    const a = rig.ledger.events(rig.s1);
    const b = rig.ledger.events(rig.s1);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    // And ids are strictly increasing — the order IS the record.
    for (let i = 1; i < a.length; i++) expect(a[i]!.id > a[i - 1]!.id).toBe(true);
  });
});
