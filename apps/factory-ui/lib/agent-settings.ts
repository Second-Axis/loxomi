// What the owner decides about this project's agents (task 702). The bridge's `agent-settings` op reads the LM host's
// GET /agents/settings, or changes it with PATCH when the request carries a field. Owner only.
//
// Reply (stable): { status:"ok", maxAgents, defaultMaxAgents, fixed, working, dreaming?, awake? } or { status:"unsupported" } (an older host).
//   maxAgents  the most agents that work at the same time. fixed: the host was started with a number that replaces it.
//   working    how many work now, the coordinator not counted.
//   dreaming   whether idle agents get turns of their own (tasks 704 and 1202). Missing: the host can't do it yet.
//              own: this project's choice, null while it follows the one for all projects on that computer (all). An older host
//              sends neither. today: turns in this project in the last 24 hours, each: the most for one agent. next: when the
//              next one is planned. waits, since, until: why nobody dreams now although it is on, since when and how long.
//              less: why there are fewer than usual. jobs: what agents started by themselves in the last 24 hours.
//   awake      whether the Mac stays awake while agents work (task 1242), one choice for all its projects. Missing: an older
//              host, or not a Mac. battery: also on battery. holding: this project keeps it awake now. waits: why it doesn't.
export type Dreaming = { on: boolean; own?: boolean | null; all?: boolean; today: number; most: number; each?: number; next?: number;
  waits?: string; since?: number; until?: number; less?: string; jobs?: { started: number; finished: number } };
export type Awake = { on: boolean; battery: boolean; holding: boolean; waits?: string };
export type AgentSettings = { status: "ok"; maxAgents: number; defaultMaxAgents: number; fixed: boolean; working: number; dreaming?: Dreaming; awake?: Awake };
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
  const time = (key: "each" | "next" | "since" | "until") => count(d[key]) ? { [key]: count(d[key]) } : {};
  const jobs = d.jobs && typeof d.jobs === "object" ? d.jobs as Record<string, unknown> : undefined;
  return { on: d.on, today: count(d.today), most: count(d.most), ...text("waits"), ...text("less"), ...time("each"), ...time("next"), ...time("since"), ...time("until"),
    ...(typeof d.all === "boolean" ? { all: d.all, own: typeof d.own === "boolean" ? d.own : null } : {}),
    ...(jobs ? { jobs: { started: count(jobs.started), finished: count(jobs.finished) } } : {}) };
}
function awakeView(raw: unknown): Awake | undefined {
  const a = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (typeof a.on !== "boolean") return;
  return { on: a.on, battery: a.battery === true, holding: a.holding === true, ...(typeof a.waits === "string" && a.waits ? { waits: a.waits.slice(0, 300) } : {}) };
}
export function agentSettingsView(raw: unknown): AgentSettings | undefined {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (!validMaxAgents(r.maxAgents)) return;
  const dreaming = dreamingView(r.dreaming), awake = awakeView(r.awake);
  return { status: "ok", maxAgents: r.maxAgents, defaultMaxAgents: validMaxAgents(r.defaultMaxAgents) ? r.defaultMaxAgents : r.maxAgents,
    fixed: r.fixed === true, working: count(r.working), ...(dreaming ? { dreaming } : {}), ...(awake ? { awake } : {}) };
}
const clock = (at: number) => new Date(at).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** The lines under the switch: how often it happened, when the next turn is or why there is none, and what came out of it. */
export function dreamsText(d: Dreaming): string[] {
  if (!d.on) return [];
  if (d.each === undefined) return [d.waits ? "Waiting. " + d.waits
    : (d.today ? d.today : "None") + " of at most " + d.most + " in the last 24 hours, in all projects on this computer together." + (d.less ? " " + d.less : "")];
  return [
    d.waits ? "No turns now" + (d.since ? ", since " + clock(d.since) : "") + ". " + d.waits + (d.until ? " That ends around " + clock(d.until) + "." : "")
      : d.next ? "Next turn: " + clock(d.next) + ", or earlier if something new waits for an agent." : "The next turn comes when an agent is free and something waits for it.",
    (d.today ? d.today : "No") + (d.today === 1 ? " turn" : " turns") + " in the last 24 hours, at most " + d.each + " for each agent." + (d.less && !d.waits ? " " + d.less : ""),
    ...(d.jobs ? ["Jobs that agents started by themselves in the last 24 hours: " + d.jobs.started + ". Finished: " + d.jobs.finished + "."] : []),
  ];
}
/** The line under the switch: what happens now. */
export const awakeText = (a: Awake) => !a.on ? "" : a.holding ? "This project keeps the Mac awake now." : a.waits ?? "";
export const agentsWorking = (n: number) => (n ? n : "No") + (n === 1 ? " agent" : " agents") + " working";
