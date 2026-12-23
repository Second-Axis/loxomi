import type { EffortView } from "./effort";
// machine: a project on an SSH machine (task 120), reached through that machine's link on this Mac.
export type Project = { id: string; name: string; machine?: string };
export type Session = {
  sessionId: string; running: boolean; role: "owner" | "driver" | "viewer";
  events: number; members: number; streams: number;
  // #2777 (host df6068d): the running main turn waits on this caller's approval or answer. Absent otherwise,
  // on agents' sessions and on older hosts; kept only by sessionRow.
  waiting?: typeof sessionWaits[number];
};
export type Worker = {
  name: string; agentId: string; running: boolean; paused: boolean;
  description: string; queued: number; interrupted: number; failed: number; waitingApproval?: number;
  permissions?: { files: string; shell: string; git: string };
  mode: "interval" | "webhook" | "on-demand"; intervalMinutes: number | null;
  access: "review" | "coding" | "builtin"; defaultAccess?: string;
  // Normalized by the bridge from GET /agents `effort` (lib/effort.ts).
  effort?: EffortView;
  // Owner rows only (#2320), from hosts that have them; validated by agentActivity and hostCount below.
  // queued stays the total; queuedMessages are the owner's own waiting sends, queuedNotices the rest.
  activity?: AgentActivity; queuedMessages?: number; queuedNotices?: number;
  // The job this agent is on, with its latest steps (agentJob below). Absent: none, or an older host.
  job?: AgentJob;
  // A general worker takes any job. Its id says nothing, so lists show its description: the job it has or had last.
  general?: true;
};
// An agent's current Queue job: its title and, oldest first, the agent's own progress notes and short steps.
export type AgentJob = { task: number; title: string; steps: { at: string; text: string }[] };
// #2320: what an agent is doing now, from enumerated values and times only. tool only while working
// (absent: thinking, or waiting on the model); since: its last change; at: when the host read it.
export const activityStates = ["working", "waiting_approval", "waiting_answer", "idle", "offline"] as const;
export const activityTools = ["read", "edit", "shell", "web", "git", "queue", "other"] as const;
export type AgentActivity = {
  state: typeof activityStates[number]; tool?: typeof activityTools[number]; since: string; at: string;
};
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const when = (v: unknown): v is string => typeof v === "string" && isoTime.test(v) && Number.isFinite(Date.parse(v));
const among = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
// A host's activity, rebuilt from its four known fields when every one is valid; anything else, undefined
// (the whole field is dropped, and the row falls back to running). Nothing else from the host is kept.
export function agentActivity(value: unknown): AgentActivity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (!among(activityStates, v.state) || !when(v.since) || !when(v.at)) return;
  if (v.tool !== undefined && !(v.state === "working" && among(activityTools, v.tool))) return;
  return { state: v.state, ...(v.tool !== undefined ? { tool: v.tool as AgentActivity["tool"] } : {}), since: v.since, at: v.at };
}
// A job the host reports, rebuilt from its known fields. A malformed step is left out, a malformed job entirely.
export function agentJob(value: unknown): AgentJob | undefined {
  const v = value as Partial<AgentJob> | null | undefined;
  if (!v || typeof v !== "object" || !Number.isSafeInteger(v.task) || typeof v.title !== "string" || !v.title.trim()) return;
  const steps = (Array.isArray(v.steps) ? v.steps : []).slice(-12).flatMap(s =>
    s && when(s.at) && typeof s.text === "string" && s.text.trim() ? [{ at: s.at, text: s.text.slice(0, 300) }] : []);
  return { task: v.task!, title: v.title.slice(0, 200), steps };
}
// A count the host reports, only as a non-negative safe integer.
export const hostCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : undefined;
// A /sessions row as the host sent it, with `waiting` kept only when it is one of the two values and the
// row is running (the host never sends it otherwise); else that one key is dropped. Nothing else changes.
export const sessionWaits = ["approval", "answer"] as const;
export function sessionRow<T>(row: T): T {
  if (!row || typeof row !== "object" || Array.isArray(row) || !Object.hasOwn(row, "waiting")) return row;
  const { waiting, ...rest } = row as Record<string, unknown>;
  return rest.running === true && among(sessionWaits, waiting) ? row : rest as T;
}
export type Directory = { sessions: Session[]; workers: Worker[] };
// branch (#139): the git branch the stream's agent works on, a detached HEAD's short SHA, or null outside
// a repository. Absent from an older host.
export type Stream = { streamId: string; running: boolean; queued: number; task: string | null; branch?: string | null };
export type Approval = {
  id: string; sessionId: string; requester: string; tool: string; capability: string; intent?: string;
};
export type Question = { id: string; question: string; streamId?: string; of?: string; options?: string[] };
export type Detail = {
  role: Session["role"]; streams: Stream[]; questions: Question[]; approvals: Approval[];
  choice: string | null;
  // The host's model choices with real names, and what Auto runs (task 168). Absent from an older host.
  models?: ModelOption[]; auto?: AutoStep[];
  // A plain chat's effort, only when GET /session/:id/effort answered with scope "session" (#727 rev 23).
  effort?: EffortView;
  // What this chat's host takes besides images (#1607). Absent: images only, and `files` is never sent.
  attachments?: AttachmentCapability;
  // The main chat's git branch, as Stream.branch (#139). Absent from an older host.
  branch?: string | null;
};
export type Entry = {
  sessionId: string; id: string; ts: string; kind: string; streamId?: string;
  author: { kind: string; id: string }; payload: unknown;
  // Host-set marker for agent/wake inputs and the turns they start. Only boolean true counts; missing means visible.
  internal?: true;
  // A message.user's attached files (#1607): metadata only, in send order. Never their contents.
  files?: FileMeta[];
};
export type Frame = { type: "event"; event: Entry } | { type: "live" | "shutdown" };
export type Attachment = { mediaType: string; data: string };
// A file sent beside images (#1607): any type, the exact bytes as standard padded base64.
export type FileAttachment = { name: string; mediaType: string; data: string };
// A file as the host lists it back: no bytes.
export type FileMeta = { name: string; mediaType: string; size: number };
// GET /session/:id `attachments` (#1607). maxTotalBytes is per message: files plus images, decoded.
export type AttachmentCapability = {
  files: true; maxFiles: number; maxFileBytes: number; maxTotalBytes: number;
  images: { max: number; maxBytes: number };
  // Stable (#1611 r28, backend-lead): the host takes a file-only send (text "") on this chat. Declared on every chat
  // where that works, plain or agent, once the host fix lands; until then an agent chat needs text with its files.
  fileOnly?: true;
};
// The host's file metadata (message.user, the queue listing), as the page may show it: name, media
// type and size only. Never an id, a path or bytes. Malformed entries are left out.
export function fileList(value: unknown): FileMeta[] | undefined {
  if (!Array.isArray(value)) return;
  const files = value.slice(0, 64).flatMap((f: Record<string, unknown> | null) =>
    f && typeof f === "object" && typeof f.name === "string" && typeof f.size === "number" && Number.isSafeInteger(f.size) && f.size >= 0
      ? [{ name: f.name.slice(0, 1024), mediaType: typeof f.mediaType === "string" ? f.mediaType.slice(0, 255) : "", size: f.size }] : []);
  return files.length ? files : undefined;
}
// A model choice as the host lists it (task 168): the value sent back, the model's real name and the exact ID the
// engine is given. Auto has no provider or id. The host's list comes from its engines (packages/cli/src/models.ts).
export type ModelOption = { value: string; name: string; provider?: "claude" | "codex"; id?: string };
// One engine Auto may run, in routing order. engineDefault: no model is configured, so the engine runs its own
// default (named when the engine listed one).
export type AutoStep = { provider: "claude" | "codex"; id?: string; name: string; engineDefault?: true };
// An older host sends only `choice`, one of these five. Each runs the model named here.
export const savedModels: ModelOption[] = [
  { value: "auto", name: "Auto" },
  { value: "astra-6.3", name: "GPT-6.3-Astra", provider: "codex", id: "gpt-6.3-astra" },
  { value: "astra-6.2", name: "GPT-6.2-Astra", provider: "codex", id: "gpt-6.2-astra" },
  { value: "sol-6.2", name: "GPT-6.2-Sol", provider: "codex", id: "gpt-6.2-sol" },
  { value: "opus", name: "Claude Opus 5.5", provider: "claude", id: "claude-opus-5-5" },
];
// The values a host accepts are its own list; the bridge only checks the shape before asking it.
export const modelValue = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const engines = ["claude", "codex"] as const;
const shortText = (v: unknown) => typeof v === "string" && v.trim() && v.length <= 80 ? v.trim() : undefined;
// The host's `choices`: kept only when every field is well formed. Absent or malformed: undefined.
export function modelOptions(value: unknown): ModelOption[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 100).flatMap((c: Record<string, unknown> | null) => {
    if (!c || typeof c !== "object" || typeof c.value !== "string" || !modelValue.test(c.value)) return [];
    const name = shortText(c.name), id = typeof c.id === "string" && modelValue.test(c.id) ? c.id : undefined;
    const provider = among(engines, c.provider) ? c.provider : undefined;
    return name ? [{ value: c.value, name, ...(provider ? { provider } : {}), ...(id ? { id } : {}) }] : [];
  });
  return out.length ? out : undefined;
}
// The host's `auto`: what Auto runs here, in order. Absent or malformed: undefined.
export function autoSteps(value: unknown): AutoStep[] | undefined {
  if (!Array.isArray(value)) return;
  const out = value.slice(0, 4).flatMap((s: Record<string, unknown> | null) => {
    if (!s || typeof s !== "object" || !among(engines, s.provider)) return [];
    const name = shortText(s.name), id = typeof s.id === "string" && modelValue.test(s.id) ? s.id : undefined;
    return name ? [{ provider: s.provider, name, ...(id ? { id } : {}), ...(s.engineDefault === true ? { engineDefault: true as const } : {}) }] : [];
  });
  return out.length ? out : undefined;
}
export const efforts = ["default", "off", "low", "medium", "high", "max",
  ...["none", "minimal", "low", "medium", "high", "xhigh", "default"].map(x => "codex " + x),
  ...["low", "medium", "high", "max", "default"].map(x => "claude " + x)];
