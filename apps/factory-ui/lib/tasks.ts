// Shared Factory queue: wire types and tolerant decoding (contract v1, task 141).
// queue-runtime owns the authoritative record. This module only normalizes what
// the host sends. It never invents tasks, workers or success.
import { decodeAsk, type Ask } from "./asks";
import { readBroughtCard, type BroughtCard } from "./bring";

export const statuses = ["queued", "in_progress", "blocked", "in_review", "done", "paused", "cancelled"] as const;
export type Status = (typeof statuses)[number];
export const urgencies = ["urgent", "high", "normal", "low"] as const;
export type Urgency = (typeof urgencies)[number];
export type Principal = { kind:string; id:string; name?:string };
export const capNames = ["canComment", "canCancel", "canRetry", "canEdit", "canShare", "canReassign", "canResolve"] as const;
export type Caps = Record<(typeof capNames)[number], boolean>;

// What a ticket says (task 714), built by the host: one plain state, whether the reader has to do something,
// what is going on, who wrote that and when, and who gets a reply. Shown as it is on the page, the hosted
// page and the iPhone, so the words are the same everywhere.
export const states = ["working", "waiting", "you", "done", "cancelled"] as const;
export type State = (typeof states)[number];
export type AgentName = { id:string; name:string };
export type Exchange = { text:string; at:string; to:AgentName | null; state:"sent" | "read" | "answered"; answer?:{ text:string; by:AgentName; at:string } };
export type Message = {
  state:State; label:string; headline:string; text:string; line:string; about?:string; progress?:string; by:AgentName | null; at:string;
  act?:"retry" | "adopt"; connect?:"first" | "another"; times?:unknown[]; replyTo?:AgentName; reply?:Exchange;
};

export type TaskSummary = {
  id:number; revision:number; title:string; assignee:string | null; requester:Principal;
  status:string; active:boolean; needsOwner:boolean; urgency:Urgency; tags:string[];
  parent:number | null; children:number[]; related:number[]; source:string;
  createdAt:string; updatedAt:string;
  // Host-computed per task. Absent means the host sent no caps (see effectiveCaps).
  caps?:Caps; visibility?:string;
  // #595 feed (#435 r7). Absent means an older host: the UI treats it like derived (one line).
  titleSource?:"explicit" | "derived";
  // Task 394, the owner's view only: the question open for the owner.
  ownerAsk?:Ask;
  message:Message;
  // Task 702: why it has not started yet, in the host's words. The message says it too. Absent when it doesn't wait for a start.
  waiting?:string;
  // Who asked for it, by name. Absent when that is the viewer, or nobody did.
  askedBy?:string;
};
/** The host's mark on work that an agent started by itself (task 668). */
export const selfStarted = (t:Pick<TaskSummary, "tags">) => t.tags.includes("self-started");
export const selfStartedText = "Started by an agent";
// Correspondence: for kind "message" the host sends `to` as the addressee ids (kept as
// addressees) and `recipient` when there is exactly one. For every other kind `to` is a
// status or assignee and is never shown as a recipient. (Provisional until t253.)
export type Activity = {
  id:number; at:string; actor:Principal; kind:string; text?:string; from?:string; to?:string; task?:number;
  recipient?:Principal; addressees?:string[]; code?:InitiatorCode;
  // "linked" (#595): the links after the change. A member gets parent null for a hidden parent.
  parent?:number | null; related?:number[];
  // "owner_ask" (task 394): what became of the question, and the answer. approval: the tool of a call that waited for approval.
  // asked: who a question was put to, when that is a teammate: "you" or their name.
  state?:string; answer?:string; approval?:string; asked?:string;
};
// Typed activity codes the board acts on (#801, host b91aa5a). Only these pass through;
// any other code is dropped. Decisions key on the code, never on the note's wording.
// initiator_recovered is the host's own release of a hold (queue.ts releaseHold).
export const initiatorCodes = ["initiator_unattributed", "initiator_adopted", "initiator_refused", "initiator_recovered"] as const;
export type InitiatorCode = (typeof initiatorCodes)[number];
export type TaskDetail = {
  task:TaskSummary;
  request:{ text:string; author:Principal; at:string; source:string } | null;
  activity:Activity[];
  result:{ text:string; at:string; author:Principal } | null;
  /** What a teammate brings with this task (task 981). Only the owner gets it. */
  brought?:BroughtCard;
};
// running/paused are the host's live state (v1.1). undefined means unknown, never idle.
// active on a task: the assignee's current turn is delivering it.
export type QueueWorker = { id:string; name:string; running?:boolean; paused?:boolean };
// Access problems are explicit states so the view can explain them.
// next: the scope=closed cursor (#595), present only on a closed page; null is the last page.
// names: what retired agents were called, by id. An older host sends none.
// principal: the member sign-in's own principal, added by the local bridge (never a host field).
// agents (task 702): how many work now, the coordinator not counted. problem: the host's sentence when it can't measure
// its computer (owner only). paused (task 1242): when the Mac slept in the last day while jobs were open, in ms, the newest
// last (owner only). Absent on older hosts.
export type Pause = { from:number; to:number };
/** One line for one pause, in the reader's own time. The day is named unless it is today. */
export function pauseText({ from, to }:Pause, now = Date.now()) {
  const day = (at:number) => new Date(at).toDateString(), time = (at:number, date:boolean) => new Date(at).toLocaleString([],
    { ...(date ? { weekday:"short", month:"short", day:"numeric" } : {}), hour:"numeric", minute:"2-digit" });
  const today = day(from) === day(now);
  return "The Mac was asleep from " + time(from, !today) + " to " + time(to, day(to) !== day(from)) + ". Agents were paused in that time.";
}
export type Board =
  | { access:"ready"; agents?:{ working:number; problem?:string; paused?:Pause[] }; canCreate:boolean; canEdit:boolean; reason?:string; role?:string; workers:QueueWorker[]; tasks:TaskSummary[];
    next?:string | null; principal?:string; names?:Record<string, string> }
  | { access:"unsupported" | "forbidden"; message:string };

