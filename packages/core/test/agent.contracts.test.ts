// Intent chaining + contracts, across the scenarios that motivated them:
// a gmail bound to a human-voice contract, sign-mode acknowledgments, verify
// checkers bouncing bad input, JIT skill injection, and intent-scoped terms.
// Scripted provider throughout — the mock gmail MCP server is real, the
// model is not.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { ContractBook, type Contract, type ContractBookOpts } from "../src/policy/contracts";
import { AgentLoop } from "../src/agent/loop";
import { FakeProvider } from "../src/agent/provider";
import { coreTools, type ToolDef } from "../src/agent/tools";
import { contractTools } from "../src/agent/contractTools";
import { LocalWorkspace, WorkspaceManager } from "../src/agent/workspace";
import { mountMcpServers, type MountedMcp } from "../src/mcp/mount";
import type { Principal } from "../src/types";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
const agent = { kind: "agent" as const, id: "main" };
const GMAIL = join(import.meta.dir, "../../mcp-mocks/src/gmail.ts");

let mounted: MountedMcp[] = [];
afterEach(() => {
  for (const m of mounted) m.close();
  mounted = [];
});

async function gmailTools(): Promise<ToolDef[]> {
  const m = await mountMcpServers({ gmail: { command: "bun", args: [GMAIL] } });
  expect(m.failures).toEqual([]);
  mounted.push(m);
  return m.tools;
}

async function makeHarness(
  provider: FakeProvider,
  contracts: Contract[],
  opts: { extraTools?: ToolDef[]; book?: ContractBookOpts } = {},
) {
  let t = 1_700_000_000_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-ct-"));
  const book = new ContractBook(contracts, opts.book ?? {});
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: [...coreTools(), ...contractTools(book), ...(opts.extraTools ?? [])],
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent,
    contracts: book,
  });
  return { ledger, sessionId, loop };
}

const outputs = (h: { ledger: Ledger; sessionId: string }) =>
  h.ledger
    .events(h.sessionId)
    .filter((e) => e.kind === "tool.result")
    .map((e) => (e.payload as { output: string }).output);

const kinds = (h: { ledger: Ledger; sessionId: string }) => h.ledger.events(h.sessionId).map((e) => e.kind);

describe("intent chaining", () => {
  test("consequential tools require _intent in their schema; cheap reads are exempt", async () => {
    const provider = new FakeProvider([FakeProvider.text("hi")]);
    const h = await makeHarness(provider, []);
    await h.loop.runTurn(aakash, "hello");

    const specs = provider.requests[0]!.tools;
    const writeSpec = specs.find((s) => s.name === "write")!;
    expect((writeSpec.inputSchema.required as string[])).toContain("_intent");
    const bashSpec = specs.find((s) => s.name === "bash")!;
    expect((bashSpec.inputSchema.required as string[])).toContain("_intent");
    const readSpec = specs.find((s) => s.name === "read")!;
    expect((readSpec.inputSchema.required as string[] | undefined) ?? []).not.toContain("_intent");
    const memSpec = specs.find((s) => s.name === "memory_search")!;
    expect(JSON.stringify(memSpec.inputSchema)).not.toContain("_intent");
  });

  test("the intent is ledgered on tool.call and stripped before the tool runs", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "write", { path: "a.txt", content: "x", _intent: "save the draft" }),
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider, []);
    await h.loop.runTurn(aakash, "write it");

    const callEvt = h.ledger.events(h.sessionId).find((e) => e.kind === "tool.call")!;
    const p = callEvt.payload as { intent?: string; input: Record<string, unknown> };
    expect(p.intent).toBe("save the draft");
    expect(p.input._intent).toBeUndefined(); // the tool saw clean input
    expect(outputs(h)[0]).toBe("wrote a.txt"); // and it worked
  });
});

