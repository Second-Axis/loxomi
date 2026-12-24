// Connections from agents outside LM (task 884), as Settings shows them. The host's answers pass through these checks.
export type Way = { client: string; paste: string; note?: string };
/** via: "local" starts LM on this computer, "key" uses an address and a key, "sign-in" came through LM's page on the internet. */
export type Connection = { id: string; name: string; agent: string; via: "local" | "key" | "sign-in"; createdAt: number; lastUsedAt: number | null; ways?: Way[] };
export type AgentChoice = { id: string; name: string; preselected: boolean };
export type Connections = { status: "ok"; connections: Connection[]; agents: AgentChoice[];
  /** This page may connect a client on LM's own computer. */
  local: boolean;
  /** A key also works away from that computer. */
  anywhere: boolean;
  /** All that a client on another computer needs: it signs in there. */
  address?: string } | { status: "unsupported" };

export const connectionRoutes = { list: "/mcp/connections", one: (id: string) => "/mcp/connections/" + id };
export const connectionFields: Record<string, string[]> = {
  connections: ["factory"], "connection-add": ["factory", "name", "via", "agent"],
  "connection-change": ["factory", "id", "agent"], "connection-remove": ["factory", "id", "confirm"],
};
export const connectionId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{16}$/.test(v);

const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const text = (v: unknown, max: number) => typeof v === "string" && v ? v.slice(0, max) : undefined;
const time = (v: unknown) => { const at = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(at) ? at : null; };
function way(v: unknown): Way | undefined {
  const r = record(v), client = text(r?.client, 40), paste = text(r?.paste, 4000), note = text(r?.note, 400);
  return client && paste ? { client, paste, ...(note ? { note } : {}) } : undefined;
}
export function connection(v: unknown): Connection | undefined {
  const r = record(v), name = text(r?.name, 60), agent = text(r?.agent, 128);
  if (!r || !connectionId(r.id) || !name || !agent || (r.via !== "local" && r.via !== "key" && r.via !== "sign-in")) return undefined;
  const ways = Array.isArray(r.ways) ? r.ways.flatMap(w => way(w) ?? []) : [];
  return { id: r.id, name, agent, via: r.via, createdAt: time(r.createdAt) ?? 0, lastUsedAt: time(r.lastUsedAt), ...(ways.length ? { ways } : {}) };
}
export function connections(v: unknown): Connections {
  const r = record(v);
  if (!r || !Array.isArray(r.connections) || !Array.isArray(r.agents)) return { status: "unsupported" };
  const address = text(r.address, 300);
  return { status: "ok", ...(address && /^https:\/\/[^\s"'\\]+$/.test(address) ? { address } : {}), connections: r.connections.flatMap(c => connection(c) ?? []), local: r.local === true, anywhere: r.anywhere === true,
    agents: r.agents.flatMap(a => { const o = record(a), id = text(o?.id, 128), name = text(o?.name, 128); return id && name ? [{ id, name, preselected: o!.preselected === true }] : []; }) };
}
