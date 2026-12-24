// The way in for agents that run elsewhere (task 886): LM's MCP address on the internet, and the sign-in that
// leads to it. It follows the MCP authorization specification 2026-07-28, so a client needs only the address.
//
//   POST /mcp                                     one MCP message -> the person's machine -> its answer
//   GET  /.well-known/oauth-protected-resource[/mcp]   where to sign in
//   GET  /.well-known/oauth-authorization-server  how to sign in
//   POST /oauth/register                          a program describes itself (older clients)
//   GET  /oauth/authorize                         checks the request and opens the hosted page with it
//   POST /oauth/token                             a code, or a renewal -> the person's machine -> its answer
//
// Everything that counts is decided on the person's machine: who signed in, which agent, whether a code, a token
// or a key is good. The relay reads only the first part of a secret, which says for which project it is
// (`<kind>_<16 hex>_<random>`). It stores nothing: no message, no answer, no token, no sign-in. In memory it has
// the requests that are being answered, the hashes of secrets it counts requests for (a minute), and the public
// descriptions of programs (ten minutes).
//
// When the machine can't be reached, the relay says so itself (mcpAway.ts). A renewal then gets a stopgap that
// opens nothing: it keeps the client from asking its person to sign in again, and the first request after the
// machine is back renews for real, with the same renewal token.
import { createHash, randomBytes } from "node:crypto";
import { answerAway, type Away } from "./mcpAway";
import { McpClients, register, SignInError, isLoopback, sameResource, type FetchDocument } from "./mcpClients";
import type { Log } from "./redact";
import { MAX_MCP_BODY, MCP_HEADERS, type McpCall } from "./wire";

export interface McpEntryOpts {
  /** This deployment's address and the page's, bare origins. */
  publicUrl: string;
  page: string;
  log: Log;
  /** Sends a request to the machine that serves this project. `away` when no answer can come. */
  pass(call: Omit<McpCall, "t" | "id">, req: Request): Promise<{ status: number; text: string; type: string } | { away: Away }>;
  /** Counts one use of `key` this minute; false over the limit. */
  take(key: string, limit: number): boolean;
  /** Reads a body up to a limit; throws over it. */
  read(req: Request, limit: number): Promise<string>;
  fetchDocument?: FetchDocument;
}

const SECRET = /^[a-z]{3}_([0-9a-f]{16})_[A-Za-z0-9_-]{43}$/;
/** The project a secret belongs to, or null for anything that isn't one of LM's. */
export const projectOf = (secret: string | null | undefined) => SECRET.exec(secret ?? "")?.[1] ?? null;
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
/** Public descriptions. A browser-based client on any site may read them. */
const OPEN = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, mcp-protocol-version", "X-Content-Type-Options": "nosniff" };
/** Reads that wait hold a connection for 25 s, so one program can't take them all. */
const AT_ONCE = 8;
const PER_SECRET = 240, PER_ADDRESS = 60;

export class McpEntry {
  private clients: McpClients;
  private busy = new Map<string, number>();
  readonly resource: string;
  constructor(private o: McpEntryOpts) {
    this.resource = o.publicUrl + "/mcp";
    this.clients = new McpClients(o.fetchDocument ? { fetchDocument: o.fetchDocument } : {});
  }

  /** Answers the paths above, null for any other. `from`: the caller's network address, only to count requests. */
  async handle(req: Request, url: URL, from: string): Promise<Response | null> {
    const path = url.pathname;
    if (path === "/mcp") return this.mcp(req, from);
    const document = path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource" ? this.resourceDocument()
      : path === "/.well-known/oauth-authorization-server" ? this.serverDocument() : null;
    const open = !!document || path === "/oauth/register" || path === "/oauth/token";
    if (!open && path !== "/oauth/authorize") return null;
    if (open && req.method === "OPTIONS") return new Response(null, { status: 204, headers: OPEN });
    if (document) return req.method === "GET" ? Response.json(document, { headers: OPEN }) : method("GET");
    if (!this.o.take("from " + from, PER_ADDRESS)) return problem(429, "temporarily_unavailable", "Too many sign-in requests. Wait a minute.");
    if (path === "/oauth/authorize") return req.method === "GET" ? this.authorize(url) : method("GET");
    if (req.method !== "POST") return method("POST");
    return path === "/oauth/register" ? this.register(req) : this.token(req);
  }