type Raw = Record<string, unknown>;
const obj = (v:unknown):Raw => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : {});
const str = (v:unknown, limit = 20000) => (typeof v === "string" ? v.slice(0, limit) : "");
const int = (v:unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const ints = (v:unknown) => (Array.isArray(v) ? v.map(int).filter((n):n is number => n !== null) : []);
const bool = (v:unknown) => (typeof v === "boolean" ? v : undefined);

export function principal(v:unknown):Principal {
  const r = obj(v);
  const p:Principal = { kind:str(r.kind, 20) || "unknown", id:str(r.id, 200) };
  if (typeof r.name === "string" && r.name) p.name = str(r.name, 200);
  return p;
}
export const who = (p:Principal) => p.name || p.id || "Unknown";

const agentName = (v:unknown):AgentName | null => {
  const r = obj(v), id = str(r.id, 200);
  return id ? { id, name:str(r.name, 200) || id } : null;
};
function decodeExchange(v:unknown):Exchange | undefined {
  const r = obj(v), a = obj(r.answer), by = agentName(a.by);
  const state = (["sent", "read", "answered"] as const).find(x => x === r.state);
  if (!state || typeof r.text !== "string") return undefined;
  return { text:str(r.text), at:str(r.at, 40), to:agentName(r.to), state,
    ...(by && typeof a.text === "string" ? { answer:{ text:str(a.text), by, at:str(a.at, 40) } } : {}) };
}
const otherWork = "Waiting for other work", ownerWaits = "Waiting for the owner";
/** Who a task waits for, in words, when that is a person but not the reader. */
export const waitsForPerson = (m:Message) => m.state === "waiting" && m.label !== otherWork ? m.label : "";
function decodeMessage(v:unknown):Message | null {
  const r = obj(v), sent = states.find(x => x === r.state), replyTo = agentName(r.replyTo), reply = decodeExchange(r.reply);
  // A host from before task 874 gives a teammate "you" for what waits for the owner.
  const state = sent === "you" && r.label === ownerWaits ? "waiting" : sent;
  if (!state || typeof r.label !== "string" || typeof r.headline !== "string" || typeof r.text !== "string") return null;
  return { state, label:str(r.label, 80), headline:str(r.headline, 300), text:str(r.text, 4000), line:str(r.line, 400) || str(r.text, 400),
    by:agentName(r.by), at:str(r.at, 40), ...(typeof r.about === "string" && r.about ? { about:str(r.about, 1000) } : {}),
    ...(typeof r.progress === "string" && r.progress ? { progress:str(r.progress, 80) } : {}),
    ...(r.act === "retry" || r.act === "adopt" ? { act:r.act } : {}), ...(r.connect === "first" || r.connect === "another" ? { connect:r.connect } : {}), ...(Array.isArray(r.times) ? { times:r.times.slice(0, 4) } : {}), ...(replyTo ? { replyTo } : {}), ...(reply ? { reply } : {}) };
}
// A host from before task 714 sends no message. This says only what the status says. An old note is never shown as
// the present reason.
function plainMessage(status:string, needsOwner:boolean, member:boolean, at:string, waiting:string):Message {
  const say = (state:State, label:string, headline:string, text:string):Message => ({ state, label, headline, text, line:text, by:null, at });
  const nothing = "You don't need to do anything";
  if (status === "done") return say("done", "Done", nothing, "This is finished.");
  if (status === "cancelled") return say("cancelled", "Cancelled", nothing, "This was cancelled.");
  if (needsOwner) return member ? say("waiting", ownerWaits, ownerWaits, "This goes on when the owner has answered.")
    : say("you", "Waiting for you", "This needs you", "This host can't say here what is needed. Look under “Discussion and activity”, or reply to ask.");
  if (waiting) return say("waiting", otherWork, nothing, waiting);
  if (status === "in_progress" || status === "in_review") return say("working", "Working", nothing, "This is being worked on.");
  return say("waiting", otherWork, nothing, status === "queued" ? "This has not started yet." : "This is on hold for now.");
}

export function decodeTask(value:unknown):TaskSummary | null {
  const r = obj(value);
  const id = int(r.id), waiting = str(r.waiting, 300).trim();
  if (id === null) return null;
  return {
    id, revision:int(r.revision) ?? 0, title:str(r.title, 300).trim() || "Task " + id,
    assignee:typeof r.assignee === "string" && r.assignee ? r.assignee : null,
    requester:principal(r.requester),
    // Unknown status values render raw. They are never coerced into a known state.
    status:str(r.status, 40) || "unknown", active:r.active === true, needsOwner:r.needsOwner === true,
    urgency:urgencies.includes(r.urgency as Urgency) ? r.urgency as Urgency : "normal",
    tags:Array.isArray(r.tags) ? r.tags.filter(t => typeof t === "string" && t).map(t => t.slice(0, 60)) : [],
    parent:int(r.parent), children:ints(r.children), related:ints(r.related), source:str(r.source, 20),
    createdAt:str(r.createdAt, 40), updatedAt:str(r.updatedAt, 40),
    ...(r.caps && typeof r.caps === "object" ? { caps:decodeCaps(r.caps) } : {}),
    ...(typeof r.visibility === "string" && r.visibility ? { visibility:str(r.visibility, 20) } : {}),
    ...(r.titleSource === "explicit" || r.titleSource === "derived" ? { titleSource:r.titleSource } : {}),
    ...(decodeAsk(r.ownerAsk) ? { ownerAsk:decodeAsk(r.ownerAsk)! } : {}),
    ...(waiting ? { waiting } : {}),
    ...(str(r.askedBy, 200).trim() ? { askedBy:str(r.askedBy, 200).trim() } : {}),
    message:decodeMessage(r.message) ?? plainMessage(str(r.status, 40), r.needsOwner === true, !!r.caps && obj(r.caps).canResolve !== true, str(r.updatedAt, 40), waiting),
  };
}

// Only an explicit true grants a capability. Unknown keys are ignored.
function decodeCaps(v:unknown):Caps {
  const r = obj(v);
  return Object.fromEntries(capNames.map(name => [name, r[name] === true])) as Caps;
}

function decodeActivity(value:unknown):Activity | null {
  const r = obj(value);
  const id = int(r.id);
  if (id === null) return null;
  const a:Activity = { id, at:str(r.at, 40), actor:principal(r.actor), kind:str(r.kind, 40) || "note" };
  for (const key of ["text", "from", "to"] as const) if (typeof r[key] === "string") a[key] = str(r[key]);
  // Addressees are agent ids. A malformed list is dropped whole rather than partly shown.
  // The host sends them as `to`; an activity the bridge already decoded carries `addressees`.
  const list = Array.isArray(r.to) ? r.to : r.addressees;
  if (a.kind === "message" && Array.isArray(list) && list.length && list.length <= 20
    && list.every(v => typeof v === "string" && /^[a-z0-9][a-z0-9._:-]{0,79}$/i.test(v))) a.addressees = list as string[];
  const task = int(r.task);
  if (task !== null) a.task = task;
  const to = obj(r.recipient);
  if (typeof to.id === "string" && to.id) a.recipient = principal(to);
  if (initiatorCodes.includes(r.code as InitiatorCode)) a.code = r.code as InitiatorCode;
  if (a.kind === "owner_ask") for (const key of ["state", "answer", "approval", "asked"] as const) if (typeof r[key] === "string") a[key] = str(r[key]);
  if (a.kind === "linked") {
    if ("parent" in r) a.parent = int(r.parent);
    if (Array.isArray(r.related)) a.related = ints(r.related).slice(0, 20);
  }
  return a;
}

const pauses = (v:unknown):Pause[] => (Array.isArray(v) ? v.map(obj) : [])
  .filter(p => int(p.from) !== null && int(p.to) !== null && (p.from as number) < (p.to as number)).map(p => ({ from:p.from as number, to:p.to as number })).slice(-5);

export function decodeBoard(value:unknown):Board {
  const r = obj(value);
  if (r.access === "unsupported" || r.access === "forbidden") return { access:r.access, message:str(r.message, 400) };
  const agents = obj(r.agents), working = int(agents.working), paused = pauses(agents.paused);
  // The host nests the viewer's rights under viewer; the bridge sends this board already decoded
  // (flat). Both shapes decode the same, so decoding again never drops canCreate, canEdit or role.
  const viewer = r.access === "ready" ? r : obj(r.viewer);
  const workers = (Array.isArray(r.workers) ? r.workers : []).map(obj)
    .filter(w => typeof w.id === "string" && w.id)
    .map(w => ({ id:w.id as string, name:str(w.name, 80) || w.id as string, running:bool(w.running), paused:bool(w.paused) }));
  const tasks = (Array.isArray(r.tasks) ? r.tasks : []).map(decodeTask).filter((t):t is TaskSummary => !!t);
  const names = Object.entries(obj(r.names)).filter((n):n is [string, string] => typeof n[1] === "string" && !!n[1]);
  return { access:"ready", canCreate:viewer.canCreate === true, canEdit:viewer.canEdit === true,
    ...(typeof viewer.reason === "string" && viewer.reason ? { reason:str(viewer.reason, 400) } : {}),
    ...(typeof viewer.role === "string" && viewer.role ? { role:str(viewer.role, 20) } : {}), workers, tasks,
    ...(working !== null ? { agents:{ working, ...(typeof agents.problem === "string" && agents.problem ? { problem:str(agents.problem, 300) } : {}),
      ...(paused.length ? { paused } : {}) } } : {}),
    ...(names.length ? { names:Object.fromEntries(names.map(([id, name]) => [id, name.slice(0, 80)])) } : {}),
    // A malformed cursor ends paging rather than looping.
    ...("next" in r ? { next:cursor(r.next) } : {}),
    ...(r.access === "ready" && typeof r.principal === "string" && /^user:[^\s]{1,200}$/.test(r.principal) ? { principal:r.principal } : {}) };
}
// The host's opaque closed-history cursor (base64url, the shape the hosted connector also
// checks: 1-256 of [A-Za-z0-9_-]). Sent back unchanged; anything else is the end.
export const cursor = (v:unknown) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(v) ? v : null);

