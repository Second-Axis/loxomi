// Shared Factory queue: wire types and tolerant decoding (contract v1, task 141).
// queue-runtime owns the authoritative record. This module only normalizes what
// the host sends. It never invents tasks, workers or success.

export const statuses = ["queued", "in_progress", "blocked", "in_review", "done", "paused", "cancelled"] as const;
export type Status = (typeof statuses)[number];
export const urgencies = ["urgent", "high", "normal", "low"] as const;
export type Urgency = (typeof urgencies)[number];
export type Principal = { kind:string; id:string; name?:string };
export const capNames = ["canComment", "canCancel", "canRetry", "canEdit", "canShare", "canReassign", "canResolve"] as const;
export type Caps = Record<(typeof capNames)[number], boolean>;

export type TaskSummary = {
  id:number; revision:number; title:string; assignee:string | null; requester:Principal;
  status:string; active:boolean; needsOwner:boolean; urgency:Urgency; tags:string[];
  parent:number | null; children:number[]; related:number[]; source:string;
  createdAt:string; updatedAt:string;
  // Host-computed per task. Absent means the host sent no caps (see effectiveCaps).
  caps?:Caps; visibility?:string;
  // #595 feed (#435 r7). Absent means an older host: the UI treats it like derived (one line).
  titleSource?:"explicit" | "derived";
  // #595: the host's blocker line, non-null only while blocked or paused. Absent (an older
  // host) means the board falls back to blockerOf(activity); null means none.
  blocker?:string | null;
};
// Correspondence: for kind "message" the host sends `to` as the addressee ids (kept as
// addressees) and `recipient` when there is exactly one. For every other kind `to` is a
// status or assignee and is never shown as a recipient. (Provisional until t253.)
export type Activity = {
  id:number; at:string; actor:Principal; kind:string; text?:string; from?:string; to?:string; task?:number;
  recipient?:Principal; addressees?:string[]; code?:InitiatorCode;
  // "linked" (#595): the links after the change. A member gets parent null for a hidden parent.
  parent?:number | null; related?:number[];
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
};
// running/paused are the host's live state (v1.1). undefined means unknown, never idle.
// active on a task: the assignee's current turn is delivering it.
export type QueueWorker = { id:string; name:string; running?:boolean; paused?:boolean };
// Access problems are explicit states so the view can explain them.
// next: the scope=closed cursor (#595), present only on a closed page; null is the last page.
// principal: the member sign-in's own principal, added by the local bridge (never a host field).
export type Board =
  | { access:"ready"; canCreate:boolean; canEdit:boolean; reason?:string; role?:string; workers:QueueWorker[]; tasks:TaskSummary[];
    next?:string | null; principal?:string }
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

export function decodeTask(value:unknown):TaskSummary | null {
  const r = obj(value);
  const id = int(r.id);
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
    ...("blocker" in r ? { blocker:typeof r.blocker === "string" ? r.blocker.replace(/\s+/g, " ").trim().slice(0, 200) || null : null } : {}),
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
  if (a.kind === "linked") {
    if ("parent" in r) a.parent = int(r.parent);
    if (Array.isArray(r.related)) a.related = ints(r.related).slice(0, 20);
  }
  return a;
}