  private resourceDocument() {
    return { resource: this.resource, resource_name: "LM", authorization_servers: [this.o.publicUrl], bearer_methods_supported: ["header"] };
  }
  private serverDocument() {
    const at = this.o.publicUrl;
    return { issuer: at, authorization_endpoint: at + "/oauth/authorize", token_endpoint: at + "/oauth/token", registration_endpoint: at + "/oauth/register",
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true };
  }

  // ------------------------------------------------------------------ sign-in
  private async register(req: Request): Promise<Response> {
    try {
      let body: unknown;
      try { body = JSON.parse(await this.o.read(req, 16 * 1024)); } catch { throw new SignInError("invalid_client_metadata", "JSON required."); }
      return Response.json(register(body), { status: 201, headers: { ...OPEN, ...NO_STORE } });
    } catch (e) { return this.refused("register", e); }
  }

  /** Nobody is signed in here: the page asks the person. The request travels in the fragment, which browsers send to no server. */
  private async authorize(url: URL): Promise<Response> {
    const query = url.search.slice(1);
    try { await this.clients.request(query, this.resource); }
    catch (e) {
      const why = e instanceof SignInError ? e : new SignInError("server_error", "The sign-in can't start right now.");
      this.o.log("mcp.sign_in_refused", { step: "authorize", reason: why.code });
      // Never sent on to the program's address: this check may be exactly why that address isn't to be trusted.
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>LM</title><p>${html(why.message)}</p><p>Close this page and start again from the program.</p></html>`,
        { status: 400, headers: { ...NO_STORE, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer" } });
    }
    return new Response(null, { status: 302, headers: { ...NO_STORE, "Referrer-Policy": "no-referrer", Location: this.o.page + "/#connect=" + Buffer.from(query).toString("base64url") } });
  }

  /** The page's two operations name the program's request; the machine gets what the relay checked instead. */
  async checked(body: Record<string, unknown>) {
    const { request, client: _client, ...rest } = body;
    const r = await this.clients.request(typeof request === "string" ? request : "", this.resource);
    const client = { id: r.client.id, name: r.client.name, site: r.client.site, to: isLoopback(r.redirectUri) ? null : new URL(r.redirectUri).host };
    return { request: r, body: { ...rest, client, ...(rest.op === "connect-approve" ? { redirectUri: r.redirectUri, codeChallenge: r.codeChallenge } : {}) } as Record<string, unknown> };
  }
  /** Where the page goes with the person's answer (RFC 6749 4.1.2, RFC 9207). */
  way(r: { redirectUri: string; state: string | null }, answer: { code: string } | { error: string }): string {
    const to = new URL(r.redirectUri);
    for (const [k, v] of Object.entries({ ...answer, ...(r.state === null ? {} : { state: r.state }), iss: this.o.publicUrl })) to.searchParams.set(k, v);
    return to.href;
  }

  private async token(req: Request): Promise<Response> {
    try {
      if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "")) throw new SignInError("invalid_request", "A form is required.");
      let q: URLSearchParams;
      try { q = new URLSearchParams(await this.o.read(req, 16 * 1024)); } catch { throw new SignInError("invalid_request", "The request is too long."); }
      const grant = q.get("grant_type");
      if (grant !== "authorization_code" && grant !== "refresh_token") throw new SignInError("unsupported_grant_type", "Only authorization_code and refresh_token.");
      if (!q.getAll("resource").every(r => sameResource(r, this.resource))) throw new SignInError("invalid_target", "This is for another address.");
      const secret = q.get(grant === "refresh_token" ? "refresh_token" : "code"), project = projectOf(secret);
      if (!secret || !project) throw new SignInError("invalid_grant", "Sign in again.");
      const r = await this.o.pass({ project, path: "/mcp/token", headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant, secret, client: q.get("client_id"), redirectUri: q.get("redirect_uri"), verifier: q.get("code_verifier") }) }, req);
      this.o.log("mcp.token", { project, grant, ...("away" in r ? { away: r.away } : { status: r.status }) });
      if (!("away" in r)) return new Response(r.text, { status: r.status, headers: { ...OPEN, ...NO_STORE, "Content-Type": "application/json" } });
      if (grant === "authorization_code") return problem(503, "temporarily_unavailable", "The computer that runs this LM can't be reached right now. Try again.");
      return Response.json({ access_token: "lmw_" + project + "_" + randomBytes(32).toString("base64url"), token_type: "Bearer", expires_in: 60, refresh_token: secret },
        { headers: { ...OPEN, ...NO_STORE } });
    } catch (e) { return this.refused("token", e); }
  }

  private refused(step: string, e: unknown) {
    const why = e instanceof SignInError ? e : new SignInError("server_error", "Something went wrong.");
    this.o.log("mcp.sign_in_refused", { step, reason: why.code });
    return problem(why.code === "server_error" ? 500 : why.code === "temporarily_unavailable" ? 503 : 400, why.code, why.message);
  }

  // ------------------------------------------------------------------ messages
  /** `why` only when a secret was given. The header starts the client's sign-in. */
  private unauthorized(given: boolean) {
    return Response.json({ error: given ? "This connection ended, or its sign-in has to be renewed." : "Sign in, or send a connection's key." }, { status: 401, headers: { ...NO_STORE,
      "WWW-Authenticate": `Bearer ${given ? 'error="invalid_token", ' : ""}resource_metadata="${this.o.publicUrl}/.well-known/oauth-protected-resource/mcp"` } });
  }

  private async mcp(req: Request, from: string): Promise<Response> {
    // Browsers name the site that asks. No site has a reason to: its server connects instead (MCP transport, Security).
    if (req.headers.get("origin") !== null) return Response.json({ error: "Not from a web page." }, { status: 403, headers: NO_STORE });
    const given = req.headers.get("authorization"), secret = /^Bearer (\S+)$/i.exec(given ?? "")?.[1], project = projectOf(secret);
    if (!secret || !project) return this.o.take("from " + from, PER_ADDRESS) ? this.unauthorized(!!given) : slow();
    if (req.method !== "POST") return method("POST");
    // Secrets that nobody issued cost a trip to the machine, so one address can't send them without end.
    if (!this.o.take("mcp from " + from, PER_ADDRESS * 20)) return slow();
    const caller = createHash("sha256").update(secret).digest("base64url");
    if (!this.o.take("mcp " + caller, PER_SECRET) || (this.busy.get(caller) ?? 0) >= AT_ONCE) return slow();
    this.busy.set(caller, (this.busy.get(caller) ?? 0) + 1);
    try {
      let body: string;
      try { body = await this.o.read(req, MAX_MCP_BODY); }
      catch { return Response.json({ error: "The message is over 256 KB." }, { status: 413, headers: { ...NO_STORE, Connection: "close" } }); }
      const headers: Record<string, string> = { "x-loxomi-remote": "1" };
      for (const [k, v] of req.headers) if (MCP_HEADERS.includes(k) || k.startsWith("mcp-param-")) headers[k] = v;
      const started = performance.now();
      const r = await this.o.pass({ project, path: "/mcp", headers, body }, req);
      this.o.log("mcp.message", { project, ...("away" in r ? { away: r.away } : { status: r.status }), ms: Math.round(performance.now() - started) });
      if ("away" in r) {
        const answer = await answerAway(req, body, r.away);
        answer.headers.set("Cache-Control", "no-store");
        return answer;
      }
      if (r.status === 401) return this.unauthorized(true);
      return new Response(r.text || null, { status: r.status, headers: { ...NO_STORE, ...(r.text ? { "Content-Type": r.type } : {}) } });
    } finally {
      const left = this.busy.get(caller)! - 1;
      if (left) this.busy.set(caller, left); else this.busy.delete(caller);
    }
  }
}

const html = (s: string) => s.replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
const method = (allow: string) => new Response(null, { status: 405, headers: { ...NO_STORE, Allow: allow } });
const slow = () => Response.json({ error: "Too many requests. Wait a minute." }, { status: 429, headers: { ...NO_STORE, "Retry-After": "60" } });
const problem = (status: number, error: string, error_description: string) => Response.json({ error, error_description }, { status, headers: { ...OPEN, ...NO_STORE } });
