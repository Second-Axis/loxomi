import { QueueError, type Change, type Principal, type TaskQueue, type TaskSummary, type TaskViewer } from "@secondaxis/core";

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
  workers(): { id: string; name: string; running: boolean; paused: boolean; queuedJobs: number }[];
  active(task: number): boolean;
  /** Whether member work may run now (team capacity). */
  memberCapacity(): boolean;
  /** Whether the worker's inbox can take another job. */
  inboxRoom(agent: string): boolean;
  /** Queue the job owed for a direct human request. */
  deliver(task: number): void;
  /** Wake agents after a human change, as that human's own job. */
  wake(author: Principal, change: Change, body?: string): void;
  /** Owner adopts an `initiator_unattributed` task: it runs once for them. */
  adopt?(author: Principal, task: number): Change;
  /** Owner only: how much work is kept for adoption. Counts, never content. */
  unattributed?(): { tasks: number; jobs: number; monitors: number };
};
export type QueueRole = "owner" | "admin" | "user";
export type Caps = { canComment: boolean; canCancel: boolean; canRetry: boolean; canEdit: boolean; canShare: boolean; canReassign: boolean; canResolve: boolean };
const ALL: Caps = { canComment: true, canCancel: true, canRetry: true, canEdit: true, canShare: true, canReassign: true, canResolve: true };

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const statusFor: Record<QueueError["code"], number> = { invalid: 400, task_not_found: 404, conflict: 409, forbidden: 403 };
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
 * null. The owner's behaviour is the full queue. A member (user or admin) gets
 * a host-computed projection: only visible tasks, links filtered, and
 * per-task capabilities that the routes enforce.
 */
export function taskQueueApi(host: TaskHost, role: (p: Principal, factory: string) => QueueRole | null) {
  return async (req: Request, principal: Principal, path: string): Promise<Response> => {
    try {
      const m = path.match(/^\/factories\/([^/]+)\/tasks(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (!m) throw new HttpError(404, "not_found", "Not found");
      const factory = decode(m[1]!);
      const item = m[2] === undefined ? undefined : decode(m[2]);
      const sub = m[3] === undefined ? undefined : decode(m[3]);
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
          canComment: t.status !== "done" && t.status !== "cancelled",
          canCancel: manage, canRetry: manage, canEdit: manage, canShare: level === "admin",
          canReassign: false, canResolve: false,
        };
      };
      const see = (id: number) => queue.canSee(id, viewer);
      const summary = (t: TaskSummary) => ({
        ...t,
        ...(owner ? {} : { parent: t.parent !== null && see(t.parent) ? t.parent : null,
          children: t.children.filter(see), related: t.related.filter(see) }),
        active: host.active(t.id),
        caps: caps(t),
      });
      const visible = (id: number) => {
        if (!see(id)) throw notFound();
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
            viewer,
            ...(assignee !== null ? { assignee: assignee === "none" ? null : assignee } : {}),
            ...(q.get("status") !== null ? { status: q.get("status")! } : {}),
            ...(q.get("tag") !== null ? { tag: q.get("tag")! } : {}),
            ...(limit !== null ? { limit: Number(limit) } : {}),
            ...(q.get("before") !== null ? { before: q.get("before")! } : {}),
          });
          return reply(200, { tasks: page.tasks.map(summary), next: page.next });
        }
        const tasks = queue.list({
          scope, viewer,
          ...(assignee !== null ? { assignee: assignee === "none" ? null : assignee } : {}),
          ...(q.get("status") !== null ? { status: q.get("status")! } : {}),
          ...(q.get("tag") !== null ? { tag: q.get("tag")! } : {}),
          limit: 500,
        });
        const capacity = owner || host.memberCapacity();
        return reply(200, {
          version: 1,
          viewer: { role: level, canCreate: capacity, canEdit: owner, ...(capacity ? {} : { reason: "capacity_not_team" }) },
          workers: owner ? host.workers() : host.workers().map(({ id, name, running, paused }) => ({ id, name, running, paused })),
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
          key(b);
          if (!host.memberCapacity()) throw capacityError();
          if (!host.inboxRoom(b.assignee)) throw new HttpError(503, "provider_unavailable", "Agent inbox unavailable");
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
        // Owner steering is never shown to a member, even on their own task.
        // A link never reveals a task the member cannot see.
        const activity = owner ? detail.activity
          : detail.activity.filter((a) => !(a.kind === "steer" && !(a.actor.kind === "user" && a.actor.id === principal.id)))
            .map((a) => a.kind !== "linked" ? a : {
              ...a,
              ...(a.parent !== undefined ? { parent: a.parent !== null && see(a.parent) ? a.parent : null } : {}),
              ...(a.related ? { related: a.related.filter(see) } : {}),
            });
        return reply(200, { ...detail, activity, task: summary(detail.task) });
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
        const change = queue.update(author, id, b, { retry });
        host.wake(author, change);
        return reply(200, { task: summary(change.task) });
      }
      if (id !== undefined && sub === "messages" && method === "POST") {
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
        const change = queue.message(author, id, { text: b.text, kind, request: key(b) });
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

/** Route /factories/:id/tasks… to the queue and everything else to the team API, unchanged. */
export function factoryRoutes(
  team: (req: Request, principal: Principal, path: string) => Promise<Response>,
  tasks?: (req: Request, principal: Principal, path: string) => Promise<Response>,
) {
  return (req: Request, principal: Principal, path: string) =>
    tasks && /^\/factories\/[^/]+\/tasks(?:\/|$)/.test(path) ? tasks(req, principal, path) : team(req, principal, path);
}
