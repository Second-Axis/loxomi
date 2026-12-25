import { APPROVE, approvalAsk, DENY, sameAnswer, QueueError, type Change, type ContributionCard, type MessageBoard, type OwnerAsk, type OwnerMessage, type Principal, type TaskQueue, type TaskSummary, type TaskViewer, type Wait } from "@secondaxis/core";
import { OWNERS_CHAT } from "@secondaxis/server";

// Human controls for the shared Factory task queue, mounted under the
// existing header-bearer /factories route. Authority comes only from the
// authenticated principal: the owner or an active Factory member. Everyone
// else, and any other Factory id, gets the same 404 as the team routes.
// Contract: docs/factory-task-queue.md.

export type TaskHost = {
  factory: string;
  /** The host owner's principal id. */
  readonly owner: string;
  queue: TaskQueue;
  /** The agents' message board. People only read it. */
  board: MessageBoard;
  workers(): { id: string; name: string; running: boolean; paused: boolean; queuedJobs: number }[];
  /** What retired agents were called, by id. Their finished tasks keep them as the assignee. */
  names(): Record<string, string>;
  /** The agent that a person's order for this one goes to: for the owner's Orchestrator, a teammate's own. Undefined: nobody. */
  orderedFrom?(agent: string, person: string): string | undefined;
  active(task: number): boolean;
  /** The message on a task's ticket, as this reader may see it. */
  message(task: number, viewer?: Extract<TaskViewer, { owner: false }>, held?: Wait | null): OwnerMessage;
  /** Who asked for a task, by name. Undefined when that is the reader, or nobody did. */
  askedBy?(task: number, reader: string): string | undefined;
  /** What people call a person here, never their address. */
  person(id: string): string;
  /** The agent that gets what the owner writes on a task. */
  replyTo(task: number): string | undefined;
  /** Whether member work may run now (team capacity). */
  memberCapacity(): boolean;
  /** Whether the worker's inbox can take another job. */
  inboxRoom(agent: string): boolean;
  /** Queue the job owed for a direct human request. */
  deliver(task: number): void;
  /** Wake agents after a human change, as that human's own job. */
  wake(author: Principal, change: Change, body?: string): void;
  /** Send an answered ask to its worker. */
  answered(ask: OwnerAsk): void;
  /** The owner's decision on a tool call that waits for approval. Throws when it is already decided. */
  decide(author: Principal, approval: string, resolution: "approved" | "denied"): void;
  /** Owner adopts an `initiator_unattributed` task: it runs once for them. */
  adopt?(author: Principal, task: number): Change;
  /** How many agents work now and the most that may. problem: what can't be measured, for the owner only. */
  agents?(): { working: number; max: number; problem?: string; paused?: { from: number; to: number }[] };
  /** Why tasks wait for a start, by task. Without `numbers`, nothing about the machine's load, which is the owner's to see. */
  waiting?(numbers: boolean, reader: string): Map<number, Wait>;
  /** Owner only: the full text of what a teammate brings with this task. */
  brought?(task: number): ContributionCard | undefined;
  /** Owner only: how much work is kept for adoption. Counts, never content. */
  unattributed?(): { tasks: number; jobs: number; monitors: number };
};
/** An ask with the person whose request led to it, when that is not the owner. */
export function withStarter(queue: TaskQueue, owner: string, ask: OwnerAsk): OwnerAsk {
  if (ask.askedOf) return ask; // It is about that person's own job.
  const from = queue.initiatorOf(ask.task)?.initiator;
  // The owner's word on a teammate's work leaves it the teammate's (task 551). null: the host can't name them.
  const starter = !from || from.id !== owner ? from?.id : from.work === undefined || from.work === owner ? undefined : from.work ?? "someone else";
  return starter ? { ...ask, startedBy: starter } : ask;
}
export type QueueRole = "owner" | "admin" | "user";
export type Caps = { canComment: boolean; canCancel: boolean; canRetry: boolean; canEdit: boolean; canShare: boolean; canReassign: boolean; canResolve: boolean };
const ALL: Caps = { canComment: true, canCancel: true, canRetry: true, canEdit: true, canShare: true, canReassign: true, canResolve: true };

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const statusFor: Record<QueueError["code"], number> = { invalid: 400, task_not_found: 404, conflict: 409, forbidden: 403, ask_closed: 409 };
const forbidden = () => new HttpError(403, "forbidden", "Not allowed for this task");
const notFound = () => new HttpError(404, "task_not_found", "Task not found");
const capacityError = () => new HttpError(409, "capacity_not_team", "Member work needs this Factory to run on team capacity");

