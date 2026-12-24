// A turn a teammate starts, and agent work delegated from it, in a shared chat (docs/factory-team.md): the owner's
// personal tools are withheld (not listed, refused), and memory reads and writes stay in the teammate's own lane.
import { expect, test } from "bun:test";
import { AgentLoop } from "../src/agent/loop";
import { FakeProvider } from "../src/agent/provider";
import { coreTools, type ToolDef } from "../src/agent/tools";
import { WorkspaceManager } from "../src/agent/workspace";
import { Ledger } from "../src/ledger";
import { HashEmbedder } from "../src/memory/embedder";
import { MemoryStore } from "../src/memory/store";
import { CapabilityBroker } from "../src/policy/broker";
import { DEFAULT_SUBJECTS, type Principal } from "../src/types";

const owner = { kind: "user", id: "alice", name: "alice" } as const;
const mate = { kind: "user", id: "bob", name: "bob" } as const;
const peer = { kind: "agent", id: "orchestrator" } as const;
const viewer = (id: string) => ({ principal: { kind: "user" as const, id }, org: "local", namespaces: [] });

function rig(turns: ConstructorParameters<typeof FakeProvider>[0], othersWork?: () => boolean) {
  let t = 1_700_000_000_000;
  const store = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS, now: () => t++ });
  store.save({ content: "the launch codename is NIGHTJAR", memoryType: "fact", subject: "conventions", namespace: { org: "local", user: "alice" },
    provenance: { kind: "chat", tool: "seed", ref: "t", occurredAt: "2026-08-01T00:00:00Z" }, author: owner });
  const calls: string[] = [];
  const tool = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({ ...extra, intentExempt: true, capability: () => null,
    spec: { name, description: name, inputSchema: { type: "object", properties: {} } }, run: async () => { calls.push(name); return name + " ran"; } } as ToolDef);
  const provider = new FakeProvider(turns), ledger = new Ledger(":memory:", { now: () => t++ }), sessionId = ledger.createSession();
  const loop = new AgentLoop({ ledger, provider, sessionId, owner, agent: { kind: "agent", id: "lead" },
    broker: new CapabilityBroker({ now: () => t++ }), workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
    tools: [...coreTools({ subjects: DEFAULT_SUBJECTS }), tool("mcp__jira__list"), tool("mcp__github__list"),
      tool("shared_alias", { policyAs: () => ({ tool: "mcp__jira__list", input: {} }) })],
    ownerOnlyTools: name => name.startsWith("mcp__jira__"), ...(othersWork ? { othersWork } : {}),
    memory: { store, viewer: viewer("alice"), namespace: { org: "local", user: "alice" },
      // As the host wires it: an agent's own work belongs to the host's owner.
      viewerFor: a => viewer(a.kind === "user" ? a.id : "alice"), namespaceFor: a => ({ org: "local", user: a.kind === "user" ? a.id : "alice" }) } });
  const listed = (i: number) => provider.requests[i]!.tools.map(x => x.name);
  const outputs = () => ledger.events(sessionId).filter(e => e.kind === "tool.result").map(e => String((e.payload as { output: string }).output));
  const request = (i: number) => JSON.stringify(provider.requests[i]);
  return { loop, store, calls, listed, outputs, ledger, sessionId, request };
}
const call = (name: string, input: object = {}) => FakeProvider.toolCall("c-" + name, name, input as never);
const done = () => FakeProvider.text("done");

/** The two ways a turn works for a teammate, and the two ways it works for the owner. */
const run = (loop: AgentLoop, who: Principal, by: "message" | "delegated", text = "go") =>
  by === "message" ? loop.runTurn(who, text) : loop.runTurn(peer, text, { initiator: { kind: "user", id: who.id } });

