// A teammate's requests through a relay, answered as lib/bridge.ts answers them on its member path. The connector gives host
// JSON for Settings and the Queue; this turns it into the shapes the pages expect, with the pages' own parsers. Two
// callers: the hosted page (packages/remote/hosted/client.ts) and LM.app's server for a joined team (relay.ts).
// Agent chats are bridge answers already and never come here.
import { connection, connections } from "../connections";
import { account, accountUses, credential, factories, login, member as memberRow, memberMcp, memberMcps, subscription, team } from "../settings";
import { encodeInvite, type Invite } from "./invite";
import {
  allows, boardError, decodeBoard, decodeDetail, decodeTask, detailError, effectiveCaps, failureText, updateError,
} from "../tasks";

type Params = Record<string, unknown>;
type Raw = Record<string, unknown> | null;
/** An error with the host's status and code. */
type Refusal = Error & { status: number; code?: string };
export type MemberAdapter = <T = Params>(params: Params, signal?: AbortSignal) => Promise<T>;

const unexpected = () => { throw new Error("The host returned an unexpected result."); };
function one<T>(v: T | undefined, id?: unknown): T {
  if (!v || (id !== undefined && (v as { id?: unknown }).id !== id)) return unexpected();
  return v;
}
const refusal = (e: unknown): Refusal | null => e instanceof Error && typeof (e as Partial<Refusal>).status === "number" ? e as Refusal : null;
const unsupportedRoute = (e: unknown) => { const r = refusal(e); return !!r && [404, 405, 501].includes(r.status) && !r.code; };
const unsupported = { status: "unsupported", message: "This Factory's host does not offer team settings yet." };
function decoded<V>(v: V | null): V {
  if (!v) throw new Error("The host returned an unexpected task.");
  return v;
}

/** call: sends one op and gives the answer's JSON, or throws an error with status and code. fail: makes such an error.
 *  address: the team's, for the code, so an admin who adds someone gets the text that LM.app takes. undefined: not set up. */