export function decodeDetail(value:unknown):TaskDetail | null {
  const r = obj(value);
  const task = decodeTask(r.task);
  if (!task) return null;
  const q = obj(r.request), res = obj(r.result), brought = readBroughtCard(r.brought);
  return {
    ...(brought ? { brought } : {}),
    task,
    request:typeof q.text === "string" ? { text:str(q.text), author:principal(q.author), at:str(q.at, 40), source:str(q.source, 20) } : null,
    activity:(Array.isArray(r.activity) ? r.activity : []).map(decodeActivity).filter((a):a is Activity => !!a),
    result:typeof res.text === "string" ? { text:str(res.text), at:str(res.at, 40), author:principal(res.author) } : null,
  };
}

export const isOpen = (t:TaskSummary) => t.status !== "done" && t.status !== "cancelled";

// --- Board model (task 438). Pure, so the view and tests agree. --------------------
// Columns of active work, by the state on the ticket. What waits for the owner comes first, on its own.
export type ColumnId = "working" | "waiting";
export const columns:{ id:ColumnId; label:string; empty:string }[] = [
  { id:"working", label:"Working", empty:"Nothing is being worked on." },
  { id:"waiting", label:"Waiting for other work", empty:"Nothing is waiting." },
];

const urgencyRank = (t:TaskSummary) => urgencies.indexOf(t.urgency);
const newest = (a:TaskSummary, b:TaskSummary) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id;

