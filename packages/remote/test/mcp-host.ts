// A stand-in for an LM host with task 884's MCP endpoint, for tests of the way in from the internet (task 886):
// connections with a person and an agent, keys, the three tools, and this job's own sign-in routes for real.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { McpSignIn, type SignInConnections } from "../../cli/src/outside/signIn";
import { MCP_INSTRUCTIONS, MCP_SERVER, MCP_TOOLS } from "../src/mcpTools";

type Connection = { id: string; person: string; agent: string; name: string; via: string; key?: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** What outlives a restart of the host: its files. */
export class HostState {
  connections = new Map<string, Connection>();
  people = new Map<string, string>(); // bearer -> person
  gone = new Set<string>();
  db: Database;
  constructor(readonly workspace: string, dbPath = ":memory:") { this.db = new Database(dbPath); }
  /** Everything an outside agent sent: who it was and what it said. */
  got: { connection: string; person: string; text: string; request?: string }[] = [];
}

export function mcpHost(state: HostState, o: { port?: number; accessMs?: number; now?: () => number } = {}) {
  const store = state;
  const removed = new Set<(c: { id: string }) => void>();
  const connections: SignInConnections & { key(person: string, name: string): string } = {
    db: store.db, onRemoved: l => removed.add(l),
    create({ person, agent, name, via }) { const c = { id: "c" + randomBytes(6).toString("hex"), person, agent, name, via }; store.connections.set(c.id, c); return { connection: c }; },
    agentsFor: person => store.gone.has(person) ? [] : [{ id: "orchestrator-" + person, name: person + "'s Orchestrator", preselected: true }, { id: "reviewer", name: "Reviewer", preselected: false }],
    list: person => [...store.connections.values()].filter(c => c.person === person),
    active: id => { const c = store.connections.get(id); return c && !store.gone.has(c.person) ? c : null; },
    remove: id => { store.connections.delete(id); for (const l of removed) l({ id }); },
    key(person, name) {
      const key = "lmk_" + store.workspace.slice(0, 16) + "_" + randomBytes(32).toString("base64url");
      const { connection } = connections.create({ person, agent: "orchestrator-" + person, name, via: "sign-in" });
      store.connections.get(connection.id)!.key = hash(key);
      return key;
    },
  };
  const signIn = new McpSignIn({ workspace: store.workspace, project: "Loxomi", connections, ...(o.now ? { now: o.now } : {}), ...(o.accessMs ? { accessMs: o.accessMs } : {}) });
  const mcp = createMcpHandler(({ authInfo }) => {
    const c = store.connections.get(authInfo!.clientId)!;
    const server = new Server({ ...MCP_SERVER }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
    server.setRequestHandler("tools/list", () => ({ tools: structuredClone(MCP_TOOLS) as never }));
    server.setRequestHandler("tools/call", async ({ params }) => {
      const a = (params.arguments ?? {}) as { text?: string; request_id?: string; wait?: number };
      if (a.wait) await Bun.sleep(a.wait);
      if (params.name === "send_message") store.got.push({ connection: c.id, person: c.person, text: a.text ?? "", ...(a.request_id ? { request: a.request_id } : {}) });
      return { content: [{ type: "text", text: params.name === "send_message" ? `${c.agent} has it as request ${store.got.length}.` : `The answer to "${store.got.at(-1)?.text}" is 42.` }] };
    });
    return server;
  }, { responseMode: "json", maxSubscriptions: 0, logger: { warn() {} } });
  const seen: { path: string; headers: Record<string, string> }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: o.port ?? 0, idleTimeout: 60, async fetch(req) {
    const path = new URL(req.url).pathname, bearer = req.headers.get("authorization")?.slice(7) ?? "";
    seen.push({ path, headers: Object.fromEntries(req.headers) });
    const person = store.people.get(bearer) ?? null;
    const own = await signIn.route(req, path, person === null || store.gone.has(person) ? null : { kind: "user", id: person });
    if (own) return own;
    if (path === "/factories") return person ? Response.json({ factories: store.gone.has(person) ? [] : [{ id: "f", role: "user" }] }) : Response.json({ error: "unknown" }, { status: 401 });
    if (path !== "/mcp") return Response.json({ error: "not found" }, { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const id = bearer.startsWith("lma_") ? connections.resolver!(bearer) : [...store.connections.values()].find(c => c.key === hash(bearer))?.id;
    const c = id ? connections.active(id) : null;
    return c ? mcp.fetch(req, { authInfo: { token: "", clientId: c.id, scopes: [] } }) : Response.json({ error: "unauthenticated" }, { status: 401 });
  } });
  return { base: "http://127.0.0.1:" + server.port, port: server.port!, connections, signIn, seen, stop: () => server.stop(true) };
}
