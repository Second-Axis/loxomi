// The relay's own MCP answers (src/mcpAway.ts) next to the official SDK's, which the host answers with: the same requests
// to both, and the same answers. Only the wrapping of an answer to an earlier client differs: JSON here, an event there.
import { expect, test } from "bun:test";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { AWAY, answerAway } from "../src/mcpAway";
import { MCP_INSTRUCTIONS, MCP_SERVER, MCP_TOOLS } from "../src/mcpTools";

const sdk = createMcpHandler(() => {
  const server = new Server({ ...MCP_SERVER }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
  server.setRequestHandler("tools/list", () => ({ tools: structuredClone(MCP_TOOLS) as never }));
  server.setRequestHandler("tools/call", () => ({ content: [{ type: "text", text: AWAY.machine }], isError: true }));
  return server;
}, { responseMode: "json", maxSubscriptions: 0, onerror: () => {}, logger: { warn() {} } });

const NEW = "2026-07-28", META = "io.modelcontextprotocol/";
const meta = (version = NEW) => ({ _meta: { [META + "protocolVersion"]: version, [META + "clientInfo"]: { name: "c", version: "1" }, [META + "clientCapabilities"]: {} } });
const ask = (method: string, params?: object, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const tell = (method: string, params?: object) => ({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
const init = (protocolVersion: string) => ask("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "c", version: "1" } });
const now = (method: string, name?: string, version = NEW) => ({ "mcp-protocol-version": version, "mcp-method": method, ...(name ? { "mcp-name": name } : {}) });
const was = (version = "2025-06-18") => ({ "mcp-protocol-version": version });
const read = { name: "read_replies", arguments: {} };

const cases: [string, unknown, Record<string, string>?][] = [
  ...["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "1999-01-01", NEW].map(v => ["an earlier client starts with " + v, init(v)] as [string, unknown]),
  ["the client is ready", tell("notifications/initialized"), was()], ["ping", ask("ping"), was()],
  ["list", ask("tools/list", {}), was()], ["call", ask("tools/call", read), was("2025-11-25")], ["call without a version", ask("tools/call", read)],
  ["a method LM doesn't have", ask("resources/list", {}), was()], ["a version nobody knows", ask("tools/list", {}), was("1999-01-01")],
  ["several at once", [ask("ping"), tell("notifications/initialized"), ask("tools/list", {}, "two")], was("2025-03-26")],
  ["an answer", { jsonrpc: "2.0", id: 1, result: {} }, was()],
  ["today's client: discover", ask("server/discover", meta()), now("server/discover")], ["today's client: list", ask("tools/list", meta()), now("tools/list")],
  ["today's client: call", ask("tools/call", { ...read, ...meta() }, "a-1"), now("tools/call", "read_replies")],
  ["today's client: a method LM doesn't have", ask("resources/list", meta()), now("resources/list")],
  ["today's client: a notification", tell("notifications/cancelled", { requestId: 1, ...meta() }), now("notifications/cancelled")],
  ["a client from the future", ask("tools/list", meta("2099-01-01")), now("tools/list", undefined, "2099-01-01")],
  ["no JSON", "{nope"], ["no message", { id: 1, method: "ping" }], ["nothing at all", []],
];
async function seen(res: Response) {
  const text = await res.text(), events = text.startsWith("event:") ? [...text.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1]!)) : undefined;
  const all = events ?? (text ? [JSON.parse(text)].flat() : []);
  // The SDK names the reason of a broken request in more ways. A client goes by the status and the code.
  return { status: res.status, answers: all.map(a => a.error && res.status === 400 && a.error.code === -32600 ? { code: a.error.code } : a) };
}
for (const [name, body, headers] of cases) test(name, async () => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const request = () => new Request("https://lm.example/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: text });
  expect(await seen(answerAway(request(), text, "machine"))).toEqual(await seen(await sdk.fetch(request())));
});