// One card per requested outcome. Only explicit parent links count. A task whose parent
// is also open is shown inside that parent's detail, unless it is blocked, waits for the reader or was asked for by
// another person than its parent: those always have their own card. One whose parent is closed or not visible to this viewer
// is its own card too.
// needs: what waits for whoever reads this, shown before the columns.
// Agents' messages to each other are not work. They stay readable from the agents' chats.
const needsReader = (t:TaskSummary) => t.message.state === "you";
const isWork = (t:TaskSummary) => !t.tags.includes("conversation") || t.needsOwner || needsReader(t);
const otherPerson = (t:TaskSummary, parent:TaskSummary) => t.askedBy !== parent.askedBy && !selfStarted(t) && !selfStarted(parent);
export function boardCards(open:TaskSummary[]) {
  const byId = new Map(open.map(t => [t.id, t]));
  const cards = open.filter(t => {
    const parent = t.parent === null ? undefined : byId.get(t.parent);
    return isOpen(t) && isWork(t) && (!parent || needsReader(t) || t.status === "blocked" || otherPerson(t, parent));
  });
  const by:Record<"needs" | ColumnId, TaskSummary[]> = { needs:[], working:[], waiting:[] };
  for (const t of cards) by[needsReader(t) ? "needs" : t.message.state === "working" ? "working" : "waiting"].push(t);
  for (const list of Object.values(by)) list.sort((a, b) => urgencyRank(a) - urgencyRank(b) || newest(a, b));
  return by;
}

