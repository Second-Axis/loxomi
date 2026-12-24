// An outside program as the MCP authorization specification describes it: it knows only the address. It finds the
// sign-in, opens the person's browser, gets a code back and renews by itself.
import { createHash, randomBytes } from "node:crypto";

/** The network address the proxy in front of the relay reports. Each sign-in in the tests comes from a new one. */
export const caller = { n: 1, next() { this.n++; } };
const fetch = (url: string, init: RequestInit = {}) => { const headers = new Headers(init.headers); headers.set("x-forwarded-for", "203.0.113.9, 198.51.100." + caller.n); return globalThis.fetch(url, { ...init, headers }); };
export const b64 = (n = 32) => randomBytes(n).toString("base64url");
export const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
export type Tokens = { access_token: string; refresh_token: string; expires_in: number; token_type: string };
export type Discovered = { resource: string; authorization_endpoint: string; token_endpoint: string; registration_endpoint: string; issuer: string };

export async function discover(address: string): Promise<Discovered> {
  const res = await fetch(address, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (res.status !== 401) throw new Error("expected 401, got " + res.status);
  const at = /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate") ?? "")?.[1];
  const doc = await (await fetch(at!)).json() as { resource: string; authorization_servers: string[] };
  const issuer = doc.authorization_servers[0]!;
  const server = await (await fetch(issuer + "/.well-known/oauth-authorization-server")).json() as Discovered;
  if (server.issuer !== issuer) throw new Error("issuer differs");
  return { ...server, resource: doc.resource };
}
export const register = async (d: Discovered, name: string, redirect: string) =>
  (await (await fetch(d.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }) })).json() as { client_id: string }).client_id;

/** The address that the program opens in the browser. */
export const authorizeUrl = (d: Discovered, o: { client: string; redirect: string; verifier: string; state?: string; more?: Record<string, string> }) =>
  d.authorization_endpoint + "?" + new URLSearchParams({ response_type: "code", client_id: o.client, redirect_uri: o.redirect, code_challenge: challengeOf(o.verifier),
    code_challenge_method: "S256", state: o.state ?? "st", resource: d.resource, ...o.more });
/** What the relay hands to the hosted page. */
export async function toPage(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  const at = res.headers.get("location");
  if (res.status !== 302 || !at) throw new Error("refused: " + res.status + " " + await res.text());
  return Buffer.from(/#connect=(.+)$/.exec(at)![1]!, "base64url").toString();
}
export const token = async (d: Discovered, form: Record<string, string>) => {
  const res = await fetch(d.token_endpoint, { method: "POST", body: new URLSearchParams({ resource: d.resource, ...form }) });
  return { status: res.status, body: await res.json() as Tokens & { error?: string } };
};
let ids = 0;
export async function mcp(address: string, bearer: string, method: string, params: Record<string, unknown> = {}, more: Record<string, string> = {}) {
  const res = await fetch(address, { method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json", accept: "application/json, text/event-stream", ...more },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params }) });
  const text = await res.text();
  let body: { result?: Record<string, any>; error?: { message: string } } = {};
  try { body = JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, body, said: body.result?.content?.[0]?.text as string | undefined, failed: body.result?.isError === true };
}
export const send = (address: string, bearer: string, text: string, request_id?: string) => mcp(address, bearer, "tools/call", { name: "send_message", arguments: { text, ...(request_id ? { request_id } : {}) } });
