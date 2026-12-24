// Agent monitors, owner view (contract: backend-lead #432, docs/monitors.md, 08ab5e5).
// Pure decoding and wording, shared by the bridge (allowlist) and the view.
// Only fields the contract names survive. Times are epoch milliseconds.

export type MonitorSchedule = { kind:"every"; everyMs:number } | { kind:"once"; at:number };
export type MonitorOutcome = { at:number; status:"ok" | "skipped_busy" | "skipped_paused" | "failed"; reason?:string };
export type MonitorCaps = { canPause:boolean; canResume:boolean; canRemove:boolean };
export type Monitor = {
  id:string; worker:string; reason:string; schedule:MonitorSchedule; scheduleText:string;
  state:"active" | "paused"; nextWakeAt:number | null; lastWakeAt:number | null; lastOutcome:MonitorOutcome | null;
  createdBy:{ kind:string; id:string }; createdAt:number; updatedAt:number; revision:number; caps:MonitorCaps;
  // Task 668, absent on an older host. workerName: the agent's name as people see it, only in the list of all agents.
  // self: the agent set it by itself. slowed: how many of its wake-ups in a row did nothing, while LM holds this one back.
  workerName?:string; self?:true; slowed?:number;
};
// What the bridge returns for a list. Access problems are states, so the view can explain them.
export type MonitorList =
  | { status:"ok"; monitors:Monitor[] }
  | { status:"unsupported" | "agent_not_found"; message:string };

type Raw = Record<string, unknown>;
const obj = (v:unknown):Raw => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : {});
const str = (v:unknown, limit:number) => (typeof v === "string" ? v.slice(0, limit) : "");
const time = (v:unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const outcomes = ["ok", "skipped_busy", "skipped_paused", "failed"] as const;

function schedule(v:unknown):MonitorSchedule | null {
  const r = obj(v);
  if (r.kind === "every" && time(r.everyMs)) return { kind:"every", everyMs:r.everyMs as number };
  if (r.kind === "once" && time(r.at) !== null) return { kind:"once", at:r.at as number };
  return null;
}
function outcome(v:unknown):MonitorOutcome | null {
  const r = obj(v);
  const at = time(r.at);
  if (at === null || !outcomes.includes(r.status as never)) return null;
  return { at, status:r.status as MonitorOutcome["status"], ...(typeof r.reason === "string" && r.reason ? { reason:str(r.reason, 400) } : {}) };
}

// Exact allowlist. A row missing an id, schedule or state is dropped, never repaired.
// Caps: only an explicit true grants a control.
export function decodeMonitor(value:unknown):Monitor | null {
  const r = obj(value);
  const id = str(r.id, 80), s = schedule(r.schedule), revision = time(r.revision);
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id) || !s || (r.state !== "active" && r.state !== "paused") || revision === null) return null;
  const by = obj(r.createdBy), caps = obj(r.caps);
  return {
    id, worker:str(r.worker, 80), reason:str(r.reason, 500), schedule:s, scheduleText:str(r.scheduleText, 120),
    state:r.state, nextWakeAt:time(r.nextWakeAt), lastWakeAt:time(r.lastWakeAt), lastOutcome:outcome(r.lastOutcome),
    createdBy:{ kind:str(by.kind, 20), id:str(by.id, 200) }, createdAt:time(r.createdAt) ?? 0, updatedAt:time(r.updatedAt) ?? 0,
    revision, caps:{ canPause:caps.canPause === true, canResume:caps.canResume === true, canRemove:caps.canRemove === true },
    ...(str(r.workerName, 200).trim() ? { workerName:str(r.workerName, 200).trim() } : {}),
    ...(r.self === "idea" || r.self === "work" ? { self:true as const } : {}), ...(time(r.slowed) ? { slowed:r.slowed as number } : {}),
  };
}
export function decodeMonitors(value:unknown):Monitor[] {
  const list = obj(value).monitors;
  return (Array.isArray(list) ? list : []).map(decodeMonitor).filter((m):m is Monitor => !!m);
}

export const unsupportedMonitors = "This host doesn't support monitors yet. Update lm.";
export const unknownAgentMonitors = "This agent isn't on the host any more.";
export const staleMonitor = "Changed elsewhere. The latest version is shown.";
export const goneMonitor = "This monitor no longer exists.";

// --- Words -------------------------------------------------------------------------
export function relative(at:number, now:number) {
  const d = at - now, abs = Math.abs(d);
  const span = abs < 60_000 ? "less than a minute" : abs < 3_600_000 ? Math.round(abs / 60_000) + " min"
    : abs < 86_400_000 ? Math.round(abs / 3_600_000) + " h" : Math.round(abs / 86_400_000) + " d";
  if (abs < 60_000) return d >= 0 ? "in less than a minute" : "just now";
  return d >= 0 ? "in " + span : span + " ago";
}
export function absolute(at:number) {
  return new Date(at).toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" });
}
export const stateText = (m:Monitor) => (m.state === "paused" ? "Paused" : "Active");
export const selfText = "Set by the agent itself";
export const slowedText = (n:number) => "Slowed down, its last " + n + " wake-ups did nothing";
export const scheduleWords = (m:Monitor) =>
  m.schedule.kind === "once" ? "Once on " + absolute(m.schedule.at) : m.scheduleText;
// A monitor the host keeps paused because it can't prove whose work created it (#489 rev 23). Its lastOutcome
// is skipped_paused with a reason starting with this stable prefix; only the prefix is matched, never the rest
// of the wording. The owner adopts it with Resume, which stamps the owner and starts a fresh interval.
const heldPrefix = "initiator_unattributed:";
export const heldMonitor = "Held: started before attribution. Resume to run it for you.";
export const isHeld = (o:MonitorOutcome | null) =>
  o?.status === "skipped_paused" && typeof o.reason === "string" && o.reason.startsWith(heldPrefix);
export function outcomeText(o:MonitorOutcome | null, now:number) {
  if (!o) return "Not run yet";
  switch (o.status) {
    case "ok": return "Ran " + relative(o.at, now);
    case "skipped_busy": return "Skipped, agent was busy";
    case "skipped_paused": return isHeld(o) ? heldMonitor : "Skipped, paused";
    case "failed": return o.reason ? "Failed: " + o.reason : "Failed";
  }
}
