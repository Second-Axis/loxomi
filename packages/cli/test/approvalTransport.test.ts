import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AgentLoop,
  AutoEngine,
  CapabilityBroker,
  coreTools,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Adapter,
} from "@secondaxis/core";
import { bridge } from "../src/claude";

const owner = { kind: "user", id: "owner" } as const;
for (const action of ["approve", "cancel", "disconnect"] as const) {
  test(`MCP responds before the owner decides and settles a delayed edit once · ${action}`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "loxomi-approval-"));
    const path = join(cwd, "test.txt");
    writeFileSync(path, "before");
    const ledger = new Ledger(),
      sessionId = ledger.createSession(),
      broker = new CapabilityBroker();
    const requested = Promise.withResolvers<string>();
    let approve!: () => void;
    const adapter: Adapter = {
      async run(turn) {
        const mcp = bridge(turn, "secret");
        try {
          const { url, headers } = (await Bun.file(mcp.path).json()).mcpServers.loxomi;
          const controller = new AbortController();
          const response = await fetch(url, {
            method: "POST",
            headers: { ...headers, Accept: "application/json, text/event-stream" },
            body: JSON.stringify({
              method: "tools/call",
              id: "edit-1",
              jsonrpc: "2.0",
              params: { name: "edit", arguments: { path: "test.txt", oldText: "before", newText: "after" } },
            }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]),
          });
          expect(response.headers.get("content-type")).toContain("text/event-stream");
          const id = await requested.promise;
          expect(broker.pendingFor(owner)).toHaveLength(1);
          expect(readFileSync(path, "utf8")).toBe("before");
          expect(mcp.busy()).toBeTrue();
          if (action === "approve") {
            approve();
            const line = (await response.text()).split("\n").find((s) => s.startsWith("data: "))!;
            const data = JSON.parse(line.slice(6));
            expect(data.id).toBe("edit-1");
            expect(data.result.content[0].text).toBe("edited test.txt");
          } else {
            if (action === "cancel") {
              const abort = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify({ method: "notifications/cancelled", params: { requestId: "edit-1" } }),
              });
              expect(abort.status).toBe(202);
              await response.text();
            } else {
              controller.abort();
              await response.text().catch(() => {});
            }
            for (let i = 0; mcp.busy() && i < 100; ++i) await Bun.sleep(5);
            expect(mcp.busy()).toBeFalse();
            expect(broker.getApproval(id)?.resolution).toBe("denied");
            expect(approve).toThrow("already resolved");
          }
          return { outcome: "end" };
        } finally {
          mcp.close();
        }
      },
    };
    const loop = new AgentLoop({
      sessionId,
      ledger,
      owner,
      broker,
      agent: { kind: "agent", id: "orchestrator" },
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      tools: coreTools(),
      gate: () => "ask",
      provider: new AutoEngine({
        owner: owner.id,
        cwd,
        pool: {
          accounts: async () => [{ name: "test", provider: "claude", tags: [] }],
          limits: () => undefined,
          record() {},
        },
        route: { preferred: "claude" },
        adapters: { claude: adapter, codex: adapter },
      }),
      onApprovalNeeded: (id) =>
        new Promise((resolve) => {
          approve = () => {
            broker.resolve(id, owner, "approved");
            resolve({ resolution: "approved", resolvedBy: owner });
          };
          requested.resolve(id);
        }),
    });
    try {
      await loop.runTurn(owner, "edit test.txt");
      expect(broker.pendingFor(owner)).toHaveLength(0);
      expect(ledger.events(sessionId).filter((e) => e.kind === "tool.result")).toHaveLength(1);
      expect(readFileSync(path, "utf8")).toBe(action === "approve" ? "after" : "before");
    } finally {
      ledger.close();
    }
  });
}
