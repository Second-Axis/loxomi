import { useEffect, useRef, useState } from "react";
import { forStream, type AgentActivity, type Directory, type Entry, type Session, type Worker } from "./protocol";

// The freshest activity seen for each agent (#2320). Polls can arrive out of order, so a row whose `at`
// is older than one already seen for the same agent never replaces it. Rows without activity (members,
// older hosts) give undefined, so callers fall back to the running flag.
const freshest = new Map<string, AgentActivity>();
export function freshActivity(worker?:Pick<Worker, "agentId" | "activity">): AgentActivity | undefined {
  const next = worker?.activity;
  if (!worker || !next) return undefined;
  const seen = freshest.get(worker.agentId);
  if (seen && Date.parse(seen.at) > Date.parse(next.at)) return seen;
  freshest.set(worker.agentId, next);
  return next;
}

type Named = Pick<Worker, "name" | "label" | "description" | "general" | "jobTitle" | "jobOpen">;
/** What people call an agent, the same everywhere. An older host has no names for general workers: their job stands in. */
export const chatName = (w:Named) => w.label || (w.general && w.description ? w.description : w.name);
/** The job a general worker is on, or had last. Undefined for a standing agent, and for a teammate. */
export const jobLine = (w:Named) => w.jobTitle ? (w.jobOpen ? "on: " : "last: ") + w.jobTitle : undefined;
/** The line under or beside the name: the job, else what the agent is for, else its id. */
export const about = (w:Named) => jobLine(w) ?? ((w.general && !w.label ? w.name : w.description) || w.name);

/** The viewer's own Orchestrator. An older host has one for everybody. */
export const ownChat = (workers:Worker[]) => workers.find(w => w.you) ?? workers.find(w => w.name === "orchestrator" && !w.general);

// The navbar's word for an agent. The host-offline flag wins; then the host's activity, when it has one;
// otherwise the running flag, as before #2320 (which said Working for every running turn, hidden ones too).
export function workerStatus(worker:Worker, offline:boolean) {
  if (worker.ended) return "Ended";
  if (offline) return "Offline";
  const activity = freshActivity(worker);
  if (activity) switch (activity.state) {
    case "working": return "Working";
    case "waiting_approval": return "Needs approval";
    case "waiting_answer": return "Needs your answer";
    case "idle": return "Idle";
    case "offline": return worker.paused ? "Paused" : "Offline";
  }
  if ((worker.waitingApproval ?? 0) > 0) return "Needs approval";
  return worker.paused ? "Paused" : worker.running ? "Working" : "Idle";
}

// The Sessions list's word for a chat (#2749), from that session's own /sessions row and nothing else.
// The host-offline flag wins. running is the host's main stream: true from the moment a turn starts until
// its queue drains, so a completion, failure or cancel clears it (packages/server server.ts, the turn's
// finally). While that turn waits on this caller, the row says so (#2782, host #2777): an approval before
// an answer. A row without it (no wait of this caller's, an agent's session, an older host) reads Working,
// and waiting counts only while running. An agent's own session never reaches this list (filterDirectory),
// and no agent's activity is read here: a session row with an agent's id says only what its own row says.
export function sessionStatus(session:Pick<Session, "running" | "events" | "waiting">, offline:boolean) {
  if (offline) return "Offline";
  if (session.running && session.waiting === "approval") return "Needs approval";
  if (session.running && session.waiting === "answer") return "Needs your answer";
  return session.running ? "Working" : session.events + " events";
}

// Agents' own sessions are listed under Agents, never again under Sessions. The owner's directory has
// every agent this host runs (the bridge reads /sessions and /agents together and fails as a whole), so
// a session left out of Agents is one no agent runs now. An agent is found by its name, its job, its id or what it is for.
export function filterDirectory(directory:Directory, query:string) {
  const term = query.trim().toLowerCase();
  const agentIds = new Set(directory.workers.map(w => w.agentId));
  return {
    workers:directory.workers.filter(w =>
      [w.label, w.jobTitle, w.name, w.description, w.agentId].some(value => value?.toLowerCase().includes(term))),
    sessions:directory.sessions.filter(s => !agentIds.has(s.sessionId) &&
      ("Session " + s.sessionId).toLowerCase().includes(term)),
  };
}

