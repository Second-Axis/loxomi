// Core types shared by the two layer-0 primitives (ledger, memory) and the
// capability broker. See docs/DESIGN.md §4, §5, §6, §8.

export type Principal =
  | { kind: "user"; id: string; name?: string }
  /** name: what people read in place of the id, for a message from outside LM ("mcp:<connection>", task 884). */
  | { kind: "agent"; id: string; agentId?: string; onBehalfOf?: string; name?: string }
  | { kind: "system"; id: string };

export function principalKey(p: Principal): string {
  return `${p.kind}:${p.id}`;
}

/**
 * An identity resolved from a per-user token by an identity plane (the org
 * gateway). Where a verifier is configured, the server derives principals
 * from tokens — never from a name the joiner typed, which is what makes a
 * principal worth trusting across users.
 */
export interface VerifiedIdentity {
  principal: Extract<Principal, { kind: "user" }>;
  org: string;
  role: "admin" | "member";
}

export interface IdentityVerifier {
  verify(token: string): VerifiedIdentity | null | Promise<VerifiedIdentity | null>;
}

export type EventKind =
  | "message.user"
  | "message.dropped"
  | "message.agent"
  // Closes every turn: why it ended, how much work it did, what it cost.
  // Without it a stalled turn is indistinguishable from a finished one in
  // the ledger, which is exactly how a dropped tool call hid for a session.
  | "turn.completed"
  | "message.thinking"
  | "message.system"
  | "tool.call"
  | "tool.result"
  // The agent asking a human something, and the reply. Addressed at a
  // specific participant so a multi-person session knows who owes an answer.
  | "question.asked"
  | "question.answered"
  | "question.cancelled"
  | "approval.requested"
  | "approval.resolved"
  | "grant.created"
  | "grant.revoked"
  // Contracts: terms delivered at the moment of action, the model's
  // acknowledgment, and checker rejections. The audit chain for HOW a tool
  // was allowed to be used, beside the approval chain for WHO.
  | "contract.presented"
  | "contract.signed"
  | "contract.violation"
  | "workspace.attached"
  | "workspace.detached"
  | "workspace.snapshot"
  | "memory.injected"
  | "memory.saved"
  | "memory.retrieval_failed"
  | "presence.joined"
  | "presence.left"
  | "draft.updated"
  | "session.forked"
  | "session.compacted"
  | "branch.started"
  | "branch.merged"
  | "config.changed"
  | `ext.${string}`;

export interface LedgerEvent {
  id: string;
  parentId: string | null;
  sessionId: string;
  author: Principal;
  ts: string;
  kind: EventKind;
  payload: unknown;
  /** Set on events produced inside a parallel stream (LedgerCursor). The
   *  main conversation's events carry none. */
  streamId?: string;
  /** A machine input (verified agent message or host wake) that started or
   *  steered a turn. Set only by the host, never from content. Human
   *  surfaces hide it; the audit ledger keeps it. */
  internal?: true;
  /** The client send identity of a keyed human input (message.user, and the
   *  message.dropped that retires it). Set only by the host. */
  requestKey?: string;
  /** Principal key ("kind:id") of the only member this event is addressed to.
   *  Set only by the host; live feeds deliver it to that member alone. */
  audience?: string;
  /** Files attached to a message.user (#1607): metadata only, never bytes or a
   *  path. Read them with the attachment tool. Set only by the host. */
  files?: Array<{ id: string; name: string; mediaType: string; size: number }>;
  /** Images sent with a message.user (task 532): metadata only, in send order. The id reads one back while the host
   *  keeps it; an image the host could not keep has none. Set only by the host. */
  images?: ImageMeta[];
}
/** One sent image as history lists it: never bytes or a path. */
export interface ImageMeta { id?: string; mediaType: string; size: number }

export interface NewEvent {
  kind: EventKind;
  author: Principal;
  payload: unknown;
  /** Append under a specific parent (branching). Defaults to the active leaf;
   *  explicit null appends at the root (a fresh stream in an empty session). */
  parentId?: string | null;
  /** Host-only marker for machine inputs. See LedgerEvent.internal. */
  internal?: true;
  /** Host-only. See LedgerEvent.requestKey. */
  requestKey?: string;
  /** Host-only. See LedgerEvent.audience. */
  audience?: string;
  /** Host-only. See LedgerEvent.files. */
  files?: LedgerEvent["files"];
  /** Host-only. See LedgerEvent.images. */
  images?: LedgerEvent["images"];
}

// ---------------------------------------------------------------------------
// Memory (DESIGN.md §8.2 — the memory record model as layer-0 schema)

export interface Namespace {
  org: string;
  namespace?: string;
  user?: string;
  project?: string;
}

export const MEMORY_TYPES = [
  "identity",
  "preference",
  "decision",
  "fact",
  "context",
  "reference",
  "runbook",
  "convention",
] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/** Developer-native default; deployments supply their own (DESIGN.md §8.2). */
export const DEFAULT_SUBJECTS = [
  "architecture",
  "build-tooling",
  "testing",
  "deployment",
  "dependencies",
  "conventions",
  "product",
  "customer",
  "team",
  "process",
  "general",
] as const;

export interface Provenance {
  kind: string;
  tool: string;
  ref: string;
  label?: string;
  occurredAt: string;
}

export interface MemoryRecord {
  id: string;
  content: string;
  memoryType: MemoryType;
  subject: string;
  namespace: Namespace;
  alwaysInject: boolean;
  embedding: Float32Array;
  validFrom: string;
  validUntil: string | null;
  supersedes: string | null;
  supersededBy: string | null;
  chain: string | null;
  provenance: Provenance;
  author: Principal;
  sessionId?: string;
  createdAt: string;
}

export type SaveStatus =
  | "saved"
  | "chained"
  | "exact_duplicate"
  | "similar_found"
  | "update_required";

export interface SaveResult {
  status: SaveStatus;
  record?: MemoryRecord;
  /** The existing record that triggered dedup / typed-update handling. */
  existing?: MemoryRecord;
}

// ---------------------------------------------------------------------------
// Capabilities (DESIGN.md §6)

export type PolicyDecision = "allow" | "ask" | "deny" | "route-to-owner";

export type GrantScope = "once" | "session" | "standing";

export interface Grant {
  id: string;
  capability: string;
  owner: Principal;
  grantee: Principal;
  scope: GrantScope;
  sessionId?: string;
  expiresAt?: string;
  revokedAt?: string;
  consumedAt?: string;
}

export interface ApprovalRequest {
  /** True for a policy confirmation: a human must OK this exact call, and
   *  resolution mints NO grant — the next matching call asks again. Absent →
   *  a capability approval, whose resolution mints a grant. */
  confirmation?: boolean;
  id: string;
  sessionId: string;
  capability: string;
  owner: Principal;
  requester: Principal;
  toolCall: { tool: string; input: unknown; intent?: string };
  /** The call went on without the answer. A late yes covers exactly this action. */
  parked?: boolean;
  resolvedBy?: Principal;
  resolution?: "approved" | "denied";
  grantScope?: GrantScope;
}

export type SessionRole = "owner" | "driver" | "viewer";