export const imageTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const imageLimit = 5 * 1024 * 1024;
// #2794: the most text an agent's main chat takes. Its sends go through the Factory queue, which refuses longer
// text (packages/core/src/factory/queue.ts text() and chatText()); an older host answers that with a code-less 503.
// tests/agent-text-limit.test.tsx checks the value against queue.ts. Plain chats and branch streams take 100,000.
export const agentTextLimit = 32000;
export const agentTextLimitText = "Agent messages can be up to " + agentTextLimit.toLocaleString("en-US") + " characters.";

export function rights(role?: Session["role"]) {
  return { owner: role === "owner", chat: role === "driver" || role === "owner" };
}

// Pending approval lists are session-wide. Correlate only by explicit ledger IDs.
export function approvalContext(entries: Entry[], approval: Approval) {
  const request = entries.findLast(e => e.sessionId === approval.sessionId && e.kind === "approval.requested"
    && (e.payload as { approvalId?:string } | null)?.approvalId === approval.id);
  if (!request) return;
  const stream = request.streamId ?? "main";
  const { callId, tool:asked, input } = request.payload as { callId?:string; tool?:unknown; input?:unknown };
  // Current hosts put the gated arguments on the request itself (the tool.call may be internal and hidden).
  if (asked !== undefined && asked !== approval.tool) return { stream };
  if (asked === approval.tool && input !== undefined) return { stream, input };
  // Older hosts: read them from the matching tool.call.
  if (!callId) return { stream };
  const call = entries.findLast(e => e.sessionId === approval.sessionId && forStream(e, stream)
    && e.kind === "tool.call" && e.id < request.id
    && (e.payload as { callId?:string } | null)?.callId === callId);
  const tool = call?.payload as { tool?:string; input?:unknown } | undefined;
  return { stream, input:tool?.tool === approval.tool ? tool?.input : undefined };
}

// What the card shows for an approval's arguments. A native CLI action's request carries the host's
// redacted preview (the full command and directory, or the file and change), shown as written.
export function approvalText(approval: Approval, input: unknown) {
  const preview = (input as { preview?:unknown } | null)?.preview;
  return approval.capability === "native:" + approval.tool && typeof preview === "string" && preview
    ? preview : JSON.stringify(input, null, 2);
}

// Decisions a person must act on stay visible even inside an internal turn.
const visibleKinds = new Set(["approval.requested", "approval.resolved", "question.asked", "question.answered", "question.cancelled"]);

// Events that never reach the chat store, decided by structured fields alone, never by text (#656):
// - the host's internal flag (boolean true), except approvals and questions a person must act on;
// - any ext.queue.* machine event, flagged or not;
// - a message.user that a person didn't type: authored by an agent or the system (older hosts didn't flag these).
export function isInternal(event: { kind: string; internal?: unknown; author?: { kind: string } }) {
  if (event.kind.startsWith("ext.queue.")) return true;
  if (event.kind === "message.user" && event.author?.kind !== "user") return true;
  return event.internal === true && !visibleKinds.has(event.kind);
}

export function forStream(event: Entry | Question, stream: string) {
  return (event.streamId ?? "main") === stream;
}
