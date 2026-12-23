// contract_unbind: removal exists but is guarded — only the owner's own
// project-book rule, always behind a human confirmation (a built-in policy
// floor, on even when no policy is configured). Equivalent authority to a
// human editing the file, with the audit trail the file edit never had.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  ContractBook,
  contractTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Contract,
  type Principal,
  type ToolCtx,
} from "../src";

const aakash: Principal = { kind: "user", id: "aakash" };
const rule = (id: string, owner?: string): Contract => ({
  id,
  mode: "sign",
  terms: "the rule",
  tools: "send_*",
  ...(owner !== undefined ? { owner } : {}),
});
const asUser = (id: string): ToolCtx => ({ sessionId: "s1", author: { kind: "user", id } }) as unknown as ToolCtx;

function toolRig(contracts: Contract[], unpersist?: (id: string) => void) {
  const book = new ContractBook(contracts);
  const removed: string[] = [];
  const tools = contractTools(book, {
    persist: () => {},
    unpersist: unpersist ?? ((id) => void removed.push(id)),
  });
  return { book, removed, unbind: tools.find((t) => t.spec.name === "contract_unbind")! };
}

describe("contract_unbind (tool)", () => {
  test("the owner unbinds their own rule: unpersisted and gone from the live book", async () => {
    const { book, removed, unbind } = toolRig([rule("my-rule", "aakash")]);
    const out = await unbind.run({ id: "my-rule" }, asUser("aakash"));
    expect(out).toContain("unbound 'my-rule'");
    expect(removed).toEqual(["my-rule"]);
    expect(book.list()).toHaveLength(0);
  });

  test("someone else's rule is refused, and they are named", async () => {
    const { book, unbind } = toolRig([rule("kabirs-rule", "kabir")]);
    const out = await unbind.run({ id: "kabirs-rule" }, asUser("aakash"));
    expect(out).toContain("kabir's rule");
    expect(book.list()).toHaveLength(1);
  });

  test("profile-merged and org contracts are refused at the id", async () => {
    const { book, unbind } = toolRig([rule("kabir/human-voice", "kabir"), rule("org/data-handling")]);
    expect(await unbind.run({ id: "kabir/human-voice" }, asUser("kabir"))).toContain("member's profile");
    expect(await unbind.run({ id: "org/data-handling" }, asUser("aakash"))).toContain("org book");
    expect(book.list()).toHaveLength(2);
  });

  test("an unpersist refusal (not the project book's contract) leaves the live book intact", async () => {
    const { book, unbind } = toolRig([rule("personal-rule", "aakash")], () => {
      throw new Error("not in the project book");
    });
    await expect(unbind.run({ id: "personal-rule" }, asUser("aakash"))).rejects.toThrow("not in the project book");
    expect(book.list()).toHaveLength(1);
  });

  test("unknown id errors; without an unpersist hook the tool is absent", async () => {
    const { unbind } = toolRig([]);
    expect(await unbind.run({ id: "ghost" }, asUser("aakash"))).toContain("no contract 'ghost'");
    const tools = contractTools(new ContractBook([]), { persist: () => {} });
    expect(tools.some((t) => t.spec.name === "contract_unbind")).toBe(false);
  });
});

describe("contract_unbind (default guard in the loop)", () => {
  async function loopRig(resolution: "approved" | "denied", configuredPolicy?: Record<string, Record<string, "allow">>) {
    let t = 1_700_000_000_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sax-unbind-"));
    const book = new ContractBook([rule("my-rule", "aakash")]);
    const removed: string[] = [];
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "contract_unbind", { id: "my-rule", _intent: "aakash asked to drop the rule" }),
      FakeProvider.text("done"),
    ]);
    let asked = 0;
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: contractTools(book, { persist: () => {}, unpersist: (id) => void removed.push(id) }),
      broker: new CapabilityBroker({ now: () => t++ }),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
      ...(configuredPolicy !== undefined ? { policy: configuredPolicy } : {}), // note: often ABSENT — the guard is built in
      onApprovalNeeded: async () => {
        asked++;
        return { resolution, resolvedBy: aakash };
      },
    });
    await loop.runTurn(aakash, "remove my-rule");
    return { ledger, sessionId, book, removed, asked: () => asked };
  }

  test("with NO configured policy, an unbind still parks on a human confirmation", async () => {
    const r = await loopRig("approved");
    expect(r.asked()).toBe(1);
    const requested = r.ledger.events(r.sessionId).find((e) => e.kind === "approval.requested");
    expect((requested?.payload as { capability?: string }).capability).toBe("policy:contract_unbind");
    expect(r.removed).toEqual(["my-rule"]);
    expect(r.book.list()).toHaveLength(0);
  });

  test("a denied confirmation keeps the contract", async () => {
    const r = await loopRig("denied");
    expect(r.removed).toEqual([]);
    expect(r.book.list()).toHaveLength(1);
  });

  test("an explicit configured allow overrides the built-in floor", async () => {
    const r = await loopRig("approved", { contract_unbind: { "*": "allow" } });
    expect(r.asked()).toBe(0); // no confirmation — the user chose to loosen
    expect(r.removed).toEqual(["my-rule"]);
  });
});
