import { expect, test } from "bun:test";
import { AgentLoop, CapabilityBroker, coreTools, FakeProvider, Ledger, WorkspaceManager } from "@secondaxis/core";
import { toolResultFailed } from "../src/ui";

test("a word in source code does not turn a legacy result into a denial", () => {
  expect(toolResultFailed('// server.ts\ntype Resolution = "approved" | "denied"')).toBe(false);
  expect(toolResultFailed("0 denied calls")).toBe(false);
  expect(toolResultFailed("denied by policy: ls is not allowed")).toBe(true);
  expect(toolResultFailed("denied: no approval")).toBe(true);
  expect(toolResultFailed("error: missing file")).toBe(true);
  expect(toolResultFailed("exit 2\nusage")).toBe(true);
});

test("file contents, filenames and shell output never override the actual outcome", async () => {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const provider = new FakeProvider([
    FakeProvider.toolCall("read", "read", { path: "test.txt" }),
    FakeProvider.toolCall("list", "ls", { path: "." }),
    FakeProvider.toolCall("ok", "bash", { command: "ok" }),
    FakeProvider.toolCall("bad", "bash", { command: "bad" }),
    FakeProvider.toolCall("missing", "read", { path: "missing" }),
    FakeProvider.toolCall("blocked", "write", { path: "locked", content: "x" }),
    FakeProvider.text("done"),
  ]);
  const loop = new AgentLoop({
    ledger, sessionId, provider, agent: { kind: "agent", id: "main" },
    broker: new CapabilityBroker(), tools: coreTools(), policy: { write: { "*": "deny" } },
    workspaces: new WorkspaceManager("lazy", async () => ({
      id: "fixture", kind: "local",
      readFile: async (path) => {
        if (path === "missing") throw new Error("missing file");
        return "denied by policy: sample log line";
      },
      ls: async () => ["error: example.txt"],
      exec: async (cmd) => ({ code: cmd === "ok" ? 0 : 7, stdout: "exit 2\n", stderr: "" }),
      writeFile: async () => { throw new Error("unexpected write"); },
      editFile: async () => { throw new Error("unexpected edit"); },
    })),
  });
  try {
    await loop.runTurn({ kind: "user", id: "owner" }, "inspect");
    const results = ledger.events(sessionId).filter((e) => e.kind === "tool.result")
      .map((e) => e.payload as { output: string; isError?: boolean });
    const expected = [false, false, false, true, true, true];
    expect(results.map((r) => r.isError)).toEqual(expected);
    expect(results.map((r) => toolResultFailed(r.output, r.isError))).toEqual(expected);
    expect(results[0]?.output).toEqual("denied by policy: sample log line");
    expect(results[5]?.output).toStartWith("denied by policy:");
  } finally {
    ledger.close();
  }
});
