// Remote MCP servers by address alone (openRemoteMcp): streamable HTTP, and the older HTTP+SSE transport as fallback.
import { afterEach, expect, test } from "bun:test";
import { McpHttpError, openRemoteMcp } from "../src/mcp/client";

const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(true); });
const answer = (m: { id?: number; method: string; params?: { arguments?: { text?: string } } }) =>
  m.method === "initialize" ? { serverInfo: { name: "echo", version: "1" } }
  : m.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
  : { content: [{ type: "text", text: "echo: " + m.params?.arguments?.text }] };

// Every stand-in names 127.0.0.1: without it, macOS can give out a port that another program has there, and that one answers.

/** An HTTP+SSE server: GET /sse streams, POST /messages answers on the stream. */
function sse(endpoint = "/messages?session=1") {
  let push: (event: string, data: string) => void = () => {};
  const seen: { path: string; auth: string | null }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    seen.push({ path: req.method + " " + path, auth: req.headers.get("authorization") });
    if (req.method === "GET" && path === "/sse")
      return new Response(new ReadableStream({ start(c) {
        push = (event, data) => c.enqueue(new TextEncoder().encode("event: " + event + "\r\ndata: " + data + "\r\n\r\n"));
        push("endpoint", endpoint);
      } }), { headers: { "content-type": "text/event-stream" } });
    if (req.method !== "POST" || path !== "/messages") return new Response("no", { status: 405 });
    const m = await req.json() as Parameters<typeof answer>[0];
    if (m.id !== undefined) push("message", JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer(m) }));
    return new Response("Accepted", { status: 202 });
  } });
  servers.push(server);
  return { url: "http://127.0.0.1:" + server.port + "/sse", seen };
}

test("an address that refuses streamable HTTP with a 4xx is opened as HTTP+SSE, with the same headers", async () => {
  const s = sse();
  const c = await openRemoteMcp("echo", { url: s.url, headers: { authorization: "Bearer t1" } }, { timeoutMs: 3000 });
  expect((await c.listTools()).map(t => t.name)).toEqual(["echo"]);
  expect(await c.callTool("echo", { text: "hi" })).toBe("echo: hi");
  c.close();
  expect(s.seen.map(x => x.path).slice(0, 2)).toEqual(["POST /sse", "GET /sse"]);
  expect(new Set(s.seen.map(x => x.auth))).toEqual(new Set(["Bearer t1"]));
  expect(c.callTool("echo", { text: "late" })).rejects.toThrow();
});

test("an event stream that names an address on another server gets no request and no credential there", async () => {
  let asked = 0;
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { asked++; return new Response("", { status: 202 }); } });
  servers.push(other);
  const s = sse("http://127.0.0.1:" + other.port + "/messages");
  expect(openRemoteMcp("echo", { url: s.url, headers: { authorization: "Bearer t1" } }, { timeoutMs: 1000 })).rejects.toThrow();
  await Bun.sleep(50);
  expect(asked).toBe(0);
});

test("a refused credential is reported as it is, with no second transport tried", async () => {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { seen.push(req.method); return new Response("nope", { status: 401 }); } });
  servers.push(server);
  const failed = await openRemoteMcp("x", { url: "http://127.0.0.1:" + server.port + "/mcp" }).catch((e: Error) => e);
  expect(failed).toBeInstanceOf(McpHttpError);
  expect([(failed as McpHttpError).status, seen]).toEqual([401, ["POST"]]);
});

test("literal: ${VAR} in the address and headers is sent as written, never this host's environment", async () => {
  process.env.LM_TEST_SECRET = "from-the-environment";
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    seen.push(decodeURIComponent(req.url) + " " + req.headers.get("x-key"));
    const m = await req.json() as Parameters<typeof answer>[0];
    return Response.json({ jsonrpc: "2.0", id: m.id, result: answer(m) });
  } });
  servers.push(server);
  try {
    const spec = { url: "http://127.0.0.1:" + server.port + "/${LM_TEST_SECRET}", headers: { "x-key": "${LM_TEST_SECRET}" } };
    await openRemoteMcp("x", spec, { literal: true });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain("from-the-environment");
    expect(seen[0]).toContain("${LM_TEST_SECRET}");
  } finally { delete process.env.LM_TEST_SECRET; }
});
