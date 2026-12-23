// Relay <-> connector frames (JSON text over one WebSocket the connector
// dials out). STABLE: t, id, status, kind, workspace, idToken.
//
// relay -> connector
//   { t:"req", id, workspace, idToken, body:{ op, project, ... } }
//   { t:"cancel", id }
//   { t:"pong" }                   (answer to a connector ping; #1770)
// connector -> relay
//   { t:"head", id, status, kind:"json"|"ndjson" }
//   { t:"data", id, chunk }        (one for json, many for ndjson)
//   { t:"end", id }
//   { t:"ping" }                   (liveness check; a connector that gets no pong
//                                   reconnects, e.g. after the relay host changes)
//
// idToken is the browser's Google ID token, forwarded unchanged. The connector
// verifies it again itself (signature, audience, expiry, issuer, Workspace
// domain) and trusts no identity or role asserted by the relay.

export type ToConnector =
  | { t: "req"; id: string; workspace: string; idToken: string; body: Record<string, unknown> }
  | { t: "cancel"; id: string };
export type ToRelay =
  | { t: "head"; id: string; status: number; kind: "json" | "ndjson" }
  | { t: "data"; id: string; chunk: string }
  | { t: "end"; id: string };
/** Liveness frames, kept out of ToRelay/ToConnector so request frames always carry an id. */
export type Control = { t: "ping" } | { t: "pong" };

export const MAX_FRAME = 32 * 1024 * 1024;
/** Largest relayed request body. 28 MiB carries a chat send with four images at the
 *  5 MiB image limit (base64 in JSON, about 26.7 MiB) and stays under MAX_FRAME with
 *  the frame envelope. The relay reads it only after Google sign-in and the rate limit. */
export const MAX_BODY = 28 * 1024 * 1024;
