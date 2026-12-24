// The relay's own MCP answers while the person's machine can't be reached. The outside agent keeps its tools and
// reads what is the matter, instead of losing the server or waiting. The message is parsed in memory for the answer
// and dropped. The host answers with the official SDK. The relay has to stay small (it fits into a server's start-up
// data), so these few answers are written out here, and mcp-away.test.ts compares each one with the SDK's.
import { MCP_INSTRUCTIONS, MCP_SERVER, MCP_TOOLS } from "./mcpTools";

/** machine: no connection from it, or it doesn't answer. host: LM isn't running for this project there. old: LM there
 *  doesn't know this yet. lost: the line broke or no answer came after the message had left. */
export type Away = "machine" | "host" | "old" | "lost";

const KEPT = " Nothing was sent, and nothing is kept here. Earlier requests and their replies are safe on that computer.";
export const AWAY: Record<Away, string> = {
  machine: "The computer that runs this LM is off, asleep or offline." + KEPT + " Try again later.",
  host: "LM isn't running for this project on its computer." + KEPT + " Try again later, or ask its person to open LM.",
  old: "LM on that computer is too old for connections from the internet." + KEPT + " Its person has to update LM.",
  lost: "The line to the computer that runs this LM broke before the answer came. It may have your message. If this was send_message, send it again with the same request_id and text: LM orders nothing twice.",
};

const VERSION = "2026-07-28", EARLIER = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"], META = "io.modelcontextprotocol/";
type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> & { _meta?: Record<string, unknown> } };
type Answer = { result: object } | { error: { code: number; message: string; data?: object } };
const NO_METHOD: Answer = { error: { code: -32601, message: "Method not found" } };
const known = (m: Message) => !!m && typeof m === "object" && m.jsonrpc === "2.0" && (typeof m.method === "string" || "result" in m || "error" in m);
const reply = (status: number, id: unknown, answer: Answer) => Response.json({ jsonrpc: "2.0", id: id ?? null, ...answer }, { status });
const refuse = (status: number, code: number, message: string, id?: unknown, data?: object) => reply(status, id, { error: { code, message, ...(data ? { data } : {}) } });

export function answerAway(req: Request, body: string, why: Away): Response {
  let sent: Message | Message[];
  try { sent = JSON.parse(body); } catch { return refuse(400, -32700, "Parse error: Invalid JSON"); }
  const all = Array.isArray(sent) ? sent : [sent];
  if (!all.length || !all.every(known)) return refuse(400, -32600, "Bad Request: the request body is not a valid JSON-RPC message");
  const about = { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS };
  const tool = (m: Message) => m.method === "tools/list" ? { tools: MCP_TOOLS } : m.method === "tools/call" ? { content: [{ type: "text", text: AWAY[why] }], isError: true } : undefined;

  // Since 2026-07-28 each request stands alone and names its version.
  const one = all[0]!, version = one.params?._meta?.[META + "protocolVersion"];
  if (version !== undefined) {
    if (version !== VERSION) return refuse(400, -32022, "Unsupported protocol version: " + version, one.id, { supported: [VERSION], requested: version });
    if (one.id === undefined) return new Response(null, { status: 202 });
    const fresh = { ttlMs: 0, cacheScope: "private" };
    const result = one.method === "server/discover" ? { supportedVersions: [VERSION], ...about, ...fresh } : one.method === "tools/list" ? { ...tool(one), ...fresh } : tool(one);
    return result ? reply(200, one.id, { result: { ...result, resultType: "complete", _meta: { [META + "serverInfo"]: MCP_SERVER } } }) : reply(404, one.id, NO_METHOD);
  }

  const header = req.headers.get("mcp-protocol-version");
  if (header && !EARLIER.includes(header) && one.method !== "initialize")
    return refuse(400, -32000, "Bad Request: Unsupported protocol version: " + header + " (supported versions: " + EARLIER.join(", ") + ")");
  const answers = all.filter(m => m.id !== undefined && m.method !== undefined).map(m => {
    const asked = m.params?.protocolVersion as string;
    const result = m.method === "initialize" ? { protocolVersion: EARLIER.includes(asked) ? asked : EARLIER[0], ...about, serverInfo: MCP_SERVER } : m.method === "ping" ? {} : tool(m);
    return { jsonrpc: "2.0", id: m.id, ...(result ? { result } : NO_METHOD) };
  });
  return answers.length ? Response.json(Array.isArray(sent) ? answers : answers[0]) : new Response(null, { status: 202 });
}