export function failed(row:Entry) {
  const payload = row.payload as { isError?:boolean; error?:unknown; stopReason?:unknown; reason?:unknown } | null;
  return !!(payload?.isError || payload?.error) || /failed|error|violation/.test(row.kind)
    || (row.kind === "turn.completed" && /error|fail/i.test(String(payload?.stopReason ?? payload?.reason)));
}

// A turn that failed. The host records every turn that throws this way, with the error's own words:
// no account or provider could run it, its initiator was refused, or the engine can't run the chosen
// effort. Older hosts wrote {reason:"failed"} with no message.
export function turnFailed(row:Entry) {
  return row.kind === "turn.completed" && failed(row);
}

// A turn that was stopped: somebody pressed Stop, or LM shut down while it ran. The host writes the same record for both,
// and not who it was, so the chat says only that it was stopped.
export function turnStopped(row:Entry) {
  return row.kind === "turn.completed" && !failed(row) && (row.payload as { stopReason?:unknown } | null)?.stopReason === "aborted";
}

export function failureText(row:Entry) {
  const error = (row.payload as { error?:unknown } | null)?.error;
  return typeof error === "string" ? localTimes(error.trim(), (row.payload as { noAccount?:{ times?:unknown } }).noAccount?.times, row.ts) : "";
}
// Why no account could run the turn (task 1494). The host sends it only to the person whose accounts these are.
// first: they have none yet.
export function noAccount(row:Entry): "first" | "another" | undefined {
  const p = row.payload as { code?:unknown; noAccount?:{ connect?:unknown } } | null;
  if (row.kind !== "turn.completed" || p?.code !== "no_account") return undefined;
  return p.noAccount?.connect === "first" || p.noAccount?.connect === "another" ? p.noAccount.connect : undefined;
}
/** What stopped waits and goes on by itself, so it is no failure. */
export function accountWaits(row:Entry) {
  const p = row.payload as { code?:unknown; noAccount?:{ waits?:unknown } } | null;
  return row.kind === "turn.completed" && p?.code === "no_account" && p.noAccount?.waits === true;
}
/** The button that leads to Settings › Accounts. */
export const connectText = (connect:"first" | "another") => connect === "first" ? "Connect an account" : "Open Settings › Accounts";
// The host writes a time in its own time zone and says which moment it means. The day is named unless it is the message's own.
export function localTimes(text:string, times:unknown, ts:string | number) {
  for (const t of Array.isArray(times) ? times.slice(0, 4) : []) {
    if (typeof t?.text !== "string" || !t.text || !Number.isFinite(new Date(t.at).getTime())) continue;
    const at = new Date(t.at), sameDay = at.toDateString() === new Date(ts).toDateString();
    text = text.replace(t.text, () => at.toLocaleString([], { ...(sameDay ? {} : { weekday:"short", month:"short", day:"numeric" }), hour:"numeric", minute:"2-digit" }));
  }
  return text;
}

// The running turn's one line: "Thinking…" while the agent waits on the model,
// and "<Readable tool name> · <its stated intent>" while a tool runs (the name alone with no intent).
// Text only, from two fields of a tool.call: intent (or an older host's reason) and the tool name.
// Never its input, a result's output, or thinking content (admit() already drops that body).
export const THINKING = "Thinking…";
const WORKING = "Working…";
const MAX_LINE = 300;