// The open parts of a task, at any depth, that don't move: "1 part needs you, 2 parts are stopped".
// Its card says so whether or not they have cards of their own, so it never looks healthy.
export function stalled(task:TaskSummary, open:TaskSummary[]) {
  const found = new Set([task.id]);
  const below:TaskSummary[] = [];
  for (const id of found) for (const t of open) if (t.parent === id && isOpen(t) && !found.has(t.id)) { found.add(t.id); below.push(t); }
  const yours = below.filter(needsReader).length, people = new Map<string, number>();
  for (const t of below) { const who = waitsForPerson(t.message).replace(/^Waiting for /, ""); if (who) people.set(who, (people.get(who) ?? 0) + 1); }
  const stopped = below.filter(t => !needsReader(t) && !waitsForPerson(t.message) && (t.status === "blocked" || t.status === "paused")).length;
  const parts = (n:number, one:string, many:string) => n && n + (n === 1 ? " part " + one : " parts " + many);
  return [parts(yours, "needs you", "need you"), ...[...people].map(([who, n]) => parts(n, "waits for " + who, "wait for " + who)),
    parts(stopped, "is stopped", "are stopped")].filter(Boolean).join(", ");
}

// History: closed work, newest first, a page at a time. Never mixed into the board.
// An older host: the whole scope=all list arrives at once and is paged here.
export const HISTORY_PAGE = 20;
export function historyPage(tasks:TaskSummary[], shown:number) {
  const closed = tasks.filter(t => !isOpen(t)).sort(newest);
  return { items:closed.slice(0, shown), more:closed.length > shown, total:closed.length };
}
// #595 feed: the host marks every summary with titleSource. Field presence decides the
// contract, never a version guess. Only then does the board ask for scope=closed.
export const isFeed = (tasks:TaskSummary[]) => tasks.some(t => t.titleSource !== undefined);
// Host-paged history (scope=closed, 50 a page): pages joined in order, one entry per id.
// A later page never replaces an earlier copy; a closed task reopened is left to the open list.
export function closedHistory(pages:TaskSummary[][], open:TaskSummary[] = []) {
  const seen = new Set(open.map(t => t.id));
  const items:TaskSummary[] = [];
  for (const page of pages) for (const t of page) if (!seen.has(t.id) && !isOpen(t) && isWork(t)) { seen.add(t.id); items.push(t); }
  return items;
}

