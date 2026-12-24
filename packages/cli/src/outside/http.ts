// The host's /mcp addresses (task 884). server.ts hands every path from /mcp on to route().
//
//   POST /mcp                      MCP for an outside agent, with its connection's key
//   POST /mcp/local                one tool call of `lm mcp`, with the host's own token and the connection's id
//   GET|POST /mcp/connections      the person's own connections: list, add
//   PATCH|DELETE /mcp/connections/<id>   change the name or the agent, remove
//   anything else                  the hosted entry's sign-in (task 886), once it registers itself
import { hostHeaderValidationResponse, localhostAllowedHostnames, localhostAllowedOrigins, originValidationResponse } from "@modelcontextprotocol/server";
import type { Principal } from "@secondaxis/core";
import { agentCalls } from "./caller";
import { ConnectionError, type Connection, type Connections } from "./connections";
import { answer, type Call } from "./mcp";
import { hosted, waysFor, type Place } from "./ways";

export type Who = {
  /** The person whose bearer the request has. */
  person: Principal | null;
  /** The host's own token, which only programs of the owner have. */
  owner: boolean;
  /** The other end of the connection. */
  port: number | undefined;
  hostPort: number;
  stopping: boolean;
};
export type RoutesOptions = {
  /** The project's name for people. */
  project: string;
  /** Runs a tool for a connection. */
  call(connection: Connection): Call;
  /** Whether an LM agent started the caller. Replaced in tests. */
  agentCalls?: (clientPort: number, hostPort: number, settings?: boolean) => Promise<boolean>;
  /** Where clients find this host, for the lines that a person pastes into them. */
  place?: () => Place;
};

const BODY = 256 * 1024;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const text = (value: unknown) => typeof value === "string" ? value : undefined;

export class OutsideRoutes {
  /** Answers the paths under /mcp that are not here. The hosted entry's sign-in sets it. */
  signIn?: (req: Request, path: string, person: Principal | null) => Response | undefined | Promise<Response | undefined>;
  constructor(readonly connections: Connections, private readonly o: RoutesOptions) {}

  async route(req: Request, path: string, who: Who): Promise<Response> {
    if (who.stopping) return json(503, { error: "LM is stopping. Try again in a moment." }, { "retry-after": "5" });
    // A page in the browser may neither read these answers nor reach them by another name for this computer.
    const wrong = hostHeaderValidationResponse(req, localhostAllowedHostnames()) ?? originValidationResponse(req, localhostAllowedOrigins());
    if (wrong) return wrong;
    if (path === "/mcp/connections" || path.startsWith("/mcp/connections/")) return this.settings(req, path, who);
    const caller = async () => await this.agent(who)
      ? json(403, { error: "An agent that LM started can't use a connection from outside. Use LM's own tools." }) : undefined;
    if (path === "/mcp") {
      if (req.method !== "POST") return json(405, { error: "Only POST is supported here." }, { allow: "POST" });
      const secret = /^Bearer (\S{1,300})$/.exec(req.headers.get("authorization") ?? "")?.[1];
      const connection = secret ? this.connections.bySecret(secret) : undefined;
      if (!connection) return json(401, { error: "This connection to LM is unknown or was removed. Add a new one in LM, under Settings, Connections." }, { "www-authenticate": "Bearer" });
      const refused = await caller();
      if (refused) return refused;
      const body = await read(req);
      if (body instanceof Response) return body;
      this.connections.used(connection.id);
      return answer(req, body, this.o.call(connection));
    }
    if (path === "/mcp/local") {
      if (req.method !== "POST" || !who.owner) return json(who.owner ? 405 : 403, { error: "Not available." });
      const refused = await caller();
      if (refused) return refused;
      const body = await read(req) as { connection?: unknown; tool?: unknown; input?: unknown } | Response;
      if (body instanceof Response) return body;
      const connection = this.connections.active(text(body?.connection) ?? "");
      if (connection?.via !== "local" || connection.person !== who.person?.id)
        return json(404, { error: "This connection to LM was removed. Add a new one in LM, under Settings, Connections." });
      this.connections.used(connection.id);
      if (body.tool === undefined) return json(200, { answer: { connection: connection.name } });
      try { return json(200, { answer: await this.o.call(connection)(text(body.tool) ?? "", (body.input ?? {}) as Record<string, unknown>, req.signal) }); }
      catch (error) { return json(200, { problem: (error as Error).message }); }
    }
    // Signing a client in makes a connection too, so no agent of LM does it. LM's own page does, for its person.
    if (await this.agent(who, !!who.person)) return json(403, { error: "An agent that LM started can't sign a client in." });
    return await this.signIn?.(req, path, who.person) ?? json(404, { error: "Not found" });
  }

  private agent = async (who: Who, settings = false) => who.port === undefined || (this.o.agentCalls ?? agentCalls)(who.port, who.hostPort, settings);

  /** What Settings shows and changes: each person's own connections. */
  private async settings(req: Request, path: string, who: Who): Promise<Response> {
    const { person, owner } = who;
    if (person?.kind !== "user" || !req.headers.get("authorization")?.startsWith("Bearer ")) return json(401, { error: "Sign in to LM first." });
    if (req.method !== "GET" && await this.agent(who, true)) return json(403, { error: "An agent that LM started can't change connections. Their person does that in LM, under Settings, Connections." });
    const id = path.slice("/mcp/connections/".length), at = this.o.place?.();
    const shown = (c: Connection, key?: string) => {
      const ways = at && waysFor(c, key, at);
      return { ...c, ...(ways ? { ways } : {}) };
    };
    try {
      const address = at && hosted(at.root);
      // The hosted page asks for its owner too, and that person may sit at another computer.
      if (path === "/mcp/connections" && req.method === "GET")
        return json(200, { project: this.o.project, anywhere: !!address, ...(address ? { address } : {}), local: owner && !req.headers.has("x-loxomi-remote"), agents: this.connections.agentsFor(person.id),
          connections: this.connections.list(person.id).map((c) => shown(c)) });
      if (req.method === "DELETE" && id) return json(200, { removed: this.connections.remove(id, person.id) });
      if (!(path === "/mcp/connections" ? req.method === "POST" : req.method === "PATCH" && id)) return json(405, { error: "Method not allowed" });
      const body = await read(req) as Record<string, unknown> | Response;
      if (body instanceof Response) return body;
      const name = body.name as string | undefined, agent = body.agent as string | undefined;
      if (req.method === "PATCH") return json(200, { connection: shown(this.connections.change(id, person.id, { name, agent })) });
      // `lm mcp` proves itself with the host's own token, which only the owner's programs have.
      if (body.via !== "key" && !(body.via === "local" && owner)) return json(400, { error: "Choose how the client connects." });
      const made = this.connections.create({ person: person.id, name: name as string, agent, via: body.via });
      return json(200, { ...made, connection: shown(made.connection, made.key) });
    } catch (error) {
      if (error instanceof ConnectionError) return json(error.status, { error: error.message });
      throw error;
    }
  }
}

async function read(req: Request): Promise<unknown> {
  if (Number(req.headers.get("content-length") ?? 0) > BODY) return json(413, { error: "The request is too large." });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.byteLength;
    if (size > BODY) return json(413, { error: "The request is too large." });
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null) return value;
  } catch { /* answered below */ }
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "The request is not valid JSON." } }, { status: 400 });
}
