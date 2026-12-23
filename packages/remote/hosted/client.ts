// Member adapter for the hosted bundle. The existing member path (relay → connector → host routes)
// answers host JSON. This turns it into exactly what lib/bridge.ts gives the UI on its member path,
// with the UI's own parsers, so MemberHome's Settings and Queue get the shapes they expect. Owner
// requests never come here: ./transport.ts relays them unchanged.

import { credential, factories, login, member as memberRow, subscription, team } from "@factory-ui/lib/settings";
import {
  allows, boardError, decodeBoard, decodeDetail, decodeTask, detailError, effectiveCaps, failureText, updateError,
} from "@factory-ui/lib/tasks";
import { call, HostError } from "./auth";

// The hosted-only helpers stay importable from here (main.tsx, tests), and rpc stays the member
// adapter's name for callers that pass it as a queue transport.
export { call, config, HostError, onAuth, setToken } from "./auth";

type Params = Record<string, unknown>;
type Result = Record<string, unknown>;

const unexpected = () => { throw new Error("The host returned an unexpected result."); };
function one<T>(v: T | undefined, id?: unknown): T {
  if (!v || (id !== undefined && (v as { id?: unknown }).id !== id)) return unexpected();
  return v;
}
const unsupportedRoute = (e: unknown) => e instanceof HostError && [404, 405, 501].includes(e.status) && !e.code;
const unsupported = { status: "unsupported", message: "This Factory's host does not offer team settings yet." };

type Raw = Record<string, unknown> | null;

// Member Queue: the same result shapes as lib/tasks-bridge.ts queue() on its member
// path, decoded with the UI's own lib/tasks.ts. The host decides visibility and caps.
// The caps check before an update only saves a pointless request; it grants nothing.
const QUEUE_OPS = new Set(["tasks", "task", "task-create", "task-update", "task-message"]);
const hostFailure = (e: unknown) => (e instanceof HostError ? e : null);
function decoded<V>(v: V | null): V {
  if (!v) throw new Error("The host returned an unexpected task.");
  return v;
}
async function friendly<V>(work: Promise<V>): Promise<V> {
  try { return await work; }
  catch (e) {
    const h = hostFailure(e);
    if (h) throw new HostError(h.status, failureText(h.status, h.code, h.message), h.code);
    throw e;
  }
}
async function queue(params: Params, signal?: AbortSignal): Promise<unknown> {
  const op = params.op as string;
  const go = (p: Params) => call<Raw>("/v1/factory", p, signal);
  const where = { project: params.project, factory: params.factory };
  const detail = async () => {
    try { return decoded(decodeDetail(await go({ op: "task", ...where, id: params.id }))); }
    catch (e) {
      const h = hostFailure(e);
      const gone = h ? detailError(h.status, h.code) : null;
      if (gone) return gone;
      throw e;
    }
  };
  if (op === "tasks") {
    try { return decodeBoard(await go(params)); }
    catch (e) {
      const h = hostFailure(e);
      const state = h ? boardError(h.status, h.code, true) : null;
      if (state) return state;
      throw e;
    }
  }
  if (op === "task") return detail();
  if (op === "task-create") return decoded(decodeTask((await friendly(go(params)))?.task));
  // Members post plain messages: exactly {text, requestKey}, never a kind.
  if (op === "task-message")
    return decoded(decodeTask((await friendly(go({ op, ...where, id: params.id, text: params.text, requestKey: params.requestKey })))?.task));
  // task-update
  const current = await detail();
  if ("gone" in current) return current;
  const caps = effectiveCaps(current.task, { canEdit: false });
  for (const [field, value] of Object.entries(params))
    if (!["op", "project", "factory", "id", "revision"].includes(field) && !allows(caps, field, value, current.task.status))
      throw new HostError(403, "You can't make that change to this task.", "forbidden");
  try { return decoded(decodeTask((await go(params))?.task)); }
  catch (e) {
    const h = hostFailure(e);
    if (!h) throw e;
    if (h.status === 404) { const gone = detailError(h.status, h.code); if (gone) return gone; }
    const conflict = updateError(h.status, h.code, null);
    if (!conflict) throw new HostError(h.status, failureText(h.status, h.code, h.message), h.code);
    const latest = await detail();
    return { ...conflict, task: "gone" in latest ? null : latest.task };
  }
}

/** Same result shapes as lib/bridge.ts factorySettings and the member queue, built from host JSON. */
export async function member<T = Result>(params: Params, signal?: AbortSignal): Promise<T> {
  const op = params.op;
  if (typeof op === "string" && QUEUE_OPS.has(op)) return (await queue(params, signal)) as T;
  const go = () => call<Raw>("/v1/factory", params, signal);
  switch (op) {
    case "factories":
      try { return { status: "ok", factories: factories(await go()) } as T; }
      catch (e) { if (unsupportedRoute(e)) return unsupported as T; throw e; }
    case "team":
      try { return team(await go()) as T; }
      catch (e) {
        if (e instanceof HostError && (e.status === 403 || e.code === "factory_not_found"))
          return { status: "unauthorized", message: "You don't have access to this Factory's settings." } as T;
        if (unsupportedRoute(e)) return unsupported as T;
        throw e;
      }
    case "capacity": return { capacity: one((await go())?.settings as { capacity?: string } | undefined)?.capacity ?? unexpected() } as T;
    // The admin who adds a member gets the one-time code to hand over (same as the local UI).
    case "member-set": {
      const r = await go();
      const code = typeof r?.enrollmentToken === "string" && /^[\x21-\x7e]{8,512}$/.test(r.enrollmentToken) ? r.enrollmentToken : undefined;
      return { member: one(memberRow(r?.member)), ...(code ? { enrollmentToken: code } : {}) } as T;
    }
    // The UI's SignIn form sends op "sign-in". Remotely it binds this Google identity to its host member.
    case "sign-in":
      return call<T>("/v1/factory", { op: "enroll", project: params.project, enrollmentToken: params.enrollmentToken }, signal);
    case "member-remove": return { member: one(memberRow((await go())?.member)) } as T;
    case "credential-add": return one(credential((await go())?.credential)) as T;
    case "credential-toggle": case "credential-remove": return one(credential((await go())?.credential), params.id) as T;
    case "login-start": return one(login(await go())) as T;
    case "login-status": case "login-cancel": return one(login(await go()), params.id) as T;
    case "subscription-toggle": case "subscription-remove": case "subscription-refresh":
      return one(subscription((await go())?.subscription), params.id) as T;
    case "job": {
      const r = await go();
      return { accepted: r?.accepted === true, queued: r?.queued === true,
        position: Number.isSafeInteger(r?.position) ? r!.position : undefined } as T;
    }
    default: return (await go()) as T;
  }
}
export const rpc = member;
