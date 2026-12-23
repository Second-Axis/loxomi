// Owner-only pending approvals across this Factory's agents (#693 for #685).
// Pure decoding shared by the bridge (allowlist) and the view. The host owns the record,
// the Factory scope and authorization; this never invents a request, worker or decision.
//
// Contract: backend-lead #685 rev 8, 51dc9d3.
//   GET /approvals/pending?scope=factory -> {version:1, factory:id|null, approvals:[{id, sessionId,
//     worker, capability, requester, tool, intent?, confirmation, requestedAt:number|null, details}]}
//   details is host-redacted (<=200 chars). `task` isn't sent yet: optional, hidden when absent.
//   preview (#158, optional): a native CLI action's host-built, redacted description of what will
//     run, multi-line, <=4000 chars: "cwd: <dir>\n$ <full command>" or "<Tool> <path>\n<change>...".
// Raw tool input is never read or rendered.

export type PendingApproval = {
  id:string; sessionId:string; worker:string; tool:string; capability:string; confirmation:boolean;
  reason?:string; task?:number; requestedAt?:number; details?:string; preview?:string;
};
export type ApprovalList =
  | { status:"ok"; factory:string | null; approvals:PendingApproval[] }
  | { status:"unsupported"; message:string };

type Raw = Record<string, unknown>;
const obj = (v:unknown):Raw => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : {});
const str = (v:unknown, limit:number) => (typeof v === "string" ? v.slice(0, limit) : "");
// eslint-disable-next-line no-control-regex
const plain = (v:string) => v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export const unsupportedApprovals = "This host version doesn't list approvals here yet. Open the agent marked Needs approval to decide.";

// Only a version-1 scoped answer counts. An older host ignores ?scope and returns the unscoped
// list; that is never shown (it isn't Factory-scoped).
export function decodeApprovalList(value:unknown):ApprovalList {
  const r = obj(value);
  if (r.version !== 1 || !Array.isArray(r.approvals)) return { status:"unsupported", message:unsupportedApprovals };
  return { status:"ok", factory:typeof r.factory === "string" && ID.test(r.factory) ? r.factory : null,
    approvals:r.approvals.map(decodeApproval).filter((a):a is PendingApproval => !!a) };
}

// Exact allowlist. Every live row the host lists is shown; only malformed rows are dropped.
export function decodeApproval(value:unknown):PendingApproval | null {
  const r = obj(value);
  const id = str(r.id, 120), sessionId = str(r.sessionId, 120), worker = str(r.worker, 40), tool = plain(str(r.tool, 80)).trim();
  if (!ID.test(id) || !ID.test(sessionId) || !NAME.test(worker) || !tool) return null;
  const a:PendingApproval = { id, sessionId, worker, tool, capability:plain(str(r.capability, 80)).trim(), confirmation:r.confirmation === true };
  const reason = plain(str(r.intent, 300)).trim();
  if (reason) a.reason = reason;
  if (typeof r.task === "number" && Number.isSafeInteger(r.task) && r.task > 0) a.task = r.task;
  if (typeof r.requestedAt === "number" && Number.isSafeInteger(r.requestedAt) && r.requestedAt > 0) a.requestedAt = r.requestedAt;
  // Only the host's redacted summary string. An object (raw input) is never accepted.
  const details = plain(str(r.details, 300)).replace(/\s+/g, " ").trim();
  if (details) a.details = details;
  // Line breaks kept: a command and its directory read as written.
  const preview = plain(str(r.preview, 4000)).replace(/\s+$/, "");
  if (preview.trim()) a.preview = preview;
  return a;
}

export const actionText = (a:Pick<PendingApproval, "tool" | "capability">) =>
  a.capability && a.capability !== a.tool ? a.tool + " (" + a.capability + ")" : a.tool;

// Settled outcomes: the request is no longer waiting on this person. Codes come from the host
// (already_resolved, stale) or the bridge's pending check (not_pending). Everything else is an error.
export const settledText:Record<string, string> = {
  already_resolved:"Already decided",
  stale:"No longer waiting",
  not_pending:"Already decided or no longer waiting",
};
export const settledCode = (code?:string) => (code !== undefined && Object.hasOwn(settledText, code) ? code : undefined);
