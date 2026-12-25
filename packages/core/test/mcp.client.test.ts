// The MCP connector against a real server process: the mock Jira server from
// @secondaxis/mcp-mocks, spawned over stdio exactly as a user-configured
// server would be. No fakes below the ToolDef layer.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountMcpServers, type MountedMcp } from "../src/mcp/mount";

const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");
const SLACK = join(import.meta.dir, "../../mcp-mocks/src/slack.ts");

const ctxStub = null as never; // MCP tools never touch ToolCtx

let mounted: MountedMcp[] = [];
afterEach(() => {
  for (const m of mounted) m.close();
  mounted = [];
});

async function mount(servers: Parameters<typeof mountMcpServers>[0]): Promise<MountedMcp> {
  const m = await mountMcpServers(servers, { timeoutMs: 5000 });
  mounted.push(m);
  return m;
}

describe("mcp connector", () => {
  test("mounts a server: tools are namespaced, capability declared, calls round-trip", async () => {
    const m = await mount({ jira: { command: "bun", args: [JIRA] } });
    expect(m.failures).toEqual([]);
    expect(m.capabilities).toEqual(["mcp:jira"]);

    const names = m.tools.map((t) => t.spec.name);
    expect(names).toContain("mcp__jira__list_issues");
    expect(names).toContain("mcp__jira__create_issue");
    for (const t of m.tools) expect(t.capability({})).toBe("mcp:jira");

    const list = m.tools.find((t) => t.spec.name === "mcp__jira__list_issues")!;
    const out = await list.run({}, ctxStub);
    expect(out).toContain("LOX-1");
  });

  test("a server gets the environment without LM's own keys and tokens", async () => {
    const names = ["SECONDAXIS_API_KEY", "SECONDAXIS_GATEWAY_TOKEN", "SAH_EXA_API_KEY"], dir = mkdtempSync(join(tmpdir(), "mcp-env-")), out = join(dir, "env");
    for (const name of [...names, "MCP_TEST_TOKEN"]) process.env[name] = "invented";
    try {
      const m = await mount({ jira: { command: "/bin/sh", args: ["-c", 'env > "$OUT"; exec "$BUN" "$0"', JIRA], env: { OUT: out, BUN: process.execPath, SAH_TOKEN: "from its own settings" } } });
      expect(m.failures).toEqual([]);
      const got = readFileSync(out, "utf8");
      for (const name of names) expect(got).not.toContain(name);
      expect(got).toContain("MCP_TEST_TOKEN=invented");
      expect(got).toContain("SAH_TOKEN=from its own settings");
    } finally {
      for (const name of [...names, "MCP_TEST_TOKEN"]) delete process.env[name];
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("state mutates across calls within one mount", async () => {
    const m = await mount({ jira: { command: "bun", args: [JIRA] } });
    const create = m.tools.find((t) => t.spec.name === "mcp__jira__create_issue")!;
    const list = m.tools.find((t) => t.spec.name === "mcp__jira__list_issues")!;

    const created = await create.run({ summary: "Test the approval flow", assignee: "kabir" }, ctxStub);
    expect(created).toContain("LOX-5");
    expect(await list.run({}, ctxStub)).toContain("Test the approval flow");
  });

  test("a tool-level failure comes back as readable text, not a thrown error", async () => {
    const m = await mount({ jira: { command: "bun", args: [JIRA] } });
    const get = m.tools.find((t) => t.spec.name === "mcp__jira__get_issue")!;
    const out = await get.run({ key: "LOX-999" }, ctxStub);
    expect(out).toStartWith("error:");
    expect(out).toContain("LOX-999");
  });

  test("two servers mount side by side without name collisions", async () => {
    const m = await mount({
      jira: { command: "bun", args: [JIRA] },
      slack: { command: "bun", args: [SLACK] },
    });
    expect(m.failures).toEqual([]);
    expect(m.capabilities.sort()).toEqual(["mcp:jira", "mcp:slack"]);
    const names = m.tools.map((t) => t.spec.name);
    expect(names).toContain("mcp__jira__list_issues");
    expect(names).toContain("mcp__slack__read_channel");
  });

  test("http transport: mounts a remote server, echoes the session id, expands ${ENV} in headers", async () => {
    const seen = { auth: "", sessionIds: [] as Array<string | null> };
    // 127.0.0.1 by name, here and in the address: otherwise the closing request can reach another program on this port.
    const httpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        seen.auth = req.headers.get("authorization") ?? "";
        seen.sessionIds.push(req.headers.get("mcp-session-id"));
        const msg = (await req.json()) as { id?: number; method: string; params?: { name?: string } };
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const reply = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), {
            headers: { "content-type": "application/json", "mcp-session-id": "sess-123" },
          });
        if (msg.method === "initialize")
          return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "remote" } });
        if (msg.method === "tools/list")
          return reply({
            tools: [{ name: "get_transcript", description: "d", inputSchema: { type: "object", properties: {} } }],
          });
        // tools/call answered as SSE, the other legal response shape.
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `transcript for ${msg.params?.name}` }], isError: false },
        })}\n\n`;
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      },
    });
    process.env.TEST_MCP_TOKEN = "tok-42";
    try {
      const m = await mount({
        fireflies: {
          type: "http",
          url: `http://127.0.0.1:${httpServer.port}/mcp`,
          headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
        },
      });
      expect(m.failures).toEqual([]);
      expect(m.capabilities).toEqual(["mcp:fireflies"]);
      const tool = m.tools.find((t) => t.spec.name === "mcp__fireflies__get_transcript")!;
      expect(await tool.run({}, ctxStub)).toContain("transcript for get_transcript");
      expect(seen.auth).toBe("Bearer tok-42"); // ${TEST_MCP_TOKEN} expanded from env
      expect(seen.sessionIds.at(-1)).toBe("sess-123"); // initialize's session id echoed back
    } finally {
      delete process.env.TEST_MCP_TOKEN;
      httpServer.stop(true);
    }
  });

  test("http transport: an unreachable remote is a reported failure, not a crash", async () => {
    const m = await mount({
      dead: { type: "http", url: "http://127.0.0.1:1/mcp" },
      jira: { command: "bun", args: [JIRA] },
    });
    expect(m.failures.map((f) => f.server)).toEqual(["dead"]);
    expect(m.capabilities).toEqual(["mcp:jira"]);
  });

  test("a server that cannot start is a reported failure, not a crash — others still mount", async () => {
    const m = await mount({
      broken: { command: "bun", args: ["/nonexistent/never.ts"] },
      jira: { command: "bun", args: [JIRA] },
    });
    expect(m.failures.map((f) => f.server)).toEqual(["broken"]);
    expect(m.capabilities).toEqual(["mcp:jira"]);
    expect(m.tools.length).toBeGreaterThan(0);
  });
});