describe("contract scenarios", () => {
  const HUMAN_VOICE: Contract = {
    id: "human-voice",
    tools: "mcp__gmail__send_email",
    mode: "sign",
    terms: "Emails must read like a human wrote them: no 'I hope this email finds you well', no 'as an AI', no bullet-point walls. Short, direct, warm.",
    owner: "aakash",
  };

  test("scenario: fast path — discover, sign, send in one turn, zero bounces", async () => {
    const tools = await gmailTools();
    const send = { to: "shekhar@client.example", subject: "Re: Pilot scope", body: "Yes — approvals are in the pilot. More Friday." };
    const provider = new FakeProvider([
      FakeProvider.toolCall("c0", "contracts_for", { tool: "mcp__gmail__send_email" }),
      FakeProvider.toolCall("c1", "contract_sign", {
        contract: "human-voice",
        restatement: "I will write this email in a natural human voice, short and direct.",
      }),
      FakeProvider.toolCall("c2", "mcp__gmail__send_email", { ...send, _intent: "answer shekhar's scope question" }),
      FakeProvider.text("Sent."),
    ]);
    const h = await makeHarness(provider, [HUMAN_VOICE], { extraTools: tools });
    await h.loop.runTurn(aakash, "reply to shekhar");

    const out = outputs(h);
    expect(out[0]).toContain("contract 'human-voice'"); // discovery returned the terms
    expect(out[0]).toContain("human wrote them");
    expect(out[1]).toContain("signed 'human-voice'");
    expect(out[2]).toContain("sent #4 to shekhar@client.example");
    expect(kinds(h)).toContain("contract.signed");
    expect(kinds(h)).not.toContain("contract.presented"); // no bounce anywhere
    const signed = h.ledger.events(h.sessionId).find((e) => e.kind === "contract.signed")!;
    expect((signed.payload as { ack: string }).ack).toContain("human voice");
  });

  test("scenario: backstop — an unsigned call bounces with the terms, then sign and retry", async () => {
    const tools = await gmailTools();
    const send = { to: "a@b.c", subject: "hi", body: "short and human", _intent: "send update" };
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__gmail__send_email", send), // skipped discovery
      FakeProvider.toolCall("c2", "contract_sign", { contract: "human-voice", restatement: "human voice, short." }),
      FakeProvider.toolCall("c3", "mcp__gmail__send_email", send),
      FakeProvider.toolCall("c4", "mcp__gmail__send_email", { ...send, subject: "hi2" }), // still unlocked
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider, [HUMAN_VOICE], { extraTools: tools });
    await h.loop.runTurn(aakash, "send updates");

    const out = outputs(h);
    expect(out[0]).toContain("locked by a contract"); // the backstop is self-sufficient:
    expect(out[0]).toContain("human wrote them"); //     terms ride in the rejection
    expect(out[0]).toContain("contract_sign");
    expect(out[1]).toContain("signed 'human-voice'");
    expect(out[2]).toContain("sent #4");
    expect(out[3]).toContain("sent #5"); // signed once, unlocked for the session
    expect(kinds(h).filter((k) => k === "contract.presented").length).toBe(1);
  });

  test("a locked tool says so in its own definition; signing tools are never intent-taxed", async () => {
    const tools = await gmailTools();
    const provider = new FakeProvider([FakeProvider.text("hi")]);
    const h = await makeHarness(provider, [HUMAN_VOICE], { extraTools: tools });
    await h.loop.runTurn(aakash, "hello");

    const specs = provider.requests[0]!.tools;
    const sendSpec = specs.find((s) => s.name === "mcp__gmail__send_email")!;
    expect(sendSpec.description).toContain("[bound by contract: human-voice");
    const listSpec = specs.find((s) => s.name === "mcp__gmail__list_inbox")!;
    expect(listSpec.description).not.toContain("bound by contract"); // only the bound tool is marked
    const signSpec = specs.find((s) => s.name === "contract_sign")!;
    expect(JSON.stringify(signSpec.inputSchema)).not.toContain("_intent");
  });

  test("scenario: verify mode catches AI-speak in the body and the rewrite passes", async () => {
    const tools = await gmailTools();
    const verify: Contract = {
      id: "no-ai-speak",
      tools: "mcp__gmail__send_email",
      mode: "verify",
      terms: "No AI boilerplate in emails.",
      checker: {
        kind: "regex",
        pattern: "i hope this email finds you well|as an ai|i am an ai",
        forbid: true,
        field: "body",
        reason: "the body contains AI boilerplate",
      },
    };
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__gmail__send_email", {
        to: "shekhar@client.example",
        subject: "Re: Pilot",
        body: "Dear Shekhar, I hope this email finds you well. As an AI, I am pleased to confirm...",
        _intent: "reply to shekhar",
      }),
      FakeProvider.toolCall("c2", "mcp__gmail__send_email", {
        to: "shekhar@client.example",
        subject: "Re: Pilot",
        body: "Yes, approvals are in the pilot. Talk Friday.",
        _intent: "reply to shekhar",
      }),
      FakeProvider.text("Sent."),
    ]);
    const h = await makeHarness(provider, [verify], { extraTools: tools });
    await h.loop.runTurn(aakash, "reply to shekhar");

    const out = outputs(h);
    expect(out[0]).toContain("contract 'no-ai-speak' violation");
    expect(out[0]).toContain("AI boilerplate");
    expect(out[1]).toContain("sent #4");
    expect(kinds(h)).toContain("contract.violation");
    // The violating email was never sent: only the clean one is in the mock.
    const list = mounted[0]!.tools.find((t) => t.spec.name === "mcp__gmail__list_sent")!;
    const sentBox = await list.run({}, null as never);
    expect(sentBox).not.toContain("finds you well");
    expect(sentBox).toContain("Talk Friday");
  });

  test("scenario: a judge checker rejects, explains, and the retry passes", async () => {
    let calls = 0;
    const judge = async (prompt: string) => {
      calls++;
      expect(prompt).toContain("Input under review");
      return prompt.includes("robotic")
        ? { ok: false, reason: "reads like a template, not a person" }
        : { ok: true };
    };
    const verify: Contract = {
      id: "human-judge",
      tools: "write",
      mode: "verify",
      terms: "Prose must sound like a person wrote it.",
      checker: { kind: "judge", prompt: "Does this text read like natural human writing?" },
    };
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "write", { path: "post.md", content: "robotic template text", _intent: "draft the post" }),
      FakeProvider.toolCall("c2", "write", { path: "post.md", content: "a warm, specific opening line", _intent: "draft the post" }),
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider, [verify], { book: { judge } });
    await h.loop.runTurn(aakash, "draft it");

    const out = outputs(h);
    expect(out[0]).toContain("violation: reads like a template");
    expect(out[1]).toBe("wrote post.md");
    expect(calls).toBe(2);
  });

  test("scenario: an intent-bound contract injects a skill only when the intent matches", async () => {
    const skillBody = async (name: string) => (name === "frontend-design" ? "SKILL: use the design tokens, mobile-first." : null);
    const uiContract: Contract = {
      id: "design-on-prototype",
      tools: "write",
      intents: "prototype|ui|mockup",
      mode: "inject",
      terms: "UI work follows the frontend-design skill.",
      skill: "frontend-design",
    };
    const provider = new FakeProvider([
      // Non-UI write: the contract must NOT fire.
      FakeProvider.toolCall("c1", "write", { path: "notes.md", content: "notes", _intent: "jot down meeting notes" }),
      // UI write: bounced once with the skill body, then proceeds.
      FakeProvider.toolCall("c2", "write", { path: "home.html", content: "<div>", _intent: "prototype the landing page" }),
      FakeProvider.toolCall("c3", "write", { path: "home.html", content: "<main>", _intent: "prototype the landing page" }),
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider, [uiContract], { book: { skillBody } });
    await h.loop.runTurn(aakash, "notes, then prototype");

    const out = outputs(h);
    expect(out[0]).toBe("wrote notes.md"); // untouched by the contract
    expect(out[1]).toContain("frontend-design");
    expect(out[1]).toContain("design tokens"); // the skill body rode along
    expect(out[2]).toBe("wrote home.html");
  });
});