function decode(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "invalid", "Malformed path");
  }
}

/**
 * Human task routes. `role` resolves the bearer's role in this Factory, or
 * null. Everyone in the project reads the whole queue. The owner may change all
 * of it. A member (user or admin) gets per-task capabilities that the routes
 * enforce, and nothing that is between the owner and the agents.
 */
export function taskQueueApi(host: TaskHost, role: (p: Principal, factory: string) => QueueRole | null) {
  return async (req: Request, principal: Principal, path: string): Promise<Response> => {
    try {
      const m = path.match(/^\/factories\/([^/]+)\/(tasks|board)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+)\/([^/]+))?$/);
      if (!m) throw new HttpError(404, "not_found", "Not found");
      const factory = decode(m[1]!);
      const item = m[3] === undefined ? undefined : decode(m[3]);
      const sub = m[4] === undefined ? undefined : decode(m[4]);
      const ask = m[5] === undefined ? undefined : decode(m[5]);
      const act = m[6] === undefined ? undefined : decode(m[6]);
      if (principal.kind !== "user") throw new HttpError(404, "factory_not_found", "Factory not found");
      const level = factory === host.factory ? role(principal, factory) : null;
      if (!level) throw new HttpError(404, "factory_not_found", "Factory not found");
      const author: Principal = { kind: "user", id: principal.id, ...(principal.name ? { name: principal.name } : {}) };
      const owner = level === "owner";
      const viewer: TaskViewer = owner ? { owner: true } : { owner: false, id: principal.id, admin: level === "admin", ownerId: host.owner };
      const queue = host.queue;
      const caps = (t: TaskSummary): Caps => {
        if (owner) return ALL;
        const mine = t.requester.kind === "user" && t.requester.id === principal.id;
        const ofMember = t.requester.kind === "user" && t.requester.id !== host.owner;
        const manage = mine || (level === "admin" && ofMember);
        return {
          canComment: t.status !== "done" && t.status !== "cancelled" && queue.takesPart(t.id, viewer),
          canCancel: manage, canRetry: manage, canEdit: manage, canShare: level === "admin",
          canReassign: false, canResolve: false,
        };
      };
      if (m[2] === "board") {
        // Agents write through their own tools only. Nobody posts, votes or deletes over HTTP.
        if (req.method !== "GET") throw new HttpError(405, "invalid", "The message board is read-only here");
        if (sub !== undefined || (item !== undefined && !/^[1-9]\d{0,15}$/.test(item))) throw new HttpError(404, "not_found", "Not found");
        const q = new URL(req.url).searchParams;
        const get = (name: string) => q.get(name) ?? undefined;
        // The host owner is "owner" to every reader, never their account name on this machine.
        const by = <T extends { requestedBy: string | null }>(p: T): T => ({ ...p, requestedBy: p.requestedBy === host.owner ? "owner" : p.requestedBy });
        if (item !== undefined) {
          const { post, comments, next } = host.board.thread(Number(item), { before: get("before") });
          return reply(200, { version: 1, post: by(post), comments: comments.map(by), next });
        }
        const limit = get("limit");
        const { posts, ...rest } = host.board.feed({ sort: get("sort"), topic: get("topic"), before: get("before"),
          limit: limit === undefined ? undefined : Number(limit) });
        return reply(200, { version: 1, posts: posts.map(by), ...rest });
      }
      let waits: Map<number, Wait> | undefined;
      const waiting = (id: number) => (waits ??= host.waiting?.(owner, principal.id) ?? new Map<number, Wait>()).get(id);
      // The owner reads who a question was put to. Whoever it was put to knows.
      const shown = ({ askedOf, ...ask }: OwnerAsk) => ({ ...withStarter(queue, host.owner, askedOf ? { ...ask, askedOf } : ask),
        askedOf: owner && askedOf ? host.person(askedOf) : undefined });
      /** Who a question in the history was put to, when that is a teammate. */
      const asker = (a: { kind: string; ask?: string }) => {
        const of = a.kind === "owner_ask" ? queue.askedOf(a.ask) : undefined;
        return of === undefined ? {} : { asked: of === principal.id ? "you" : host.person(of) };
      };
      const mine = (ask: OwnerAsk | undefined) => ask?.askedOf === principal.id ? ask : undefined;
      // An ask is between an agent and the person it is put to. The state of the owner's reply is the owner's.
      const asked = (id: number) => {
        if (!owner) {
          const ask = queue.putTo(id, principal.id);
          return ask ? { ownerAsk: shown(ask) } : {};
        }
        const { ownerAsk, ownerReply } = queue.forOwner(id);
        return { ...(ownerAsk ? { ownerAsk: shown(ownerAsk) } : {}), ...(ownerReply ? { ownerReply } : {}) };
      };
      /** A person by name, where the record has only an address. */
      const named = <P extends Principal>(p: P): P => p.kind === "user" && (p.name ?? p.id).includes("@") ? { ...p, name: host.person(p.id) } : p;
      const summary = ({ needsPerson: _, ...t }: TaskSummary) => ({
        ...t,
        requester: named(t.requester),
        ...(waiting(t.id) ? { waiting: waiting(t.id)!.text } : {}),
        ...asked(t.id),
        active: host.active(t.id),
        ...((askedBy) => askedBy && { askedBy })(host.askedBy?.(t.id, principal.id)),
        message: host.message(t.id, viewer.owner ? undefined : viewer, waiting(t.id) ?? null),
        caps: caps(t),
      });
      const visible = (id: number) => {
        if (!queue.has(id)) throw notFound();
        return queue.get(id);
      };
      const body = async () => {
        const value = await req.json().catch(() => null);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid", "Expected a JSON object");
        return value as Record<string, unknown>;
      };
      const only = (b: Record<string, unknown>, allowed: string[]) => {
        for (const k of Object.keys(b)) if (!allowed.includes(k)) throw new HttpError(400, "invalid", "Unknown field " + k);
      };
      const key = (b: Record<string, unknown>) => {
        if (typeof b.requestKey !== "string" || !b.requestKey.trim() || b.requestKey.length > 200)
          throw new HttpError(400, "invalid", "requestKey is required");
        return "api:" + b.requestKey;
      };
      if (item === "asks" && sub === undefined && req.method === "GET") {
        // The questions put to whoever asks for them.
        return reply(200, { version: 1, asks: queue.openAsks(owner ? undefined : principal.id).map(shown) });
      }
      const id = item === undefined ? undefined : /^[1-9]\d{0,15}$/.test(item) ? Number(item) : (() => { throw notFound(); })();
      const method = req.method;

      if (id === undefined && method === "GET") {
        const q = new URL(req.url).searchParams;
        const scope = q.get("scope") ?? "open";
        if (scope !== "open" && scope !== "all" && scope !== "closed") throw new HttpError(400, "invalid", "Invalid scope");
        const assignee = q.get("assignee");
        if (scope === "closed") {
          // Closed history only: newest first, in pages, with an opaque cursor.
          const limit = q.get("limit");
          if (limit !== null && !/^\d{1,3}$/.test(limit)) throw new HttpError(400, "invalid", "limit must be 1–100");
          const page = queue.closed({
            ...(assignee !== null ? { assignee: assignee === "none" ? null : assignee } : {}),
            ...(q.get("status") !== null ? { status: q.get("status")! } : {}),
            ...(q.get("tag") !== null ? { tag: q.get("tag")! } : {}),
            ...(limit !== null ? { limit: Number(limit) } : {}),
            ...(q.get("before") !== null ? { before: q.get("before")! } : {}),
          });
          return reply(200, { tasks: page.tasks.map(summary), next: page.next });
        }
        const tasks = queue.list({
          scope,
          ...(assignee !== null ? { assignee: assignee === "none" ? null : assignee } : {}),
          ...(q.get("status") !== null ? { status: q.get("status")! } : {}),
          ...(q.get("tag") !== null ? { tag: q.get("tag")! } : {}),
          limit: 500,
        });
        const capacity = owner || host.memberCapacity();
        // A teammate can't order from the owner's Orchestrator, so it is only a name on its tasks.
        const all = host.workers(), open = all.filter((w) => owner || !host.orderedFrom || host.orderedFrom(w.id, principal.id) === w.id);
        return reply(200, {
          version: 1,
          viewer: { role: level, canCreate: capacity, canEdit: owner, ...(capacity ? {} : { reason: "capacity_not_team" }) },
          workers: owner ? all : open.map(({ id, name, running, paused }) => ({ id, name, running, paused })),
          ...(host.agents ? { agents: owner ? host.agents() : { working: host.agents().working } } : {}),
          names: { ...host.names(), ...Object.fromEntries(all.filter((w) => !open.includes(w)).map((w) => [w.id, w.name])) },
          ...(owner && host.unattributed ? { unattributed: host.unattributed() } : {}),
          tasks: tasks.map(summary),
        });
      }
      if (id === undefined && method === "POST") {
        const b = await body();
        if (!owner) {
          only(b, ["request", "title", "assignee", "urgency", "tags", "requestKey"]);
          if (typeof b.assignee !== "string" || !host.workers().some((w) => w.id === b.assignee))
            throw new HttpError(400, "invalid", "assignee must be a Factory agent");
          // An app from before the owner's chat was closed still offers that Orchestrator.
          const own = host.orderedFrom ? host.orderedFrom(b.assignee, principal.id) : b.assignee;
          if (own === undefined) throw new HttpError(403, "owner_chat", OWNERS_CHAT);
          b.assignee = own;
          key(b);
          if (!host.memberCapacity()) throw capacityError();
          if (!host.inboxRoom(own)) throw new HttpError(503, "provider_unavailable", "Agent inbox unavailable");
        }
        const change = queue.create(author, {
          text: b.request, title: b.title, assignee: b.assignee, urgency: b.urgency, tags: b.tags,
          ...(owner ? { parent: b.parent, related: b.related } : {}),
          source: owner ? "api" : "member", request: key(b), deliver: true,
        });
        if (!change.replay) host.deliver(change.task.id);
        return reply(change.replay ? 200 : 201, { task: summary(queue.get(change.task.id)) });
      }
      if (id !== undefined && !sub && method === "GET") {
        visible(id);
        const detail = queue.detail(id);
        const asks = queue.asks(id).filter((ask) => owner || mine(ask));
        // What a teammate brings is the owner's to read in full. The person themself sees what became of it.
        const brought = owner ? host.brought?.(id) : undefined;
        const activity = owner ? detail.activity : queue.historyFor(detail.activity, principal.id);
        return reply(200, { ...detail, request: { ...detail.request, author: named(detail.request.author) },
          result: detail.result && { ...detail.result, author: named(detail.result.author) },
          activity: activity.map((a) => ({ ...a, actor: named(a.actor), ...asker(a) })), task: summary(detail.task), ...(asks.length ? { ownerAsks: asks.map(shown) } : {}), ...(brought ? { brought } : {}) });
      }
      if (id !== undefined && !sub && method === "PATCH") {
        const b = await body();
        only(b, ["revision", "status", "assignee", "urgency", "tags", "needsOwner", "result", "note", "visibility", "adopt", "title", "parent", "related"]);
        if (typeof b.revision !== "number") throw new HttpError(400, "invalid", "revision is required");
        const current = visible(id);
        if (b.adopt !== undefined) {
          // A human action only, and only the owner: the adopter pays for the work.
          if (!owner) throw forbidden();
          if (b.adopt !== true || Object.keys(b).some((k) => k !== "adopt" && k !== "revision") || !host.adopt)
            throw new HttpError(400, "invalid", "adopt must be true and sent alone");
          if (b.revision !== current.revision) return reply(409, { error: "Stale revision", code: "conflict", task: summary(current) });
          return reply(200, { task: summary(host.adopt(author, id).task) });
        }
        const c = caps(current);
        const retry = b.status === "queued" && (current.status === "cancelled" || current.status === "blocked");
        if (!owner) {
          if (b.status !== undefined) {
            if (b.status === "cancelled") { if (!c.canCancel) throw forbidden(); }
            else if (retry) { if (!c.canRetry) throw forbidden(); if (!host.memberCapacity()) throw capacityError(); }
            else throw forbidden();
          }
          if ((b.urgency !== undefined || b.tags !== undefined) && !c.canEdit) throw forbidden();
          if (b.visibility !== undefined && !c.canShare) throw forbidden();
          // A member retitles only tasks they requested.
          if (b.title !== undefined && !(current.requester.kind === "user" && current.requester.id === principal.id)) throw forbidden();
          if (b.assignee !== undefined || b.result !== undefined || b.note !== undefined || b.needsOwner !== undefined) throw forbidden();
          // Links are the owner's (and coordinators', through the worker tool).
          if (b.parent !== undefined || b.related !== undefined) throw forbidden();
        }
        const change = queue.update(author, id, b, { retry, owner });
        host.wake(author, change);
        return reply(200, { task: summary(change.task) });
      }
      if (id !== undefined && sub === "asks" && ask !== undefined && act === "answer" && method === "POST") {
        // Only the person it is put to answers: the owner, or the teammate whose job it is. No other text on the task counts.
        visible(id);
        const waiting = queue.approvals.get(ask), put = waiting ? approvalAsk(waiting) : queue.findAsk(ask);
        if (owner ? put?.askedOf : !mine(put)) throw owner ? new HttpError(403, "forbidden", (waiting ? "This approval is for " : "This question is for ") + host.person(put!.askedOf!)) : forbidden();
        // An answer starts a turn on the teammate's account. A call that waits already has its turn.
        if (!owner && !waiting && !host.memberCapacity()) throw capacityError();
        const b = await body();
        only(b, ["answer", "text"]);
        if (waiting) {
          // A tool call that waits for approval, not a question. The broker decides who may answer, as in every other place.
          if (waiting.task !== id) throw notFound();
          const answer = typeof b.answer === "string" ? sameAnswer([APPROVE, DENY], b.answer) : undefined;
          if (!answer) throw new HttpError(400, "invalid", "This is a tool call that waits for approval. Answer Approve or Deny");
          const resolution = answer === APPROVE ? "approved" : "denied";
          if (waiting.state === "open")
            try { host.decide(author, ask, resolution); } catch { /* answered or closed meanwhile */ }
          const now = queue.approvals.get(ask)!;
          if (now.state !== resolution) throw new QueueError("ask_closed", now.state === "open" ? "This approval could not be recorded. Try again" : "This approval is already " + now.state);
          return reply(200, { ask: shown(approvalAsk(now)), task: summary(queue.get(id)) });
        }
        const change = queue.answerAsk(author, id, ask, { answer: b.answer, text: b.text, via: "queue" });
        if (!change.replay) host.answered(change.ask);
        return reply(200, { ask: shown(change.ask), task: summary(queue.get(id)) });
      }
      if (id !== undefined && sub === "messages" && ask === undefined && method === "POST") {
        const b = await body();
        const current = visible(id);
        let kind = b.kind === undefined ? "message" : b.kind;
        if (!owner) {
          only(b, ["text", "requestKey", "kind"]);
          if (!caps(current).canComment) throw forbidden();
          if (kind === "steer") kind = "message";
          key(b);
          if (!host.memberCapacity()) throw capacityError();
        }
        // What the owner writes on a task always reaches its worker. Older apps send it as a note, which would wake nobody.
        if (owner && kind === "note") kind = "message";
        const recipient = owner && kind === "message" ? host.replyTo(id) : undefined;
        const change = queue.message(author, id, { text: b.text, kind, request: key(b), fromOwner: owner, ...(recipient ? { recipient } : {}) });
        if (typeof b.text === "string") host.wake(author, change, b.text);
        const activity = queue.detail(id).activity.find((a) => a.id === change.activity) ?? null;
        return reply(change.replay ? 200 : 201, { activity, task: summary(change.task) });
      }
      throw new HttpError(405, "invalid", "Method not allowed");
    } catch (error) {
      if (error instanceof HttpError) return reply(error.status, { error: error.message, code: error.code });
      if (error instanceof QueueError) {
        const current = (error as QueueError & { task?: TaskSummary }).task;
        return reply(statusFor[error.code], { error: error.message, code: error.code, ...(current ? { task: { ...current } } : {}) });
      }
      // Never echo internal errors. They could include request content.
      return reply(500, { error: "Task queue unavailable", code: "internal" });
    }
  };
}

/** The bearer's role for the task routes: owner, or an active member's role. */
export function queueRole(host: TaskHost, team: { roleOf(p: Principal): string | null }) {
  return (p: Principal, factory: string): QueueRole | null => {
    if (factory !== host.factory) return null;
    const r = team.roleOf(p);
    return r === "owner" || r === "admin" || r === "user" ? r : null;
  };
}

/** Route /factories/:id/tasks… and /board… to the queue, /contributions to what teammates bring, and everything else to the team API, unchanged. */
export function factoryRoutes(
  team: (req: Request, principal: Principal, path: string) => Promise<Response>,
  tasks?: ((req: Request, principal: Principal, path: string) => Promise<Response>) | undefined,
  contributions?: ((req: Request, principal: Principal, path: string) => Promise<Response>) | undefined,
) {
  return (req: Request, principal: Principal, path: string) =>
    contributions && /^\/factories\/[^/]+\/contributions(?:\/|$)/.test(path) ? contributions(req, principal, path) : tasks && /^\/factories\/[^/]+\/(?:tasks|board)(?:\/|$)/.test(path) ? tasks(req, principal, path) : team(req, principal, path);
}