const plain = (text:string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (text:string) => text.length > MAX_LINE ? text.slice(0, MAX_LINE - 1).trimEnd() + "…" : text;
const str = (value:unknown) => typeof value === "string" ? value : "";

// "mcp__github__get_pr" → "Get pr", "fixture_note" → "Fixture note", "read" → "Read".
export function readableTool(name:string) {
  const words = plain((name.split("__").at(-1) ?? "").replace(/[_-]+/g, " "));
  return words ? words[0]!.toUpperCase() + words.slice(1) : "";
}

export function toolLabel(payload:unknown) {
  const call = payload as { tool?:unknown; intent?:unknown; reason?:unknown } | null;
  const intent = [call?.intent, call?.reason].map(value => plain(str(value))).find(Boolean) ?? "";
  return clip([readableTool(str(call?.tool)), intent].filter(Boolean).join(" · ") || WORKING);
}

// This stream's turn, from its events in order, since its last turn.completed:
// - label: the latest call still running, else "Thinking…".
// - calls: every call the turn has started, in order, so a brief one can still be shown (useActivityLine).
// - waiting: an approval or question is open, so the decision UI speaks and the line says nothing.
// - ended: the id of the turn.completed that is the stream's last turn event (a reply, stop, cancel and
//   failure all write one), so the line hides the moment it arrives, ahead of the directory's running
//   flag. Any later message, tool, thinking or decision event means a turn is under way again.
// - shown: a turn is under way in these events (a message, thinking or tool event came after the last
//   completion), so its own line applies. False before any and after a completion: a turn running then is
//   one this chat doesn't show (a Queue-started turn is private), which hiddenTurn describes from activity.
//   Decision events don't set it: a private turn's approvals and questions stay visible (Decisions answers
//   them) while the rest of that turn, its completion included, never arrives.
export type TurnCall = { id:string; label:string };
export type TurnState = { label:string; calls:TurnCall[]; waiting:boolean; ended:string | null; shown:boolean };
type Turn = { open:Map<string,string>; calls:TurnCall[]; decisions:Set<string>; ended:string | null; shown:boolean };
function turnEvent(turn:Turn, row:Entry) {
  const payload = row.payload as { callId?:unknown; approvalId?:unknown; id?:unknown } | null;
  const callId = str(payload?.callId);
  switch (row.kind) {
    case "turn.completed":
      turn.open.clear(); turn.calls = []; turn.decisions.clear(); turn.ended = row.id; turn.shown = false;
      return;
    case "tool.call": {
      const label = toolLabel(row.payload);
      turn.open.delete(callId || row.id);
      turn.open.set(callId || row.id, label);
      turn.calls.push({ id:row.id, label });
      break;
    }
    case "tool.result": if (callId) turn.open.delete(callId); break;
    case "approval.requested": turn.decisions.add("approval:" + (str(payload?.approvalId) || row.id)); break;
    case "approval.resolved": turn.decisions.delete("approval:" + str(payload?.approvalId)); break;
    case "question.asked": turn.decisions.add("question:" + (str(payload?.id) || row.id)); break;
    case "question.answered": case "question.cancelled": turn.decisions.delete("question:" + str(payload?.id)); break;
    case "message.user": case "message.agent": case "message.thinking": break;
    default: return;
  }
  turn.ended = null;
  if (!row.kind.startsWith("approval.") && !row.kind.startsWith("question.")) turn.shown = true;
}

// The chat transcript: what people said, and the failures they can act on. It is
// built by event kind, never by message text.
// - Kept: message.user and message.agent with their content, a failed turn, and the end of a stopped one (task 1445)
//   when a message in this chat had started it. A stopped turn that nobody here asked for says nothing.
// - Never a row: approval.* and question.* lifecycles (a pending one is answered in Decisions),
//   message.thinking, tool.call and tool.result (failed ones too), message.system (the harness's
//   automatic nudge to the model and its compaction note), message.dropped (the author's pending entry
//   shows it, #1261), and every contract, memory, engine, queue or other trace event.
// - A turn that waits for an account (task 1494) is a row only while nothing came after it: then it has gone on.
// - back: the messages that their author took back after they stood in the chat.
// - turn: the running turn's line (above). It is never a row, so history holds no activity.
// Presentation only: stored events are untouched. An id delivered twice shows once, so a live stream
// and a reload of the same events give the same rows and the same turn.
export function streamActivity(entries:Entry[], session:string, stream:string) {
  const rows:Entry[] = [];
  const ids = new Set<string>();
  const turn:Turn = { open:new Map(), calls:[], decisions:new Set(), ended:null, shown:false };
  const sent = new Map<string, string>(), back = new Set<string>();
  let asked = false;
  for (const row of entries) {
    if (row.sessionId !== session || !forStream(row, stream) || ids.has(row.id)) continue;
    ids.add(row.id);
    turnEvent(turn, row);
    const stopped = asked && turnStopped(row);
    const key = (row.kind === "message.dropped" ? (row.payload as { requestKey?:unknown } | null) : row as { requestKey?:unknown })?.requestKey;
    if (row.kind === "message.user" && typeof key === "string") sent.set(key, row.id);
    if (row.kind === "message.dropped" && (row.payload as { reason?:unknown }).reason === "removed" && sent.has(String(key))) back.add(sent.get(String(key))!);
    if (row.kind === "message.user") asked = true;
    else if (row.kind === "turn.completed") asked = false;
    if (row.kind !== "message.user" && row.kind !== "message.agent" && !turnFailed(row) && !stopped) continue;
    rows.push(row);
  }
  const state:TurnState = { label:[...turn.open.values()].at(-1) ?? THINKING, calls:turn.calls,
    waiting:turn.decisions.size > 0, ended:turn.ended, shown:turn.shown };
  return { rows:rows.filter(row => !accountWaits(row) || row.id === turn.ended), turn:state, back };
}

// A turn this chat's events don't show (#2320). A Queue-started turn is private (#394/#512/#656), so its
// events never arrive here, and running alone said "Thinking…" for all of it. Where the agent's row has
// activity and no turn is under way in the events, the line follows that activity instead: while working,
// a fixed phrase for its tool category ("Thinking…" with none); waiting on a decision, idle or offline,
// no line (Decisions covers a decision). Nothing else from the row is ever shown: the contract carries
// only these enumerated values and two times. A turn the events show keeps its own line, and a row
// without activity (an older host) keeps running, as before.
export const toolPhrase:Record<NonNullable<AgentActivity["tool"]>, string> = {
  read:"Reading files", edit:"Editing files", shell:"Running a command", web:"Searching the web",
  git:"Working with Git", queue:"Updating the Queue", other:WORKING,
};
export function hiddenTurn(turn:TurnState, running:boolean, activity?:AgentActivity): { turn:TurnState; running:boolean } {
  if (!activity || turn.shown) return { turn, running };
  const working = activity.state === "working";
  const tool = activity.tool;
  // The bridge passes only known tools; any other value still reads as the generic phrase, never itself.
  const label = !tool ? THINKING : Object.hasOwn(toolPhrase, tool) ? toolPhrase[tool] : WORKING;
  return { turn:{ ...turn, label }, running:working };
}

// What the line says now, or null for no line. Only while the directory says the chat is running, and
// nothing while a decision is open (in the events, or Decisions showing below the transcript). Never once
// this turn's completion is the last event: the directory polls, so it can still say running for a few
// seconds after a reply. A completion stops hiding the line when it belongs to an earlier turn: `before`,
// the completion that was already last when running switched on in this view, or `superseded`, one the
// directory has kept reporting running past (a turn whose events this chat doesn't show, a queue wake).
export function activityLine(turn:TurnState, running:boolean, before?:string | null, superseded?:string | null, decisions = false) {
  if (!running || turn.waiting || decisions) return null;
  if (turn.ended && turn.ended !== before && turn.ended !== superseded) return null;
  return turn.label;
}

// Longer than one directory poll (page.tsx, 4.5 s) plus its request, so a running flag left over from
// the turn that just completed has been replaced before the line trusts it.
export const SUPERSEDE_MS = 6000;
// Each call stays on the line at least this long, or until the next call has had its turn, whichever is
// later, so a brief call is never swallowed by the next event. At most MAX_QUEUED calls wait their turn
// (a burst of parallel calls skips the oldest), so the line never falls far behind the work.
export const MIN_CALL_MS = 600;
const MAX_QUEUED = 3;

// The line for this view. The chat view remounts for each chat and stream, so it starts over on a switch.
export function useActivityLine(turn:TurnState, running:boolean, live:boolean, decisions = false) {
  const seen = useRef({ running, live, before:undefined as string | null | undefined });
  const last = seen.current;
  // running switched on while this chat was already live: whatever completed before is an earlier turn.
  // A reconnect (live coming back) isn't a start: the directory may not have caught up with it yet.
  if (running && !last.running && live && last.live) last.before = turn.ended;
  last.running = running;
  last.live = live;
  const [superseded, setSuperseded] = useState<string | null>(null);
  const stale = running && !!turn.ended && turn.ended !== last.before && turn.ended !== superseded ? turn.ended : null;
  useEffect(() => {
    if (!stale) return;
    const timer = setTimeout(() => setSuperseded(stale), SUPERSEDE_MS);
    return () => clearTimeout(timer);
  }, [stale]);
  // Until this chat's events have loaded (live) the turn isn't known; #1731's loading status shows instead.
  const base = live ? activityLine(turn, running, last.before, superseded, decisions) : null;

  // Calls already there when the view mounts (a reload mid-turn) count as shown: only the current one is.
  const dwell = useRef<{ shown:Set<string>; current:{ label:string; until:number } | null } | null>(null);
  dwell.current ??= { shown:new Set(turn.calls.map(call => call.id)), current:null };
  const d = dwell.current;
  const [, wake] = useState(0);
  const at = Date.now();
  if (base === null) {
    for (const call of turn.calls) d.shown.add(call.id);
    d.current = null;
  } else if (!d.current || at >= d.current.until) {
    const queue = turn.calls.filter(call => !d.shown.has(call.id));
    for (const call of queue.slice(0, -MAX_QUEUED)) d.shown.add(call.id);
    const next = queue.slice(-MAX_QUEUED)[0];
    if (next) d.shown.add(next.id);
    d.current = next ? { label:next.label, until:at + MIN_CALL_MS } : null;
  }
  const until = d.current?.until;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => wake(n => n + 1), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);
  return base === null ? null : d.current?.label ?? base;
}