export function memberAdapter(call: <T>(params: Params, signal?: AbortSignal) => Promise<T>,
  fail: (status: number, message: string, code?: string) => Error,
  address: (project: string) => Pick<Invite, "page" | "workspace"> | undefined): MemberAdapter {
  async function friendly<V>(work: Promise<V>): Promise<V> {
    try { return await work; }
    catch (e) {
      const h = refusal(e);
      if (h) throw fail(h.status, failureText(h.status, h.code, h.message), h.code);
      throw e;
    }
  }

  // Member Queue: the same result shapes as lib/tasks-bridge.ts queue() on its member path, decoded with the UI's own
  // lib/tasks.ts. The host decides visibility and caps. The caps check before an update only saves a pointless request; it
  // grants nothing.
  async function queue(params: Params, signal?: AbortSignal): Promise<unknown> {
    const op = params.op as string;
    const go = (p: Params) => call<Raw>(p, signal);
    const where = { project: params.project, factory: params.factory };
    const detail = async () => {
      try { return decoded(decodeDetail(await go({ op: "task", ...where, id: params.id }))); }
      catch (e) {
        const h = refusal(e), gone = h ? detailError(h.status, h.code) : null;
        if (gone) return gone;
        throw e;
      }
    };
    if (op === "tasks") {
      try { return decodeBoard(await go(params)); }
      catch (e) {
        const h = refusal(e), state = h ? boardError(h.status, h.code, true) : null;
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
        throw fail(403, "You can't make that change to this task.", "forbidden");
    try { return decoded(decodeTask((await go(params))?.task)); }
    catch (e) {
      const h = refusal(e);
      if (!h) throw e;
      if (h.status === 404) { const gone = detailError(h.status, h.code); if (gone) return gone; }
      const conflict = updateError(h.status, h.code, null);
      if (!conflict) throw fail(h.status, failureText(h.status, h.code, h.message), h.code);
      const latest = await detail();
      return { ...conflict, task: "gone" in latest ? null : latest.task };
    }
  }

  return async function member<T = Params>(params: Params, signal?: AbortSignal): Promise<T> {
    const op = params.op;
    if (typeof op === "string" && QUEUE_OPS.has(op)) return (await queue(params, signal)) as T;
    const go = () => call<Raw>(params, signal);
    switch (op) {
      case "factories":
        try { return { status: "ok", factories: factories(await go()) } as T; }
        catch (e) { if (unsupportedRoute(e)) return unsupported as T; throw e; }
      case "team":
        try { return team(await go()) as T; }
        catch (e) {
          const h = refusal(e);
          // The end of the person's sign-in or membership is not a page that they may not see (LM.app has its own screen).
          if (h && (h.code === "factory_not_found" || (h.status === 403 && h.code !== "team_ended")))
            return { status: "unauthorized", message: "You don't have access to this Factory's settings." } as T;
          if (unsupportedRoute(e)) return unsupported as T;
          throw e;
        }
      case "capacity": return { capacity: one((await go())?.settings as { capacity?: string } | undefined)?.capacity ?? unexpected() } as T;
      // The admin who adds a member gets the one-time code to hand over (same as the local UI).
      case "member-set": {
        const r = await go();
        const code = typeof r?.enrollmentToken === "string" && /^[\x21-\x7e]{8,512}$/.test(r.enrollmentToken) ? r.enrollmentToken : undefined;
        if (!code) return { member: one(memberRow(r?.member)) } as T;
        const email = String(params.member).replace(/^user:/, ""), to = address(params.project as string);
        const invite = to && encodeInvite({ ...to, code, email });
        return { member: one(memberRow(r?.member)), enrollmentToken: code,
          ...(invite ? { invite } : { inviteProblem: email.includes("@") ? "not_set_up" : "no_email" }) } as T;
      }
      // The UI's SignIn form sends op "sign-in". Remotely it binds this Google identity to its host member.
      case "sign-in":
        return call<T>({ op: "enroll", project: params.project, enrollmentToken: params.enrollmentToken }, signal);
      case "member-remove": return { member: one(memberRow((await go())?.member)) } as T;
      case "credential-add": return one(credential((await go())?.credential)) as T;
      case "credential-toggle": case "credential-remove": return one(credential((await go())?.credential), params.id) as T;
      case "login-start": return one(login(await go())) as T;
      case "login-status": case "login-cancel": return one(login(await go()), params.id) as T;
      case "subscription-toggle": case "subscription-remove": case "subscription-refresh":
        return one(subscription((await go())?.subscription), params.id) as T;
      case "account-share": return one(account((await go())?.account), params.id) as T;
      case "account-uses": return accountUses(await go()) as T;
      case "mcp-list":
        try { return memberMcps(await go()) as T; }
        // An older host has no such route. An older relay or connector refuses the op with a 403 that has no code.
        catch (e) {
          const h = refusal(e);
          if (unsupportedRoute(e) || (h && (h.code === "not_found" || (h.status === 403 && !h.code)))) return memberMcps(null) as T;
          throw e;
        }
      case "mcp-add": return one(memberMcp((await go())?.server)) as T;
      case "mcp-remove": return one(memberMcp((await go())?.server), params.id) as T;
      // Task 884: their own connections for agents outside LM. A host from before them has none.
      case "connections":
        try { return connections(await go()) as T; }
        catch (e) {
          const h = refusal(e);
          if (unsupportedRoute(e) || (h && (h.code === "not_found" || (h.status === 403 && !h.code)))) return connections(null) as T;
          throw e;
        }
      case "connection-add": case "connection-change": return one(connection((await go())?.connection), params.id) as T;
      case "connection-remove": return one(connection((await go())?.removed), params.id) as T;
      case "job": {
        const r = await go();
        return { accepted: r?.accepted === true, queued: r?.queued === true,
          position: Number.isSafeInteger(r?.position) ? r!.position : undefined } as T;
      }
      default: return (await go()) as T;
    }
  };
}
const QUEUE_OPS = new Set(["tasks", "task", "task-create", "task-update", "task-message"]);
