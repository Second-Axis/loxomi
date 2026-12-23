// Per-speaker memory in multiplayer sessions: retrieval follows the speaker,
// saves file under the speaker, identity cards cover the roster — and B's
// words can never mint or read memories in A's personal space.
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { MemoryStore } from "../src/memory/store";
import { HashEmbedder } from "../src/memory/embedder";
import { AgentLoop } from "../src/agent/loop";
import { FakeProvider } from "../src/agent/provider";
import { coreTools } from "../src/agent/tools";
import { LocalWorkspace, WorkspaceManager } from "../src/agent/workspace";
import { DEFAULT_SUBJECTS, type Principal } from "../src/types";

const alice: Principal = { kind: "user", id: "alice", name: "alice" };
const bob: Principal = { kind: "user", id: "bob", name: "bob" };
const agent = { kind: "agent" as const, id: "main" };

function seededStore(): MemoryStore {
  let t = 1_700_000_000_000;
  const store = new MemoryStore(":memory:", {
    embedder: new HashEmbedder(),
    subjects: DEFAULT_SUBJECTS,
    now: () => t++,
  });
  const save = (user: string, content: string, memoryType: "preference" | "fact" = "preference") =>
    store.save({
      content,
      memoryType,
      subject: "conventions",
      namespace: { org: "local", user },
      provenance: { kind: "chat", tool: "seed", ref: "t", occurredAt: "2026-08-01T00:00:00Z" },
      author: { kind: "user", id: user },
    });
  save("alice", "alice always wants tabs, never spaces");
  save("alice", "alice's secret project codename is NIGHTJAR", "fact");
  save("bob", "bob always wants two-space indentation");
  return store;
}

async function makeHarness(provider: FakeProvider, store: MemoryStore) {
  let t = 1_700_000_100_000;
  const ledger = new Ledger(":memory:", { now: () => t++ });
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-mu-"));
  const viewerOf = (id: string) => ({ principal: { kind: "user" as const, id }, org: "local", namespaces: [] });
  const loop = new AgentLoop({
    ledger,
    provider,
    tools: coreTools({ subjects: DEFAULT_SUBJECTS }),
    broker: new CapabilityBroker({ now: () => t++ }),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    sessionId,
    agent,
    memory: {
      store,
      viewer: viewerOf("alice"),
      namespace: { org: "local", user: "alice" },
      viewerFor: (author) => viewerOf(author.id),
      namespaceFor: (author) => ({ org: "local", user: author.id }),
      roster: () => [alice, bob],
    },
  });
  return { ledger, sessionId, loop, store };
}

describe("per-speaker memory in multiplayer", () => {
  test("identity cards: one per roster member, each from their OWN pins", async () => {
    const provider = new FakeProvider([FakeProvider.text("ok")]);
    const h = await makeHarness(provider, seededStore());
    await h.loop.runTurn(alice, "hello");
    const system = provider.requests[0]!.system;
    expect(system).toContain('<identity-card user="alice">');
    expect(system).toContain("tabs, never spaces");
    expect(system).toContain('<identity-card user="bob">');
    expect(system).toContain("two-space indentation");
    // bob's card contains only bob's content, alice's only alice's.
    const bobCard = system.slice(system.indexOf('user="bob"'));
    expect(bobCard).not.toContain("tabs, never spaces");
  });

  test("retrieval follows the speaker: bob's question searches bob's memory, not alice's secrets", async () => {
    const provider = new FakeProvider([FakeProvider.text("a"), FakeProvider.text("b")]);
    const h = await makeHarness(provider, seededStore());
    await h.loop.runTurn(bob, "what is the secret project codename called NIGHTJAR again, what indentation");
    const injected = h.ledger
      .events(h.sessionId)
      .filter((e) => e.kind === "memory.injected")
      .map((e) => String(e.payload))
      .join("\n");
    // bob's retrieval may surface bob's own memories, never alice's fact.
    expect(injected).not.toContain("NIGHTJAR");
  });

  test("memory_save by bob files under bob's namespace — cross-contamination is impossible", async () => {
    const store = seededStore();
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "memory_save", {
        content: "bob prefers rebase over merge for feature branches",
        memoryType: "preference",
        subject: "conventions",
      }),
      FakeProvider.text("saved"),
    ]);
    const h = await makeHarness(provider, store);
    await h.loop.runTurn(bob, "remember my rebase preference");

    const bobViewer = { principal: bob, org: "local", namespaces: [] };
    const aliceViewer = { principal: alice, org: "local", namespaces: [] };
    const inBob = store.search("rebase over merge feature branches", bobViewer, { k: 5 });
    const inAlice = store.search("rebase over merge feature branches", aliceViewer, { k: 5 });
    expect(inBob.results.some((r) => "content" in r.memory && r.memory.content.includes("rebase"))).toBe(true);
    expect(inAlice.results.some((r) => "content" in r.memory && r.memory.content.includes("rebase"))).toBe(false);
    // And the record's author is bob.
    const saved = inBob.results.find((r) => "content" in r.memory && r.memory.content.includes("rebase"))!;
    expect(("author" in saved.memory ? saved.memory.author : null)).toMatchObject({ kind: "user", id: "bob" });
  });

  test("memory_search by bob cannot reach alice's personal memories", async () => {
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "memory_search", { query: "secret project codename NIGHTJAR" }),
      FakeProvider.text("done"),
    ]);
    const h = await makeHarness(provider, seededStore());
    await h.loop.runTurn(bob, "search memory for the codename");
    const result = h.ledger.events(h.sessionId).find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).not.toContain("NIGHTJAR");
  });

  test("without viewerFor, everything resolves to the fixed viewer (single-user unchanged)", async () => {
    const store = seededStore();
    const provider = new FakeProvider([FakeProvider.text("ok")]);
    let t = 1_700_000_200_000;
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sah-single-"));
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: coreTools(),
      broker: new CapabilityBroker({ now: () => t++ }),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent,
      memory: {
        store,
        viewer: { principal: alice, org: "local", namespaces: [] },
        namespace: { org: "local", user: "alice" },
      },
    });
    await loop.runTurn(alice, "hello");
    const system = provider.requests[0]!.system;
    expect(system).toContain('<identity-card user="alice">');
    expect(system).not.toContain('user="bob"');
  });
});
