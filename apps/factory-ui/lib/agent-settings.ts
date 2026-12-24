// What the owner decides about this project's agents (task 702). The bridge's `agent-settings` op reads the LM host's
// GET /agents/settings, or changes it with PATCH when the request carries a field. Owner only.
//
// Reply (stable): { status:"ok", maxAgents, defaultMaxAgents, fixed, working, dreaming? } or { status:"unsupported" } (an older host).
//   maxAgents  the most agents that work at the same time. fixed: the host was started with a number that replaces it.
//   working    how many work now, the coordinator not counted.
//   dreaming   whether idle agents look for ways to work better (task 704). Missing: the host can't do it yet.
//              today and most count for all projects on that computer. waits: why nobody dreams now, although it is on.
//              less: why most is lower than usual.
export type Dreaming = { on: boolean; today: number; most: number; waits?: string; less?: string };
export type AgentSettings = { status: "ok"; maxAgents: number; defaultMaxAgents: number; fixed: boolean; working: number; dreaming?: Dreaming };
export type AgentSettingsReply = AgentSettings | { status: "unsupported" };

export const validMaxAgents = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
/** What someone typed as a maximum: a whole number from 1 up, or undefined. */
export const parseMaxAgents = (text: string) => {
  const n = /^\d{1,15}$/.test(text.trim()) ? Number(text) : NaN;
  return validMaxAgents(n) ? n : undefined;
};
const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 ? n as number : 0;
function dreamingView(raw: unknown): Dreaming | undefined {
  const d = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (typeof d.on !== "boolean") return;
  const text = (key: "waits" | "less") => typeof d[key] === "string" && d[key] ? { [key]: d[key].slice(0, 300) } : {};
  return { on: d.on, today: count(d.today), most: count(d.most), ...text("waits"), ...text("less") };
}
export function agentSettingsView(raw: unknown): AgentSettings | undefined {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (!validMaxAgents(r.maxAgents)) return;
  const dreaming = dreamingView(r.dreaming);
  return { status: "ok", maxAgents: r.maxAgents, defaultMaxAgents: validMaxAgents(r.defaultMaxAgents) ? r.defaultMaxAgents : r.maxAgents,
    fixed: r.fixed === true, working: count(r.working), ...(dreaming ? { dreaming } : {}) };
}
/** The line under the switch: why nobody dreams now, or how often it happened. */
export const dreamsText = (d: Dreaming) => !d.on ? "" : d.waits ? "Waiting. " + d.waits
  : (d.today ? d.today : "None") + " of at most " + d.most + " in the last 24 hours, in all projects on this computer together." + (d.less ? " " + d.less : "");
export const agentsWorking = (n: number) => (n ? n : "No") + (n === 1 ? " agent" : " agents") + " working";
