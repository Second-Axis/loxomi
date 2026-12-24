// LM's MCP server (task 884): three tools over the protocol of 2026-07-28 and the older ones, with the official SDK.
// A POST gets one JSON answer. There is no session and no stream, so a host restart costs a client nothing.
import {
  createMcpHandler, fromJsonSchema, isLegacyRequest, McpServer, WebStandardStreamableHTTPServerTransport,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { MCP_INSTRUCTIONS, MCP_SERVER, MCP_TOOLS } from "../../../remote/src/mcpTools";

/** Runs one tool. What it returns is the answer; an error it throws is what the outside agent reads. */
export type Call = (tool: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;

export function mcpServer(call: Call): McpServer {
  const server = new McpServer({ ...MCP_SERVER }, { instructions: MCP_INSTRUCTIONS, capabilities: { tools: { listChanged: false } } });
  for (const tool of MCP_TOOLS)
    server.registerTool(tool.name, {
      title: tool.title, description: tool.description, annotations: { ...tool.annotations },
      inputSchema: fromJsonSchema<Record<string, unknown>>(structuredClone(tool.inputSchema) as never),
    }, async (input, ctx): Promise<CallToolResult> => {
      try {
        const answer = await call(tool.name, input, ctx.mcpReq.signal);
        return { content: [{ type: "text", text: JSON.stringify(answer, null, 1) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
      }
    });
  return server;
}

const refused = (status: number, message: string, id: unknown = null) =>
  Response.json({ jsonrpc: "2.0", id, error: { code: status === 404 ? -32601 : -32600, message } }, { status });

/** Answers one HTTP request. `body` is its JSON, already read and measured. */
export async function answer(req: Request, body: unknown, call: Call): Promise<Response> {
  // The only call that would hold a stream open. LM sends nothing by itself, so there is nothing to listen to.
  if ((body as { method?: unknown } | null)?.method === "subscriptions/listen")
    return refused(404, "LM sends no notifications. Use read_replies.", (body as { id?: unknown }).id ?? null);
  const again = () => new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body), signal: req.signal });
  if (!await isLegacyRequest(again(), body))
    return createMcpHandler(() => mcpServer(call), { legacy: "reject", responseMode: "json", logger: {} }).fetch(again());
  const server = mcpServer(call);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try { return await transport.handleRequest(again(), { parsedBody: body }); } finally { void server.close().catch(() => {}); }
}
