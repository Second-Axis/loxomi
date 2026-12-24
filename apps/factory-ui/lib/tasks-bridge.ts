// Queue operations for the bridge. Owner calls come from dispatch() with the owner
// bearer. Member calls come from the member branch with the member's own bearer and
// a narrower field allowlist; they never fall back to the owner.
// Routes: queue-runtime contract v1.1 (t141) and the member contract (backend-lead, t253).
// #595 (queue-runtime a9d587a, #435 r7): scope=closed pages with an opaque cursor, and
// PATCH {revision, title} renames. Older hosts answer scope=closed with 400; the board
// only asks when the open list carries titleSource, and falls back to scope=all on a 400.
import { ASK_ID, decodeAsk, decodeAsks, unsupportedAsks, type AskList } from "./asks";
import { Failure } from "./projects";
import {
  TITLE_MAX, TITLE_MIN, allows, boardError, cleanTitle, cursor, decodeBoard, decodeDetail, decodeTask, detailError,
  effectiveCaps, failureText, handledMessage, statuses, titleProblem, updateError, urgencies, type Board,
} from "./tasks";

type Input = Record<string, unknown>;
export type Api = <T>(path: string, body?: unknown, method?: "PATCH" | "DELETE" | "PUT") => Promise<T>;

export const queueOps: Record<string, string[]> = {
  tasks: ["factory", "scope", "before", "limit"],
  task: ["factory", "id"],
  "task-create": ["factory", "request", "title", "assignee", "urgency", "tags", "parent", "requestKey"],
  "task-update": ["factory", "id", "revision", "status", "assignee", "urgency", "tags", "needsOwner", "visibility", "adopt", "title"],
  "task-message": ["factory", "id", "text", "requestKey"],
  "task-asks": ["factory"],
  "task-answer": ["factory", "id", "ask", "answer", "text"],
};
// Members can't link tasks (links could point at hidden tasks) or adopt held work (#801:
// the adopter pays for it, so only the owner can). The host gives them only the asks that were put to them. Everything else is gated by caps.
export const memberQueueOps: Record<string, string[]> = {
  ...queueOps,
  "task-create": ["factory", "request", "title", "assignee", "urgency", "tags", "requestKey"],
  "task-update": queueOps["task-update"]!.filter(f => f !== "adopt"),
};
const adoptFields = ["op", "project", "factory", "id", "revision", "adopt"];
// principal: the member's own "user:<id>", passed to the board so it can offer Rename only
// on tasks this member requested. The host decides; this only hides a control it would refuse.
export type MemberScope = { factories: string[]; principal?: string };