export function decodeBoard(value:unknown):Board {
  const r = obj(value);
  if (r.access === "unsupported" || r.access === "forbidden") return { access:r.access, message:str(r.message, 400) };
  // The host nests the viewer's rights under viewer; the bridge sends this board already decoded
  // (flat). Both shapes decode the same, so decoding again never drops canCreate, canEdit or role.
  const viewer = r.access === "ready" ? r : obj(r.viewer);
  const workers = (Array.isArray(r.workers) ? r.workers : []).map(obj)
    .filter(w => typeof w.id === "string" && w.id)
    .map(w => ({ id:w.id as string, name:str(w.name, 80) || w.id as string, running:bool(w.running), paused:bool(w.paused) }));
  const tasks = (Array.isArray(r.tasks) ? r.tasks : []).map(decodeTask).filter((t):t is TaskSummary => !!t);
  return { access:"ready", canCreate:viewer.canCreate === true, canEdit:viewer.canEdit === true,
    ...(typeof viewer.reason === "string" && viewer.reason ? { reason:str(viewer.reason, 400) } : {}),
    ...(typeof viewer.role === "string" && viewer.role ? { role:str(viewer.role, 20) } : {}), workers, tasks,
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
  const q = obj(r.request), res = obj(r.result);
  return {
    task,
    request:typeof q.text === "string" ? { text:str(q.text), author:principal(q.author), at:str(q.at, 40), source:str(q.source, 20) } : null,
    activity:(Array.isArray(r.activity) ? r.activity : []).map(decodeActivity).filter((a):a is Activity => !!a),
    result:typeof res.text === "string" ? { text:str(res.text), at:str(res.at, 40), author:principal(res.author) } : null,
  };
}

export const isOpen = (t:TaskSummary) => t.status !== "done" && t.status !== "cancelled";

// --- Board model (task 438). Pure, so the view and tests agree. --------------------
// Columns of active work, mapped from real statuses. An open status the UI doesn't know
// still gets a card (in Queued, with its raw status in words), so no active work is hidden.
export type ColumnId = "queued" | "progress" | "blocked";
export const columns:{ id:ColumnId; label:string; statuses:readonly string[] }[] = [
  { id:"queued", label:"Queued", statuses:["queued"] },
  { id:"progress", label:"In progress", statuses:["in_progress", "in_review"] },
  { id:"blocked", label:"Blocked", statuses:["blocked", "paused"] },
];
export const columnOf = (status:string):ColumnId => columns.find(c => c.statuses.includes(status))?.id ?? "queued";
// The badge a card carries when its status differs from its column's name.
export function statusBadge(status:string) {
  if (status === "queued" || status === "in_progress" || status === "blocked") return "";
  return statusLabel(status);
}

const urgencyRank = (t:TaskSummary) => (t.needsOwner ? 0 : 4) + urgencies.indexOf(t.urgency);
const newest = (a:TaskSummary, b:TaskSummary) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id;

// One card per requested outcome. Only explicit parent links count. A task whose parent
// is also open is shown inside that parent's detail; one whose parent is closed or not
// visible to this viewer is its own card.
// Agents' messages to each other are not work. They stay readable from the agents' chats.
const isWork = (t:TaskSummary) => !t.tags.includes("conversation") || t.needsOwner;
export function boardCards(open:TaskSummary[]) {
  const ids = new Set(open.map(t => t.id));
  const cards = open.filter(t => isOpen(t) && isWork(t) && (t.parent === null || !ids.has(t.parent)));
  const by = Object.fromEntries(columns.map(c => [c.id, [] as TaskSummary[]])) as Record<ColumnId, TaskSummary[]>;
  for (const t of cards) by[columnOf(t.status)].push(t);
  for (const list of Object.values(by)) list.sort((a, b) => urgencyRank(a) - urgencyRank(b) || newest(a, b));
  return by;
}

// "2 of 3 steps done". A child counts only when its status is known from a loaded list;
// otherwise the open count is stated instead of guessing.
export function steps(task:TaskSummary, known:TaskSummary[]) {
  const total = task.children.length;
  if (!total) return "";
  const found = task.children.map(id => known.find(t => t.id === id));
  const done = found.filter(t => t?.status === "done").length;
  if (found.every(Boolean)) return done + " of " + total + " " + (total === 1 ? "step" : "steps") + " done";
  const open = found.filter(t => t && isOpen(t)).length;
  return open + " of " + total + " " + (total === 1 ? "step" : "steps") + " open";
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

// First sentence of a text, whitespace collapsed. Never rewritten beyond that.
export function firstSentence(text:string) {
  const flat = text.replace(/\s+/g, " ").trim();
  return (flat.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? flat).slice(0, 240);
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
export const heldLine = (member = false) => (member ? "Held for the owner" : "Needs you") + ": started before attribution";

// The blocker a card shows: the note attached to the latest move into blocked or paused.
// The host writes it in either order. legacyUpdated (a worker's factory_update) records the
// status change, then the note. update (PATCH {status, note}, e.g. a billing refusal) records
// the note, then any result, then the status change, all by the same actor.
// A held task (#801) gets a short fixed line instead; its detail shows the host's note.
export function blockerOf(activity:Activity[], member = false) {
  if (initiatorState(activity)?.code === "initiator_unattributed") return heldLine(member);
  let i = -1;
  activity.forEach((a, n) => { if (a.kind === "status" && (a.to === "blocked" || a.to === "paused")) i = n; });
  if (i < 0) return "";
  const move = activity[i]!;
  let note = activity.slice(i + 1).find(a => a.kind === "note" && a.text?.trim());
  // Otherwise the note written with the move: just before it, by the same actor, in the same change.
  for (let n = i - 1; !note && n >= 0; n--) {
    const a = activity[n]!;
    if (a.kind === "status" || a.actor.kind !== move.actor.kind || a.actor.id !== move.actor.id) break;
    if (a.kind === "note" && a.text?.trim()) note = a;
  }
  note ??= move;
  return note.text ? firstSentence(note.text) : "";
}

// The blocker line a card shows. The host's own line wins whenever the host sends the
// field (#595), including null. Without it (an older host) the activity is read instead.
export const hostBlocker = (t:TaskSummary) => (t.blocker === undefined ? undefined : t.blocker ?? "");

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
  return fallback;
}

// viewer.reason is a host code explaining why creating is off. Unknown codes get neutral words.
export function reasonText(reason?:string) {
  if (!reason) return "You can view this queue but can't create tasks in it.";
  if (reason === "capacity_not_team") return capacityText;
  return "You can view this queue but can't create tasks in it right now.";
}