// The latest initiator decision on a task, by typed code.
const initiatorState = (activity:Activity[]) => activity.findLast(a => a.code !== undefined);
// Held for the owner (#801): blocked, flagged for the owner, and the latest initiator
// decision is initiator_unattributed. Returns the host's note so the view shows its words.
// A refused task (blocked with a reason, needsOwner false) and closed work are never held.
export function holdOf(detail:TaskDetail):Activity | null {
  const t = detail.task;
  if (t.status !== "blocked" || !t.needsOwner) return null;
  const last = initiatorState(detail.activity);
  return last?.code === "initiator_unattributed" ? last : null;
}
const labels:Record<string, string> = {
  queued:"Queued", in_progress:"In progress", blocked:"Blocked", in_review:"In review",
  done:"Done", paused:"Paused", cancelled:"Cancelled",
};
export function statusLabel(status:string) {
  return labels[status] ?? status.replaceAll("_", " ");
}

// A follow-up keeps its context: parent, children and related tasks resolve
// against the loaded list. Missing ones stay as bare ids.
export function links(task:TaskSummary, tasks:TaskSummary[]) {
  const find = (id:number) => tasks.find(t => t.id === id) ?? { id, title:"", status:"", assignee:null };
  return {
    parent:task.parent === null ? null : find(task.parent),
    children:task.children.map(find), related:task.related.map(find),
  };
}

// --- Capabilities (member contract, backend-lead; queue-runtime t253) ---------------
const none = decodeCaps({});
// Per-task caps from the host decide every control. A v1.1 owner host sends no caps,
// so its viewer.canEdit keeps today's owner behaviour. Without either, everything is denied.
export function effectiveCaps(task:TaskSummary, board:{ canEdit:boolean }):Caps {
  if (task.caps) return task.caps;
  // v1.1 has no visibility field (unknown PATCH fields are 400), so sharing needs host caps.
  return board.canEdit ? { ...Object.fromEntries(capNames.map(n => [n, true])) as Caps, canShare:false } : none;
}

export const retryable = (status:string) => status === "cancelled" || status === "blocked";
/** Whether this viewer gets the Retry that the message names, in the ticket and on its card. */
export const offersRetry = (t:TaskSummary, caps:Caps) => t.message.act === "retry" && caps.canRetry && retryable(t.status);
/** The steps that a card in "Needs you" offers, because its words name them. An open question has its own answers and field there. */
export const cardSteps = (t:TaskSummary, caps:Caps, owner:boolean) => ({ retry:offersRetry(t, caps), adopt:owner && t.message.act === "adopt",
  reply:caps.canComment && !t.ownerAsk && t.message.act !== "adopt" });
// Status changes under canResolve: everything except cancelling and retrying.
export const resolveStatuses = ["queued", "in_progress", "blocked", "in_review", "paused", "done"] as const;

// Whether one PATCH field is allowed for this task. Used by the bridge before forwarding
// and by the view to decide what to show.
export function allows(caps:Caps, field:string, value:unknown, current:string) {
  switch (field) {
    case "urgency": case "tags": return caps.canEdit;
    // A pre-check only (#595): the host also requires that the member requested the task.
    case "title": return caps.canEdit && typeof value === "string";
    case "assignee": return caps.canReassign;
    case "needsOwner": return caps.canResolve;
    case "visibility": return caps.canShare && (value === "team" || value === "private");
    case "status":
      if (value === "cancelled") return caps.canCancel;
      if (value === "queued" && retryable(current) && caps.canRetry) return true;
      return caps.canResolve && resolveStatuses.includes(value as never);
    default: return false;
  }
}