const base = (factory: string) => "/factories/" + factory + "/tasks";
function check(ok: unknown, message = "Invalid request."): asserts ok {
  if (!ok) throw new Failure(400, message);
}
const slug = (v: unknown, limit = 160) => {
  check(typeof v === "string" && v.length <= limit && /^[A-Za-z0-9_.:@+-]+$/.test(v));
  return v;
};
const text = (v: unknown, limit: number) => {
  check(typeof v === "string" && v.trim() && v.length <= limit);
  return v;
};
const count = (v: unknown) => {
  check(typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
  return v;
};
// Title errors carry the host's code, so the view can tell them from a refused field.
function checkTitle(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Failure(400, message, "invalid");
}
const key = (v: unknown) => {
  check(typeof v === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(v), "A request key is required.");
  return v;
};
function tags(v: unknown) {
  check(Array.isArray(v) && v.length <= 12 && v.every(t => typeof t === "string" && t && t.length <= 60));
  return v as string[];
}
const assignee = (v: unknown) => (v === null ? null : slug(v, 80));
function one<T>(value: T | null) {
  if (!value) throw new Failure(502, "The host returned an unexpected task.");
  return value;
}
// Host failures a person can act on get plain words; the code is kept for callers.
async function friendly<T>(work: Promise<T>) {
  try { return await work; }
  catch (e) {
    if (e instanceof Failure) throw new Failure(e.status, failureText(e.status, e.code, e.message), e.code);
    throw e;
  }
}

async function board(api: Api, factory: string, query: string, member: boolean): Promise<Board> {
  try { return decodeBoard(await api<unknown>(base(factory) + "?" + query)); }
  catch (e) {
    const state = e instanceof Failure ? boardError(e.status, e.code, member) : null;
    if (state) return state;
    throw e;
  }
}

export async function queue(b: Input, api: Api, member?: MemberScope) {
  const op = b.op as string;
  // Refused before any host call, whatever else the request carries.
  if (member && Object.hasOwn(b, "adopt")) throw new Failure(403, "Only the Factory owner can adopt held work.", "forbidden");
  const allowed = (member ? memberQueueOps : queueOps)[op]!;
  check(Object.keys(b).every(k => k === "op" || k === "project" || allowed.includes(k)), "Unexpected field.");
  const factory = slug(b.factory);
  // A member session is bound to the Factories its bearer could list.
  if (member && !member.factories.includes(factory)) throw new Failure(403, "This sign-in can't open that Factory.");
  if (op === "tasks") {
    check(b.scope === undefined || b.scope === "open" || b.scope === "all" || b.scope === "closed");
    const q = new URLSearchParams({ scope: (b.scope as string) ?? "open" });
    // The cursor and page size exist only for scope=closed (the host rejects before elsewhere).
    if (b.before !== undefined || b.limit !== undefined) check(b.scope === "closed", "Paging is for closed history only.");
    if (b.limit !== undefined) { check(typeof b.limit === "number" && Number.isSafeInteger(b.limit) && b.limit >= 1 && b.limit <= 100); q.set("limit", String(b.limit)); }
    if (b.before !== undefined) { check(cursor(b.before) !== null, "Invalid history cursor."); q.set("before", b.before as string); }
    const result = await board(api, factory, q.toString(), !!member);
    // The member's own principal rides along for Rename; the host still enforces it.
    return member?.principal && result.access === "ready" && b.scope !== "closed" ? { ...result, principal: member.principal } : result;
  }
  if (op === "task-create") {
    const body: Input = { request: text(b.request, 20000), requestKey: key(b.requestKey) };
    if (b.title !== undefined) body.title = text(b.title, 300);
    // Members name one of the listed workers; only the owner can leave a task unassigned.
    if (member) body.assignee = slug(b.assignee, 80);
    else if (b.assignee !== undefined) body.assignee = assignee(b.assignee);
    if (b.urgency !== undefined) { check(urgencies.includes(b.urgency as never)); body.urgency = b.urgency; }
    if (b.tags !== undefined) body.tags = tags(b.tags);
    if (b.parent !== undefined) body.parent = count(b.parent);
    return one(decodeTask((await friendly(api<{ task?: unknown }>(base(factory), body)))?.task));
  }
  if (op === "task-asks") {
    try { return decodeAsks(await api<unknown>(base(factory) + "/asks")); }
    catch (e) {
      // A host from before asks reads "asks" as a task id.
      if (e instanceof Failure && [404, 405, 501].includes(e.status)) return { status: "unsupported", message: unsupportedAsks } satisfies AskList;
      throw e;
    }
  }
  const path = base(factory) + "/" + count(b.id);
  if (op === "task-answer") {
    check(typeof b.ask === "string" && ASK_ID.test(b.ask));
    check((b.answer === undefined) !== (b.text === undefined));
    const body = b.answer === undefined ? { text: text(b.text, 20000) } : { answer: text(b.answer, 40) };
    const r = await friendly(api<{ ask?: unknown }>(path + "/asks/" + b.ask + "/answer", body));
    const ask = decodeAsk(r?.ask);
    if (!ask) throw new Failure(502, "The host returned an unexpected answer.");
    return { ask };
  }
  const detail = async () => {
    try { return one(decodeDetail(await api(path))); }
    catch (e) {
      const gone = e instanceof Failure ? detailError(e.status, e.code) : null;
      if (gone) return gone;
      throw e;
    }
  };
  if (op === "task") return detail();
  if (op === "task-update") {
    const body: Input = { revision: count(b.revision) };
    // Owner adopts an initiator_unattributed task: exactly {revision, adopt:true}, nothing else.
    const adopt = b.adopt !== undefined;
    if (adopt) {
      check(b.adopt === true && Object.keys(b).every(k => adoptFields.includes(k)), "Adopt is sent on its own.");
      body.adopt = true;
    }
    if (b.status !== undefined) { check(statuses.includes(b.status as never)); body.status = b.status; }
    if (b.assignee !== undefined) body.assignee = assignee(b.assignee);
    if (b.urgency !== undefined) { check(urgencies.includes(b.urgency as never)); body.urgency = b.urgency; }
    if (b.tags !== undefined) body.tags = tags(b.tags);
    if (b.needsOwner !== undefined) { check(typeof b.needsOwner === "boolean"); body.needsOwner = b.needsOwner; }
    if (b.visibility !== undefined) { check(b.visibility === "team" || b.visibility === "private"); body.visibility = b.visibility; }
    // A rename is sent alone with its revision, after the host's own length rule.
    if (b.title !== undefined) {
      checkTitle(typeof b.title === "string" && !titleProblem(b.title), "Use " + TITLE_MIN + " to " + TITLE_MAX + " characters for the title.");
      checkTitle(Object.keys(body).length === 1 && !adopt, "A rename is sent on its own.");
      body.title = cleanTitle(b.title as string);
    }
    check(Object.keys(body).length > 1, "Nothing to change.");
    if (member) {
      // Forward only what this task's caps allow. Caps come from the host, never from the browser.
      const current = await detail();
      if ("gone" in current) return current;
      const caps = effectiveCaps(current.task, { canEdit: false });
      for (const [field, value] of Object.entries(body))
        if (field !== "revision" && !allows(caps, field, value, current.task.status))
          throw new Failure(403, "You can't make that change to this task.", "forbidden");
    }
    try { return one(decodeTask((await api<{ task?: unknown }>(path, body, "PATCH"))?.task)); }
    catch (e) {
      if (!(e instanceof Failure)) throw e;
      if (e.status === 404) { const gone = detailError(e.status, e.code); if (gone) return gone; }
      // Keep the person's change: return the current task so they can apply it again.
      const conflict = updateError(e.status, e.code, null);
      if (!conflict) throw new Failure(e.status, failureText(e.status, e.code, e.message), e.code);
      const latest = await detail();
      return { ...conflict, ...(adopt ? { message: handledMessage } : {}), task: "gone" in latest ? null : latest.task };
    }
  }
  // task-message: an update on the task. Replays of the same key return the original.
  // The host's default kind wakes the task's worker. A note would only sit there (task 394).
  const message: Input = { text: text(b.text, 20000), requestKey: key(b.requestKey) };
  const r = await friendly(api<{ task?: unknown }>(path + "/messages", message));
  return one(decodeTask(r?.task));
}
