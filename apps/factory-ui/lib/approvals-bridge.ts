// Approval operations for the bridge. Owner only: dispatch() calls this with the owner bearer.
// The member branch never lists these ops, so members get 403 and never an owner fallback.
// Contract: backend-lead #685 rev 8 (51dc9d3).
import { Failure } from "./projects";
import { decodeApprovalList, settledText, unsupportedApprovals, type ApprovalList } from "./approvals";

type Input = Record<string, unknown>;
type Api = <T>(path: string, body?: unknown, method?: "PATCH" | "DELETE" | "PUT") => Promise<T>;

export const approvalOps: Record<string, string[]> = {
  approvals: [],
  "approval-decide": ["id", "resolution"],
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Failure(400, "Invalid request.");
}
const missing = (e: unknown) => e instanceof Failure && [404, 405, 501].includes(e.status) && !e.code;

async function list(api: Api): Promise<ApprovalList> {
  try { return decodeApprovalList(await api<unknown>("/approvals/pending?scope=factory")); }
  catch (e) { if (missing(e)) return { status: "unsupported", message: unsupportedApprovals }; throw e; }
}

export async function approvals(b: Input, api: Api) {
  const op = b.op as string;
  check(Object.keys(b).every(k => k === "op" || k === "project" || approvalOps[op]!.includes(k)));
  if (op === "approvals") return list(api);
  check(typeof b.id === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(b.id));
  check(b.resolution === "approved" || b.resolution === "denied");
  // Act only on a request this Factory's list shows now. Its sessionId and the Factory come from
  // the host's list, never from the browser; the host re-checks both and that a turn still waits.
  const current = await list(api);
  if (current.status !== "ok") throw new Failure(501, unsupportedApprovals);
  const row = current.approvals.find(a => a.id === b.id);
  if (!row) throw new Failure(409, settledText.not_pending!, "not_pending");
  try {
    const r = await api<{ resolved?: unknown }>("/approvals/" + encodeURIComponent(b.id) + "/resolve", {
      resolution: b.resolution, sessionId: row.sessionId, ...(current.factory ? { factory: current.factory } : {}), requireLive: true,
    });
    return { resolved: r?.resolved === "approved" || r?.resolved === "denied" ? r.resolved : b.resolution };
  } catch (e) {
    // already_resolved and stale are outcomes, in plain words. Every other code stays an error.
    if (e instanceof Failure && e.code && Object.hasOwn(settledText, e.code)) throw new Failure(409, settledText[e.code]!, e.code);
    throw e;
  }
}