// --- Rename (#595). The host enforces all of this; the view only avoids offering a
// change the host would refuse. ------------------------------------------------------
export const TITLE_MIN = 5, TITLE_MAX = 120;
// The host's rule: whitespace collapsed and trimmed, then 5-120 characters.
export const cleanTitle = (v:string) => v.replace(/\s+/g, " ").trim();
export function titleProblem(v:string) {
  const n = cleanTitle(v).length;
  if (n < TITLE_MIN) return "Use at least " + TITLE_MIN + " characters.";
  if (n > TITLE_MAX) return "Use at most " + TITLE_MAX + " characters. This has " + n + ".";
  return "";
}
// Rename shows only on a #595 host (the task carries titleSource), for the owner, or for a
// member on a task they requested. A member's principal is "user:<id>". Without it, only a
// plain member's canEdit says the same thing (the host grants it only on their own tasks);
// an admin's canEdit also covers other members' tasks, so it isn't enough.
export function canRename(task:TaskSummary, viewer:{ owner:boolean; member:boolean; principal?:string; role?:string }) {
  if (task.titleSource === undefined) return false;
  if (viewer.owner) return true;
  if (!viewer.member || task.requester.kind !== "user") return false;
  if (viewer.principal) return viewer.principal === "user:" + task.requester.id;
  return viewer.role === "user" && task.caps?.canEdit === true;
}
// Rename failures stay on the field, in words a person can act on.
// A 400 without a code never came from the host (its title errors are "invalid"): the
// connection in between refused the field, as an older hosted connector does ("Unexpected field.").
export const renameUnavailable = "Rename isn't available on this connection yet.";
export const renameUnsupported = (status:number | undefined, code:string | undefined) => status === 400 && !code;
export const renameConflict = "This task changed since you opened it. The latest title is shown. Your text is kept, so you can save it again.";
export function renameError(status:number | undefined, code:string | undefined, message:string) {
  if (status === 409 || code === "conflict") return renameConflict;
  if (status === 403 || code === "forbidden") return "You can't rename this task. Only the owner or the person who requested it can.";
  if (status === 400 && code === "invalid") return "The host didn't accept this title. Use " + TITLE_MIN + " to " + TITLE_MAX + " characters.";
  return message || "Couldn't rename this task. Try again.";
}

// --- Host errors as view states. Pure, so the local bridge and the hosted relay agree. ---
export type Gone = { gone:true; message:string };
export type Conflict = { conflict:true; message:string; task:TaskSummary | null };
export const goneMessage = "This task isn't available to you. It may have been removed or hidden.";
export const conflictMessage = "Someone else changed this task. The latest version is shown. Apply your change again if it still fits.";
// Adopt's 409: already attributed, closed, or a stale revision. Never retried automatically.
export const handledMessage = "Already handled";

// The route doesn't exist on this host: it answers without a contract code.
export const unsupportedRoute = (status:number, code?:string) => [404, 405, 501].includes(status) && !code;

export function boardError(status:number, code?:string, member = false):Board | null {
  if (unsupportedRoute(status, code)) return { access:"unsupported", message:"This Factory's host doesn't offer the queue yet. Update lm on the host." };
  // A member who was removed loses the session instead; the caller handles that.
  if (member && code === "factory_not_found") return null;
  if (status === 403 || code === "forbidden" || code === "factory_not_found")
    return { access:"forbidden", message:"You don't have access to this Factory's queue." };
  return null;
}
export function detailError(status:number, code?:string):Gone | null {
  return status === 404 && code === "task_not_found" ? { gone:true, message:goneMessage } : null;
}
export function updateError(status:number, code:string | undefined, body:unknown):Conflict | null {
  return status === 409 && code === "conflict" ? { conflict:true, message:conflictMessage, task:decodeTask(obj(body).task) } : null;
}
const capacityText = "This Factory isn't on team capacity, so it can't start an agent job for you. Ask a Factory admin to switch capacity to team.";
// Words for failures a person can act on. Anything else keeps the host's message.
export function failureText(status:number, code:string | undefined, fallback:string) {
  if (code === "capacity_not_team") return capacityText;
  if (code === "provider_unavailable") return "No model provider is available to this Factory right now. Your draft is kept. Try again later, or ask a Factory admin to check its accounts.";
  if (status === 503) return "The worker can't take more work right now. Your draft is kept, so try again shortly.";
  if (code === "forbidden") return "You can't make that change to this task.";
  if (code === "ask_closed") return "This was already answered or taken back.";
  return fallback;
}

// viewer.reason is a host code explaining why creating is off. Unknown codes get neutral words.
export function reasonText(reason?:string) {
  if (!reason) return "You can view this queue but can't create tasks in it.";
  if (reason === "capacity_not_team") return capacityText;
  return "You can view this queue but can't create tasks in it right now.";
}