// What the status says aloud (polite, never debounced): the first "Thinking…" when the line appears, then
// every call the line shows. A return to "Thinking…" between calls isn't read again. It is set after the
// line mounts, so the live region exists empty first and the first text is announced.
export function useAnnounced(text:string) {
  const [said, setSaid] = useState("");
  useEffect(() => { setSaid(previous => text !== THINKING || !previous ? text : previous); }, [text]);
  return said;
}

// Rows already in the transcript when the chat first goes live are history, so opening or reloading a
// chat never announces its failed turns. A failure that arrives after that is new, and only a new one is
// role=alert. The chat view remounts for each chat and stream, so this starts over on every switch.
export function useNewFailures(rows:Entry[], live:boolean): (id:string) => boolean {
  const history = useRef<ReadonlySet<string> | null>(null);
  if (live && !history.current) history.current = new Set(rows.map(row => row.id));
  const known = history.current;
  return id => !!known && !known.has(id);
}

// What the transcript shows while it has no rows (#1738). "loading" until this chat's history has loaded
// (live): it isn't known to be empty yet, and a chat switch must not flash the welcome. Nothing while
// decisions sit below it. direct (#2281): an agent's chat, whose Queue-started turns are private and never
// render here, so a busy agent can have no rows at all. It says "direct" whether or not a turn runs (the
// turn's own line shows under it), so the pane is never blank. Otherwise "welcome" only for a chat that
// loaded and is empty, and nothing while a turn runs.
export function emptyTranscript(rows:number, live:boolean, running:boolean, children:boolean, direct = false):
  "loading" | "welcome" | "direct" | null {
  if (rows) return null;
  if (!live) return "loading";
  if (children) return null;
  if (direct) return "direct";
  return running ? null : "welcome";
}
