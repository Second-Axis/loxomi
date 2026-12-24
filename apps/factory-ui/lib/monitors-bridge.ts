// Monitor operations for the bridge. Owner only: dispatch() calls this with the owner
// bearer. The member path never lists these ops, so members get 403 and never a fallback.
// Routes: GET/PATCH/DELETE /agents/:name/monitors[/:id] (backend-lead #432), and GET /monitors for every
// agent's at once: "monitors" without an agent.
import { Failure } from "./projects";
import {
  decodeMonitor, decodeMonitors, goneMonitor, staleMonitor, unknownAgentMonitors, unsupportedMonitors, type MonitorList,
} from "./monitors";

type Input = Record<string, unknown>;
type Api = <T>(path: string, body?: unknown, method?: "PATCH" | "DELETE" | "PUT") => Promise<T>;

export const monitorOps: Record<string, string[]> = {
  monitors: ["agent"],
  "monitor-pause": ["agent", "id", "paused", "revision"],
  "monitor-remove": ["agent", "id"],
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Failure(400, "Invalid request.");
}
const agentName = (v: unknown) => {
  check(typeof v === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(v) && v.length <= 40);
  return v;
};
const monitorId = (v: unknown) => {
  check(typeof v === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(v));
  return v;
};
const path = (agent: string, id?: string) =>
  "/agents/" + encodeURIComponent(agent) + "/monitors" + (id === undefined ? "" : "/" + encodeURIComponent(id));
// Contract: any non-200 without a JSON code is a host without monitors.
const unsupported = (e: unknown) => e instanceof Failure && !e.code;

export async function monitors(b: Input, api: Api) {
  const op = b.op as string;
  check(Object.keys(b).every(k => k === "op" || k === "project" || monitorOps[op]!.includes(k)));
  if (op === "monitors") {
    const from = b.agent === undefined ? "/monitors" : path(agentName(b.agent));
    try { return { status:"ok", monitors:decodeMonitors(await api<unknown>(from)) } satisfies MonitorList; }
    catch (e) {
      if (unsupported(e)) return { status:"unsupported", message:unsupportedMonitors } satisfies MonitorList;
      if (e instanceof Failure && e.code === "agent_not_found") return { status:"agent_not_found", message:unknownAgentMonitors } satisfies MonitorList;
      throw e;
    }
  }
  const agent = agentName(b.agent), id = monitorId(b.id);
  try {
    if (op === "monitor-pause") {
      check(typeof b.paused === "boolean");
      check(b.revision === undefined || (typeof b.revision === "number" && Number.isSafeInteger(b.revision) && b.revision >= 0));
      const r = await api<{ monitor?: unknown }>(path(agent, id),
        { paused:b.paused, ...(b.revision === undefined ? {} : { revision:b.revision }) }, "PATCH");
      const monitor = decodeMonitor(r?.monitor);
      if (!monitor || monitor.id !== id) throw new Failure(502, "The host returned an unexpected monitor.");
      return { monitor };
    }
    const r = await api<{ removed?: unknown }>(path(agent, id), undefined, "DELETE");
    if (r?.removed !== id) throw new Failure(502, "The host returned an unexpected result.");
    return { removed:id };
  } catch (e) {
    // Outcomes a person can act on are states, not errors, so the row stays and explains.
    if (e instanceof Failure && e.code === "stale") return { stale:true, message:staleMonitor };
    if (e instanceof Failure && e.code === "not_found") return { gone:true, message:goneMonitor };
    if (unsupported(e)) throw new Failure(e instanceof Failure ? e.status : 501, unsupportedMonitors);
    throw e;
  }
}
