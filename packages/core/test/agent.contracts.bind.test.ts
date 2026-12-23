// contract_bind: the agent authors a contract on request — live in the
// session, persisted through the hook, append-only, attributed to the human
// whose ask it is. Validation refuses everything that would bind badly.
import { describe, expect, test } from "bun:test";
import { ContractBook, contractTools, type Contract, type ToolCtx } from "../src";

const asUser = (id: string): ToolCtx =>
  ({ sessionId: "s1", author: { kind: "user", id } }) as unknown as ToolCtx;
const asAgentFor = (userId: string): ToolCtx =>
  ({ sessionId: "s1", author: { kind: "agent", id: "main", onBehalfOf: userId } }) as unknown as ToolCtx;

function rig() {
  const book = new ContractBook([]);
  const persisted: Contract[] = [];
  const tools = contractTools(book, { persist: (c) => void persisted.push(c) });
  const bind = tools.find((t) => t.spec.name === "contract_bind")!;
  return { book, persisted, bind };
}

describe("contract_bind", () => {
  test("binds live and persists, attributed to the requesting user", async () => {
    const { book, persisted, bind } = rig();
    const out = await bind.run(
      { id: "no-external-email", mode: "sign", terms: "No email leaves the org domain without review.", tools: "mcp__gmail__*" },
      asUser("aakash"),
    );
    expect(out).toContain("bound 'no-external-email'");

    // Live: the book gates matching tools right now.
    const gate = await book.gate({ sessionId: "s1", tool: "mcp__gmail__send_email", input: {} });
    expect(gate.proceed).toBe(false);

    // Persisted, with owner = the human, not the agent.
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.owner).toBe("aakash");
  });

  test("an agent binding on behalf of a user attributes the user", async () => {
    const { persisted, bind } = rig();
    await bind.run({ id: "tidy-tickets", mode: "inject", terms: "Every ticket gets a component label.", tools: "mcp__*jira__*" }, asAgentFor("kabir"));
    expect(persisted[0]!.owner).toBe("kabir");
  });

  test("append-only: an existing id is refused and nothing persists", async () => {
    const { book, persisted, bind } = rig();
    await bind.run({ id: "x-rule", mode: "inject", terms: "first", tools: "bash" }, asUser("aakash"));
    const out = await bind.run({ id: "x-rule", mode: "sign", terms: "sneaky replacement", tools: "bash" }, asUser("aakash"));
    expect(out).toContain("already exists");
    expect(persisted).toHaveLength(1);
    expect(book.list()).toHaveLength(1);
    expect(book.list()[0]!.terms).toBe("first");
  });

  test("validation: bad ids, bad modes, empty terms, unbound scope, bad regexes", async () => {
    const { persisted, bind } = rig();
    const cases: Array<Record<string, unknown>> = [
      { id: "Has Spaces", mode: "sign", terms: "t", tools: "bash" },
      { id: "ok-id", mode: "maybe", terms: "t", tools: "bash" },
      { id: "ok-id", mode: "sign", terms: "   ", tools: "bash" },
      { id: "ok-id", mode: "sign", terms: "t" }, // neither tools nor intents
      { id: "ok-id", mode: "sign", terms: "t", intents: "([unclosed" },
      { id: "ok-id", mode: "verify", terms: "t", tools: "bash" }, // verify without checker
      { id: "ok-id", mode: "verify", terms: "t", tools: "bash", checker: { kind: "regex", pattern: "([" } },
      { id: "ok-id", mode: "verify", terms: "t", tools: "bash", checker: { kind: "vibes" } },
    ];
    for (const input of cases) {
      const out = await bind.run(input, asUser("aakash"));
      expect(out.startsWith("error:"), `expected refusal for ${JSON.stringify(input)}, got: ${out}`).toBe(true);
    }
    expect(persisted).toHaveLength(0);
  });

  test("a verify contract with a regex checker enforces from the next matching call", async () => {
    const { book, bind } = rig();
    await bind.run(
      {
        id: "no-em-dash",
        mode: "verify",
        terms: "Email bodies avoid AI-styled em dashes.",
        tools: "send_email",
        checker: { kind: "regex", pattern: "—", forbid: true, field: "body", reason: "reads as AI boilerplate" },
      },
      asUser("aakash"),
    );
    const bad = await book.gate({ sessionId: "s1", tool: "send_email", input: { body: "hello — world" } });
    expect(bad.proceed).toBe(false);
    const good = await book.gate({ sessionId: "s1", tool: "send_email", input: { body: "hello world" } });
    expect(good.proceed).toBe(true);
  });

  test("a failed persist aborts the bind — no live-only contracts", async () => {
    const book = new ContractBook([]);
    const tools = contractTools(book, {
      persist: () => {
        throw new Error("disk says no");
      },
    });
    const bind = tools.find((t) => t.spec.name === "contract_bind")!;
    await expect(bind.run({ id: "doomed", mode: "sign", terms: "t", tools: "bash" }, asUser("aakash"))).rejects.toThrow("disk says no");
    expect(book.list()).toHaveLength(0);
  });

  test("without a persist hook the tool is not offered at all", () => {
    const tools = contractTools(new ContractBook([]));
    expect(tools.some((t) => t.spec.name === "contract_bind")).toBe(false);
  });

  test("contract_bind carries intent (not exempt) so policy can gate contract creation", () => {
    const { bind } = rig();
    expect(bind.intentExempt).not.toBe(true);
  });
});
