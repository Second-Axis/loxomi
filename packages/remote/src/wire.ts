// Relay <-> connector frames (JSON text over one WebSocket the connector
// dials out). STABLE: t, id, status, kind, workspace, idToken.
//
// relay -> connector
//   { t:"req", id, workspace, idToken, body:{ op, project, ... } }
//   { t:"cancel", id }
//   { t:"pong" }                   (answer to a connector ping; #1770)
//   { t:"mcp", id, project, path, headers, body }   (an outside agent's request; task 886. Only to a
//                                   connector that said x-connector-features: mcp)
//   { t:"ping" }                   (the same connectors answer { t:"pong" }: is this machine awake?)
//   { t:"hello", mcpUrl }          (once, after connecting: the address outside agents use here)
// connector -> relay
//   { t:"head", id, status, kind:"json"|"ndjson" }
//   { t:"data", id, chunk }        (one for json, many for ndjson)
//   { t:"end", id }
//   { t:"answer", id, status, type, text }   (to an mcp request: the host's whole answer, always one body)
//   { t:"away", id [, sent] }      (to an mcp request: LM isn't running for that project, or it broke off after it was sent)
//   { t:"ping" }                   (liveness check; a connector that gets no pong
//                                   reconnects, e.g. after the relay host changes)
//
// idToken is the browser's Google ID token, forwarded unchanged. The connector
// verifies it again itself (signature, audience, expiry, issuer, Workspace
// domain) and trusts no identity or role asserted by the relay.
//
// An mcp request carries no identity: its bearer is a connection's own secret, which only the host
// can check. `project` is the first 16 hex characters of the project's workspace id.

export type ToConnector =
  | { t: "req"; id: string; workspace: string; idToken: string; body: Record<string, unknown> }
  | { t: "cancel"; id: string }
  | McpCall;
export type ToRelay =
  | { t: "head"; id: string; status: number; kind: "json" | "ndjson" }
  | { t: "data"; id: string; chunk: string }
  | { t: "end"; id: string }
  | { t: "answer"; id: string; status: number; type: string; text: string }
  | { t: "away"; id: string; sent?: true };
/** /mcp: one MCP message. /mcp/token: a code or a renewal, as JSON. Both POST. */
export interface McpCall { t: "mcp"; id: string; project: string; path: "/mcp" | "/mcp/token"; headers: Record<string, string>; body: string }
/** Liveness frames, kept out of ToRelay/ToConnector so request frames always carry an id. */
export type Control = { t: "ping" } | { t: "pong" } | { t: "hello"; mcpUrl: string };
/** The request headers of an outside agent that travel to the host (task 884's contract), besides mcp-param-*. */
export const MCP_HEADERS = ["content-type", "accept", "authorization", "mcp-protocol-version", "mcp-method", "mcp-name"];
/** The host takes 256 KB. */
export const MAX_MCP_BODY = 256 * 1024;

export const MAX_FRAME = 32 * 1024 * 1024;
/** Largest relayed request body. 28 MiB carries a chat send with four images at the
 *  5 MiB image limit (base64 in JSON, about 26.7 MiB) and stays under MAX_FRAME with
 *  the frame envelope. The relay reads it only after Google sign-in and the rate limit. */
export const MAX_BODY = 28 * 1024 * 1024;