for (const by of ["message", "delegated"] as const) {
  test(`owner-only tools are neither listed nor callable on a teammate's ${by} turn, also under another name`, async () => {
    const h = rig([call("mcp__jira__list"), call("shared_alias"), call("mcp__github__list"), done()]);
    await run(h.loop, mate, by);
    expect(h.listed(0)).not.toContain("mcp__jira__list");
    expect(h.listed(0)).toContain("mcp__github__list");
    expect(h.calls).toEqual(["mcp__github__list"]);
    expect(h.outputs().filter(o => o.startsWith("denied: this tool uses the owner's personal integrations"))).toHaveLength(2);
  });

  test(`the owner's ${by} turn keeps them`, async () => {
    const h = rig([call("mcp__jira__list"), done()]);
    await run(h.loop, owner, by);
    expect(h.listed(0)).toContain("mcp__jira__list");
    expect(h.calls).toEqual(["mcp__jira__list"]);
  });

  test(`memory on a teammate's ${by} turn is theirs: the owner's is not found, and a save is filed under them`, async () => {
    const h = rig([call("memory_search", { query: "launch codename NIGHTJAR" }),
      call("memory_save", { content: "release branches are cut on Tuesdays", memoryType: "fact", subject: "conventions" }), done()]);
    await run(h.loop, mate, by, "what is the launch codename NIGHTJAR");
    const text = JSON.stringify(h.ledger.events(h.sessionId).filter(e => e.kind === "tool.result" || e.kind === "memory.injected").map(e => e.payload));
    expect(text).not.toContain("the launch codename is");
    const found = (id: string) => h.store.search("release branches cut Tuesdays", viewer(id), { k: 5 }).results
      .some(r => "content" in r.memory && r.memory.content.includes("Tuesdays"));
    expect([found("bob"), found("alice")]).toEqual([true, false]);
  });
}

test("memory on agent work the owner started stays the owner's", async () => {
  const h = rig([call("memory_search", { query: "launch codename NIGHTJAR" }), done()]);
  await run(h.loop, owner, "delegated");
  expect(h.outputs().join()).toContain("the launch codename is NIGHTJAR");
});

// ---- the teammate's own integrations (initiatorTools) ----------------------------------------------------------------
function ownRig(turns: ConstructorParameters<typeof FakeProvider>[0], extra: Partial<ConstructorParameters<typeof AgentLoop>[0]> = {}) {
  let t = 1_700_000_000_000;
  const calls: string[] = [], opened: string[] = [], closed: string[] = [], asked: { id: string; owner: Principal }[] = [];
  const tool = (name: string, by: string, capability: string | null): ToolDef => ({ grounded: false, intentExempt: true, capability: () => capability,
    spec: { name, description: name, inputSchema: { type: "object", properties: {} } }, run: async () => { calls.push(by + " " + name); return by + "'s " + name; } });
  const provider = new FakeProvider(turns), ledger = new Ledger(":memory:", { now: () => t++ }), sessionId = ledger.createSession();
  const broker = new CapabilityBroker({ now: () => t++ });
  broker.registerCapability("mcp:linear", owner);
  const loop: AgentLoop = new AgentLoop({ ledger, provider, sessionId, owner, agent: { kind: "agent", id: "lead" }, broker,
    workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
    tools: [tool("mcp__linear__search", "alice", "mcp:linear"), tool("factory_send", "host", null)],
    ownerOnlyTools: name => name.startsWith("mcp__linear__"),
    async initiatorTools(who) {
      opened.push(who.id);
      if (who.id !== "bob") return undefined;
      broker.registerCapability("mcp:bob/linear", mate);
      return { tools: [tool("mcp__linear__search", "bob", "mcp:bob/linear")], close: () => closed.push("bob") };
    },
    // Whoever is asked says yes, as themselves: the broker refuses anyone who is not the approval's owner.
    onApprovalNeeded: async id => {
      const a = broker.getApproval(id)!;
      asked.push({ id, owner: a.owner });
      broker.resolve(id, a.owner, "approved");
      return { resolution: "approved", resolvedBy: a.owner };
    }, ...extra });
  const outputs = () => ledger.events(sessionId).filter(e => e.kind === "tool.result").map(e => String((e.payload as { output: string }).output));
  const said = () => ledger.events(sessionId).filter(e => e.kind === "message.user");
  return { loop, calls, opened, closed, asked, outputs, said, effort: (i: number) => provider.requests[i]!.effort, listed: (i: number) => provider.requests[i]!.tools.map(x => x.name) };
}

