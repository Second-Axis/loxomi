// Which program asks to connect to LM's MCP address, and whether its sign-in request is sound
// (MCP authorization specification 2026-07-28). Nothing is stored:
//   - A program with a Client ID Metadata Document is named by an https address. The relay fetches the
//     description from there, so its name belongs to that site.
//   - A program that registers itself (RFC 7591, for older clients) gets an id that contains what it said.
//     Anyone may register, so its name is only a claim, and the page says so.
// The person decides on the page, which shows where the answer goes. That place has to be https or this
// computer, and it has to be one that the program's description names.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { publicAddress } from "./publicAddress";

export interface McpClient {
  id: string;
  name: string;
  /** The site that vouches for the name, or null when the program named itself. */
  site: string | null;
  redirects: string[];
}
/** A checked sign-in request, ready for the person's decision. */
export interface SignInRequest {
  client: McpClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
}
/** code: RFC 6749 and RFC 7591 error names. */
export class SignInError extends Error { constructor(readonly code: string, message: string) { super(message); } }

const MAX_DOCUMENT = 32 * 1024;
const MAX_REDIRECTS = 10;
const KEEP_MS = 10 * 60_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PREFIX = "self_";

export const isLoopback = (uri: string) => { try { const u = new URL(uri); return u.protocol === "http:" && LOOPBACK.has(u.hostname); } catch { return false; } };
function redirect(value: unknown): string {
  let u: URL;
  try { u = new URL(value as string); } catch { throw new SignInError("invalid_redirect_uri", "A redirect address isn't valid."); }
  if (typeof value !== "string" || value.length > 1000 || u.hash || value.includes("#") || u.username || u.password || !(u.protocol === "https:" || isLoopback(value)))
    throw new SignInError("invalid_redirect_uri", "A redirect address must be https, or http on this computer.");
  return value;
}
const redirects = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.length || value.length > MAX_REDIRECTS) throw new SignInError("invalid_redirect_uri", "Name between 1 and " + MAX_REDIRECTS + " redirect addresses.");
  return value.map(redirect);
};
/** A name for people: one line, no control characters or direction marks. */
const named = (value: unknown, fallback: string) =>
  (typeof value === "string" ? value.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim().match(/^.{1,60}/u)?.[0] ?? "" : "") || fallback;

/** Exact, except that a program on this computer listens on whatever port is free (RFC 8252, 7.3). */
export function redirectAllowed(known: string[], given: string): boolean {
  if (known.includes(given)) return true;
  if (!isLoopback(given)) return false;
  const portless = (s: string) => { const u = new URL(s); u.port = ""; return u.href; };
  return known.some(k => isLoopback(k) && portless(k) === portless(given));
}

/** RFC 7591: the answer to a registration. The id is the registration. */
export function register(body: unknown): Record<string, unknown> {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const uris = redirects(b.redirect_uris), name = named(b.client_name, "An unnamed program");
  if (b.token_endpoint_auth_method !== undefined && typeof b.token_endpoint_auth_method !== "string") throw new SignInError("invalid_client_metadata", "token_endpoint_auth_method isn't valid.");
  const id = PREFIX + Buffer.from(JSON.stringify([name, ...uris])).toString("base64url");
  if (id.length > 4096) throw new SignInError("invalid_client_metadata", "The registration is too long.");
  return { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
}

export type FetchDocument = (url: URL) => Promise<{ status: number; text: string }>;
/** Fetches a program's description: https on the standard port, a public address, no redirect, a small file, 5 s. */
export const fetchDocument: FetchDocument = async url => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  // The certificate check holds the name if its address changes after this.
  if (!found.length || !found.every(publicAddress)) throw new SignInError("invalid_client", "The program's description isn't on a public address.");
  const res = await fetch(url, { redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } });
  if (!res.ok || !res.body) { await res.body?.cancel(); return { status: res.status, text: "" }; }
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((n += chunk.length) > MAX_DOCUMENT) throw new SignInError("invalid_client", "The program's description is too long.");
    chunks.push(chunk);
  }
  return { status: res.status, text: Buffer.concat(chunks).toString("utf8") };
};

export class McpClients {
  private kept = new Map<string, { client: McpClient; until: number }>();
  constructor(private o: { fetchDocument?: FetchDocument; now?: () => number } = {}) {}
  private at() { return (this.o.now ?? Date.now)(); }

  async find(id: string): Promise<McpClient> {
    if (id.startsWith(PREFIX)) {
      try {
        const [name, ...uris] = JSON.parse(Buffer.from(id.slice(PREFIX.length), "base64url").toString("utf8")) as unknown[];
        return { id, name: named(name, "An unnamed program"), site: null, redirects: redirects(uris) };
      } catch { throw new SignInError("invalid_client", "This program isn't registered. Remove the connection in it and add it again."); }
    }
    let url: URL;
    try { url = new URL(id); } catch { throw new SignInError("invalid_client", "This program isn't registered. Remove the connection in it and add it again."); }
    if (url.protocol !== "https:" || url.port || url.username || url.password || id.includes("#") || url.pathname === "/" || url.href !== id || id.length > 1000)
      throw new SignInError("invalid_client", "The program's id isn't a valid https address.");
    const kept = this.kept.get(id);
    if (kept && kept.until > this.at()) return kept.client;
    let answer: { status: number; text: string };
    try { answer = await (this.o.fetchDocument ?? fetchDocument)(url); }
    catch (e) { throw e instanceof SignInError ? e : new SignInError("temporarily_unavailable", "The program's description at " + url.hostname + " can't be reached right now. Try again."); }
    let d: Record<string, unknown> | null = null;
    try { d = answer.status === 200 ? JSON.parse(answer.text) as Record<string, unknown> : null; } catch { /* below */ }
    if (!d || d.client_id !== id) throw new SignInError("invalid_client", "The program's description at " + url.hostname + " isn't valid.");
    const client = { id, name: named(d.client_name, url.hostname), site: url.hostname, redirects: redirects(d.redirect_uris) };
    if (this.kept.size >= 200) this.kept.delete(this.kept.keys().next().value!);
    this.kept.set(id, { client, until: this.at() + KEEP_MS });
    return client;
  }

  /** The query of an authorization request, checked. `resource`: this deployment's MCP address. */
  async request(query: string, resource: string): Promise<SignInRequest> {
    if (query.length > 8192) throw new SignInError("invalid_request", "The sign-in request is too long.");
    const q = new URLSearchParams(query);
    for (const k of new Set(q.keys())) if (k !== "resource" && q.getAll(k).length > 1) throw new SignInError("invalid_request", k + " appears more than once.");
    const id = q.get("client_id"), redirectUri = q.get("redirect_uri");
    if (!id || !redirectUri) throw new SignInError("invalid_request", "The sign-in request names no program or no way back to it.");
    const client = await this.find(id);
    if (!redirectAllowed(client.redirects, redirect(redirectUri))) throw new SignInError("invalid_request", "The sign-in request leads to an address that the program doesn't name.");
    if (q.get("response_type") !== "code") throw new SignInError("unsupported_response_type", "The program asks for a kind of sign-in that LM doesn't offer.");
    const codeChallenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new SignInError("invalid_request", "The sign-in request lacks its proof (PKCE with S256).");
    if (!q.getAll("resource").every(r => sameResource(r, resource))) throw new SignInError("invalid_target", "The sign-in request is for another address.");
    return { client, redirectUri, codeChallenge, state: q.get("state") };
  }
}

/** Clients differ in the slash at the end. */
export const sameResource = (given: string, own: string) => given.replace(/\/$/, "") === own;
