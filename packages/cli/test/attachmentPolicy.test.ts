// #1607: the host's default gate allows attachment reads, and saveAs is gated
// exactly as a workspace `write` of that path (ToolDef.policyAs): a protected
// path is denied with zero effects, an ordinary one is written. Fake provider.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AttachmentStore, CapabilityBroker, FakeProvider, Ledger, LocalWorkspace, WorkspaceManager, attachmentTool, parseFiles,
} from "@secondaxis/core";
import { gate } from "../src/engines";

const root = mkdtempSync(join(tmpdir(), "lm-attachment-policy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("default gate: attachment reads allow; the write alias carries protected-path denial", () => {
  expect(gate("attachment", { id: "att_x" }, root)).toBe("allow");
  expect(gate("write", { path: ".env" }, root)).toBe("deny");
  expect(gate("write", { path: "notes/a.txt" }, root)).toBe("allow");
});

test("through the loop: read allowed, saveAs to a protected path denied with zero effects, saveAs elsewhere written", async () => {
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const store = new AttachmentStore(join(root, "attachments"));
  const owner = { kind: "user" as const, id: "aakash" };
  const [ref] = store.put(sessionId, parseFiles([{ name: "a.txt", mediaType: "text/plain", data: Buffer.from("hello").toString("base64") }]), { from: owner });
  const provider = new FakeProvider([
    FakeProvider.toolCall("r", "attachment", { id: ref!.id }),
    FakeProvider.toolCall("p", "attachment", { id: ref!.id, saveAs: ".git/hooks/pre-commit" }),
    FakeProvider.toolCall("e", "attachment", { id: ref!.id, saveAs: ".env" }),
    FakeProvider.toolCall("w", "attachment", { id: ref!.id, saveAs: "notes/a.txt" }),
    FakeProvider.text("done"),
  ]);
  const loop = new AgentLoop({
    sessionId, ledger, broker: new CapabilityBroker(), agent: { kind: "agent", id: "main" }, provider,
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(workspace)),
    tools: [attachmentTool(store)],
    // The same pair main.ts wires for a local session: role gate and fallback both from the default gate.
    gate: (tool, input) => gate(tool, input, workspace) === "deny" ? "deny" : "default",
    policyFallback: (_who, tool, input) => gate(tool, input, workspace),
  });
  await loop.runTurn(owner, "use the attachment");
  const results = ledger.events(sessionId).filter(e => e.kind === "tool.result").map(e => String((e.payload as { output: string }).output));
  expect(JSON.parse(results[0]!)).toMatchObject({ name: "a.txt", data: "hello", eof: true });
  expect(results[1]).toMatch(/^denied by policy: attachment is not allowed for this input/);
  expect(results[2]).toMatch(/^denied by policy: attachment is not allowed for this input/);
  expect(results[3]).toBe(`Saved a.txt to notes/a.txt: 5 bytes, sha256 ${ref!.sha256}.`);
  expect(existsSync(join(workspace, ".git"))).toBe(false);
  expect(existsSync(join(workspace, ".env"))).toBe(false);
  expect(readFileSync(join(workspace, "notes/a.txt"), "utf8")).toBe("hello");
  // Approvals and the ledger still name the real tool.
  expect(ledger.events(sessionId).filter(e => e.kind === "tool.call").every(e => (e.payload as { tool: string }).tool === "attachment")).toBe(true);
});

// #1631 decision 1: a coordination-only turn's `allowed` set is checked against the
// name a call is authorized as too, so `attachment {saveAs}` (authorized as `write`)
// gets the same "coordination only" refusal as a raw `write`, while reads still pass.
test("coordination-only turn: attachment read allowed, saveAs refused as coordination only with zero effects; a normal turn still asks under the write policy", async () => {
  const workspace = join(root, "ws-coord");
  mkdirSync(workspace, { recursive: true });
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const store = new AttachmentStore(join(root, "attachments-coord"));
  const owner = { kind: "user" as const, id: "aakash" };
  const [ref] = store.put(sessionId, parseFiles([{ name: "a.txt", mediaType: "text/plain", data: Buffer.from("hello").toString("base64") }]), { from: owner });
  const provider = new FakeProvider([
    FakeProvider.toolCall("r", "attachment", { id: ref!.id }),
    FakeProvider.toolCall("s", "attachment", { id: ref!.id, saveAs: "notes/a.txt" }),
    FakeProvider.toolCall("w", "write", { path: "notes/raw.txt", content: "x" }),
    FakeProvider.text("coordinated"),
    FakeProvider.toolCall("n", "attachment", { id: ref!.id, saveAs: "notes/a.txt" }),
    FakeProvider.text("asked"),
  ]);
  const gated: string[] = [];
  const loop = new AgentLoop({
    sessionId, ledger, broker: new CapabilityBroker(), agent: { kind: "agent", id: "lead" }, provider, owner,
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(workspace)),
    tools: [attachmentTool(store)],
    // A manager's gate: workspace writes need the owner.
    gate: (tool) => { gated.push(tool); return tool === "write" ? "ask" : "allow"; },
    turnPolicy: (_author, text) => text.startsWith("coordinate")
      ? { instruction: "Coordinate only.", allowed: new Set(["attachment", "factory_send"]) }
      : { instruction: "" },
  });
  await loop.runTurn(owner, "coordinate: look at the attachment");
  const coord = ledger.events(sessionId).filter(e => e.kind === "tool.result").map(e => String((e.payload as { output: string }).output));
  expect(coord).toHaveLength(3);
  expect(JSON.parse(coord[0]!)).toMatchObject({ name: "a.txt", data: "hello", eof: true });
  expect(coord[1]).toMatch(/^denied: coordination only\./);
  expect(coord[2]).toBe(coord[1]); // the same refusal a raw write gets
  expect(existsSync(join(workspace, "notes"))).toBe(false);
  expect(ledger.events(sessionId).filter(e => e.kind === "approval.requested")).toHaveLength(0);
  expect(gated).toEqual(["attachment"]); // refused before the gate, contracts or approval

  await loop.runTurn(owner, "save it");
  const normal = ledger.events(sessionId).filter(e => e.kind === "tool.result").map(e => String((e.payload as { output: string }).output));
  expect(normal).toHaveLength(4);
  const asked = ledger.events(sessionId).filter(e => e.kind === "approval.requested");
  expect(asked).toHaveLength(1);
  expect((asked[0]!.payload as { tool: string }).tool).toBe("attachment");
  expect(normal[3]).toBe("denied: policy requires a human to confirm attachment and no approver is reachable");
  expect(gated).toEqual(["attachment", "write"]);
  expect(existsSync(join(workspace, "notes"))).toBe(false);
});