test("a teammate's own tools are listed and run on their message, as them and unasked, and closed when the turn ends", async () => {
  const h = ownRig([call("mcp__linear__search"), done()]);
  await run(h.loop, mate, "message");
  expect(h.listed(0).filter(n => n === "mcp__linear__search")).toHaveLength(1);
  expect(h.calls).toEqual(["bob mcp__linear__search"]);
  expect([h.asked, h.opened, h.closed]).toEqual([[], ["bob"], ["bob"]]);
});

test("while their servers open, the message is already in the chat and the turn keeps the effort it started with", async () => {
  let open!: () => void;
  const h = ownRig([done()], { effort: "high", initiatorTools: () => new Promise(r => { open = () => r(undefined); }) });
  const turn = run(h.loop, mate, "message");
  while (!open) await Bun.sleep(1);
  expect(h.said()).toHaveLength(1);
  h.loop.setEffort("max");
  open();
  await turn;
  expect(h.effort(0)).toBe("high");
});

test("the owner's and another teammate's turns never get them: the owner keeps their own, the other has neither", async () => {
  const h = ownRig([done(), call("mcp__linear__search"), done(), call("mcp__linear__search"), done()]);
  await run(h.loop, mate, "message");
  await run(h.loop, owner, "message");
  expect(h.calls).toEqual(["alice mcp__linear__search"]);
  await run(h.loop, { kind: "user", id: "carol" }, "message");
  expect(h.listed(3)).not.toContain("mcp__linear__search");
  expect(h.calls).toEqual(["alice mcp__linear__search"]);
  expect(h.outputs().at(-1)).toStartWith("denied: this tool uses the owner's personal integrations");
  expect(h.opened).toEqual(["bob", "carol"]);
});

test("on agent work delegated from their turn, a call asks the teammate, not the owner", async () => {
  const h = ownRig([call("mcp__linear__search"), done()]);
  await run(h.loop, mate, "delegated");
  expect(h.asked.map(a => a.owner)).toEqual([mate]);
  expect(h.calls).toEqual(["bob mcp__linear__search"]);
});

test("an ask rule on their own tool asks the teammate; on anything else on their turn it asks the owner", async () => {
  const h = ownRig([call("mcp__linear__search"), call("factory_send"), done()], { policy: { mcp__linear__search: { "*": "ask" }, factory_send: { "*": "ask" } } });
  await run(h.loop, mate, "message");
  expect(h.asked.map(a => a.owner)).toEqual([mate, owner]);
  expect(h.calls).toEqual(["bob mcp__linear__search", "host factory_send"]);
});

test("a coordination-only turn still gets what the teammate brought, but agent work handed to it does not", async () => {
  const limited = { turnPolicy: () => ({ allowed: new Set(["factory_send"]), instruction: "Coordinate only." }) };
  const direct = ownRig([call("mcp__linear__search"), done()], limited);
  await run(direct.loop, mate, "message");
  expect(direct.calls).toEqual(["bob mcp__linear__search"]);
  const handed = ownRig([call("mcp__linear__search"), done()], limited);
  await run(handed.loop, mate, "delegated");
  expect([handed.calls, handed.outputs()[0]!.slice(0, 26)]).toEqual([[], "denied: coordination only."]);
});

// The owner's message on a teammate's task runs on the owner's account. That is all it takes from the owner (task 858).
for (const by of ["message", "delegated"] as const) for (const theirs of [true, false])
  test(`the owner's word (${by}) on ${theirs ? "a teammate's" : "their own"} work ${theirs ? "brings none of" : "still brings"} their tools, memories and preferences`, async () => {
    const h = rig([call("mcp__jira__list"), call("memory_search", { query: "launch codename" }), done()], () => theirs);
    h.store.save({ content: "prefers TABS", memoryType: "preference", subject: "conventions", namespace: { org: "local", user: "alice" },
      provenance: { kind: "chat", tool: "seed", ref: "t", occurredAt: "2026-08-01T00:00:00Z" }, author: owner });
    await run(h.loop, owner, by, "what is the launch codename?");
    expect(h.listed(0).includes("mcp__jira__list")).toBe(!theirs);
    expect(h.calls).toEqual(theirs ? [] : ["mcp__jira__list"]);
    for (const word of ["NIGHTJAR", "prefers TABS"]) expect(h.request(0).includes(word)).toBe(!theirs);
    expect(h.outputs()[1]!.includes("NIGHTJAR")).toBe(!theirs);
  });
